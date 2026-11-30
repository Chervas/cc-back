'use strict';

const { createHash, createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { Op } = require('sequelize');
const { normalizePhoneDigits } = require('../lib/phone');
const lifetime = 10 * 60 * 1000;

function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function target({ clinicId, conversationId, actorId, phone, phoneId, template, language }) {
  return digest([Number(clinicId), Number(conversationId), Number(actorId), normalizePhoneDigits(phone),
    String(phoneId), template, language]);
}
function sign(id, time, binding, revision, content) {
  if (!process.env.JWT_SECRET) throw new Error('manual_promotion_signing_unavailable');
  return createHmac('sha256', process.env.JWT_SECRET)
    .update(JSON.stringify(['manual-promotion-v1', id, time, binding, revision, content])).digest('base64url');
}
function eligible(error) {
  return error?.code === 'AUTOMATION_COMMUNICATIONS_RESTRICTED'
    && error.details?.scope === 'marketing' && Number(error.details.restriction_id) > 0;
}
async function restrictions(models, ctx, transaction) {
  const digits = normalizePhoneDigits(ctx.phone);
  if (!digits || !/^[+\d ()-]+$/.test(String(ctx.phone))) return null;
  const rows = await models.MarketingContactOptOut.findAll({
    where: { clinica_id: ctx.clinicId, channel: 'whatsapp', status: 'active', [Op.or]: [
      { scope: { [Op.in]: ['whatsapp_number', 'whatsapp_channel'] }, phone_digits: digits },
      { scope: 'marketing', [Op.or]: [{ phone_digits: digits }, ...(ctx.patientId ? [{ paciente_id: ctx.patientId }] : [])] },
    ] }, attributes: ['id','scope','updated_at','opted_out_at','inbound_message_id'], order: [['id','ASC']], raw: true, transaction,
  });
  if (!rows.length || rows.some(r => r.scope !== 'marketing')) return null;
  return digest(rows.map(r => [r.id, r.updated_at, r.opted_out_at, r.inbound_message_id]));
}

// Only the authenticated manual composer can record that the contact has asked for this particular promotion.
async function prepare({ models, ctx, inputs, confirmation, check, transaction, now = Date.now() }) {
  const binding = target(ctx), content = digest(inputs);
  if (confirmation) {
    if (typeof confirmation.challenge !== 'string' || confirmation.challenge.length > 150
      || confirmation.requestedByContact !== true) throw changed();
    const [id] = confirmation.challenge.split('.');
    if (!/^[\da-f-]{36}$/.test(id)) throw changed();
    // Two submissions of a confirmed dialog share one committed message, including a retry after a lost HTTP response.
    await models.Conversation.findByPk(ctx.conversationId, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
    const existing = await models.Message.findOne({ where: { automation_delivery_key: 'manual-promo:' + id }, transaction, lock: transaction.LOCK.UPDATE });
    if (existing) {
      const proof = existing.metadata?.manual_promotion_request;
      if (Number(existing.sender_id) !== Number(ctx.actorId) || Number(existing.conversation_id) !== Number(ctx.conversationId)
        || proof?.binding !== binding || proof?.content !== content || proof?.challenge_hash !== digest(confirmation.challenge)) throw changed();
      return { existing };
    }
  }
  try {
    await check();
  } catch (error) {
    if (!eligible(error)) throw error;
    const revision = await restrictions(models, ctx, transaction);
    if (!revision) throw error;
    if (!confirmation) {
      const id = randomUUID();
      const challenge = [id, now, sign(id, now, binding, revision, content)].join('.');
      throw Object.assign(Error('manual_promotion_confirmation_required'), { code: 'manual_promotion_confirmation_required', status: 409, challenge });
    }
    const [id, timestamp, mac, extra] = confirmation.challenge.split('.');
    const issued = Number(timestamp);
    const signature = sign(id, issued, binding, revision, content);
    if (extra !== undefined || !Number.isSafeInteger(issued) || issued > now || now - issued > lifetime
      || !/^[\w-]{43}$/.test(mac || '') || !timingSafeEqual(Buffer.from(signature), Buffer.from(mac))) throw changed();
    return { deliveryKey: 'manual-promo:' + id, proof: { id, binding, revision, content,
      actor_id: Number(ctx.actorId), requested_by_contact: true, confirmed_at: new Date(now).toISOString(),
      challenge_hash: digest(confirmation.challenge) } };
  }
  if (confirmation) throw changed();
  return null;
}

function changed() {
  return Object.assign(Error('manual_promotion_confirmation_changed'), { status: 409, code: 'manual_promotion_confirmation_changed' });
}

async function permits({ models, message, ctx, error, now = Date.now() }) {
  const proof = message?.metadata?.manual_promotion_request;
  if (!eligible(error) || !proof || message.direction !== 'outbound' || message.message_type !== 'template'
    || !message.sender_id || message.automation_delivery_key !== 'manual-promo:' + proof.id
    || proof.requested_by_contact !== true || Number(message.sender_id) !== proof.actor_id
    || proof.binding !== target({ ...ctx, conversationId: message.conversation_id, actorId: message.sender_id })) return false;
  const confirmed = Date.parse(proof.confirmed_at);
  if (!Number.isFinite(confirmed) || now < confirmed || now - confirmed >= 86400000) return false;
  return proof.revision === await restrictions(models, ctx);
}
module.exports = { prepare, permits };
