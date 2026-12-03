import { validateOfficeBuffer } from "../../security/validateOffice";
import { randomBytes } from "crypto";
import { mediaTypes, validateMedia, confinedPath, ensureMediaStorage, MAX_FILE_BYTES } from "../../security/media";
import { readLimitedStream } from "../../security/readLimitedStream";
import * as Sentry from "@sentry/node";
import { writeFile } from "fs";
import { head, isNil } from "lodash";
import path, { join } from "path";
import { promisify } from "util";

import { map_msg, clearContactBotState } from "../../utils/global";

import {
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
  jidNormalizedUser,
  MessageUpsertType,
  proto,
  WAMessage,
  WAMessageStubType,
  WAMessageUpdate,
  WASocket,
} from "@whiskeysockets/baileys";
import Contact from "../../models/Contact";
import Message from "../../models/Message";
import Ticket from "../../models/Ticket";

import ffmpeg from "fluent-ffmpeg";
import {
  AudioConfig,
  SpeechConfig,
  SpeechSynthesizer
} from "microsoft-cognitiveservices-speech-sdk";
import moment from "moment";
//import { ChatCompletionRequestMessage, Configuration, OpenAIApi } from "openai";
import OpenAI from "openai";
import { Op } from "sequelize";
import { debounce } from "../../helpers/Debounce";
import formatBody from "../../helpers/Mustache";
import { cacheLayer } from "../../libs/cache";
import { getIO } from "../../libs/socket";
import { Store } from "../../libs/store";
import MarkDeleteWhatsAppMessage from "./MarkDeleteWhatsAppMessage";
import NodeCache from "node-cache";

const messageProcessedCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
const profilePicCache = new NodeCache({ stdTTL: 6 * 3600, checkperiod: 600, useClones: false });
import Campaign from "../../models/Campaign";
import * as MessageUtils from "./wbotGetMessageFromType";
import CampaignShipping from "../../models/CampaignShipping";
import Queue from "../../models/Queue";
import QueueIntegrations from "../../models/QueueIntegrations";
import QueueOption from "../../models/QueueOption";
import Setting from "../../models/Setting";
import TicketTraking from "../../models/TicketTraking";
import User from "../../models/User";
import UserRating from "../../models/UserRating";
import { campaignQueue, parseToMilliseconds, randomValue } from "../../queues";
import { logger } from "../../utils/logger";
import VerifyCurrentSchedule from "../CompanyService/VerifyCurrentSchedule";
import CreateOrUpdateContactService from "../ContactServices/CreateOrUpdateContactService";
import CreateMessageService from "../MessageServices/CreateMessageService";
import ShowQueueIntegrationService from "../QueueIntegrationServices/ShowQueueIntegrationService";
import FindOrCreateATicketTrakingService from "../TicketServices/FindOrCreateATicketTrakingService";
import FindOrCreateTicketService from "../TicketServices/FindOrCreateTicketService";
import UpdateTicketService from "../TicketServices/UpdateTicketService";
import { resolveQueueWaitAlert } from "../TicketServices/QueueWaitAlertService";
import typebotListener from "../TypebotServices/typebotListener";
import ShowWhatsAppService from "../WhatsappService/ShowWhatsAppService";
import { randomUUID } from "crypto";
import ShowPromptService from "../PromptServices/ShowPromptService";
import { generateAIResponse } from "../AIServices/AIService";
import { provider } from "./providers";
import SendWhatsAppMessage from "./SendWhatsAppMessage";
import { getMessageOptions } from "./SendWhatsAppMedia";
import { getRecipientJid } from "../../helpers/GetRecipientJid";
import { getCachedGroupMetadata } from "../../libs/wbot";


const fs = require('fs')

type Session = WASocket & {
  id?: number;
  store?: Store;
};

interface SessionOpenAi extends OpenAI {
  id?: number;
}
const sessionsOpenAi: SessionOpenAi[] = [];

interface ImessageUpsert {
  messages: proto.IWebMessageInfo[];
  type: MessageUpsertType;
}

interface IMe {
  name: string;
  id: string;
}

interface IMessage {
  messages: WAMessage[];
  isLatest: boolean;
}

export const isNumeric = (value: string) => /^-?\d+$/.test(value);

const writeFileAsync = promisify(writeFile);

const multVecardGet = function (param: any) {
  let output = " "

  let name = param.split("\n")[2].replace(";;;", "\n").replace('N:', "").replace(";", "").replace(";", " ").replace(";;", " ").replace("\n", "")
  let inicio = param.split("\n")[4].indexOf('=')
  let fim = param.split("\n")[4].indexOf(':')
  let contact = param.split("\n")[4].substring(inicio + 1, fim).replace(";", "")
  let contactSemWhats = param.split("\n")[4].replace("item1.TEL:", "")

  if (contact != "item1.TEL") {
    output = output + name + ": 📞" + contact + "" + "\n"
  } else
    output = output + name + ": 📞" + contactSemWhats + "" + "\n"
  return output
}

const contactsArrayMessageGet = (msg: any,) => {
  let contactsArray = msg.message?.contactsArrayMessage?.contacts
  let vcardMulti = contactsArray.map(function (item, indice) {
    return item.vcard;
  });

  let bodymessage = ``
  vcardMulti.forEach(function (vcard, indice) {
    bodymessage += vcard + "\n\n" + ""
  })

  let contacts = bodymessage.split("BEGIN:")

  contacts.shift()
  let finalContacts = ""
  for (let contact of contacts) {
    finalContacts = finalContacts + multVecardGet(contact)
  }

  return finalContacts
}

const getTypeMessage = (msg: proto.IWebMessageInfo): string => {
  return getContentType(msg.message);
};

export function validaCpfCnpj(val) {
  if (val.length == 11) {
    var cpf = val.trim();

    cpf = cpf.replace(/\./g, '');
    cpf = cpf.replace('-', '');
    cpf = cpf.split('');

    var v1 = 0;
    var v2 = 0;
    var aux = false;

    for (var i = 1; cpf.length > i; i++) {
      if (cpf[i - 1] != cpf[i]) {
        aux = true;
      }
    }

    if (aux == false) {
      return false;
    }

    for (var i = 0, p = 10; (cpf.length - 2) > i; i++, p--) {
      v1 += cpf[i] * p;
    }

    v1 = ((v1 * 10) % 11);

    if (v1 == 10) {
      v1 = 0;
    }

    if (v1 != cpf[9]) {
      return false;
    }

    for (var i = 0, p = 11; (cpf.length - 1) > i; i++, p--) {
      v2 += cpf[i] * p;
    }

    v2 = ((v2 * 10) % 11);

    if (v2 == 10) {
      v2 = 0;
    }

    if (v2 != cpf[10]) {
      return false;
    } else {
      return true;
    }
  } else if (val.length == 14) {
    var cnpj = val.trim();

    cnpj = cnpj.replace(/\./g, '');
    cnpj = cnpj.replace('-', '');
    cnpj = cnpj.replace('/', '');
    cnpj = cnpj.split('');

    var v1 = 0;
    var v2 = 0;
    var aux = false;

    for (var i = 1; cnpj.length > i; i++) {
      if (cnpj[i - 1] != cnpj[i]) {
        aux = true;
      }
    }

    if (aux == false) {
      return false;
    }

    for (var i = 0, p1 = 5, p2 = 13; (cnpj.length - 2) > i; i++, p1--, p2--) {
      if (p1 >= 2) {
        v1 += cnpj[i] * p1;
      } else {
        v1 += cnpj[i] * p2;
      }
    }

    v1 = (v1 % 11);

    if (v1 < 2) {
      v1 = 0;
    } else {
      v1 = (11 - v1);
    }

    if (v1 != cnpj[12]) {
      return false;
    }

    for (var i = 0, p1 = 6, p2 = 14; (cnpj.length - 1) > i; i++, p1--, p2--) {
      if (p1 >= 2) {
        v2 += cnpj[i] * p1;
      } else {
        v2 += cnpj[i] * p2;
      }
    }

    v2 = (v2 % 11);

    if (v2 < 2) {
      v2 = 0;
    } else {
      v2 = (11 - v2);
    }

    if (v2 != cnpj[13]) {
      return false;
    } else {
      return true;
    }
  } else {
    return false;
  }
}

