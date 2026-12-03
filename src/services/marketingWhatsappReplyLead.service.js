'use strict';

const { createHash } = require('node:crypto');
const { Op, json, where } = require('sequelize');
const { normalizePhoneDigits } = require('../lib/phone');

const { ACTIVE_APPOINTMENTS } = require('./appointmentLeadLink.service');
const { discardedAt } = require('./inboundLeadReactivation.service');
const { asksForCommercialInformation } = require('./socialLeadInterestClassification.service');

const SOURCE = 'bulk_whatsapp_reply';
const UNQUOTED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const CLOSED_LEAD_STATUSES = new Set(['descartado', 'acudio_cita', 'convertido']);
const hash = value => createHash('sha256').update(value).digest('hex');
const id = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

function isInfoReply(content) {
  return /^[¡¿\s]*info[.!?\s]*$/iu.test(String(content || '').trim());
}

function isQuotedQuickReply(message) {
  const { provider_type, context, button } = message.metadata || {};
  const label = typeof button?.text === 'string' ? button.text.trim() : '';
  return provider_type === 'button' && message.message_type === 'text'
    && typeof context?.id === 'string' && /^wamid\.[A-Za-z0-9+/=_:.-]{1,500}$/.test(context.id)
    && !!label && typeof message.content === 'string' && message.content.trim() === label;
}

async function resolveCampaignReply({ db, message, conversation, binding, transaction }) {
  if (message.direction !== 'inbound' || (message.metadata?.provider_type !== 'text' && !isQuotedQuickReply(message))
    || conversation.channel !== 'whatsapp' || Number(message.conversation_id) !== Number(conversation.id)
    || Number(conversation.clinic_id) !== Number(binding.clinicId)) return null;
  const clinicId = Number(conversation.clinic_id);
  const contact = String(conversation.contact_id || '');
  const phone = /^\+?[0-9]+$/.test(contact) ? normalizePhoneDigits(contact) : '';
  const receivedAt = new Date(message.sent_at || '').getTime();
  if (!clinicId || !phone || !binding.phoneId || !binding.wabaId || !Number.isFinite(receivedAt)) return null;

  const quoted = String(message.metadata?.context?.id || '').trim();
  const metadataEquals = (key, value) => where(json(`metadata.${key}`), value);
  const outbound = await db.Message.findAll({
    where: {
      conversation_id: conversation.id,
      direction: 'outbound',
      createdAt: { [Op.lte]: new Date(receivedAt + 999), ...(!quoted ? { [Op.gte]: new Date(receivedAt - UNQUOTED_LOOKBACK_MS) } : {}) },
      [Op.and]: [
        metadataEquals('source', 'marketing_bulk_sends'),
        metadataEquals('phoneNumberId', String(binding.phoneId)),
        metadataEquals('wabaId', String(binding.wabaId)),
        ...(quoted ? [metadataEquals('wamid', quoted)] : []),
      ],
    },
    attributes: ['id', 'status', 'content', 'metadata', 'createdAt'], order: [['id', 'DESC']], limit: quoted ? 2 : 25, raw: true, transaction,
  });
  if (!outbound.length) return null;
  const excluded = { excluded: true, reason: 'campaign_excluded' };
  const ambiguous = { excluded: true, reason: 'attribution_ambiguous' };
  if ((quoted && outbound.length !== 1) || (!quoted && outbound.length === 25)) return ambiguous;
  const delivered = outbound.filter(row => {
    const meta = row.metadata || {};
    return !!meta.wamid && normalizePhoneDigits(meta.recipient) === phone && id(meta.list_id) && id(meta.item_id)
      && (['sent', 'delivered', 'read'].includes(row.status)
        || (row.status === 'pending' && meta.provider_acceptance_status === 'accepted'));
  });
  const valid = delivered.filter(({ metadata }) => metadata.kind === 'mass_campaign_send' && metadata.dispatch_context === 'campaign');
  if (!valid.length) return excluded;
  if (new Set(valid.map(row => id(row.metadata.list_id))).size !== 1) return ambiguous;
  const original = valid[0];
  if (!quoted && delivered[0].id !== original.id) return ambiguous;
  if (!quoted) {
    // A reply without provider context cannot be assigned to an earlier offer when
    // a certified booking/identity request on the same line intervened.
    const careRequest = await db.Message.findOne({
      where: {
        conversation_id: conversation.id, direction: 'outbound',
        status: { [Op.in]: ['sent','delivered','read'] },
        createdAt: { [Op.lte]: new Date(receivedAt + 999) },
        [Op.or]: [
          {createdAt: {[Op.gt]: original.createdAt}},
          {createdAt: original.createdAt, id: {[Op.gt]: original.id}},
        ],
        [Op.and]: [
          metadataEquals('phoneNumberId', String(binding.phoneId)),
          metadataEquals('wabaId', String(binding.wabaId)),
          where(json('metadata.kind'), {[Op.in]: ['patient_program_booking_notice','patient_mobile_verification']}),
          where(json('metadata.wamid'), {[Op.like]: 'wamid.%'}),
        ],
      },
      attributes: ['id'], transaction, raw: true,
    });
    if (careRequest) return ambiguous;
  }
  const campaignId = id(original.metadata.list_id);
  const [campaign, recipient] = await Promise.all([
    db.MarketingPatientList.findByPk(campaignId, { transaction, raw: true }),
    db.MarketingPatientListItem.findOne({
      where: { id: id(original.metadata.item_id), list_id: campaignId }, transaction, raw: true,
    }),
  ]);
  const clinicIds = Array.isArray(campaign?.clinic_ids) ? campaign.clinic_ids.map(Number) : [];
  const campaignClinic = id(campaign?.clinica_id);
  const sentClinic = id(original.metadata.delivery_clinic_id);
  if (!campaign || campaign.objective_id !== 'mass_sends' || (campaign.criteria?.record_kind || 'campaign') !== 'campaign'
    || campaign.criteria?.review_request
    || !(campaignClinic === clinicId || clinicIds.includes(clinicId))
    || (sentClinic && sentClinic !== clinicId) || !recipient || (id(recipient.clinica_id) || campaignClinic || sentClinic) !== clinicId
    || normalizePhoneDigits(recipient.phone) !== phone) return excluded;
  const name = String(campaign.criteria.campaign_name || campaign.name || '').trim().slice(0, 128);
  if (!name) return excluded;
  const legacyEnabled = original.metadata.capture_whatsapp_info_leads === true && campaign.criteria?.capture_whatsapp_info_leads === true;
  const policy = original.metadata.whatsapp_lead_capture_policy || 'inherit';
  const commercial = original.metadata.template_commercial === true || legacyEnabled;
  const isExcluded = !commercial || policy === 'disabled';
  return { excluded: isExcluded, ...(isExcluded ? {reason:'campaign_excluded'} : {}), commercial, legacyEnabled, policy, sentAt: new Date(original.createdAt).getTime(),
    campaign, recipient, phone, name, campaignId, originalId: original.id, offerText: original.content, clinicId };
}

