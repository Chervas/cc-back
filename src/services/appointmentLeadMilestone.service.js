'use strict';

const db = require('../../models');
const { hasAttendedAppointment } = require('../lib/status-catalog');
const { hasCompletedAppointmentCare } = require('../lib/appointment-care');
const { currentGoogleCareEventTime } = require('../lib/google-appointment-milestone');
const { confirmedTreatmentValue } = require('./googleTreatmentValue.service');

const PROPDENTAL_GROUP_ID = 5;
const TERMINAL_LEAD_STATUSES = new Set(['convertido', 'descartado']);
const LEAD_ACTIVE_APPOINTMENT_STATES = new Set([
  'pendiente',
  'info_enviada',
  'info_confirmada',
  'recordatorio_enviado',
  'recordatorio_confirmado',
  'cambio_solicitado',
  'reprogramada',
]);

function positiveInt(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizedStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function plainRecord(record) {
  return record?.get ? record.get({ plain: true }) : record;
}

function isTreatmentAppointment(cita) {
  const plain = plainRecord(cita) || {};
  return positiveInt(plain.tratamiento_id) !== null
    || normalizedStatus(plain.tipo_cita) === 'primera_con_trat';
}

async function resolveAppointmentGroupId({ lead, cita, dependencies = {} }) {
  const leadGroupId = positiveInt(plainRecord(lead)?.grupo_clinica_id);
  if (leadGroupId) return leadGroupId;

  const clinicId = positiveInt(plainRecord(cita)?.clinica_id ?? plainRecord(lead)?.clinica_id);
  const Clinica = dependencies.Clinica || db.Clinica;
  if (!clinicId || !Clinica) return null;
  const clinic = await Clinica.findOne({
    where: { id_clinica: clinicId },
    attributes: ['grupoClinicaId'],
    raw: true,
  });
  return positiveInt(clinic?.grupoClinicaId ?? clinic?.grupo_clinica_id);
}

async function syncLeadStatusFromAppointments(leadId, dependencies = {}) {
  const normalizedLeadId = positiveInt(leadId);
  const LeadIntake = dependencies.LeadIntake || db.LeadIntake;
  const CitaPaciente = dependencies.CitaPaciente || db.CitaPaciente;
  if (!normalizedLeadId || !LeadIntake || !CitaPaciente) return null;

  const lead = await LeadIntake.findByPk(normalizedLeadId);
  if (!lead) return null;

  const currentStatus = normalizedStatus(lead.status_lead) || 'nuevo';
  if (TERMINAL_LEAD_STATUSES.has(currentStatus)) return lead;

  const citas = await CitaPaciente.findAll({
    where: { lead_intake_id: normalizedLeadId },
    attributes: ['id_cita', 'estado', 'inicio', 'tratamiento_id', 'tipo_cita', 'arrived_at',
      'care_started_at', 'care_completed_at', 'care_schedule_start', 'care_legacy_attendance'],
    order: [['inicio', 'DESC'], ['id_cita', 'DESC']],
    raw: true,
  });

  const completedTreatment = citas.find((row) => (
    hasCompletedAppointmentCare(row) && isTreatmentAppointment(row)
  )) || null;
  const completedAppointment = citas.find(hasAttendedAppointment) || null;
  const activeAppointment = citas.find((row) => (
    LEAD_ACTIVE_APPOINTMENT_STATES.has(normalizedStatus(row?.estado))
  )) || null;

  let nextStatus = currentStatus;
  let nextAppointmentId = positiveInt(lead.call_outcome_appointment_id);

  if (completedTreatment) {
    nextStatus = 'convertido';
    nextAppointmentId = positiveInt(completedTreatment.id_cita) || nextAppointmentId;
  } else if (completedAppointment || currentStatus === 'acudio_cita') {
    nextStatus = 'acudio_cita';
    nextAppointmentId = positiveInt(completedAppointment?.id_cita) || nextAppointmentId;
  } else if (activeAppointment) {
    nextStatus = 'citado';
    nextAppointmentId = positiveInt(activeAppointment.id_cita);
  } else {
    if (currentStatus === 'citado') nextStatus = 'info_recibida';
    nextAppointmentId = null;
  }

  const changedStatus = nextStatus !== currentStatus;
  const changedAppointmentId = nextAppointmentId !== positiveInt(lead.call_outcome_appointment_id);
  if (!changedStatus && !changedAppointmentId) return lead;

  await lead.update({
    status_lead: nextStatus,
    call_outcome_appointment_id: nextAppointmentId,
  });
  return lead;
}

async function maybeUploadCompletedTreatmentConversion({
  cita,
  previousStatus,
  dependencies = {},
} = {}) {
  const plain = plainRecord(cita) || {};
  const appointmentId = positiveInt(plain.id_cita);
  const leadId = positiveInt(plain.lead_intake_id);
  const clinicId = positiveInt(plain.clinica_id);

  if (!appointmentId || !leadId || !clinicId) return { sent: false, reason: 'linked_appointment_required' };
  if (normalizedStatus(plain.estado) !== 'completada' || normalizedStatus(previousStatus) === 'completada') {
    return { sent: false, reason: 'first_completed_transition_required' };
  }
  const occurredAt = currentGoogleCareEventTime(plain, 'treatment_completed');
  if (!occurredAt) return { sent: false, reason: 'completed_treatment_required' };

  const LeadIntake = dependencies.LeadIntake || db.LeadIntake;
  if (!LeadIntake) return { sent: false, reason: 'lead_model_unavailable' };
  const lead = await LeadIntake.findByPk(leadId);
  if (!lead) return { sent: false, reason: 'lead_not_found' };

  const groupId = await resolveAppointmentGroupId({ lead, cita: plain, dependencies });
  if (groupId !== PROPDENTAL_GROUP_ID) {
    return { sent: false, reason: 'outside_propdental_scope' };
  }
  if (positiveInt(lead.clinica_id) !== clinicId) return { sent: false, reason: 'appointment_lead_clinic_mismatch' };

  const readPayment = dependencies.confirmedTreatmentValue || confirmedTreatmentValue;
  const payment = await readPayment(plain, { models: dependencies.models || db, occurredAt });
  if (!payment) return { sent: false, reason: 'confirmed_treatment_payment_required' };
  const upload = dependencies.maybeUploadLeadLifecycleConversion
    || require('./googleLeadLifecycleConversion.service').maybeUploadLeadLifecycleConversion;

  return upload({
    lead,
    eventName: 'purchase',
    eventId: `appointment-${appointmentId}-treatment-completed`,
    clinicId,
    value: payment.value,
    valueProvenance: payment.value_provenance,
    valueIsFallback: payment.value_is_fallback,
    currency: payment.currency,
    occurredAt,
  });
}

async function processAppointmentLeadMilestones({
  cita,
  previousStatus,
  arrivalRecordedWithOutbox = false,
  dependencies = {},
} = {}) {
  const plain = plainRecord(cita) || {};
  const lead = await syncLeadStatusFromAppointments(plain.lead_intake_id, dependencies);
  let googleCare;
  if (lead && !arrivalRecordedWithOutbox && normalizedStatus(previousStatus) !== normalizedStatus(plain.estado)) {
    try {
      googleCare = await queueGoogleCareSignals({ appointment: plain, lead, previousStatus }, dependencies);
    } catch (error) {
      (dependencies.logger || console).warn?.('No se pudo programar la conversión de la cita en Google Ads',
        error?.code || 'google_crm_outbox_persistence_failed');
    }
  }
  let conversion;
  try {
    conversion = plain.estado === 'completada' && googleCare?.queued
      ? { sent: false, ...googleCare } : await maybeUploadCompletedTreatmentConversion({ cita, previousStatus, dependencies });
  } catch (error) {
    const logger = dependencies.logger || console;
    logger.warn?.(
      '⚠️ No se pudo enviar el hito Purchase de la cita completada:',
      error?.code || error?.message || 'unknown_error'
    );
    conversion = { sent: false, reason: 'conversion_upload_failed' };
  }
  return { lead, conversion };
}

async function queueGoogleCareSignals({ appointment, lead, previousStatus, deliverAfter }, dependencies = {}) {
  appointment = plainRecord(appointment) || {};
  const appointmentId = positiveInt(appointment.id_cita);
  const clinicId = positiveInt(appointment.clinica_id);
  const leadId = positiveInt(appointment.lead_intake_id);
  if (!appointmentId || !clinicId || !leadId) return;
  const event = previousStatus !== 'completada' && appointment.estado === 'completada'
    ? { eventName: 'treatment_completed', eventId: `appointment-${appointmentId}-treatment-completed` }
    : !hasAttendedAppointment({ estado: previousStatus }) && appointment.estado === 'ha_acudido'
      ? { eventName: 'appointment_attended', eventId: `appointment-${appointmentId}-attended` }
      : null;
  if (!event) return;
  const occurredAt = currentGoogleCareEventTime(appointment, event.eventName);
  if (!occurredAt) return;
  if (!lead) {
    const LeadIntake = (dependencies.models || db).LeadIntake;
    lead = await LeadIntake.findByPk(leadId, { raw: true, transaction: dependencies.transaction });
  }
  if (!lead || Number(lead.id) !== leadId || Number(lead.clinica_id) !== clinicId) return;
  const { CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
  const { isGoogleWebLead, enqueueGoogleWebMilestone } = require('./campaignWorkspaceWebSignalJob.service');
  const nativeGoogle = lead.source === 'google_ads' && lead.external_source === 'google_lead_form';
  if (!nativeGoogle && !isGoogleWebLead(lead)) return;
  const milestone = { ...event, occurredAt, clinicId, leadId, crmEventSource: CRM_MILESTONE_SOURCE, deliverAfter };
  if (nativeGoogle) {
    const enqueue = dependencies.enqueueGoogle || require('./googleLeadLifecycleJob.service').enqueueGoogleLeadLifecycleSignal;
    return enqueue(milestone, dependencies);
  }
  return (dependencies.enqueueGoogleWeb || enqueueGoogleWebMilestone)({ lead, ...milestone }, dependencies);
}

module.exports = {
  PROPDENTAL_GROUP_ID,
  isTreatmentAppointment,
  maybeUploadCompletedTreatmentConversion,
  processAppointmentLeadMilestones,
  queueGoogleCareSignals,
  syncLeadStatusFromAppointments,
};