function timeout(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function sleep(time) {
  await timeout(time);
}
export const sendMessageImage = async (
  wbot: Session,
  contact,
  ticket: Ticket,
  url: string,
  caption: string
) => {

  let sentMessage
  const destinationJid = getRecipientJid(ticket, contact);
  try {
    sentMessage = await wbot.sendMessage(
      destinationJid,
      {
        image: url ? { url } : fs.readFileSync(`public/temp/${caption}-${makeid(10)}`),
        fileName: caption,
        caption: caption,
        mimetype: 'image/jpeg'
      }
    );
  } catch (error) {
    sentMessage = await wbot.sendMessage(
      destinationJid,
      {
        text: formatBody('Não consegui enviar o PDF, tente novamente!', contact)
      }
    );
  }
  verifyMessage(sentMessage, ticket, contact);
};

export const sendMessageLink = async (
  wbot: Session,
  contact: Contact,
  ticket: Ticket,
  url: string,
  caption: string
) => {

  let sentMessage
  const destinationJid = getRecipientJid(ticket, contact);
  try {
    sentMessage = await wbot.sendMessage(
      destinationJid, {
      document: url ? { url } : fs.readFileSync(`public/temp/${caption}-${makeid(10)}`),
      fileName: caption,
      caption: caption,
      mimetype: 'application/pdf'
    }
    );
  } catch (error) {
    sentMessage = await wbot.sendMessage(
      destinationJid, {
      text: formatBody('Não consegui enviar o PDF, tente novamente!', contact)
    }
    );
  }
  verifyMessage(sentMessage, ticket, contact);
};

export function makeid(length) {
  var result = '';
  var characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var charactersLength = characters.length;
  for (var i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}


const getBodyButton = (msg: proto.IWebMessageInfo): string => {
  if (msg.key.fromMe && msg?.message?.viewOnceMessage?.message?.buttonsMessage?.contentText) {
    let bodyMessage = `*${msg?.message?.viewOnceMessage?.message?.buttonsMessage?.contentText}*`;

    for (const buton of msg.message?.viewOnceMessage?.message?.buttonsMessage?.buttons) {
      bodyMessage += `\n\n${buton.buttonText?.displayText}`;
    }
    return bodyMessage;
  }

  if (msg.key.fromMe && msg?.message?.viewOnceMessage?.message?.listMessage) {
    let bodyMessage = `*${msg?.message?.viewOnceMessage?.message?.listMessage?.description}*`;
    for (const buton of msg.message?.viewOnceMessage?.message?.listMessage?.sections) {
      for (const rows of buton.rows) {
        bodyMessage += `\n\n${rows.title}`;
      }
    }

    return bodyMessage;
  }
};

const msgLocation = (image, latitude, longitude) => {
  if (image) {
    var b64 = Buffer.from(image).toString("base64");

    let data = `data:image/png;base64, ${b64} | https://maps.google.com/maps?q=${latitude}%2C${longitude}&z=17&hl=pt-BR|${latitude}, ${longitude} `;
    return data;
  }
};

export const getBodyMessage = (msg: proto.IWebMessageInfo): string | null => {

  try {
    let type = getTypeMessage(msg);
    const content = extractMessageContent(msg.message);
    const document = content?.documentMessage;
    if (document) {
      return document.caption?.trim() || document.title || document.fileName || "Documento";
    }
    if (content?.imageMessage) return content.imageMessage.caption?.trim() || "Imagem";

    const types = {
      conversation: msg?.message?.conversation,
      editedMessage: msg?.message?.editedMessage?.message?.protocolMessage?.editedMessage?.conversation,
      imageMessage: msg.message?.imageMessage?.caption,
      videoMessage: msg.message?.videoMessage?.caption,
      extendedTextMessage: msg.message?.extendedTextMessage?.text,
      buttonsResponseMessage: msg.message?.buttonsResponseMessage?.selectedButtonId,
      templateButtonReplyMessage: msg.message?.templateButtonReplyMessage?.selectedId,
      messageContextInfo: msg.message?.buttonsResponseMessage?.selectedButtonId || msg.message?.listResponseMessage?.title,
      buttonsMessage: getBodyButton(msg) || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId,
      viewOnceMessage: getBodyButton(msg) || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId,
      stickerMessage: "sticker",
      reactionMessage: MessageUtils.getReactionMessage(msg) || "reaction",
      contactMessage: msg.message?.contactMessage?.vcard,
      contactsArrayMessage: (msg.message?.contactsArrayMessage?.contacts) && contactsArrayMessageGet(msg),
      //locationMessage: `Latitude: ${msg.message.locationMessage?.degreesLatitude} - Longitude: ${msg.message.locationMessage?.degreesLongitude}`,
      locationMessage: msgLocation(
        msg.message?.locationMessage?.jpegThumbnail,
        msg.message?.locationMessage?.degreesLatitude,
        msg.message?.locationMessage?.degreesLongitude
      ),
      liveLocationMessage: `Latitude: ${msg.message?.liveLocationMessage?.degreesLatitude} - Longitude: ${msg.message?.liveLocationMessage?.degreesLongitude}`,
      audioMessage: "Áudio",
      listMessage: getBodyButton(msg) || msg.message?.listResponseMessage?.title,
      listResponseMessage: msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId,
    };

    const objKey = Object.keys(types).find(key => key === type);

    if (!objKey) {
      logger.warn(`#### Nao achou o type 152: ${type}
${JSON.stringify(msg)}`);
      Sentry.setExtra("Mensagem", { BodyMsg: msg.message, msg, type });
      Sentry.captureException(
        new Error("Novo Tipo de Mensagem em getTypeMessage")
      );
    }
    return types[type];
  } catch (error) {
    Sentry.setExtra("Error getTypeMessage", { msg, BodyMsg: msg.message });
    Sentry.captureException(error);
    console.log(error);
  }
};


export const getQuotedMessage = (msg: proto.IWebMessageInfo): any => {
  const body =
    msg.message.imageMessage.contextInfo ||
    msg.message.videoMessage.contextInfo ||
    msg.message?.documentMessage ||
    msg.message.extendedTextMessage.contextInfo ||
    msg.message.buttonsResponseMessage.contextInfo ||
    msg.message.listResponseMessage.contextInfo ||
    msg.message.templateButtonReplyMessage.contextInfo ||
    msg.message.buttonsResponseMessage?.contextInfo ||
    msg?.message?.buttonsResponseMessage?.selectedButtonId ||
    msg.message.listResponseMessage?.singleSelectReply?.selectedRowId ||
    msg?.message?.listResponseMessage?.singleSelectReply.selectedRowId ||
    msg.message.listResponseMessage?.contextInfo;
  msg.message.senderKeyDistributionMessage;

  // testar isso

  return extractMessageContent(body[Object.keys(body).values().next().value]);
};
export const getQuotedMessageId = (msg: proto.IWebMessageInfo) => {
  const body = extractMessageContent(msg.message)[
    Object.keys(msg?.message).values().next().value
    ];
  let reaction = msg?.message?.reactionMessage
    ? msg?.message?.reactionMessage?.key?.id
    : "";

  return reaction ? reaction : body?.contextInfo?.stanzaId;
};

const getMeSocket = (wbot: Session): IMe => {
  return {
    id: jidNormalizedUser((wbot as WASocket).user.id),
    name: (wbot as WASocket).user.name
  }
};

const getSenderMessage = (
  msg: proto.IWebMessageInfo,
  wbot: Session
): string => {
  const me = getMeSocket(wbot);
  if (msg.key.fromMe) return me.id;

  const senderId = msg.participant || msg.key.participant || msg.key.remoteJid || undefined;

  return senderId && jidNormalizedUser(senderId);
};

const getContactMessage = async (msg: proto.IWebMessageInfo, wbot: Session) => {
  const isGroup = msg.key.remoteJid.includes("g.us");
  const rawNumber = msg.key.remoteJid.replace(/\D/g, "");
  return isGroup
    ? {
      id: getSenderMessage(msg, wbot),
      name: msg.pushName
    }
    : {
      id: msg.key.remoteJid,
      name: msg.key.fromMe ? rawNumber : msg.pushName
    };
};

const downloadMedia = async (msg: proto.IWebMessageInfo) => {
  let buffer: Buffer | undefined;
  try {
    const stream = await downloadMediaMessage(msg, "stream", { options: { timeout: 15000 } });
    buffer = await readLimitedStream(stream, MAX_FILE_BYTES, 30000);
  } catch (err) {
    logger.error(`Erro ao baixar mídia: ${err}`);
    return null;
  }

  if (!buffer) {
    return null;
  }

  const msgContent = msg.message;
  const mineType: any =
    msgContent?.imageMessage ||
    msgContent?.audioMessage ||
    msgContent?.videoMessage ||
    msgContent?.stickerMessage ||
    msgContent?.documentMessage ||
    msgContent?.documentWithCaptionMessage?.message?.documentMessage ||
    msgContent?.ephemeralMessage?.message?.imageMessage ||
    msgContent?.ephemeralMessage?.message?.audioMessage ||
    msgContent?.ephemeralMessage?.message?.videoMessage ||
    msgContent?.ephemeralMessage?.message?.documentMessage ||
    msgContent?.viewOnceMessage?.message?.imageMessage ||
    msgContent?.viewOnceMessage?.message?.videoMessage ||
    msgContent?.viewOnceMessageV2?.message?.imageMessage ||
    msgContent?.viewOnceMessageV2?.message?.videoMessage ||
    msgContent?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage ||
    msgContent?.extendedTextMessage?.contextInfo?.quotedMessage?.videoMessage;

  if (!mineType?.mimetype) return null;
  const mimetype = mineType.mimetype.split(";")[0].trim().toLowerCase();
  const extension = Object.keys(mediaTypes).find(ext => mediaTypes[ext].includes(mimetype));
  if (!extension) return null;
  try {
    validateMedia(extension, mimetype, buffer.subarray(0, 8192), buffer.length);
    const root = path.resolve(__dirname, "..", "..", "..", "public");
    await ensureMediaStorage(root);
    if ([".xlsx", ".docx"].includes(extension)) await validateOfficeBuffer(buffer, extension, root);
  }
  catch (_) { return null; }
  return { data: buffer, mimetype, filename: `${randomBytes(24).toString("hex")}${extension}` };
};


const verifyContact = async (
  msgContact: IMe,
  wbot: Session,
  companyId: number
): Promise<Contact> => {
  const picCacheKey = `pic:${companyId}:${msgContact.id}`;
  let profilePicUrl = profilePicCache.get<string>(picCacheKey);
  if (!profilePicUrl) {
    try {
      profilePicUrl = (await wbot.profilePictureUrl(msgContact.id)) || `${process.env.FRONTEND_URL}/nopicture.png`;
    } catch (e) {
      profilePicUrl = `${process.env.FRONTEND_URL}/nopicture.png`;
    }
    profilePicCache.set(picCacheKey, profilePicUrl);
  }

  const isLid = Boolean(msgContact.id && (msgContact.id.endsWith("@lid") || msgContact.id.includes("@lid")));
  const isGroup = Boolean(msgContact.id && msgContact.id.includes("g.us"));

  const contactData = {
    name: msgContact?.name || msgContact.id.replace(/\D/g, ""),
    number: msgContact.id.replace(/\D/g, ""),
    profilePicUrl,
    isGroup,
    isLid,
    companyId,
    whatsappId: wbot.id
  };

  const contact = await CreateOrUpdateContactService(contactData);

  return contact;
};

const verifyQuotedMessage = async (
  msg: proto.IWebMessageInfo, ticket: Ticket
): Promise<Message | null> => {
  if (!msg) return null;
  const quoted = getQuotedMessageId(msg);

  if (!quoted) return null;

  const quotedMsg = await Message.findOne({
    where: { id: quoted, companyId: ticket.companyId, ticketId: ticket.id },
  });

  if (!quotedMsg) return null;

  return quotedMsg;
};

const sanitizeName = (name: string): string => {
  let sanitized = name.split(" ")[0];
  sanitized = sanitized.replace(/[^a-zA-Z0-9]/g, "");
  return sanitized.substring(0, 60);
};
const convertTextToSpeechAndSaveToFile = (
  text: string,
  filename: string,
  subscriptionKey: string,
  serviceRegion: string,
  voice: string = "pt-BR-FabioNeural",
  audioToFormat: string = "mp3"
): Promise<void> => {
  return new Promise((resolve, reject) => {
    const speechConfig = SpeechConfig.fromSubscription(
      subscriptionKey,
      serviceRegion
    );
    speechConfig.speechSynthesisVoiceName = voice;
    const audioConfig = AudioConfig.fromAudioFileOutput(`${filename}.wav`);
    const synthesizer = new SpeechSynthesizer(speechConfig, audioConfig);
    synthesizer.speakTextAsync(
      text,
      result => {
        if (result) {
          convertWavToAnotherFormat(
            `${filename}.wav`,
            `${filename}.${audioToFormat}`,
            audioToFormat
          )
            .then(output => {
              resolve();
            })
            .catch(error => {
              console.error(error);
              reject(error);
            });
        } else {
          reject(new Error("No result from synthesizer"));
        }
        synthesizer.close();
      },
      error => {
        console.error(`Error: ${error}`);
        synthesizer.close();
        reject(error);
      }
    );
  });
};

const convertWavToAnotherFormat = (
  inputPath: string,
  outputPath: string,
  toFormat: string
) => {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(inputPath)
      .toFormat(toFormat)
      .on("end", () => resolve(outputPath))
      .on("error", (err: { message: any }) =>
        reject(new Error(`Error converting file: ${err.message}`))
      )
      .save(outputPath);
  });
};

