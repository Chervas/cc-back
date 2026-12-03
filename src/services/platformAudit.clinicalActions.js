'use strict';

const { randomUUID } = require('node:crypto');
const { UUID } = require('../../services/platform-audit/src/event');
const { definitions, versionForAction } = require('../../services/platform-audit/src/clinical-action-contract');
const { createRepository } = require('./platformAudit.repository');

function enabled(value = process.env.PLATFORM_AUDIT_CLINICAL_ACTIONS_ENABLED) {
  if (![undefined, '', 'false', 'true'].includes(value)) throw Error('clinical_action_audit_invalid_configuration');
  return value === 'true';
}

function accessEnabled(value = process.env.PLATFORM_AUDIT_CLINICAL_ACCESS_ENABLED) {
  if (![undefined, '', 'false', 'true'].includes(value)) throw Error('clinical_access_audit_invalid_configuration');
  return value === 'true';
}

function scheduleEnabled(value = process.env.PLATFORM_AUDIT_SCHEDULE_ENABLED) {
  if (![undefined, '', 'false', 'true'].includes(value)) throw Error('schedule_audit_invalid_configuration');
  return value === 'true';
}

function requestActor(req) {
  return { type: 'user', id: req.userData?.userId, sessionRef: req.authSession?.id };
}

function consentChannelActor(channel) {
  return { type: channel === 'tablet' ? 'consent_tablet' : 'consent_link' };
}

async function record({ db, transaction, actor, action, clinicId, resourceId, patientId, appointmentId = null,
  previousStatus = null, nextStatus = null, correlationId = randomUUID(), sequence = 0 }) {
  const version = versionForAction(action);
  if (!version) throw Error('clinical_action_audit_action_invalid');
  if (!(version === 36 ? scheduleEnabled() : version === 35 ? accessEnabled() : enabled())) return;
  if (!transaction) throw Error('clinical_action_audit_requires_transaction');
  const sessionRef = typeof actor?.sessionRef === 'string' && UUID.test(actor.sessionRef) ? actor.sessionRef : null;
  return createRepository(db.PlatformAuditEvent).append({
    version, eventId: randomUUID(), correlationId, sequence, occurredAt: new Date().toISOString(),
    action, stage: 'completed', outcome: 'success', actor: { type: actor?.type, id: actor?.id == null ? null : String(actor.id) },
    sessionRef, scope: clinicId == null ? { type: 'platform', id: null } : { type: 'clinic', id: String(clinicId) },
    resource: { type: definitions[action][0], id: String(resourceId) },
    patientId: patientId == null ? null : String(patientId), appointmentId: appointmentId == null ? null : String(appointmentId),
    previousStatus, nextStatus, capturePolicy: 'clinical-mutation-v1',
  }, { transaction });
}

function recordAppointment({ db, transaction, actor, action, appointment, previousStatus = null,
  nextStatus = null, correlationId, sequence }) {
  return record({ db, transaction, actor, action, clinicId: appointment.clinica_id, resourceId: appointment.id_cita,
    patientId: appointment.paciente_id, appointmentId: appointment.id_cita, previousStatus, nextStatus, correlationId, sequence });
}

function recordAppointmentStatus({ db, transaction, actor, appointment, previousStatus }) {
  if (previousStatus === appointment.estado) return;
  const action = actor.type === 'job' ? 'appointment.automation_status_changed' : 'appointment.status_changed';
  return recordAppointment({ db, transaction, actor, action,
    appointment, previousStatus, nextStatus: appointment.estado });
}

function recordConsent({ db, transaction, actor, action, document, previousStatus = null, nextStatus = null }) {
  return record({ db, transaction, actor, action, clinicId: document.clinica_id, resourceId: document.id,
    patientId: document.paciente_id, appointmentId: document.cita_id ?? null, previousStatus, nextStatus });
}

function recordConsentPackage({ db, transaction, actor, action, consentPackage }) {
  return record({ db, transaction, actor, action, clinicId: consentPackage.clinica_id, resourceId: consentPackage.id,
    patientId: consentPackage.paciente_id, appointmentId: consentPackage.cita_id ?? null });
}

async function recordAvailabilityScopes({ db, transaction, actor, scopes, undo = false }) {
  if (!scheduleEnabled()) return;
  const correlationId = randomUUID();
  const seen = new Set();
  for (const { kind, doctorId, clinicId } of scopes) {
    const action = undo ? 'schedule.staff_change_undone'
      : kind === 'bloqueo' ? 'schedule.staff_blocks_changed' : 'schedule.staff_hours_changed';
    const key = JSON.stringify([doctorId, clinicId, action]);
    if (seen.has(key)) continue;
    await record({ db, transaction, actor, action, clinicId, resourceId: doctorId, correlationId, sequence: seen.size });
    seen.add(key);
  }
}

module.exports = { enabled, accessEnabled, scheduleEnabled, requestActor, consentChannelActor, record, recordAppointment, recordAppointmentStatus,
  recordAvailabilityScopes,
  recordConsent, recordConsentPackage };
