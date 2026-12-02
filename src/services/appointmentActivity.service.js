'use strict';

const APPOINTMENT_STATUS_EVENT_TYPE = 'appointment.status_changed';
const APPOINTMENT_STAFF_EVENT_TYPE = 'appointment.staff_changed';
const APPOINTMENT_IMPORT_EVENT_TYPE = 'appointment.import_resolved';
const APPOINTMENT_PROGRAM_EVENT_TYPE = 'appointment.program_linked';
const APPOINTMENT_COMPONENT_EVENT_TYPE = 'appointment.clinical_component_linked';

const APPOINTMENT_STATUS_LABELS = Object.freeze({
  pendiente: 'Pendiente',
  info_enviada: 'Datos de la cita enviados',
  info_confirmada: 'Datos de la cita confirmados',
  recordatorio_enviado: 'Recordatorio enviado',
  recordatorio_confirmado: 'Cita confirmada',
  cambio_solicitado: 'Cambio solicitado',
  ha_acudido: 'Ha acudido',
  en_atencion: 'Atención iniciada',
  completada: 'Atención finalizada',
  cancelada: 'Cita cancelada',
  no_asistio: 'Paciente no acude',
  reprogramada: 'Cita reprogramada',
});

const APPOINTMENT_STATUS_TITLES = Object.freeze({
  info_enviada: 'Datos de la cita enviados',
  info_confirmada: 'Datos de la cita confirmados',
  recordatorio_enviado: 'Recordatorio enviado',
  recordatorio_confirmado: 'Cita confirmada por el paciente',
  cambio_solicitado: 'Cambio de cita solicitado',
  ha_acudido: 'Ha acudido',
  en_atencion: 'Atención iniciada',
  completada: 'Atención finalizada',
  cancelada: 'Cita cancelada',
  no_asistio: 'Paciente no acude',
  reprogramada: 'Cita reprogramada',
});

const APPOINTMENT_STATUS_ICONS = Object.freeze({
  info_enviada: 'heroicons_outline:paper-airplane',
  info_confirmada: 'heroicons_outline:check-badge',
  recordatorio_enviado: 'heroicons_outline:bell-alert',
  recordatorio_confirmado: 'heroicons_outline:hand-thumb-up',
  cambio_solicitado: 'heroicons_outline:arrow-path-rounded-square',
  ha_acudido: 'heroicons_outline:user',
  en_atencion: 'heroicons_outline:clipboard-document-list',
  completada: 'heroicons_outline:check',
  cancelada: 'heroicons_outline:x-circle',
  no_asistio: 'heroicons_outline:hand-thumb-down',
  reprogramada: 'heroicons_outline:arrow-path-rounded-square',
});