const deleteFileSync = (path: string): void => {
  try {
    fs.unlinkSync(path);
  } catch (error) {
    console.error("Erro ao deletar o arquivo:", error);
  }
};

const keepOnlySpecifiedChars = (str: string) => {
  return str.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚâêîôûÂÊÎÔÛãõÃÕçÇ!?.,;:\s]/g, "");
};
const handleOpenAi = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  ticket: Ticket,
  contact: Contact,
  mediaSent: Message | undefined
): Promise<void> => {
  const bodyMessage = getBodyMessage(msg);
  const content = extractMessageContent(msg.message);
  const attachment = content?.documentMessage || content?.imageMessage;

  if (!bodyMessage && !attachment && !content?.audioMessage) return;
  if (msg.messageStubType) return;

  let prompt = null;

  if (wbot?.id) {
    try {
      const whatsappService = await ShowWhatsAppService(wbot.id, ticket.companyId);
      prompt = whatsappService?.prompt;
    } catch (e) {}
  }

  if (!prompt && !isNil(ticket?.queue?.prompt)) {
    prompt = ticket.queue.prompt;
  }

  if (!prompt && !isNil(ticket?.prompt)) {
    prompt = ticket.prompt;
  }

  if (!prompt && !isNil(ticket?.promptId)) {
    try {
      prompt = await ShowPromptService({ promptId: ticket.promptId, companyId: ticket.companyId });
    } catch (e) {}
  }

  if (!prompt) return;

  const publicFolder: string = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "public"
  );

  try {
    const messages = await Message.findAll({
      where: { ticketId: ticket.id },
      order: [["createdAt", "DESC"]],
      limit: Math.max(prompt.maxMessages || 15, 30)
    });

    let audioFilePath: string | undefined;
    if (content?.audioMessage && mediaSent?.mediaUrl) {
      const mediaFileName = mediaSent.mediaUrl.split("/").pop();
      if (mediaFileName) {
        audioFilePath = `${publicFolder}/${mediaFileName}`;
      }
    }

    // Attachments without context go to humans; the text/audio AI flow cannot read their contents.
    const attachmentWithoutContext = !!attachment && !attachment.caption?.trim();
    const aiResult = attachmentWithoutContext ? {
      text: "Recebi seu arquivo. Vou encaminhá-lo à nossa equipe para dar continuidade ao atendimento.",
      transferQueue: true,
      queueId: prompt.queueId,
      summary: "*Motivo:* Anexo recebido sem legenda.\n*Anexo:* " +
        (content.documentMessage?.fileName || content.documentMessage?.title || (content.imageMessage ? "Imagem" : "Documento")) +
        "\n*Ação:* Analisar o arquivo e confirmar a solicitação com o cliente. O conteúdo do anexo não foi analisado pela IA."
    } : await generateAIResponse({
      prompt,
      ticket,
      contact,
      userMessage: bodyMessage || "",
      audioFilePath,
      historyMessages: messages.reverse()
    });

    let response = aiResult.text;

    if (response && response.trim() !== "") {
      if (prompt.voice === "texto" || attachmentWithoutContext) {
        const sentMessage = await wbot.sendMessage(msg.key.remoteJid!, {
          text: response
        });
        await verifyMessage(sentMessage!, ticket, contact);
      } else {
        const fileNameWithOutExtension = `${ticket.id}_${Date.now()}`;
        convertTextToSpeechAndSaveToFile(
          keepOnlySpecifiedChars(response),
          `${publicFolder}/${fileNameWithOutExtension}`,
          prompt.voiceKey,
          prompt.voiceRegion,
          prompt.voice,
          "mp3"
        ).then(async () => {
          try {
            const sendMessage = await wbot.sendMessage(msg.key.remoteJid!, {
              audio: { url: `${publicFolder}/${fileNameWithOutExtension}.mp3` },
              mimetype: "audio/mpeg",
              ptt: true
            });
            await verifyMediaMessage(sendMessage!, ticket, contact);
            deleteFileSync(`${publicFolder}/${fileNameWithOutExtension}.mp3`);
            deleteFileSync(`${publicFolder}/${fileNameWithOutExtension}.wav`);
          } catch (error) {
            logger.error(`Erro ao responder com áudio no WhatsApp: ${error}`);
          }
        });
      }
    }

    const targetQueueId = aiResult.queueId || prompt.queueId;
    if (aiResult.transferQueue && targetQueueId) {
      await transferQueue(targetQueueId, ticket, contact, wbot);

      // Inserir mensagem de resumo interno para os atendentes humanos no painel
      if (aiResult.summary && aiResult.summary.trim() !== "") {
        try {
          await CreateMessageService({
            messageData: {
              id: randomUUID(),
              ticketId: ticket.id,
              body: aiResult.summary.trim(),
              fromMe: true,
              read: true,
              mediaType: "ai_summary",
              queueId: targetQueueId
            },
            companyId: ticket.companyId
          });
          logger.info(`[handleOpenAi] Resumo interno da IA registrado para o ticket ${ticket.id}`);
        } catch (sumErr) {
          logger.warn(`[handleOpenAi] Erro ao gravar mensagem de resumo da IA: ${sumErr}`);
        }
      }
    }
  } catch (error: any) {
    logger.error(`[handleOpenAi / AIService] Erro no processamento de IA: ${error?.message || error}`);
  }
};

const transferQueue = async (
  queueId: number,
  ticket: Ticket,
  contact: Contact,
  wbot?: Session
): Promise<void> => {
  await UpdateTicketService({
    ticketData: { queueId: queueId, useIntegration: false, promptId: null },
    ticketId: ticket.id,
    companyId: ticket.companyId
  });

  if (wbot) {
    try {
      const queue = await Queue.findByPk(queueId);
      const queueName = queue?.name || "Atendimento";
      const customGreeting = queue?.greetingMessage?.trim();

      const transferNotice = customGreeting || `🔄 *Transferindo para atendimento humano...*\n\nVocê foi encaminhado(a) para a nossa equipe do setor *${queueName}*. Em instantes um de nossos atendentes irá prosseguir com o seu atendimento! 👨‍💼👩‍💼`;

      const sentMessage = await wbot.sendMessage(
        getRecipientJid(ticket, contact),
        { text: transferNotice }
      );
      await verifyMessage(sentMessage!, ticket, contact);
    } catch (err) {
      logger.warn(`[transferQueue] Erro ao enviar mensagem visual de transferência: ${err}`);
    }
  }
};

