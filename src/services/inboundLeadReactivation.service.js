'use strict';

const { Op } = require('sequelize');
const { phone } = require('../lib/whatsapp-contact-identity');
const { normalizePhoneDigits } = require('../lib/phone');
const { assistantCommercialText } = require('./socialLeadInterestClassification.service');
const { ACTIVE_APPOINTMENTS } = require('./appointmentLeadLink.service');

function asksToBookAgain(text) {
  if (!assistantCommercialText(text)) return false;
  const words = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ');
  if (/\b(?:no (?:quiero|necesito|me (?:deis|den|des)|puedo|voy)|ya no|en lugar de|de otra persona)\b/.test(words)) return false;
  return /\b(?:quiero|quisiera|querria|necesito|me gustaria) (?:una |otra |mi primera |pedir |reservar |agendar |concertar )*(?:cita|valoracion)\b/.test(words)
    || /\b(?:me (?:das|dais|dan)|me (?:podeis|pueden|podrias) (?:dar|poner|reservar|agendar)) (?:una )?cita\b/.test(words)
    || /\bpara (?:darme|ponerme|agendarme|reservarme|que me deis|que me den) (?:una )?cita\b.{0,45}\b(?:tiene que ser|puede ser|me va bien|me viene bien|prefiero|a partir de|despues)\b/.test(words);
}

async function findDiscardedThreadLead(db, thread, transaction) {
  const contact = thread.channel === 'whatsapp' && phone(thread.contact_id);
  if (!contact || !thread.lead_id) return null;
  const lead = await db.LeadIntake.findOne({
    where: { id: thread.lead_id, clinica_id: thread.clinic_id, status_lead: 'descartado', archived_at: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : { attributes: ['id', 'telefono'] }),
  });
  return lead && normalizePhoneDigits(lead.telefono) === contact ? lead : null;
}

async function discardedAt(db, lead, transaction) {
  // Follow-up notes and subsequent contact can update the lead without setting
  // its status. Compare the inbound timestamp to the actual dismissal.
  const dismissal = await db.LeadAttributionAudit.findOne({
    where: { lead_intake_id: lead.id, [Op.or]: [
      { 'attribution_steps.action': 'status_update', 'raw_payload.status_lead': 'descartado' },
      { 'attribution_steps.action': 'whatsapp_form_decline' },
      { 'attribution_steps.action': 'call_outcome', 'raw_payload.outcome': 'informacion' },
    ] },
    attributes: ['created_at'], order: [['id', 'DESC']], raw: true, transaction,
  });
  return Date.parse(dismissal?.created_at || lead.updated_at);
}

async function reopenDiscardedThreadLead({ db, thread, message, leadId, executionId, at, transaction, recovered = false }) {
  if (!transaction || Number(thread.lead_id) !== Number(leadId) || message.direction !== 'inbound'
    || Number(message.conversation_id) !== Number(thread.id) || !Number.isFinite(at)) return null;
  const lead = await findDiscardedThreadLead(db, thread, transaction);
  if (!lead) return null;

  const closedAt = await discardedAt(db, lead, transaction);
  if (!Number.isFinite(closedAt) || at <= closedAt) return null;

  const appointment = await db.CitaPaciente.findOne({
    where: { inicio: { [Op.gte]: new Date(at) }, estado: { [Op.in]: [...ACTIVE_APPOINTMENTS] },
      [Op.and]: [
        { [Op.or]: [{ es_provisional: false }, { es_provisional: null }] },
        { [Op.or]: [{ lead_intake_id: lead.id }, ...(thread.patient_id ? [{ paciente_id: thread.patient_id, clinica_id: thread.clinic_id }] : [])] },
      ] },
    attributes: ['id_cita'], raw: true, transaction,
  });
  if (appointment) return null;

  await lead.update({ status_lead: 'info_recibida' }, { transaction });
  await db.LeadAttributionAudit.create({
    lead_intake_id: lead.id,
    raw_payload: { message_id: message.id },
    attribution_steps: { action: 'inbound_lead_reactivated', clinic_id: thread.clinic_id,
      conversation_id: thread.id, execution_id: executionId, previous_status: 'descartado', next_status: 'info_recibida',
      ...(recovered ? { recovered: true } : {}) },
  }, { transaction });
  return lead;
}

module.exports = { asksToBookAgain, findDiscardedThreadLead, discardedAt, reopenDiscardedThreadLead };
