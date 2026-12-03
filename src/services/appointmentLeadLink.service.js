'use strict';

const { Op } = require('sequelize');
const { normalizePhoneE164, getPhoneLookupCandidates } = require('../lib/phone');
const { LEAD_PATIENT_CONTEXT_TYPE, readContextSnapshot, jsonObject } = require('../lib/lead-patient-context');
const OPEN_STATUSES = ['nuevo', 'contactado', 'esperando_info', 'info_recibida', 'cualificado', 'citado'];
const ACTIVE_APPOINTMENTS = new Set(['pendiente', 'info_enviada', 'info_confirmada',
  'recordatorio_enviado', 'recordatorio_confirmado', 'cambio_solicitado', 'reprogramada']);
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const conflict = () => { throw Object.assign(new Error('El interesado ha cambiado. Revisa la cita antes de guardarla.'),
  { status: 409, code: 'appointment_lead_link_changed' }); };

async function persistedLeadPatientId({ models, leadId, transaction = null }) {
  if (typeof models.LeadAttributionAudit?.findAll !== 'function') return null;
  const rows = await models.LeadAttributionAudit.findAll({ where: { lead_intake_id: positive(leadId),
    'attribution_steps.type': LEAD_PATIENT_CONTEXT_TYPE }, attributes: ['attribution_steps'],
    order: [['id', 'ASC']], limit: 1, transaction, raw: true });
  const steps = jsonObject(rows[0]?.attribution_steps);
  const snapshot = steps?.type === LEAD_PATIENT_CONTEXT_TYPE ? readContextSnapshot(steps[LEAD_PATIENT_CONTEXT_TYPE]) : null;
  return snapshot?.relationship === 'existing_patient' ? positive(snapshot.patient_id) : null;
}

// Exact stored identity, never a name, phone suffix or a freshly inferred family
// match. The caller already owns the booking resources. Keep the established
// patient -> conversation -> lead lock order before linking or recording CRM.
async function assertAppointmentLeadPatientConsistency({ models, lead, appointment, transaction, groupBooking = null }) {
  if (!lead) return;
  if (!transaction || !positive(appointment?.paciente_id)) throw Error('appointment_lead_transaction_required');
  const patientId = positive(appointment.paciente_id), clinicId = positive(appointment.clinica_id);
  const sourceClinicId = groupBooking ? groupBooking.sourceClinicId : clinicId;
  const patient = await models.Paciente.findByPk(patientId, { attributes:groupBooking
    ? ['id_paciente','telefono_movil','telefono_secundario','email'] : ['id_paciente'], transaction, lock: transaction.LOCK.UPDATE });
  if (!patient) conflict();
  const conversations = await models.Conversation.findAll({ where: { clinic_id: sourceClinicId, lead_id: positive(lead.id) },
    attributes: ['id', 'patient_id'], order: [['id', 'ASC']], limit: 21, transaction, lock: transaction.LOCK.UPDATE });
  const fresh = await models.LeadIntake.findByPk(lead.id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!fresh || fresh.archived_at || fresh.clinica_id != null && positive(fresh.clinica_id) !== sourceClinicId) conflict();
  const canonicalPatientId = await persistedLeadPatientId({ models, leadId: fresh.id, transaction });
  if (groupBooking) {
    if (positive(fresh.id) !== groupBooking.leadId || clinicId !== groupBooking.targetClinicId) conflict();
    const policy = require('./leadGroupBooking.service');
    await policy.authorize({db:models, lead:fresh, actorId:groupBooking.actorId,
      originId:sourceClinicId, targetId:clinicId, transaction});
    await policy.assertClinicResources(models,appointment,transaction);
    if (!canonicalPatientId && !conversations.some(c => positive(c.patient_id) === patientId) &&
        !policy.sameContact(fresh, patient)) conflict();
    const other = await models.CitaPaciente.findOne({where:{lead_intake_id:fresh.id,
      id_cita:{[Op.ne]:appointment.id_cita}, estado:{[Op.in]:[...ACTIVE_APPOINTMENTS]}, inicio:{[Op.gte]:new Date()}},
      attributes:['id_cita'], transaction, lock:transaction.LOCK.UPDATE});
    if (other) conflict();
  }
  if (conversations.length > 20 || canonicalPatientId && canonicalPatientId !== patientId
    || conversations.some(row => positive(row.patient_id) && positive(row.patient_id) !== patientId)) {
    throw Object.assign(new Error('Esta solicitud ya está vinculada a otra ficha. Selecciona el paciente de la solicitud o agenda a la otra persona sin asociar este lead.'),
      { status: 409, code: 'appointment_lead_patient_mismatch' });
  }
}

// Phone suffixes narrow the indexed clinic lookup only. Identity must match the
// complete normalized number; never select the newest of several candidates.
async function findUniqueAppointmentLead({ models, clinicId, phone, patientId = null, transaction = null }) {
  clinicId = positive(clinicId); patientId = positive(patientId);
  const normalized = normalizePhoneE164(phone);
  if (!clinicId || !normalized) return null;
  const candidates = await models.LeadIntake.findAll({ where: {
    clinica_id: clinicId, archived_at: null, status_lead: { [Op.in]: OPEN_STATUSES },
    [Op.or]: [{ telefono: { [Op.in]: getPhoneLookupCandidates(phone) } },
      { telefono: { [Op.like]: '%' + normalized.replace(/\D/g, '').slice(-9) } }],
  }, order: [['id', 'ASC']], limit: 21, transaction });
  if (candidates.length > 20) return null;
  const matches = candidates.filter(lead => normalizePhoneE164(lead.telefono) === normalized);
  if (matches.length !== 1) return null;
  const lead = matches[0];
  if (patientId) {
    const canonicalPatientId = await persistedLeadPatientId({ models, leadId: lead.id, transaction });
    if (canonicalPatientId && canonicalPatientId !== patientId) return null;
    const otherConversation = await models.Conversation.findOne({ where: {
      clinic_id: clinicId, lead_id: lead.id, patient_id: { [Op.ne]: patientId },
    }, attributes: ['id'], transaction });
    const otherAppointment = await models.CitaPaciente.findOne({ where: {
      clinica_id: clinicId, lead_intake_id: lead.id, paciente_id: { [Op.ne]: patientId },
    }, attributes: ['id_cita'], transaction });
    if (otherConversation || otherAppointment) return null;
  }
  return lead;
}