const verifyMediaMessage = async (
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact
): Promise<Message> => {
  const io = getIO();
  const quotedMsg = await verifyQuotedMessage(msg, ticket);
  const media = await downloadMedia(msg);

  if (!media) {
    logger.warn(`Could not download media for message ${msg.key.id}, saving text placeholder.`);
    const body = getBodyMessage(msg) || "[Mídia não disponível ou expirada]";
    const messageData = {
      id: msg.key.id,
      ticketId: ticket.id,
      contactId: msg.key.fromMe ? undefined : contact.id,
      body: body ? formatBody(body, ticket.contact) : "[Mídia não disponível]",
      fromMe: msg.key.fromMe,
      read: msg.key.fromMe,
      mediaType: "chat",
      quotedMsgId: quotedMsg?.id,
      ack: msg.status,
      remoteJid: msg.key.remoteJid,
      participant: msg.key.participant,
      dataJson: JSON.stringify(msg),
    };

    await ticket.update({
      lastMessage: body,
    });

    return CreateMessageService({
      messageData,
      companyId: ticket.companyId,
    });
  }

  if (!media.filename) {
    const ext = media.mimetype.split("/")[1]?.split(";")[0] || "bin";
    media.filename = `${new Date().getTime()}.${ext}`;
  }

  try {
    await writeFileAsync(
      confinedPath(path.resolve(__dirname, "..", "..", "..", "public"), media.filename),
      media.data,
      { flag: "wx", mode: 0o640 }
    );
  } catch (err) {
    Sentry.captureException(err);
    logger.error(err);
  }

  const body = getBodyMessage(msg);


  const messageData = {
    id: msg.key.id,
    ticketId: ticket.id,
    contactId: msg.key.fromMe ? undefined : contact.id,
    body: body ? formatBody(body, ticket.contact) : media.filename,
    fromMe: msg.key.fromMe,
    read: msg.key.fromMe,
    mediaUrl: media.filename,
    mediaType: media.mimetype.split("/")[0],
    quotedMsgId: quotedMsg?.id,
    ack: msg.status,
    remoteJid: msg.key.remoteJid,
    participant: msg.key.participant,
    dataJson: JSON.stringify(msg),
  };

  await ticket.update({
    lastMessage: body || media.filename,
  });

  const newMessage = await CreateMessageService({
    messageData,
    companyId: ticket.companyId,
  });


  if (!msg.key.fromMe && ticket.status === "closed") {
    await ticket.update({
      status: "pending",
      lastClientMessageAt: new Date(),
      currentWaitEpisodeId: null
    });
    await ticket.reload({
      include: [
        { model: Queue, as: "queue" },
        { model: User, as: "user" },
        { model: Contact, as: "contact" },
      ],
    });

    io.to(`company-${ticket.companyId}-closed`)
      .to(`queue-${ticket.queueId}-closed`)
      .to(`company-${ticket.companyId}-notification`)
      .to(`queue-${ticket.queueId}-notification`)
      .emit(`company-${ticket.companyId}-ticket`, {
        action: "delete",
        ticket,
        ticketId: ticket.id,
      });

    io.to(`company-${ticket.companyId}-${ticket.status}`)
      .to(`queue-${ticket.queueId}-${ticket.status}`)
      .to(`company-${ticket.companyId}-notification`)
      .to(`queue-${ticket.queueId}-notification`)
      .to(ticket.id.toString())
      .emit(`company-${ticket.companyId}-ticket`, {
        action: "update",
        ticket,
        ticketId: ticket.id,
      });
  }

  return newMessage;
};

function getStatus(msg, msgType) {

  if (msg.status == "PENDING") {

    if (msg.key.fromMe && msgType == "reactionMessage"){
      return 3;
    }

    return 1
  } else if (msg.status == "SERVER_ACK") {
    return 1
  }
  return msg.status;
}

export const verifyMessage = async (
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact
) => {
  const io = getIO();
  const quotedMsg = await verifyQuotedMessage(msg, ticket);
  const body = getBodyMessage(msg);
  const isEdited = getTypeMessage(msg) == 'editedMessage';

  const messageData = {
    id: isEdited ? msg?.message?.editedMessage?.message?.protocolMessage?.key?.id : msg.key.id,
    ticketId: ticket.id,
    contactId: msg.key.fromMe ? undefined : contact.id,
    body,
    fromMe: msg.key.fromMe,
    mediaType: getTypeMessage(msg),
    read: msg.key.fromMe,
    quotedMsgId: quotedMsg?.id,
    ack: msg.status,
    remoteJid: msg.key.remoteJid,
    participant: msg.key.participant,
    dataJson: JSON.stringify(msg),
    isEdited: isEdited,
  };

  await ticket.update({
    lastMessage: body
  });


  await CreateMessageService({ messageData, companyId: ticket.companyId });

  if (!msg.key.fromMe && ticket.status === "closed") {
    await ticket.update({
      status: "pending",
      lastClientMessageAt: new Date(),
      currentWaitEpisodeId: null
    });
    await ticket.reload({
      include: [
        { model: Queue, as: "queue" },
        { model: User, as: "user" },
        { model: Contact, as: "contact" }
      ]
    });

    io.to(`company-${ticket.companyId}-closed`)
      .to(`queue-${ticket.queueId}-closed`)
      .to(`company-${ticket.companyId}-notification`)
      .to(`queue-${ticket.queueId}-notification`)
      .emit(`company-${ticket.companyId}-ticket`, {
        action: "delete",
        ticket,
        ticketId: ticket.id
      });

    io.to(`company-${ticket.companyId}-${ticket.status}`)
      .to(`queue-${ticket.queueId}-${ticket.status}`)
      .to(`company-${ticket.companyId}-notification`)
      .to(`queue-${ticket.queueId}-notification`)
      .to(ticket.id.toString())
      .emit(`company-${ticket.companyId}-ticket`, {
        action: "update",
        ticket,
        ticketId: ticket.id
      });
  }
};

const isValidMsg = (msg: proto.IWebMessageInfo): boolean => {
  if (msg.key.remoteJid === "status@broadcast") return false;
  try {
    const msgType = getTypeMessage(msg);
    if (!msgType) {
      return;
    }

    const ifType =
      msgType === "conversation" ||
      msgType === "extendedTextMessage" ||
      msgType === "editedMessage" ||
      msgType === "audioMessage" ||
      msgType === "videoMessage" ||
      msgType === "imageMessage" ||
      msgType === "documentMessage" ||
      msgType === "documentWithCaptionMessage" ||
      msgType === "stickerMessage" ||
      msgType === "buttonsResponseMessage" ||
      msgType === "buttonsMessage" ||
      msgType === "messageContextInfo" ||
      msgType === "locationMessage" ||
      msgType === "liveLocationMessage" ||
      msgType === "contactMessage" ||
      msgType === "voiceMessage" ||
      msgType === "mediaMessage" ||
      msgType === "contactsArrayMessage" ||
      msgType === "reactionMessage" ||
      msgType === "reactionMessage" ||
      msgType === "ephemeralMessage" ||
      msgType === "protocolMessage" ||
      msgType === "listResponseMessage" ||
      msgType === "listMessage" ||
      msgType === "viewOnceMessage";

    if (!ifType) {
      logger.warn(`#### Nao achou o type em isValidMsg: ${msgType}
${JSON.stringify(msg?.message)}`);
      Sentry.setExtra("Mensagem", { BodyMsg: msg.message, msg, msgType });
      Sentry.captureException(new Error("Novo Tipo de Mensagem em isValidMsg"));
    }

    return !!ifType;
  } catch (error) {
    Sentry.setExtra("Error isValidMsg", { msg });
    Sentry.captureException(error);
  }
};


