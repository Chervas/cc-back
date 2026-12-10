'use strict';

const { careState, hasCompletedAppointmentCare } = require('./appointment-care');
const { hasAttendedAppointment } = require('./status-catalog');

const GOOGLE_CRM_MILESTONE_MAX_AGE_MS = 7 * 86400000;

const APPOINTMENT_EVENTS = Object.freeze({
  schedule: /^appointment-([1-9][0-9]*)$/,
  appointment_attended: /^appointment-([1-9][0-9]*)-attended$/,
  treatment_completed: /^appointment-([1-9][0-9]*)-treatment-completed$/,
});
const CARE_EVENT_FIELDS = Object.freeze(['estado', 'inicio', 'paciente_id', 'tratamiento_id', 'tipo_cita', 'es_provisional',
  'arrived_at', 'care_started_at', 'care_completed_at', 'care_schedule_start', 'care_legacy_attendance']);

function googleAppointmentId({ eventName, eventId }) {
  const identifier = Number(APPOINTMENT_EVENTS[eventName]?.exec(eventId || '')?.[1]);
  return Number.isSafeInteger(identifier) && identifier > 0 ? identifier : null;
}

function currentGoogleCareEventTime(appointment, eventName) {
  if (!appointment?.paciente_id || appointment.es_provisional || !hasAttendedAppointment(appointment)) return null;
  const care = careState(appointment);
  if (care.legacy_attendance || !care.arrived_at) return null;
  if (eventName === 'appointment_attended') return care.arrived_at;
  const treatment = Number(appointment.tratamiento_id) > 0 || appointment.tipo_cita === 'primera_con_trat';
  return eventName === 'treatment_completed' && treatment && hasCompletedAppointmentCare(appointment)
    ? care.completed_at : null;
}

function matchesGoogleCareEvent(appointment, milestone) {
  const eventTime = currentGoogleCareEventTime(appointment, milestone.eventName);
  return !!eventTime && Math.floor(+new Date(eventTime) / 1000) === Math.floor(+new Date(milestone.occurredAt) / 1000);
}

function googleArrivalDeliverySchedule(eventName, deliverAfter) {
  if (eventName !== 'appointment_attended' || deliverAfter == null) return {};
  const deadline = +new Date(deliverAfter);
  if (!Number.isFinite(deadline)) throw Error('google_arrival_undo_deadline_invalid');
  // JobRequests stores whole seconds. Round up to keep the full undo window.
  return { status: 'waiting', nextRunAt: new Date(Math.ceil(deadline / 1000) * 1000) };
}

module.exports = { APPOINTMENT_EVENTS, CARE_EVENT_FIELDS, GOOGLE_CRM_MILESTONE_MAX_AGE_MS,
  googleAppointmentId, currentGoogleCareEventTime, matchesGoogleCareEvent, googleArrivalDeliverySchedule };
