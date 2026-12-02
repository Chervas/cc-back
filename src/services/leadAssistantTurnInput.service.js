'use strict';

const { explicitOptOut, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');

const windowMs = 24 * 60 * 60 * 1000;
const maxLength = 4000;

function compose(parts) {
  const messages = parts.filter(text => typeof text === 'string').map(text => text.trim()).filter(Boolean);
  const optOut = messages.find(explicitOptOut);
  if (optOut) return { text: optOut, parts: [optOut] };
  const accepted = [];
  let length = 0;
  for (const text of messages.reverse()) {
    if (length + text.length + 1 > maxLength && accepted.length) break;
    accepted.unshift(text);
    length += text.length + 1;
  }
  return { text: accepted.join('\n'), parts: accepted };
}

function belongsToChannel(row, entry) {
  const meta = row.metadata || {};
  if (meta.historical || meta.recovery_without_automation || meta.automatic_actions_allowed === false || meta.passive_recovery)
    return false;
  if (entry.channel === 'whatsapp') {
    const { extractWhatsappPhoneNumberId } = require('./whatsappServiceWindow.service');
    return typeof meta.wamid === 'string' && meta.wamid.startsWith('wamid.') &&
      extractWhatsappPhoneNumberId(meta) === entry.accountId &&
      (!entry.wabaId || (meta.waba_id || meta.wabaId) === entry.wabaId);
  }
  const social = meta.social;
  return social?.source === 'new' && social.echo === false && social.type === 'dm' &&
    social.channel === entry.channel && social.accountId === entry.accountId && social.senderId === entry.senderId;
}

// Keep the newest job as the only sender. Its input includes the preceding
// verified messages that arrived before the clinic or Cleo replied.
async function read(db, thread, entry, transaction) {
  const at = typeof entry.at === 'number' ? entry.at : Date.parse(entry.at);
  if (entry.parts || entry.type !== 'dm' || !Number.isFinite(at)) return entry;
  const { Op } = db.Sequelize;
  const messages = await db.Message.findAll({
    where: {
      conversation_id: thread.id,
      id: { [Op.lt]: entry.messageId },
      sent_at: { [Op.gte]: new Date(at - windowMs) },
      [Op.or]: [
        { direction: 'inbound', message_type: 'text' },
        { direction: 'outbound', message_type: { [Op.ne]: 'event' }, status: { [Op.notIn]: ['failed', 'pending', 'sending'] } },
      ],
    },
    attributes: ['direction', 'content', 'metadata'],
    order: [['id', 'DESC']],
    limit: 32,
    raw: true,
    transaction,
  });
  const earlier = [];
  for (const message of messages) {
    if (message.direction === 'outbound') break;
    if (belongsToChannel(message, entry)) earlier.unshift(message);
  }
  if (!earlier.length) return entry;
  const ad = entry.ad || earlier.findLast(message => message.metadata?.social?.ad)?.metadata.social.ad;
  const earlierInterest = earlier.some(message => message.metadata?.inboundLeadCapture?.decision?.kind === 'interest' ||
    asksForCommercialInformation(message.content || ''));
  return { ...entry, ...(ad && {ad}), earlierInterest, ...compose([...earlier.map(row=>row.content), entry.text]) };
}

module.exports = { read, compose };