const Push = (msg: proto.IWebMessageInfo) => {
  return msg.pushName;
}
const verifyQueue = async (
  wbot: Session,
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact,
  mediaSent?: Message | undefined
) => {
  const companyId = ticket.companyId;

  const { queues, greetingMessage, maxUseBotQueues, timeUseBotQueues } = await ShowWhatsAppService(
    wbot.id!,
    ticket.companyId
  )



  if (queues.length === 1) {

    const sendGreetingMessageOneQueues = await Setting.findOne({
      where: {
        key: "sendGreetingMessageOneQueues",
        companyId: ticket.companyId
      }
    });

    if (
      greetingMessage?.length > 1 &&
      sendGreetingMessageOneQueues?.value === "enabled" &&
      isNil(queues[0]?.promptId)
    ) {
      const body = formatBody(`${greetingMessage}`, contact);

      console.log('body2', body)
      await wbot.sendMessage(
        getRecipientJid(ticket, contact),
        {
          text: body
        }
      );
    }

    const firstQueue = head(queues);
    let chatbot = false;
    if (firstQueue?.options) {
      chatbot = firstQueue.options.length > 0;
    }
	

    //inicia integração dialogflow/n8n
    if (
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !isNil(queues[0]?.integrationId)
    ) {
      const integrations = await ShowQueueIntegrationService(queues[0].integrationId, companyId);

      await handleMessageIntegration(msg, wbot, integrations, ticket)

      await ticket.update({
        useIntegration: true,
        integrationId: integrations.id
      })
      // return;
    }
    //inicia integração openai
    if (
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !isNil(queues[0]?.promptId)
    ) {
      await UpdateTicketService({
        ticketData: {
          queueId: firstQueue.id,
          chatbot: false,
          status: "pending",
          useIntegration: true,
          promptId: queues[0].promptId
        },
        ticketId: ticket.id,
        companyId: ticket.companyId,
      });

      ticket.queueId = firstQueue.id;
      ticket.chatbot = false;
      ticket.useIntegration = true;
      ticket.promptId = queues[0].promptId;

      clearContactBotState(contact.number);

      await handleOpenAi(msg, wbot, ticket, contact, mediaSent);

      return;
    }

    await UpdateTicketService({
      ticketData: { queueId: firstQueue.id, chatbot, status: "pending" },
      ticketId: ticket.id,
      companyId: ticket.companyId,
    });

    clearContactBotState(contact.number);

    return;
  }

  const selectedOption = getBodyMessage(msg);
  const choosenQueue = queues[+selectedOption - 1];

  const buttonActive = await Setting.findOne({
    where: {
      key: "chatBotType",
      companyId
    }
  });



  /**
   * recebe as mensagens dos usuários e envia as opções de fila
   * tratamento de mensagens para resposta aos usuarios apartir do chatbot/fila.         
   */
  const botText = async () => {
    let options = "";

    queues.forEach((queue, index) => {
      options += `*[ ${index + 1} ]* - ${queue.name}\n`;
    });


    const textMessage = {
      text: formatBody(`\u200e${greetingMessage}\n\n${options}`, contact),
    };
    let lastMsg = map_msg.get(contact.number);
    if (lastMsg && lastMsg.ticketId !== ticket.id) {
      lastMsg = undefined;
    }
    let invalidOption = "Opção inválida, por favor, escolha uma opção válida."
    

    // console.log('getBodyMessage(msg)', getBodyMessage(msg))
    console.log('textMessage2', textMessage)
     console.log("lastMsg::::::::::::':", contact.number)
    // map_msg.set(contact.number, lastMsg);
    if (!lastMsg?.msg || getBodyMessage(msg).includes('#') || textMessage.text === 'concluido' || lastMsg.invalid_option || lastMsg.msg !== textMessage.text) {
      lastMsg ?? (lastMsg = {});
      lastMsg.ticketId = ticket.id;
      lastMsg.msg = textMessage.text;
      lastMsg.invalid_option = false;
      map_msg.set(contact.number, lastMsg);

      const sendMsg = await wbot.sendMessage(
        getRecipientJid(ticket, contact),
        textMessage
      );
      await verifyMessage(sendMsg, ticket, ticket.contact);

    } else if (lastMsg.msg !== invalidOption && !lastMsg.invalid_option) {
      textMessage.text = invalidOption;
      lastMsg ?? (lastMsg = {});
      lastMsg.ticketId = ticket.id;
      lastMsg.invalid_option = true;
      lastMsg.msg = textMessage.text;
      map_msg.set(contact.number, lastMsg);

      const sendMsg = await wbot.sendMessage(
        getRecipientJid(ticket, contact),
        textMessage
      );
      await verifyMessage(sendMsg, ticket, ticket.contact);
    }

  };

  if (choosenQueue) {
    clearContactBotState(contact.number);
    let chatbot = false;
    if (choosenQueue?.options) {
      chatbot = choosenQueue.options.length > 0;
    }

    await UpdateTicketService({
      ticketData: { queueId: choosenQueue.id, chatbot },
      ticketId: ticket.id,
      companyId: ticket.companyId,
    });


    /* Tratamento para envio de mensagem quando a fila está fora do expediente */
    if (choosenQueue.options.length === 0) {
      const queue = await Queue.findByPk(choosenQueue.id);
      const { schedules }: any = queue;
      const now = moment();
      const weekday = now.format("dddd").toLowerCase();
      let schedule;
      if (Array.isArray(schedules) && schedules.length > 0) {
        schedule = schedules.find((s) => s.weekdayEn === weekday && s.startTime !== "" && s.startTime !== null && s.endTime !== "" && s.endTime !== null);
      }

      if (queue.outOfHoursMessage !== null && queue.outOfHoursMessage !== "" && !isNil(schedule)) {
        const startTime = moment(schedule.startTime, "HH:mm");
        const endTime = moment(schedule.endTime, "HH:mm");



        if (now.isBefore(startTime) || now.isAfter(endTime)) {
          const body = formatBody(`\u200e ${queue.outOfHoursMessage}\n\n*[ # ]* - Voltar ao Menu Principal`, ticket.contact);
          console.log('body222', body)
          const sentMessage = await wbot.sendMessage(
            getRecipientJid(ticket, contact), {
            text: body,
          }
          );
          await verifyMessage(sentMessage, ticket, contact);
          await UpdateTicketService({
            ticketData: { queueId: null, chatbot },
            ticketId: ticket.id,
            companyId: ticket.companyId,
          });
          return;
        }
      }

      //inicia integração dialogflow/n8n
      if (
        !msg.key.fromMe &&
        !ticket.isGroup &&
        choosenQueue.integrationId
      ) {
        const integrations = await ShowQueueIntegrationService(choosenQueue.integrationId, companyId);

        await handleMessageIntegration(msg, wbot, integrations, ticket)

        await ticket.update({
          useIntegration: true,
          integrationId: integrations.id
        })
        // return;
      }

      //inicia integração openai
      if (
        !msg.key.fromMe &&
        !ticket.isGroup &&
        !isNil(choosenQueue?.promptId)
      ) {
        await ticket.update({
          useIntegration: true,
          promptId: choosenQueue.promptId,
          chatbot: false
        });

        await handleOpenAi(msg, wbot, ticket, contact, mediaSent);

        return;
      }

      const body = formatBody(`\u200e${choosenQueue.greetingMessage}`, ticket.contact
      );
      if (choosenQueue.greetingMessage) {
        console.log('body33333333', body)
        const sentMessage = await wbot.sendMessage(
          getRecipientJid(ticket, contact), {
          text: body,
        }
        );
        await verifyMessage(sentMessage, ticket, contact);
      }
	        if (choosenQueue.mediaPath !== null && choosenQueue.mediaPath !== "") {
        const filePath = path.resolve("public", choosenQueue.mediaPath);

        const optionsMsg = await getMessageOptions(choosenQueue.mediaName, filePath);

        let sentMessage = await wbot.sendMessage(getRecipientJid(ticket, contact), { ...optionsMsg });

        await verifyMediaMessage(sentMessage, ticket, contact);
      }
    }

  } else {

    if (maxUseBotQueues && maxUseBotQueues !== 0 && ticket.amountUsedBotQueues >= maxUseBotQueues) {
      // await UpdateTicketService({
      //   ticketData: { queueId: queues[0].id },
      //   ticketId: ticket.id
      // });

      return;
    }

    //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
    const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
    let dataLimite = new Date();
    let Agora = new Date();


    if (ticketTraking.chatbotAt !== null) {
      dataLimite.setMinutes(ticketTraking.chatbotAt.getMinutes() + (Number(timeUseBotQueues)));

      if (ticketTraking.chatbotAt !== null && Agora < dataLimite && timeUseBotQueues !== "0" && ticket.amountUsedBotQueues !== 0) {
        return
      }
    }
    await ticketTraking.update({
      chatbotAt: null
    })

    const chatBotType = buttonActive?.value || "text";
    if (chatBotType === "text") {
      return botText();
    }

  }

};


export const verifyRating = (ticketTraking: TicketTraking) => {
  if (
    ticketTraking &&
    ticketTraking.finishedAt === null &&
    ticketTraking.userId !== null &&
    ticketTraking.ratingAt !== null
  ) {
    return true;
  }
  return false;
};

export const handleRating = async (
  rate: number,
  ticket: Ticket,
  ticketTraking: TicketTraking
) => {
  let complationMessage: string | undefined;

  if (ticket.whatsappId) {
    try {
      const whatsapp = await ShowWhatsAppService(
        ticket.whatsappId,
        ticket.companyId
      );
      complationMessage = whatsapp?.complationMessage;
    } catch (err) {
      Sentry.captureException(err);
      logger.warn(`[wbotMessageListener] Erro ao buscar WhatsApp na avaliação: ${err}`);
    }
  }

  const isValidRate = Number.isFinite(rate);

  if (isValidRate) {
    const finalRate = Math.round(Math.min(5, Math.max(1, rate)));

    await UserRating.create({
      ticketId: ticketTraking.ticketId,
      companyId: ticketTraking.companyId,
      userId: ticketTraking.userId,
      rate: finalRate,
    });
  } else {
    logger.info(
      `[wbotMessageListener] Resposta não numérica na avaliação do ticket #${ticket.id}; encerrando sem registrar nota.`
    );
  }

  if (complationMessage) {
    const body = formatBody(`\u200e${complationMessage}`, ticket.contact);
    try {
      await SendWhatsAppMessage({ body, ticket });
    } catch (err) {
      Sentry.captureException(err);
      logger.warn(`[wbotMessageListener] Erro ao enviar complationMessage na avaliação: ${err}`);
    }
  }

  await ticketTraking.update({
    finishedAt: moment().toDate(),
    rated: isValidRate,
  });

  const oldQueueId = ticket.queueId;

  clearContactBotState(ticket.contact?.number);

  await ticket.update({
    chatbot: false,
    queueOptionId: null,
    promptId: null,
    integrationId: null,
    useIntegration: false,
    typebotStatus: false,
    typebotSessionId: null,
    amountUsedBotQueues: 0,
    status: "closed",
    closedAt: new Date(),
    currentWaitEpisodeId: null,
  });

  try {
    await resolveQueueWaitAlert(ticket.id, ticketTraking.userId || undefined);
  } catch (err) {
    logger.warn(`[wbotMessageListener] Falha ao resolver alerta de espera na avaliação: ${err}`);
  }

  try {
    const io = getIO();
    let openEmitter = io.to(`company-${ticket.companyId}-open`)
      .to(`company-${ticket.companyId}-notification`);
    if (oldQueueId) {
      openEmitter = openEmitter
        .to(`queue-${oldQueueId}-open`)
        .to(`queue-${oldQueueId}-notification`);
    }
    openEmitter.emit(`company-${ticket.companyId}-ticket`, {
      action: "delete",
      ticket,
      ticketId: ticket.id,
    });

    let closedEmitter = io.to(`company-${ticket.companyId}-${ticket.status}`)
      .to(`company-${ticket.companyId}-notification`)
      .to(ticket.id.toString());
    if (ticket.queueId) {
      closedEmitter = closedEmitter
        .to(`queue-${ticket.queueId}-${ticket.status}`);
    }
    if (oldQueueId) {
      closedEmitter = closedEmitter
        .to(`queue-${oldQueueId}-notification`);
    }
    closedEmitter.emit(`company-${ticket.companyId}-ticket`, {
      action: "update",
      ticket,
      ticketId: ticket.id,
    });
  } catch (err) {
    logger.warn(`[wbotMessageListener] Falha ao emitir evento socket na avaliação: ${err}`);
  }
};