function cleanString(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function toPositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function appointmentStatusLabel(status) {
  const normalized = cleanString(status)?.toLowerCase() || null;
  if (!normalized) return null;
  return APPOINTMENT_STATUS_LABELS[normalized] || normalized.replace(/_/g, ' ');
}

function appointmentStatusTitle(status) {
  const normalized = cleanString(status)?.toLowerCase() || null;
  return (normalized && APPOINTMENT_STATUS_TITLES[normalized]) || 'Estado de cita actualizado';
}

function appointmentStatusIcon(status) {
  const normalized = cleanString(status)?.toLowerCase() || null;
  return (normalized && APPOINTMENT_STATUS_ICONS[normalized]) || 'heroicons_outline:check-badge';
}

function appointmentStatusColor(status) {
  const normalized = cleanString(status)?.toLowerCase() || null;
  if (['cancelada', 'no_asistio'].includes(normalized)) return 'warning';
  if (normalized === 'cambio_solicitado') return 'warning';
  if (['info_enviada', 'recordatorio_enviado', 'reprogramada'].includes(normalized)) return 'info';
  return 'success';
}

function appointmentStatusSourceLabel(event) {
  const metadata = event?.metadata && typeof event.metadata === 'object' ? event.metadata : {};
  const source = cleanString(event?.source)?.toLowerCase() || 'clinicaclick';
  const flowName = cleanString(metadata.flow_name);
  if (source === 'automation_v2') {
    return flowName ? `Automatización «${flowName}»` : 'Automatización de Clinicaclick';
  }
  if (source === 'agenda') return 'Agenda';
  return 'Clinicaclick';
}

function appointmentReference(metadata, appointment, timezone) {
  const start = metadata.appointment_start || appointment?.inicio;
  const raw = typeof start === 'string' && /^\d{4}-\d{2}-\d{2} \d/.test(start) ? `${start.replace(' ', 'T')}Z` : start;
  const date = new Date(raw || '');
  const appointmentId = toPositiveInt(metadata.appointment_id);
  if (!Number.isFinite(date.getTime())) return appointmentId ? `Cita #${appointmentId}` : null;
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('es-ES', { timeZone: metadata.appointment_timezone || timezone,
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    formatter = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid',
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  }
  return `Cita ${formatter.format(date)}${appointmentId ? ` · #${appointmentId}` : ''}`;
}

function buildAppointmentStatusDescription(event, { appointment = null, timezone = 'Europe/Madrid' } = {}) {
  const metadata = event?.metadata && typeof event.metadata === 'object' ? event.metadata : {};
  const previousLabel = appointmentStatusLabel(historicalStatus(metadata.previous_status, metadata));
  const nextLabel = appointmentStatusLabel(historicalStatus(metadata.new_status, metadata));
  const transition = previousLabel && nextLabel
    ? `${previousLabel} → ${nextLabel}`
    : (nextLabel || 'Estado actualizado');
  const reference = appointmentReference(metadata, appointment, timezone);
  return `${appointmentStatusSourceLabel(event)} · ${transition}.${reference ? `\n${reference}` : ''}`;
}

function historicalStatus(status, metadata) {
  const normalized = cleanString(status)?.toLowerCase() || null;
  return normalized === 'completada' && Number(metadata.care_lifecycle_version) !== 2 ? 'ha_acudido' : normalized;
}

function serializeAppointmentStatusActivity(event, { patientId = null, leadId = null, actorName = 'Sistema', appointment = null, timezone = 'Europe/Madrid' } = {}) {
  const metadata = event?.metadata && typeof event.metadata === 'object' ? event.metadata : {};
  if (event.event_type === APPOINTMENT_COMPONENT_EVENT_TYPE) return {
    id: `appointment-component-event-${event.id}`, citaId: String(metadata.component_appointment_id), fecha: event.occurred_at || event.created_at,
    tipo: 'appointment_clinical_component_linked', titulo: 'Extracción PRP vinculada a su cita principal',
    descripcion: 'Se han relacionado las dos reservas existentes. No se ha registrado una intervención, un programa, un cobro ni una firma.',
    icono: 'heroicons_outline:link', color: 'info', usuarioNombre: actorName,
  };
  if (event.event_type === APPOINTMENT_PROGRAM_EVENT_TYPE) return {
    id: `appointment-program-event-${event.id}`, citaId: String(metadata.appointment_id), fecha: event.occurred_at || event.created_at,
    tipo: 'appointment_program_linked', titulo: ({ unlinked: 'Cita desvinculada del programa', performed: 'Sesión realizada registrada',
      created: 'Cita pasada registrada' })[metadata.session_action] || 'Cita vinculada a un programa',
    descripcion: metadata.session_action ? [metadata.program_name || 'Programa', metadata.session_number && `Sesión ${metadata.session_number}`].filter(Boolean).join(' · ')
      : `${metadata.program_name || 'Programa'} · Sesión ${metadata.session_number}. Se conservan el horario y el estado; no se registra ningún cobro ni consumo.`,
    icono: 'heroicons_outline:link', color: 'info', usuarioNombre: actorName,
  };
  if (event.event_type === 'appointment_care_changed') return {
    id: `appointment-care-${event.id}`, citaId: String(metadata.appointment_id), fecha: event.occurred_at || event.created_at,
    tipo: 'appointment_care_changed', titulo: metadata.action === 'arrival_corrected' ? 'Llegada corregida' : metadata.action === 'arrive' ? 'Llegada registrada' : 'Cita iniciada',
    descripcion: metadata.action === 'arrive' ? 'El paciente ha llegado. La cita todavía no ha finalizado.' : 'Se ha abierto la atención clínica de esta cita.',
    icono: 'heroicons_outline:user', color: 'info', usuarioNombre: actorName,
  };
  if (event.event_type === APPOINTMENT_IMPORT_EVENT_TYPE) {
    return { id: `appointment-import-event-${event.id}`,
      ...(patientId !== null ? { pacienteId: String(patientId) } : {}), ...(leadId !== null ? { leadId: String(leadId) } : {}),
      fecha: event.occurred_at || event.created_at, tipo: 'appointment_import_resolved',
      titulo: metadata.mode === 'resources' ? 'Cabina y profesional revisados' : metadata.classification === 'historical_reference' ? 'Servicio de origen conservado' : 'Tratamiento importado revisado',
      descripcion: metadata.mode === 'resources'
        ? 'Se han confirmado la cabina y el profesional de la cita importada. Se conservan el horario y la configuración de avisos.'
        : metadata.classification === 'historical_reference'
        ? 'Se ha conservado el servicio reservado como referencia histórica sin tarifa. No acredita administración ni aprobación clínica.'
        : metadata.mode === 'no_treatment'
        ? 'Se ha confirmado una visita sin tratamiento. Se conservan el horario y la configuración de avisos.'
        : 'Se ha vinculado un tratamiento del catálogo. Se conservan el horario y la configuración de avisos.',
      icono: 'heroicons_outline:clipboard-document-check', color: 'info', citaId: String(metadata.appointment_id),
      usuarioId: event.actor_user_id ? String(event.actor_user_id) : 'system', usuarioNombre: actorName || 'Sistema',
      detalles: { ...metadata, source: event.source || null } };
  }
  if (event.event_type === APPOINTMENT_STAFF_EVENT_TYPE) {
    const names = (metadata.additional_staff || []).map(person => cleanString(person.name)).filter(Boolean);
    return { id: `appointment-staff-event-${event.id}`,
      ...(patientId !== null ? { pacienteId: String(patientId) } : {}), ...(leadId !== null ? { leadId: String(leadId) } : {}),
      fecha: event.occurred_at || event.created_at, tipo: 'appointment_staff_changed', titulo: 'Personal de apoyo actualizado',
      descripcion: names.length ? `Apoyo: ${names.join(', ')}. Se conservan el horario y el estado de la cita.`
        : 'Se ha actualizado el apoyo de la cita, sin cambiar su horario ni estado.',
      icono: 'heroicons_outline:user-group', color: 'info', citaId: String(metadata.appointment_id),
      usuarioId: event.actor_user_id ? String(event.actor_user_id) : 'system', usuarioNombre: actorName || 'Sistema',
      detalles: { ...metadata, source: event.source || null } };
  }
  const newStatus = historicalStatus(metadata.new_status, metadata);
  const appointmentId = toPositiveInt(metadata.appointment_id);
  const typeByStatus = {
    info_enviada: 'appointment_info_sent',
    info_confirmada: 'appointment_confirmed',
    recordatorio_enviado: 'appointment_reminder_sent',
    recordatorio_confirmado: 'appointment_confirmed',
    cambio_solicitado: 'appointment_change_requested',
    ha_acudido: 'appointment_arrived',
    en_atencion: 'appointment_care_started',
    completada: 'appointment_completed',
    cancelada: 'appointment_cancelled',
    no_asistio: 'appointment_no_show',
    reprogramada: 'appointment_rescheduled',
  };
  return {
    id: `appointment-status-event-${event.id}`,
    ...(patientId !== null ? { pacienteId: String(patientId) } : {}),
    ...(leadId !== null ? { leadId: String(leadId) } : {}),
    fecha: event.occurred_at || event.created_at,
    tipo: typeByStatus[newStatus] || 'appointment_status_changed',
    titulo: appointmentStatusTitle(newStatus),
    descripcion: buildAppointmentStatusDescription(event, { appointment, timezone }),
    icono: appointmentStatusIcon(newStatus),
    color: appointmentStatusColor(newStatus),
    ...(appointmentId ? { citaId: String(appointmentId) } : {}),
    usuarioId: event.actor_user_id ? String(event.actor_user_id) : 'system',
    usuarioNombre: actorName || 'Sistema',
    detalles: {
      ...metadata,
      estado: newStatus,
      source: event.source || null,
      sourceLabel: appointmentStatusSourceLabel(event),
    },
  };
}

async function recordAppointmentStatusChange({
  appointment,
  previousStatus,
  newStatus,
  actorUserId = null,
  source = 'agenda',
  metadata = {},
  occurredAt = new Date(),
  transaction = null,
  eventModel = require('../../models').PatientOperationalEvent,
  recordUnchanged = false,
  administrativeRestore = false,
}) {
  if (!eventModel || !appointment) return null;
  const appointmentId = toPositiveInt(appointment.id_cita || appointment.id);
  const patientId = toPositiveInt(appointment.paciente_id || appointment.patient_id);
  const clinicId = toPositiveInt(appointment.clinica_id || appointment.clinic_id);
  const previous = cleanString(previousStatus)?.toLowerCase() || null;
  const next = cleanString(newStatus)?.toLowerCase() || null;
  if (!appointmentId || !clinicId || !next || previous === next && !recordUnchanged) return null;

  if (administrativeRestore !== true && require('../lib/status-catalog').hasAttendedAppointment({ estado: next }) && [66, 72, 77].includes(clinicId)) {
    await require('./temporaryPatientDirection.service').observeAppointment(appointment, { transaction });
  }

  return eventModel.create({
    patient_id: patientId,
    clinic_id: clinicId,
    actor_user_id: toPositiveInt(actorUserId),
    event_type: APPOINTMENT_STATUS_EVENT_TYPE,
    source: cleanString(source) || 'clinicaclick',
    channel: null,
    metadata: {
      ...metadata,
      care_lifecycle_version: 2,
      appointment_id: appointmentId,
      appointment_start: appointment.inicio || null,
      appointment_timezone: appointment.clinica ? require('../lib/availability-calendar').resolveClinicTimezone(appointment.clinica) : null,
      previous_status: previous,
      new_status: next,
    },
    occurred_at: occurredAt,
  }, { transaction });
}

module.exports = {
  APPOINTMENT_STATUS_EVENT_TYPE,
  APPOINTMENT_STAFF_EVENT_TYPE,
  APPOINTMENT_IMPORT_EVENT_TYPE,
  APPOINTMENT_PROGRAM_EVENT_TYPE,
  APPOINTMENT_COMPONENT_EVENT_TYPE,
  appointmentStatusLabel,
  serializeAppointmentStatusActivity,
  recordAppointmentStatusChange,
};
