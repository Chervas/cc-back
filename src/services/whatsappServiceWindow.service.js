'use strict';

const { Op } = require('sequelize');
const db = require('../../models');
const { isWhatsappRoutingConfigAvailable, normalizeWhatsappChannelRole } = require('../lib/whatsapp-channel-role');

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MESSAGE_LIMIT = 200;

function cleanId(value) {
  return String(value || '').trim();
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function extractWhatsappPhoneNumberId(metadataValue) {
  const metadata = parseMetadata(metadataValue);
  return cleanId(
    metadata.phoneNumberId
    || metadata.phoneId
    || metadata.phone_number_id
    || metadata.phone_id
    || metadata.whatsapp?.phoneNumberId
    || metadata.whatsapp?.phone_number_id
  );
}

// Older inbound replies and Cleo messages may have a provider phone ID but no
// line label. A direct reply on the same physical number can use its parent's
// recorded label. Do not infer a line from the contact or the current default.
function withRecordedReplyRoles(messages) {
  const byWamid = new Map();
  const byMessage = new Map();
  return messages.map(message => {
    const meta = parseMetadata(message.metadata);
    const phone = extractWhatsappPhoneNumberId(meta);
    if (!phone) return message;
    const parent = byWamid.get(meta.context?.id) || byMessage.get(Number(meta.leadAssistantReply?.messageId));
    const recorded = normalizeWhatsappChannelRole(meta.whatsapp_channel_role || meta.sender_channel_role || meta.whatsapp_route?.role);
    const role = recorded || (parent?.phone === phone && parent.thread === message.conversation_id && parent.role);
    if (!role) return message;
    const evidence = { phone, role, thread:message.conversation_id };
    byMessage.set(Number(message.id),evidence);
    if (meta.wamid) byWamid.set(meta.wamid,evidence);
    return recorded ? message : {...message,metadata:{...meta,whatsapp_channel_role:role}};
  });
}

function timestampMs(value) {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function messageTimestampMs(message) {
  return timestampMs(
    message?.sent_at
    || message?.sentAt
    || message?.createdAt
    || message?.created_at
  );
}

function isInsideWindow(value, { nowMs, windowMs }) {
  const parsed = timestampMs(value);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = nowMs - parsed;
  return ageMs >= 0 && ageMs <= windowMs;
}

function recentWhatsappInbound(messages, { nowMs, windowMs }) {
  return (Array.isArray(messages) ? messages : [])
    .map(message => ({
      timestamp: messageTimestampMs(message),
      phoneNumberId: extractWhatsappPhoneNumberId(message?.metadata),
    }))
    .filter((entry) => (
      Number.isFinite(entry.timestamp)
      && nowMs - entry.timestamp >= 0
      && nowMs - entry.timestamp <= windowMs
    ))
    .sort((left, right) => right.timestamp - left.timestamp);
}

function evaluateWhatsappServiceWindow({
  messages = [],
  activePhoneNumberId,
  conversationLastInboundAt = null,
  now = new Date(),
  windowMs = DEFAULT_WINDOW_MS,
} = {}) {
  const nowMs = timestampMs(now) || Date.now();
  const senderPhoneNumberId = cleanId(activePhoneNumberId);
  if (!senderPhoneNumberId) {
    return {
      open: false,
      lastInboundAt: null,
      phoneNumberId: null,
      matchedBy: 'sender_not_configured',
      legacyFallbackUsed: false,
    };
  }

  const taggedInbound = recentWhatsappInbound(messages, { nowMs, windowMs })
    .filter(entry => entry.phoneNumberId);
  const senderInbound = taggedInbound.find(
    (entry) => entry.phoneNumberId === senderPhoneNumberId
  );
  if (senderInbound) {
    return {
      open: true,
      lastInboundAt: new Date(senderInbound.timestamp).toISOString(),
      phoneNumberId: senderPhoneNumberId,
      matchedBy: 'message_phone_number_id',
      legacyFallbackUsed: false,
    };
  }

  if (taggedInbound.length) {
    return {
      open: false,
      lastInboundAt: null,
      phoneNumberId: senderPhoneNumberId,
      matchedBy: 'different_phone_number_id',
      legacyFallbackUsed: false,
    };
  }

  if (isInsideWindow(conversationLastInboundAt, { nowMs, windowMs })) {
    return {
      open: true,
      lastInboundAt: new Date(conversationLastInboundAt).toISOString(),
      phoneNumberId: senderPhoneNumberId,
      matchedBy: 'legacy_conversation_timestamp',
      legacyFallbackUsed: true,
    };
  }

  return {
    open: false,
    lastInboundAt: null,
    phoneNumberId: senderPhoneNumberId,
    matchedBy: 'no_recent_inbound',
    legacyFallbackUsed: false,
  };
}

async function loadWhatsappServiceWindowEvidence({
  conversation,
  now = new Date(),
  windowMs = DEFAULT_WINDOW_MS,
  transaction = null,
  messageModel = db.Message,
  messageLimit = DEFAULT_MESSAGE_LIMIT,
} = {}) {
  const conversationId = Number(conversation?.id);
  if (!Number.isFinite(conversationId) || conversationId <= 0) {
    return {
      conversationLastInboundAt: conversation?.last_inbound_at || null,
      now,
      windowMs,
    };
  }

  const nowMs = timestampMs(now) || Date.now();
  const identityWindow=await require('./whatsappContactIdentity.service').windowContext(conversation,{transaction});
  const windowStart = new Date(Math.max(nowMs-windowMs,identityWindow.notBefore ? +new Date(identityWindow.notBefore) : 0));
  const messages = await messageModel.findAll({
    where: {
      conversation_id: { [Op.in]: identityWindow.ids },
      direction: 'inbound',
      [Op.or]: [
        { sent_at: { [Op.gte]: windowStart } },
        { createdAt: { [Op.gte]: windowStart } },
      ],
    },
    attributes: ['id', 'metadata', 'sent_at', 'createdAt'],
    order: [
      ['sent_at', 'DESC'],
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: Math.max(1, Number(messageLimit) || DEFAULT_MESSAGE_LIMIT),
    raw: true,
    transaction,
  });

  return {
    messages,
    conversationLastInboundAt: identityWindow.allowLegacy ? conversation?.last_inbound_at || null : null,
    now,
    windowMs,
  };
}

async function resolveWhatsappServiceWindow({ activePhoneNumberId, ...options } = {}) {
  const evidence = await loadWhatsappServiceWindowEvidence(options);
  return evaluateWhatsappServiceWindow({ ...evidence, activePhoneNumberId });
}

// A template can continue a conversation after its free-text window has closed.
// Use the patient's last incoming line, or the last actual dispatch if they never replied.
async function resolveWhatsappTemplateSender({ conversation, clinicConfig, getClinicConfig, transaction = null }) {
  const { ids, notBefore } = await require('./whatsappContactIdentity.service').windowContext(conversation, { transaction });
  const phoneFields = ['phoneNumberId', 'phoneId', 'phone_number_id', 'phone_id', 'whatsapp.phoneNumberId', 'whatsapp.phone_number_id'];
  const phone = "COALESCE(" + phoneFields.map(field =>
    `NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.${field}')), 'null'), '')`).join(', ') + ")";
  const [last] = await db.sequelize.query(`
    SELECT ${phone} AS phone FROM Messages
    WHERE conversation_id IN (:ids) AND message_type <> 'event' AND status <> 'failed'
      AND ${phone} IS NOT NULL
      AND (direction = 'inbound' OR status IN ('sent', 'delivered', 'read')
        OR NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.wamid')), 'null'), '') IS NOT NULL)
      ${notBefore ? 'AND COALESCE(sent_at, createdAt) >= :notBefore' : ''}
    ORDER BY (direction = 'inbound') DESC, COALESCE(sent_at, createdAt) DESC, id DESC
    LIMIT 1`, {
    replacements: { ids, notBefore }, type: db.Sequelize.QueryTypes.SELECT, transaction,
  });
  if (!last) return conversation.lead_id ? getClinicConfig({ purpose: 'lead_first_contact' }) : clinicConfig;
  if (last.phone === clinicConfig?.phoneNumberId) return clinicConfig;
  const secondary = await getClinicConfig({ secondaryOnly: true });
  if (last.phone === secondary?.phoneNumberId) return secondary;
  const primary = await getClinicConfig({ primaryOnly: true });
  return last.phone === primary?.phoneNumberId ? primary : null;
}

async function resolveWhatsappReplySender({ clinicConfig, getSecondaryConfig, ...options }) {
  const evidence = await loadWhatsappServiceWindowEvidence(options);
  const window = { nowMs: timestampMs(evidence.now) || Date.now(), windowMs: evidence.windowMs };
  const receivedBy = getSecondaryConfig
    && recentWhatsappInbound(evidence.messages, window).find(entry => entry.phoneNumberId)?.phoneNumberId;

  // Switch only to the effective secondary of this clinic, based on verified
  // inbound metadata. A foreign or previously disconnected number is ineligible.
  if (receivedBy && receivedBy !== cleanId(clinicConfig?.phoneNumberId)) {
    const secondary = await getSecondaryConfig();
    if (cleanId(secondary?.phoneNumberId) === receivedBy) clinicConfig = secondary;
  }
  const serviceWindow = evaluateWhatsappServiceWindow({
    ...evidence,
    activePhoneNumberId: clinicConfig?.phoneNumberId,
  });
  if (!isWhatsappRoutingConfigAvailable(clinicConfig)) serviceWindow.open = false;
  return { clinicConfig, serviceWindow };
}

module.exports = {
  DEFAULT_WINDOW_MS,
  evaluateWhatsappServiceWindow,
  extractWhatsappPhoneNumberId,
  withRecordedReplyRoles,
  resolveWhatsappReplySender,
  resolveWhatsappTemplateSender,
  resolveWhatsappServiceWindow,
};
