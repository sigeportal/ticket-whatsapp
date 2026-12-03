import moment from "moment";
import * as Sentry from "@sentry/node";
import CheckContactOpenTickets from "../../helpers/CheckContactOpenTickets";
import SetTicketMessagesAsRead from "../../helpers/SetTicketMessagesAsRead";
import { getIO } from "../../libs/socket";
import Ticket from "../../models/Ticket";
import User from "../../models/User";
import Setting from "../../models/Setting";
import Queue from "../../models/Queue";
import ShowTicketService from "./ShowTicketService";
import ShowWhatsAppService from "../WhatsappService/ShowWhatsAppService";
import SendWhatsAppMessage from "../WbotServices/SendWhatsAppMessage";
import FindOrCreateATicketTrakingService from "./FindOrCreateATicketTrakingService";
import GetTicketWbot from "../../helpers/GetTicketWbot";
import { verifyMessage } from "../WbotServices/wbotMessageListener";
import ListSettingsServiceOne from "../SettingServices/ListSettingsServiceOne"; //NOVO Multiconversa//
import ShowUserService from "../UserServices/ShowUserService"; //NOVO Multiconversa//
import { isNil } from "lodash";
import Whatsapp from "../../models/Whatsapp";
import { Op } from "sequelize";
import AppError from "../../errors/AppError";
import { logger } from "../../utils/logger";
import { logAuditEvent } from "../../security/audit";
import { clearContactBotState } from "../../utils/global";

interface TicketData {
  status?: string;
  userId?: number | null;
  queueId?: number | null;
  chatbot?: boolean;
  queueOptionId?: number;
  whatsappId?: string;
  useIntegration?: boolean;
  integrationId?: number | null;
  promptId?: number | null;
  lastMessage?: string;
}

interface Request {
  ticketData: TicketData;
  ticketId: string | number;
  companyId: number;
  userId?: number;
  allowTransfer?: boolean;
}

interface Response {
  ticket: Ticket;
  oldStatus: string;
  oldUserId: number | undefined;
}