// A short category name can refer to a newer exchange. Only an explicit provider
// quote can bypass that exchange, after resolveCampaignReply verified the quote.
async function hasSelectionContext({ db, message, campaign, transaction, allowShortInterest = false }) {
  if (message.metadata?.context?.id) return true;
  const { fn, col } = db.Sequelize;
  const logicalTime = fn('COALESCE', col('sent_at'), col('createdAt'));
  const from = new Date(campaign.sentAt), to = new Date(message.sent_at);
  const rows = await db.Message.findAll({
    where: {
      conversation_id: message.conversation_id,
      id: { [Op.notIn]: [campaign.originalId, message.id] },
      message_type: { [Op.notIn]: ['reaction', 'event'] },
      [Op.and]: [
        { [Op.or]: [where(logicalTime, { [Op.gt]: from }), { [Op.and]: [where(logicalTime, from), { id: { [Op.gt]: campaign.originalId } }] }] },
        { [Op.or]: [where(logicalTime, { [Op.lt]: to }), { [Op.and]: [where(logicalTime, to), { id: { [Op.lt]: message.id } }] }] },
      ],
    },
    attributes: ['content', 'direction', 'message_type'], limit: 21, raw: true, transaction,
  });
  return rows.length <= 20 && require('./inboundLeadCaptureDecision.service').contextPreserved(rows, allowShortInterest);
}