const handleChartbot = async (ticket: Ticket, msg: WAMessage, wbot: Session, dontReadTheFirstQuestion: boolean = false) => {



  const queue = await Queue.findByPk(ticket.queueId, {
    include: [
      {
        model: QueueOption,
        as: "options",
        where: { parentId: null },
        order: [
          ["option", "ASC"],
          ["createdAt", "ASC"],
        ],
      },
    ],
  });




  const messageBody = getBodyMessage(msg);


  if (messageBody == "#") {
    // voltar para o menu inicial
    await ticket.update({ queueOptionId: null, chatbot: false, queueId: null });
    await verifyQueue(wbot, msg, ticket, ticket.contact);
    return;
  }

  // voltar para o menu anterior
  if (!isNil(queue) && !isNil(ticket.queueOptionId) && messageBody == "0") {
    const option = await QueueOption.findByPk(ticket.queueOptionId);
    await ticket.update({ queueOptionId: option?.parentId });

    // escolheu uma opção
  } else if (!isNil(queue) && !isNil(ticket.queueOptionId)) {


    const count = await QueueOption.count({
      where: { parentId: ticket.queueOptionId },
    });
    let option: any = {};
    if (count == 1) {
      option = await QueueOption.findOne({
        where: { parentId: ticket.queueOptionId },
      });
    } else {
      option = await QueueOption.findOne({
        where: {
          option: messageBody || "",
          parentId: ticket.queueOptionId,
        },
      });
    }
    if (option) {
      await ticket.update({ queueOptionId: option?.id });
    }

    // não linha a primeira pergunta
  } else if (!isNil(queue) && isNil(ticket.queueOptionId) && !dontReadTheFirstQuestion) {
    const option = queue?.options.find((o) => o.option == messageBody);
    if (option) {
      await ticket.update({ queueOptionId: option?.id });
    }
  }

  await ticket.reload();

  if (!isNil(queue) && isNil(ticket.queueOptionId)) {


    const queueOptions = await QueueOption.findAll({
      where: { queueId: ticket.queueId, parentId: null },
      order: [
        ["option", "ASC"],
        ["createdAt", "ASC"],
      ],
    });

    const companyId = ticket.companyId;

    const buttonActive = await Setting.findOne({
      where: {
        key: "chatBotType",
        companyId
      }
    });

    // const botList = async () => {
    // const sectionsRows = [];

    // queues.forEach((queue, index) => {
    //   sectionsRows.push({
    //     title: queue.name,
    //     rowId: `${index + 1}`
    //   });
    // });

    // const sections = [
    //   {
    //     rows: sectionsRows
    //   }
    // ];


    //   const listMessage = {
    //     text: formatBody(`\u200e${queue.greetingMessage}`, ticket.contact),
    //     buttonText: "Escolha uma opção",
    //     sections
    //   };

    //   const sendMsg = await wbot.sendMessage(
    //     `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
    //     listMessage
    //   );

    //   await verifyMessage(sendMsg, ticket, ticket.contact);
    // }

    const botButton = async () => {
      const buttons = [];
      queueOptions.forEach((option, i) => {
        buttons.push({
          buttonId: `${option.option}`,
          buttonText: { displayText: option.title },
          type: 4
        });
      });
      buttons.push({
        buttonId: `#`,
        buttonText: { displayText: "Menu inicial *[ 0 ]* Menu anterior" },
        type: 4
      });

      const buttonMessage = {
        text: formatBody(`\u200e${queue.greetingMessage}`, ticket.contact),
        buttons,
        headerType: 4
      };

      const sendMsg = await wbot.sendMessage(
        getRecipientJid(ticket, ticket.contact),
        buttonMessage
      );

      await verifyMessage(sendMsg, ticket, ticket.contact);
    }

    const botText = async () => {
      let options = "";

      queueOptions.forEach((option, i) => {
        options += `*[ ${option.option} ]* - ${option.title}\n`;
      });
      //options += `\n*[ 0 ]* - Menu anterior`;
      options += `\n*[ # ]* - Menu inicial`;

      const textMessage = {
        text: formatBody(`\u200e${queue.greetingMessage}\n\n${options}`, ticket.contact),
      };

      console.log('textMessage5555555555555', textMessage)
      const sendMsg = await wbot.sendMessage(
        getRecipientJid(ticket, ticket.contact),
        textMessage
      );

      await verifyMessage(sendMsg, ticket, ticket.contact);
    };

    // if (buttonActive.value === "list") {
    //   return botList();
    // };

    const chatBotType = buttonActive?.value || "text";

    if (chatBotType === "button" && QueueOption.length <= 4) {
      return botButton();
    }

    if (chatBotType === "text") {
      return botText();
    }

    if (chatBotType === "button" && QueueOption.length > 4) {
      return botText();
    }
  } else if (!isNil(queue) && !isNil(ticket.queueOptionId)) {
    const currentOption = await QueueOption.findByPk(ticket.queueOptionId);
    const queueOptions = await QueueOption.findAll({
      where: { parentId: ticket.queueOptionId },
      order: [
        ["option", "ASC"],
        ["createdAt", "ASC"],
      ],
    });
	
	if (queueOptions.length === 0) {
	const textMessage = {
	  text: formatBody(`\u200e${currentOption.message}`, ticket.contact),
	};

	const sendMsg = await wbot.sendMessage(
	  getRecipientJid(ticket, ticket.contact),
	  textMessage
	);
	
	await verifyMessage(sendMsg, ticket, ticket.contact);
		        if (currentOption.mediaPath !== null && currentOption.mediaPath !== "")  {

          const filePath = path.resolve("public", currentOption.mediaPath);


          const optionsMsg = await getMessageOptions(currentOption.mediaName, filePath);

          let sentMessage = await wbot.sendMessage(getRecipientJid(ticket, ticket.contact), { ...optionsMsg });

          await verifyMediaMessage(sentMessage, ticket, ticket.contact);
        }

	await verifyMessage(sendMsg, ticket, ticket.contact);
	
	await ticket.update({
	  queueOptionId: null,
	  chatbot: false,
	});
	//console.log("Fim do chatbot. Última opção alcançada.");
	return;
  }

    if (queueOptions.length > -1) {

      const companyId = ticket.companyId;
      const buttonActive = await Setting.findOne({
        where: {
          key: "chatBotType",
          companyId
        }
      });

      const botList = async () => {
        const sectionsRows = [];

        queueOptions.forEach((option, i) => {
          sectionsRows.push({
            title: option.title,
            rowId: `${option.option}`
          });
        });
        sectionsRows.push({
          title: "Menu inicial *[ 0 ]* Menu anterior",
          rowId: `#`
        });
        const sections = [
          {
            rows: sectionsRows
          }
        ];

        const listMessage = {
          text: formatBody(`\u200e${currentOption.message}`, ticket.contact),
          buttonText: "Escolha uma opção",
          sections
        };

        const sendMsg = await wbot.sendMessage(
          getRecipientJid(ticket, ticket.contact),
          listMessage
        );

        await verifyMessage(sendMsg, ticket, ticket.contact);
      }

      const botButton = async () => {
        const buttons = [];
        queueOptions.forEach((option, i) => {
          buttons.push({
            buttonId: `${option.option}`,
            buttonText: { displayText: option.title },
            type: 4
          });
        });
        buttons.push({
          buttonId: `#`,
          buttonText: { displayText: "Menu inicial *[ 0 ]* Menu anterior" },
          type: 4
        });

        const buttonMessage = {
          text: formatBody(`\u200e${currentOption.message}`, ticket.contact),
          buttons,
          headerType: 4
        };

        const sendMsg = await wbot.sendMessage(
          getRecipientJid(ticket, ticket.contact),
          buttonMessage
        );

        await verifyMessage(sendMsg, ticket, ticket.contact);
      }

      const botText = async () => {

        let options = "";

        queueOptions.forEach((option, i) => {
          options += `*[ ${option.option} ]* - ${option.title}\n`;
        });
        options += `\n*[ 0 ]* - Menu anterior`;
        options += `\n*[ # ]* - Menu inicial`;
        const textMessage = {
          text: formatBody(`\u200e${currentOption.message}\n\n${options}`, ticket.contact),
        };

        console.log('textMessage6666666666', textMessage)
        const sendMsg = await wbot.sendMessage(
          getRecipientJid(ticket, ticket.contact),
          textMessage
        );

        await verifyMessage(sendMsg, ticket, ticket.contact);
		        if (currentOption.mediaPath !== null && currentOption.mediaPath !== "")  {

          const filePath = path.resolve("public", currentOption.mediaPath);


          const optionsMsg = await getMessageOptions(currentOption.mediaName, filePath);

          let sentMessage = await wbot.sendMessage(getRecipientJid(ticket, ticket.contact), { ...optionsMsg });

          await verifyMediaMessage(sentMessage, ticket, ticket.contact);
        }
      };

      const chatBotType = buttonActive?.value || "text";

      if (chatBotType === "list") {
        return botList();
      };

      if (chatBotType === "button" && QueueOption.length <= 4) {
        return botButton();
      }

      if (chatBotType === "text") {
        return botText();
      }

      if (chatBotType === "button" && QueueOption.length > 4) {
        return botText();
      }
    }
  }
}