const UpdateTicketService = async ({
  ticketData,
  ticketId,
  companyId,
  userId: requestUserId,
  allowTransfer = false
}: Request): Promise<Response> => {

  try {
    const { status } = ticketData;
    let { queueId, userId, whatsappId, lastMessage = null } = ticketData;
    let chatbot: boolean | null = ticketData.chatbot || false;
    let queueOptionId: number | null = ticketData.queueOptionId || null;

    console.log("ticketData", ticketData);

    const io = getIO();

    const key = "userRating";
    const setting = await Setting.findOne({
      where: {
        companyId,
        key
      }
    });

    const ticket = await ShowTicketService(ticketId, companyId);
    const ticketTraking = await FindOrCreateATicketTrakingService({
      ticketId,
      companyId,
      whatsappId: ticket.whatsappId
    });

    if (isNil(whatsappId)) {
      whatsappId = ticket.whatsappId ? ticket.whatsappId.toString() : null;
    }

    await SetTicketMessagesAsRead(ticket);

        const oldStatus = ticket.status;
    const oldUserId = ticket.user?.id;
    const oldQueueId = ticket.queueId;

    // Concurrency & validation guards
    if (status === "closed" && oldStatus === "closed") {
      throw new AppError("ERR_TICKET_ALREADY_CLOSED", 400);
    }

    if (!isNil(queueId) && queueId !== oldQueueId) {
      const queueExists = await Queue.findOne({ where: { id: queueId, companyId } });
      if (!queueExists) throw new AppError("ERR_INVALID_QUEUE", 400);
    }

    if (!isNil(userId) && userId !== oldUserId) {
      const userExists = await User.findOne({ where: { id: userId, companyId } });
      if (!userExists) throw new AppError("ERR_INVALID_USER", 400);
    }

    if (!isNil(whatsappId) && Number(whatsappId) !== ticket.whatsappId) {
      const wappExists = await Whatsapp.findOne({ where: { id: Number(whatsappId), companyId } });
      if (!wappExists) throw new AppError("ERR_INVALID_WHATSAPP", 400);
    }

    // Atomic conditional claim when an attendant is accepting an unassigned or pending ticket
    const isClaiming = (status === "open" && !isNil(userId)) || (!isNil(userId) && isNil(oldUserId));
    if (isClaiming && oldUserId !== userId) {
      if (!allowTransfer && !isNil(oldUserId) && oldUserId !== userId) {
        throw new AppError("ERR_TICKET_ALREADY_CLAIMED", 409);
      }

      // Atomic conditional update to prevent race conditions between concurrent attendants
      const [affectedRows] = await Ticket.update(
        { userId, status: status || "open" },
        {
          where: {
            id: ticket.id,
            companyId,
            ...(allowTransfer ? { userId: ticket.userId, status: oldStatus, queueId: oldQueueId } : { [Op.or]: [
              { userId: null },
              { userId: userId }
            ] })
          }
        }
      );

      if (affectedRows === 0) {
        throw new AppError("ERR_TICKET_ALREADY_CLAIMED", 409);
      }
    }

    const hasNewWhatsappId = !isNil(ticketData.whatsappId) && Number(ticketData.whatsappId) !== ticket.whatsappId;
    if (oldStatus === "closed" || hasNewWhatsappId) {
      await CheckContactOpenTickets(ticket.contact.id, whatsappId);
      chatbot = null;
      queueOptionId = null;
    }

    if (status !== undefined && ["closed"].indexOf(status) > -1) {
      try {
        if (ticket.whatsappId) {
          const { complationMessage, ratingMessage } = await ShowWhatsAppService(
            ticket.whatsappId,
            companyId
          );

          if (setting?.value === "enabled") {
            if (ticketTraking.ratingAt == null) {
              const ratingTxt = ratingMessage || "";
              let bodyRatingMessage = `\u200e${ratingTxt}\n\n`;
              bodyRatingMessage +=
                "Digite de 1 à 3 para qualificar nosso atendimento:\n*1* - _Insatisfeito_\n*2* - _Satisfeito_\n*3* - _Muito Satisfeito_\n\n";
              try {
                await SendWhatsAppMessage({ body: bodyRatingMessage, ticket });
              } catch (sendErr) {
                logger.warn(`[UpdateTicketService] Não foi possível enviar ratingMessage: ${sendErr}`);
              }

              await ticketTraking.update({
                ratingAt: moment().toDate()
              });

              io.to(`company-${ticket.companyId}-open`)
                .to(`queue-${ticket.queueId}-open`)
                .to(ticketId.toString())
                .emit(`company-${ticket.companyId}-ticket`, {
                  action: "delete",
                  ticketId: ticket.id
                });

              return { ticket, oldStatus, oldUserId };
            }
            ticketTraking.ratingAt = moment().toDate();
            ticketTraking.rated = false;
          }

          if (!isNil(complationMessage) && complationMessage !== "") {
            const body = `\u200e${complationMessage}`;
            try {
              await SendWhatsAppMessage({ body, ticket });
            } catch (sendErr) {
              logger.warn(`[UpdateTicketService] Não foi possível enviar complationMessage: ${sendErr}`);
            }
          }
        }
      } catch (wappErr) {
        logger.warn(`[UpdateTicketService] Erro ao buscar WhatsApp ou enviar mensagens de encerramento: ${wappErr}`);
      }

      await ticket.update({
        promptId: null,
        integrationId: null,
        useIntegration: false,
        typebotStatus: false,
        typebotSessionId: null,
        amountUsedBotQueues: 0,
        closedAt: new Date()
      });

      clearContactBotState(ticket.contact?.number);

      ticketTraking.finishedAt = moment().toDate();
      ticketTraking.whatsappId = ticket.whatsappId;
      ticketTraking.userId = ticket.userId;
    }

    if (queueId !== undefined && queueId !== null) {
      ticketTraking.queuedAt = moment().toDate();
    }

    const settingsTransfTicket = await ListSettingsServiceOne({ companyId: companyId, key: "sendMsgTransfTicket" });

    if (settingsTransfTicket?.value === "enabled") {
      try {
        // Mensagem de transferencia da FILA
        if (oldQueueId !== queueId && oldUserId === userId && !isNil(oldQueueId) && !isNil(queueId)) {

          const queue = await Queue.findByPk(queueId);
          const wbot = await GetTicketWbot(ticket);
          const msgtxt = "*Mensagem automática*:\nVocê foi transferido para o departamento *" + queue?.name + "*\naguarde, já vamos te atender!";

          const queueChangedMessage = await wbot.sendMessage(
            `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
            {
              text: msgtxt
            }
          );
          await verifyMessage(queueChangedMessage, ticket, ticket.contact);
        }
        else
          // Mensagem de transferencia do ATENDENTE
          if (oldUserId !== userId && oldQueueId === queueId && !isNil(oldUserId) && !isNil(userId)) {
            const wbot = await GetTicketWbot(ticket);
            const nome = await ShowUserService(ticketData.userId);
            const msgtxt = "*Mensagem automática*:\nFoi transferido para o atendente *" + nome.name + "*\naguarde, já vamos te atender!";

            const queueChangedMessage = await wbot.sendMessage(
              `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
              {
                text: msgtxt
              }
            );
            await verifyMessage(queueChangedMessage, ticket, ticket.contact);
          }
          else
            // Mensagem de transferencia do ATENDENTE e da FILA
            if (oldUserId !== userId && !isNil(oldUserId) && !isNil(userId) && oldQueueId !== queueId && !isNil(oldQueueId) && !isNil(queueId)) {
              const wbot = await GetTicketWbot(ticket);
              const queue = await Queue.findByPk(queueId);
              const nome = await ShowUserService(ticketData.userId);
              const msgtxt = "*Mensagem automática*:\nVocê foi transferido para o departamento *" + queue?.name + "* e contará com a presença de *" + nome.name + "*\naguarde, já vamos te atender!";

              const queueChangedMessage = await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
                {
                  text: msgtxt
                }
              );
              await verifyMessage(queueChangedMessage, ticket, ticket.contact);
            } else
              if (oldUserId !== undefined && isNil(userId) && oldQueueId !== queueId && !isNil(queueId)) {

                const queue = await Queue.findByPk(queueId);
                const wbot = await GetTicketWbot(ticket);
                const msgtxt = "*Mensagem automática*:\nVocê foi transferido para o departamento *" + queue?.name + "*\naguarde, já vamos te atender!";

                const queueChangedMessage = await wbot.sendMessage(
                  `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
                  {
                    text: msgtxt
                  }
                );
                await verifyMessage(queueChangedMessage, ticket, ticket.contact);
              }
      } catch (transferErr) {
        logger.warn(`[UpdateTicketService] Não foi possível enviar mensagem de transferência pelo WhatsApp: ${transferErr}`);
      }
    }

    const updatePayload: any = {
      status,
      queueId,
      userId,
      whatsappId,
      chatbot,
      queueOptionId,
      lastMessage: lastMessage !== null ? lastMessage : ticket.lastMessage
    };

    if (ticketData.promptId !== undefined) {
      updatePayload.promptId = ticketData.promptId;
    }
    if (ticketData.useIntegration !== undefined) {
      updatePayload.useIntegration = ticketData.useIntegration;
    }
    if (ticketData.integrationId !== undefined) {
      updatePayload.integrationId = ticketData.integrationId;
    }

    if (status === "closed") {
      updatePayload.closedAt = ticket.closedAt || new Date();
      updatePayload.currentWaitEpisodeId = null;
      updatePayload.promptId = null;
      updatePayload.useIntegration = false;
      updatePayload.integrationId = null;
      try {
        const { resolveQueueWaitAlert } = await import("./QueueWaitAlertService");
        await resolveQueueWaitAlert(ticket.id, requestUserId || ticket.userId);
      } catch (e) {}
    } else if (oldStatus === "closed" && status !== undefined && status !== "closed") {
      updatePayload.closedAt = null;
      updatePayload.lastClientMessageAt = null;
      updatePayload.currentWaitEpisodeId = null;
    }

    await ticket.update(updatePayload);

    await ticket.reload();

    if (status !== undefined && ["pending"].indexOf(status) > -1) {
      ticketTraking.update({
        whatsappId,
        queuedAt: moment().toDate(),
        startedAt: null,
        userId: null,
      });
    }

    if (status !== undefined && ["open"].indexOf(status) > -1) {
      ticketTraking.update({
        startedAt: moment().toDate(),
        ratingAt: null,
        rated: false,
        whatsappId,
        lastMessage: lastMessage !== null ? lastMessage : ticket.lastMessage,
        userId: ticket.userId
      });
    }

    await ticketTraking.save();

    // Audit logs for critical ticket transitions
    const actorId = requestUserId || ticket.userId;
    if (status === "closed" && oldStatus !== "closed") {
      await logAuditEvent({
        companyId,
        userId: actorId,
        resource: "ticket",
        action: "close",
        result: "success",
        targetId: ticket.id,
        details: { oldStatus, queueId: ticket.queueId, previousUserId: oldUserId }
      });
    } else if (oldStatus === "closed" && status !== undefined && status !== "closed") {
      await logAuditEvent({
        companyId,
        userId: actorId,
        resource: "ticket",
        action: "reopen",
        result: "success",
        targetId: ticket.id,
        details: { newStatus: status, queueId: ticket.queueId }
      });
    }

    if ((oldQueueId !== queueId && !isNil(queueId)) || (oldUserId !== userId && !isNil(userId))) {
      await logAuditEvent({
        companyId,
        userId: actorId,
        resource: "ticket",
        action: "transfer",
        result: "success",
        targetId: ticket.id,
        details: { oldQueueId, newQueueId: queueId, oldUserId, newUserId: userId }
      });
    }

    if (ticket.status !== oldStatus || ticket.user?.id !== oldUserId || ticket.queueId !== oldQueueId) {

      io.to(`company-${companyId}-${oldStatus}`)
        .to(`queue-${oldQueueId}-${oldStatus}`)
        .to(`user-${oldUserId}`)
        .to(ticket.id.toString())
        .emit(`company-${companyId}-ticket`, {
          action: "delete",
          ticketId: ticket.id
        });
    }

    io.to(`company-${companyId}-${ticket.status}`)
      .to(`company-${companyId}-notification`)
      .to(`queue-${ticket.queueId}-${ticket.status}`)
      .to(`queue-${ticket.queueId}-notification`)
      .to(ticketId.toString())
      .emit(`company-${companyId}-ticket`, {
        action: "update",
        ticket
      });

    return { ticket, oldStatus, oldUserId };
  } catch (err) {
    Sentry.captureException(err);
    logger.error(`[UpdateTicketService] Erro ao atualizar ticket: ${err}`);
    throw err;
  }
};

export default UpdateTicketService;