async function attachCampaignLead({ db, message, conversation, lead, origin, transaction }) {
  const previousId = id(conversation.lead_id);
  if (previousId === Number(lead.id)) return;
  const scope = {
    id: conversation.id, clinic_id: origin.clinicId, channel: 'whatsapp',
    contact_id: conversation.contact_id, lead_id: previousId,
  };
  if (previousId) {
    // Keep an active request in the chat. A verified campaign can replace only
    // its closed predecessor for the same contact.
    const patientId = id(conversation.patient_id);
    const recipientPatientId = id(origin.recipient.paciente_id);
    if (!transaction || CLOSED_LEAD_STATUSES.has(lead.status_lead) ||
      (recipientPatientId && patientId && recipientPatientId !== patientId))
      return;
    const current = await db.Conversation.findOne({
      where: { ...scope, patient_id: patientId }, attributes: ['id'],
      transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!current) return;
    const previous = await db.LeadIntake.findOne({
      where: { id: previousId, clinica_id: origin.clinicId },
      attributes: ['id', 'telefono', 'status_lead', 'archived_at', 'created_at', 'updated_at'],
      transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!previous || normalizePhoneDigits(previous.telefono) !== origin.phone ||
      normalizePhoneDigits(lead.telefono) !== origin.phone ||
      !(previous.archived_at || CLOSED_LEAD_STATUSES.has(previous.status_lead)) ||
      !(Date.parse(lead.created_at) > Date.parse(previous.created_at)))
      return;
    const closedAt = previous.status_lead === 'descartado' && !previous.archived_at
      ? await discardedAt(db, previous, transaction)
      : Date.parse(previous.archived_at || previous.updated_at);
    const receivedAt = new Date(message.sent_at).getTime();
    if (!(receivedAt > closedAt)) return;

    const activeBooking = await db.CitaPaciente.findOne({
      where: { lead_intake_id: previousId, estado: { [Op.in]: [...ACTIVE_APPOINTMENTS] }, inicio: { [Op.gte]: new Date(receivedAt) } },
      attributes: ['id_cita'], transaction, raw: true,
    });
    if (activeBooking) return;
    if (db.PatientDirectionAssignment && await db.PatientDirectionAssignment.findOne({
      where: {
        clinic_id: origin.clinicId, lead_intake_id: previousId,
        status: { [Op.in]: require('./patientDirection.service').ACTIVE_STATUSES },
      },
      attributes: ['id'], transaction, raw: true,
    })) return;
  }
  const [changed] = await db.Conversation.update({ lead_id: lead.id }, { where: scope, transaction });
  if (changed && previousId) {
    await db.LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: { message_id: message.id },
      attribution_steps: {
        action: 'whatsapp_campaign_conversation_relinked', previous_lead_id: previousId,
        conversation_id: conversation.id, campaign_id: origin.campaignId,
      },
    }, { transaction });
  }
}

async function attributeCampaignInfoReply({ db, message, conversation, binding, transaction, captureFrom = null, match = null, verifiedInterest = false, freshDispatch = false }) {
  // Quick replies are classified by the clinic's inbound capture flow.
  if (message.metadata?.provider_type === 'button' && !verifiedInterest) return null;
  if (!verifiedInterest && !asksForCommercialInformation(message.content)) return null;
  const origin = match || await resolveCampaignReply({db,message,conversation,binding,transaction});
  if (!origin || origin.excluded || !(origin.legacyEnabled || origin.policy === 'enabled' ||
    (Number.isFinite(captureFrom) && origin.sentAt >= captureFrom))) return null;
  if (freshDispatch) {
    const capture = require('./inboundLeadCaptureConfig.service');
    const flow = await capture.current(db,origin.clinicId,'whatsapp',transaction);
    if (capture.effective(flow,new Date(message.metadata?.provider_sent_at || message.sent_at).getTime())) return null;
  }
  const { clinicId, phone, name, campaign, recipient, campaignId, originalId } = origin;

  const [lead, created] = await db.LeadIntake.findOrCreate({
    where: { external_source: SOURCE, external_id: hash(JSON.stringify([clinicId, campaignId, phone])) },
    defaults: {
      clinica_id: clinicId, grupo_clinica_id: campaign.grupo_clinica_id || null,
      source: 'whatsapp', source_detail: SOURCE, channel: 'unknown', status_lead: 'nuevo',
      telefono: phone, phone_hash: hash(phone), nombre: recipient.name || null,
      es_paciente: !!id(conversation.patient_id),
      utm_source: 'envios_masivos', utm_medium: 'whatsapp', utm_campaign: name,
    },
    transaction,
  });
  if (Number(lead.clinica_id) !== clinicId || lead.archived_at) return null;
  const captureOrigin = verifiedInterest ? 'inbound_lead_capture' : 'campaign_send_configuration';
  if (created) {
    await db.LeadAttributionAudit.create({
      lead_intake_id: lead.id, raw_payload: { message_id: message.id },
      attribution_steps: { whatsapp_bulk_send: { campaign_id: campaignId, outbound_message_id: originalId, capture_origin: captureOrigin } },
    }, { transaction });
  }
  await attachCampaignLead({ db, message, conversation, lead, origin, transaction });
  return { lead, duplicate: !created, attribution: { lead_id: lead.id, campaign_id: campaignId, capture_origin: captureOrigin, outcome: created ? 'created' : 'linked' } };
}

module.exports = { SOURCE, attributeCampaignInfoReply, resolveCampaignReply, hasSelectionContext, isInfoReply, isQuotedQuickReply };