export const handleMessageIntegration = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  queueIntegration: QueueIntegrations,
  ticket: Ticket
): Promise<void> => {
  const msgType = getTypeMessage(msg);

  if (queueIntegration.type === "n8n" || queueIntegration.type === "webhook") {
    if (queueIntegration?.urlN8N) {
      try {
        await fetch(queueIntegration.urlN8N, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(msg)
        });
      } catch (error: any) {
        logger.error(`[wbotMessageListener] Erro ao integrar com N8N: ${error?.message || error}`);
      }
    }
  } else if (queueIntegration.type === "typebot") {
    console.log("entrou no typebot")
    // await typebots(ticket, msg, wbot, queueIntegration);
    await typebotListener({ ticket, msg, wbot, typebot: queueIntegration });

  }
}

const handleMessage = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  companyId: number
): Promise<void> => {

  let mediaSent: Message | undefined;

  if (!isValidMsg(msg)) return;
  try {
    let msgContact: IMe;
    let groupContact: Contact | undefined;

    const isGroup = msg.key.remoteJid?.endsWith("@g.us");

    const msgIsGroupBlock = await Setting.findOne({
      where: {
        companyId,
        key: "CheckMsgIsGroup",
      },
    });

    const bodyMessage = getBodyMessage(msg);
    const msgType = getTypeMessage(msg);
    const content = extractMessageContent(msg.message);

    const hasMedia =
      content?.audioMessage ||
      content?.imageMessage ||
      content?.videoMessage ||
      content?.documentMessage ||
      content?.stickerMessage;
    if (msg.key.fromMe) {
      if (/\u200e/.test(bodyMessage)) return;

      if (
        !hasMedia &&
        msgType !== "conversation" &&
        msgType !== "extendedTextMessage" &&
        msgType !== "vcard" &&
        msgType !== "reactionMessage" 
      )
        return;
      msgContact = await getContactMessage(msg, wbot);
    } else {
      msgContact = await getContactMessage(msg, wbot);
    }

    if (msgIsGroupBlock?.value === "enabled" && isGroup) return;

    if (isGroup) {
      const grupoMeta = await getCachedGroupMetadata(wbot, msg.key.remoteJid);
      const msgGroupContact = {
        id: grupoMeta.id,
        name: grupoMeta.subject
      };
      groupContact = await verifyContact(msgGroupContact, wbot, companyId);
    }

    const whatsapp = await ShowWhatsAppService(wbot.id!, companyId);
    const contact = await verifyContact(msgContact, wbot, companyId);

    let unreadMessages = 0;

    try {
      if (msg.key.fromMe) {
        await cacheLayer.set(`contacts:${contact.id}:unreads`, "0");
      } else {
        const unreads = await cacheLayer.get(`contacts:${contact.id}:unreads`);
        unreadMessages = +(unreads || 0) + 1;
        await cacheLayer.set(
          `contacts:${contact.id}:unreads`,
          `${unreadMessages}`
        );
      }
    } catch (cacheErr) {
      logger.warn(`[wbotMessageListener] Falha ao atualizar cache de não lidas: ${cacheErr}`);
      unreadMessages = msg.key.fromMe ? 0 : 1;
    }

    const lastMessage = await Message.findOne({
      where: {
        contactId: contact.id,
        companyId,
      },
      order: [["createdAt", "DESC"]],
    });

    if (unreadMessages === 0 && whatsapp.complationMessage && formatBody(whatsapp.complationMessage, contact).trim().toLowerCase() === lastMessage?.body.trim().toLowerCase()) {
      return;
    }

    const ticket = await FindOrCreateTicketService(contact, wbot.id!, unreadMessages, companyId, groupContact);

    // Reactions remain in the conversation history but do not start triage or integrations.
    if (msgType === "reactionMessage") {
      await verifyMessage(msg, ticket, contact);
      return;
    }


    await provider(ticket, msg, companyId, contact, wbot as WASocket);

    // voltar para o menu inicial


    if (bodyMessage == "#") {
      await ticket.update({
        queueOptionId: null,
        chatbot: false,
        queueId: null,
      });
      await verifyQueue(wbot, msg, ticket, ticket.contact);
      return;
    }


    const ticketTraking = await FindOrCreateATicketTrakingService({
      ticketId: ticket.id,
      companyId,
      whatsappId: whatsapp?.id
    });

    try {
      if (!msg.key.fromMe) {
        /**
         * Tratamento para avaliação do atendente
         */

        //  // dev Ricardo: insistir a responder avaliação
        //  const rate_ = Number(bodyMessage);

        //  if ((ticket?.lastMessage.includes('_Insatisfeito_') || ticket?.lastMessage.includes('Por favor avalie nosso atendimento.')) &&  (!isFinite(rate_))) {
        //      const debouncedSentMessage = debounce(
        //        async () => {
        //          await wbot.sendMessage(
        //            `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
        //            }`,
        //            {
        //              text: 'Por favor avalie nosso atendimento.'
        //            }
        //          );
        //        },
        //        1000,
        //        ticket.id
        //      );
        //      debouncedSentMessage();
        //      return;
        //  }
        //  // dev Ricardo

        if (ticketTraking !== null && verifyRating(ticketTraking)) {
          const rate = parseFloat(bodyMessage);
          await handleRating(rate, ticket, ticketTraking);
          return;
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    // Atualiza o ticket se a ultima mensagem foi enviada por mim, para que possa ser finalizado. 
    try {
      const ticketUpdateData: { fromMe: boolean; lastClientMessageAt?: Date } = {
        fromMe: msg.key.fromMe,
      };
      if (!msg.key.fromMe) {
        ticketUpdateData.lastClientMessageAt = new Date();
      }
      await ticket.update(ticketUpdateData);
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    if (hasMedia) {
      mediaSent = await verifyMediaMessage(msg, ticket, contact);
    } else {
      await verifyMessage(msg, ticket, contact);
    }

    const currentSchedule = await VerifyCurrentSchedule(companyId);
    const scheduleType = await Setting.findOne({
      where: {
        companyId,
        key: "scheduleType"
      }
    });


    try {
      // Só dispara mensagem fora do expediente se o ticket NÃO estiver em atendimento humano ativo
      if (!msg.key.fromMe && scheduleType && ticket.status !== "open" && !ticket.userId) {
        /**
         * Tratamento para envio de mensagem quando a empresa está fora do expediente
         */
        if (
          scheduleType.value === "company" &&
          !isNil(currentSchedule) &&
          (!currentSchedule || currentSchedule.inActivity === false) &&
          whatsapp.outOfHoursMessage
        ) {
          const body = `\u200e ${whatsapp.outOfHoursMessage}`;

          const alreadySent = await Message.findOne({
            where: {
              ticketId: ticket.id,
              fromMe: true,
              body: { [Op.like]: `%${whatsapp.outOfHoursMessage}%` }
            }
          });

          if (!alreadySent) {
            const sendMsg = await wbot.sendMessage(
              getRecipientJid(ticket, ticket.contact),
              { text: body }
            );
            await verifyMessage(sendMsg, ticket, ticket.contact);
          }
          return;
        }

        if (scheduleType.value === "queue" && ticket.queueId !== null) {
          /**
           * Tratamento para envio de mensagem quando a fila está fora do expediente
           */
          const queue = await Queue.findByPk(ticket.queueId);
          if (queue && queue.outOfHoursMessage && queue.outOfHoursMessage !== "") {
            const { schedules }: any = queue;
            const now = moment();
            const weekday = now.format("dddd").toLowerCase();
            let schedule = null;

            if (Array.isArray(schedules) && schedules.length > 0) {
              schedule = schedules.find(
                s =>
                  s.weekdayEn === weekday &&
                  s.startTime !== "" &&
                  s.startTime !== null &&
                  s.endTime !== "" &&
                  s.endTime !== null
              );
            }

            if (!isNil(schedule)) {
              const startTime = moment(schedule.startTime, "HH:mm");
              const endTime = moment(schedule.endTime, "HH:mm");

              if (now.isBefore(startTime) || now.isAfter(endTime)) {
                const body = `${queue.outOfHoursMessage}`;

                const alreadySent = await Message.findOne({
                  where: {
                    ticketId: ticket.id,
                    fromMe: true,
                    body: { [Op.like]: `%${queue.outOfHoursMessage}%` }
                  }
                });

                if (!alreadySent) {
                  const sendMsg = await wbot.sendMessage(
                    getRecipientJid(ticket, ticket.contact),
                    { text: body }
                  );
                  await verifyMessage(sendMsg, ticket, ticket.contact);
                }
                return;
              }
            }
          }
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    try {
      if (!msg.key.fromMe) {
        if (ticketTraking !== null && verifyRating(ticketTraking)) {
          const rate = parseFloat(bodyMessage);
          await handleRating(rate, ticket, ticketTraking);
          return;
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    //openai na conexao
    if (
      !ticket.queue &&
      !isGroup &&
      !msg.key.fromMe &&
      !ticket.userId &&
      !isNil(whatsapp.promptId)
    ) {
      await handleOpenAi(msg, wbot, ticket, contact, mediaSent);
      return;
    }

    //integraçao na conexao
    if (
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !ticket.queue &&
      !ticket.user &&
      ticket.chatbot &&
      !isNil(whatsapp.integrationId) &&
      !ticket.useIntegration
    ) {

      const integrations = await ShowQueueIntegrationService(whatsapp.integrationId, companyId);

      await handleMessageIntegration(msg, wbot, integrations, ticket)

      return
    }

    //openai na fila
    if (
      !isGroup &&
      !msg.key.fromMe &&
      !ticket.userId &&
      !isNil(ticket.promptId) &&
      ticket.useIntegration &&
      ticket.queueId

    ) {
      await handleOpenAi(msg, wbot, ticket, contact, mediaSent);
      return;
    }

    if (
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !ticket.userId &&
      ticket.integrationId &&
      ticket.useIntegration &&
      ticket.queue
    ) {

      console.log("entrou no type 1974")
      const integrations = await ShowQueueIntegrationService(ticket.integrationId, companyId);

      await handleMessageIntegration(msg, wbot, integrations, ticket)

    }

    if (
      !ticket.queue &&
      !ticket.isGroup &&
      !msg.key.fromMe &&
      !ticket.userId &&
      whatsapp.queues.length >= 1 &&
      !ticket.useIntegration
    ) {

      await verifyQueue(wbot, msg, ticket, contact);

      if (ticketTraking.chatbotAt === null) {
        await ticketTraking.update({
          chatbotAt: moment().toDate(),
        })
      }
    }

    const dontReadTheFirstQuestion = ticket.queue === null;

    await ticket.reload();

    if (!whatsapp?.queues?.length && !ticket.userId && !isGroup && !msg.key.fromMe && isNil(whatsapp.promptId)) {

      const lastMessage = await Message.findOne({
        where: {
          ticketId: ticket.id,
          fromMe: true
        },
        order: [["createdAt", "DESC"]]
      });

      if (lastMessage && lastMessage.body.includes(whatsapp.greetingMessage)) {
        return;
      }

      if (whatsapp.greetingMessage) {
        console.log('whatsapp.greetingMessage', whatsapp.greetingMessage);
        const sentMessage = await wbot.sendMessage(
          getRecipientJid(ticket, ticket.contact),
          {
            text: whatsapp.greetingMessage
          }
        );
        await verifyMessage(sentMessage, ticket, ticket.contact);
        return;
      }

    }


    if (whatsapp.queues.length == 1 && ticket.queue) {
      if (ticket.chatbot && !msg.key.fromMe) {
        await handleChartbot(ticket, msg, wbot);
      }
    }
    if (whatsapp.queues.length > 1 && ticket.queue) {
      if (ticket.chatbot && !msg.key.fromMe) {
        await handleChartbot(ticket, msg, wbot, dontReadTheFirstQuestion);
      }
    }

  } catch (err) {
    console.log(err)
    Sentry.captureException(err);
    logger.error(`Error handling whatsapp message: Err: ${err}`);
  }
};

const handleMsgAck = async (
  msg: WAMessage,
  chat: number | null | undefined
) => {
  await new Promise((r) => setTimeout(r, 500));
  const io = getIO();

  try {
    const messageToUpdate = await Message.findByPk(msg.key.id, {
      include: [
        "contact",
        {
          model: Message,
          as: "quotedMsg",
          include: ["contact"],
        },
      ],
    });

    if (!messageToUpdate) return;
    let newStatus = messageToUpdate.status;
    if (chat === 1) newStatus = "sended";
    else if (chat === 2) newStatus = "delivered";
    else if (chat !== null && chat !== undefined && chat >= 3) newStatus = "read";
    else if (chat !== null && chat !== undefined && chat < 0) newStatus = "failed";

    await messageToUpdate.update({ ack: chat, status: newStatus });
    io.to(messageToUpdate.ticketId.toString()).emit(
      `company-${messageToUpdate.companyId}-appMessage`,
      {
        action: "update",
        message: messageToUpdate,
      }
    );
  } catch (err) {
    Sentry.captureException(err);
    logger.error(`Error handling message ack. Err: ${err}`);
  }
};

const verifyRecentCampaign = async (
  message: proto.IWebMessageInfo,
  companyId: number
) => {
  if (!message.key.fromMe) {
    const number = message.key.remoteJid.replace(/\D/g, "");
    const campaigns = await Campaign.findAll({
      where: { companyId, status: "EM_ANDAMENTO", confirmation: true },
    });
    if (campaigns) {
      const ids = campaigns.map((c) => c.id);
      const campaignShipping = await CampaignShipping.findOne({
        where: { campaignId: { [Op.in]: ids }, number, confirmation: null },
      });

      if (campaignShipping) {
        await campaignShipping.update({
          confirmedAt: moment(),
          confirmation: true,
        });
        await campaignQueue.add(
          "DispatchCampaign",
          {
            campaignShippingId: campaignShipping.id,
            campaignId: campaignShipping.campaignId,
          },
          {
            delay: parseToMilliseconds(randomValue(0, 10)),
          }
        );
      }
    }
  }
};

const verifyCampaignMessageAndCloseTicket = async (
  message: proto.IWebMessageInfo,
  companyId: number
) => {
  try {
    const body = getBodyMessage(message);
    const isCampaign = body ? /\u200c/.test(body) : false;
    if (message.key?.fromMe && isCampaign && message.key.id) {
      const messageRecord = await Message.findOne({
        where: { id: message.key.id, companyId },
      });
      if (!messageRecord || !messageRecord.ticketId) return;

      const ticket = await Ticket.findByPk(messageRecord.ticketId);
      if (!ticket) return;

      const oldQueueId = ticket.queueId;
      await ticket.update({ status: "closed", closedAt: new Date() });

      const io = getIO();
      io.to(`company-${ticket.companyId}-open`)
        .to(`queue-${oldQueueId}-open`)
        .to(`company-${ticket.companyId}-notification`)
        .to(`queue-${oldQueueId}-notification`)
        .emit(`company-${ticket.companyId}-ticket`, {
          action: "delete",
          ticket,
          ticketId: ticket.id,
        });

      io.to(`company-${ticket.companyId}-${ticket.status}`)
        .to(`queue-${ticket.queueId}-${ticket.status}`)
        .to(`company-${ticket.companyId}-notification`)
        .to(`queue-${oldQueueId}-notification`)
        .to(ticket.id.toString())
        .emit(`company-${ticket.companyId}-ticket`, {
          action: "update",
          ticket,
          ticketId: ticket.id,
        });
    }
  } catch (err) {
    Sentry.captureException(err);
    logger.error(`[wbotMessageListener] Erro em verifyCampaignMessageAndCloseTicket: ${err}`);
  }
};

const filterMessages = (msg: WAMessage): boolean => {
  if (msg.message?.protocolMessage) return false;

  if (
    [
      WAMessageStubType.REVOKE,
      WAMessageStubType.E2E_DEVICE_CHANGED,
      WAMessageStubType.E2E_IDENTITY_CHANGED,
      WAMessageStubType.CIPHERTEXT
    ].includes(msg.messageStubType as any)
  )
    return false;

  return true;
};

const wbotMessageListener = async (wbot: Session, companyId: number): Promise<void> => {
  try {
    wbot.ev.on("messages.upsert", async (messageUpsert: ImessageUpsert) => {
      try {
        const rawMessages = messageUpsert?.messages || [];
        for (const rawMsg of rawMessages) {
          if (rawMsg?.messageStubType === WAMessageStubType.CIPHERTEXT) {
            logger.warn(`[Socket #${wbot.id}] Mensagem CIPHERTEXT descartada (falha de descriptografia Signal) id=${rawMsg.key?.id} remoteJid=${rawMsg.key?.remoteJid}`);
          }
        }
        const messages = rawMessages
          .filter(filterMessages)
          .map(msg => msg);

        if (!messages.length) return;

        for (const message of messages) {
          try {
            const msgId = message.key?.id;
            if (!msgId) continue;

            // Desduplicação rápida em memória para evitar concorrência e processamento duplicado
            const dedupeKey = `msg:${companyId}:${msgId}`;
            if (messageProcessedCache.has(dedupeKey)) {
              continue;
            }
            messageProcessedCache.set(dedupeKey, true);

            const messageExists = await Message.count({
              where: { id: msgId, companyId }
            });

            if (!messageExists) {
              await handleMessage(message, wbot, companyId);
              await verifyRecentCampaign(message, companyId);
              await verifyCampaignMessageAndCloseTicket(message, companyId);
            }
          } catch (msgErr) {
            Sentry.captureException(msgErr);
            logger.error(`[wbotMessageListener] Erro ao processar mensagem em messages.upsert: ${msgErr}`);
          }
        }
      } catch (err) {
        Sentry.captureException(err);
        logger.error(`[wbotMessageListener] Erro em messages.upsert: ${err}`);
      }
    });

    wbot.ev.on("messages.update", async (messageUpdate: WAMessageUpdate[]) => {
      try {
        if (!Array.isArray(messageUpdate) || messageUpdate.length === 0) return;

        for (const message of messageUpdate) {
          try {
            if (
              message?.update?.messageStubType === 1 &&
              message?.key?.remoteJid &&
              message.key.remoteJid !== "status@broadcast" &&
              message.key.id
            ) {
              await MarkDeleteWhatsAppMessage(
                message.key.remoteJid,
                null,
                message.key.id,
                companyId
              );
            }

            await handleMsgAck(message, message?.update?.status);
          } catch (msgErr) {
            Sentry.captureException(msgErr);
            logger.error(`[wbotMessageListener] Erro ao processar atualização de mensagem: ${msgErr}`);
          }
        }
      } catch (err) {
        Sentry.captureException(err);
        logger.error(`[wbotMessageListener] Erro em messages.update: ${err}`);
      }
    });

    // wbot.ev.on("messages.set", async (messageSet: IMessage) => {
    //   messageSet.messages.filter(filterMessages).map(msg => msg);
    // });
  } catch (error) {
    Sentry.captureException(error);
    logger.error(`Error handling wbot message listener. Err: ${error}`);
  }
};

export { handleMessage, wbotMessageListener };
