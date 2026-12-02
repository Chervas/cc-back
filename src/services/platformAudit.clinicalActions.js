'use strict';

const { randomUUID } = require('node:crypto');
const { UUID } = require('../../services/platform-audit/src/event');
const { definitions } = require('../../services/platform-audit/src/clinical-action-contract');
const { createRepository } = require('./platformAudit.repository');

function enabled(value = process.env.PLATFORM_AUDIT_CLINICAL_ACTIONS_ENABLED) {
  if (![undefined, '', 'false', 'true'].includes(value)) throw Error('clinical_action_audit_invalid_configuration');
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
  if (!enabled()) return;
  if (!transaction || !Object.hasOwn(definitions, action)) throw Error('clinical_action_audit_requires_transaction');
  const sessionRef = typeof actor?.sessionRef === 'string' && UUID.test(actor.sessionRef) ? actor.sessionRef : null;
  return createRepository(db.PlatformAuditEvent).append({
    version: 34, eventId: randomUUID(), correlationId, sequence, occurredAt: new Date().toISOString(),
    action, stage: 'completed', outcome: 'success', actor: { type: actor?.type, id: actor?.id == null ? null : String(actor.id) },
    sessionRef, scope: { type: 'clinic', id: String(clinicId) }, resource: { type: definitions[action][0], id: String(resourceId) },
    patientId: String(patientId), appointmentId: appointmentId == null ? null : String(appointmentId),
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
  return recordAppointment({ db, transaction, actor, action: 'appointment.status_changed',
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

module.exports = { enabled, requestActor, consentChannelActor, record, recordAppointment, recordAppointmentStatus,
  recordConsent, recordConsentPackage };