// Called inside the appointment transaction, before any automation can observe
// the new booking. A concurrent manual contact uses the same lead row lock.
async function recordCreatedAppointmentLead({ models, lead, appointment, transaction,
  autoLinkPhone = null, explicitLeadIntakeId = null, actorId = null, groupBooking = null }) {
  if (!lead) return null;
  if (!transaction) throw Error('appointment_lead_transaction_required');
  const fresh = await models.LeadIntake.findByPk(lead.id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!fresh || positive(appointment.lead_intake_id) !== positive(fresh.id)
    || groupBooking && (positive(explicitLeadIntakeId) !== groupBooking.leadId || positive(actorId) !== groupBooking.actorId
      || positive(appointment.clinica_id) !== groupBooking.targetClinicId || groupBooking.sourceClinicId !== positive(fresh.clinica_id))
    || fresh.clinica_id != null && positive(fresh.clinica_id) !== (groupBooking?.sourceClinicId || positive(appointment.clinica_id))
    || fresh.clinica_id == null && positive(fresh.grupo_clinica_id) !== positive(lead.grupo_clinica_id)
    || fresh.archived_at) conflict();
  if (autoLinkPhone !== null) {
    const candidate = await findUniqueAppointmentLead({ models, clinicId: appointment.clinica_id,
      patientId: appointment.paciente_id, phone: autoLinkPhone, transaction });
    if (!candidate || positive(candidate.id) !== positive(fresh.id)) conflict();
  }
  if (explicitLeadIntakeId !== null && positive(explicitLeadIntakeId) !== positive(fresh.id)) conflict();
  // Only the explicitly selected lead may leave descartado on a real booking.
  // Phone matching and later appointment synchronizations cannot reopen it.
  const previousStatus = String(fresh.status_lead || '').trim().toLowerCase();
  const reopensDiscarded = previousStatus === 'descartado' && autoLinkPhone === null
    && positive(explicitLeadIntakeId) === positive(fresh.id);
  if (ACTIVE_APPOINTMENTS.has(String(appointment.estado || '').toLowerCase())
    && (reopensDiscarded || !['convertido', 'descartado', 'acudio_cita'].includes(previousStatus))) {
    await fresh.update({ status_lead: 'citado', call_outcome_appointment_id: appointment.id_cita,
      ...(fresh.call_initiated && !fresh.call_outcome ? {
        call_outcome: 'citado', call_outcome_at: new Date(),
        call_outcome_notes: fresh.call_outcome_notes || 'Lead vinculado al crear una cita con el mismo teléfono.',
      } : {}),
    }, { transaction });
    if (reopensDiscarded) {
      // Keep motivo_descarte and contact history as historical evidence. The
      // status, appointment and audit must all roll back if booking fails.
      await models.LeadAttributionAudit.create({ lead_intake_id: fresh.id,
        raw_payload: { appointment_id: appointment.id_cita },
        attribution_steps: { action: 'discarded_lead_scheduled', userId: positive(actorId),
          clinic_id: positive(appointment.clinica_id), previous_status: previousStatus, next_status: 'citado' },
      }, { transaction });
    }
  }
  if (groupBooking) {
    await models.LeadAttributionAudit.create({lead_intake_id:fresh.id, raw_payload:{appointment_id:appointment.id_cita},
      attribution_steps:{action:'group_clinic_appointment', userId:groupBooking.actorId,
        source_clinic_id:groupBooking.sourceClinicId, destination_clinic_id:groupBooking.targetClinicId}}, {transaction});
  }
  if (autoLinkPhone !== null && models.LeadAttributionAudit) {
    await models.LeadAttributionAudit.create({ lead_intake_id: fresh.id,
      raw_payload: { appointment_id: appointment.id_cita, patient_id: appointment.paciente_id,
        matched_by: 'unique_phone', source: 'manual_appointment_auto_link' },
      attribution_steps: { action: 'auto_link_manual_appointment_unique_lead',
        userId: positive(actorId), clinic_id: positive(appointment.clinica_id) },
    }, { transaction });
  }
  if (explicitLeadIntakeId && ACTIVE_APPOINTMENTS.has(String(appointment.estado || '').toLowerCase())
    && positive(fresh.clinica_id) === positive(appointment.clinica_id)
    && positive(appointment.paciente_id)) {
    const otherPatient = await models.CitaPaciente.findOne({ where: { clinica_id: appointment.clinica_id,
      lead_intake_id: fresh.id, paciente_id: { [Op.ne]: appointment.paciente_id } }, attributes: ['id_cita'], transaction });
    if (!otherPatient) {
      await models.Conversation.update({ patient_id: appointment.paciente_id }, { where: {
        clinic_id: appointment.clinica_id, lead_id: fresh.id, patient_id: null, channel: { [Op.in]: ['instagram', 'messenger'] },
      }, transaction });
    }
  }
  return fresh;
}

module.exports = { ACTIVE_APPOINTMENTS, findUniqueAppointmentLead, recordCreatedAppointmentLead, assertAppointmentLeadPatientConsistency, persistedLeadPatientId };
