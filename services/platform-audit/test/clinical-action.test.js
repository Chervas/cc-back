'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { pack, unpack, keyFor } = require('../src/event');
const { refFor } = require('../src/reader-protocol');
const { criteriaFor, cursorCodec } = require('../src/view-contract');
const { CLINICAL_ACTIONS, CLINICAL_CONFIGURATION_TYPES, definitions, versionForAction } = require('../src/clinical-action-contract');

function clinicalAction(action = 'consent.signed') {
  const [type, [actorType]] = definitions[action];
  const changesState = ['appointment.status_changed', 'appointment.automation_status_changed'].includes(action);
  return {
    version: versionForAction(action), eventId: randomUUID(), correlationId: randomUUID(), sequence: 0,
    occurredAt: '2026-12-02T18:14:21.000Z', action, stage: 'completed', outcome: 'success',
    actor: { type: actorType, id: actorType === 'user' ? '18' : actorType === 'job' ? 'appointment_automation' : null },
    sessionRef: actorType === 'user' ? randomUUID() : null,
    scope: type === 'consent_catalog' ? { type: 'platform', id: null } : { type: 'clinic', id: '4' },
    resource: { type, id: '21' }, patientId: type === 'patient' ? '21' : CLINICAL_CONFIGURATION_TYPES.includes(type) ? null : '5',
    appointmentId: type === 'appointment' ? '21' : null,
    previousStatus: changesState ? 'pendiente' : null, nextStatus: changesState ? 'cancelada' : null, capturePolicy: 'clinical-mutation-v1',
  };
}

test('all supported clinical actions have canonical round trips and valid external receipt paths', () => {
  for (const action of CLINICAL_ACTIONS) {
    const value = clinicalAction(action);
    const row = pack(value);
    assert.deepEqual(unpack(row).event, value);
    const ref = { key: keyFor(row), digest: row.digest, versionId: 'owned-version' };
    assert.deepEqual(refFor(ref, 'confirmed'), ref);
    assert.throws(() => refFor({ ...ref, key: ref.key.replace(`/v${value.version}/`, '/v37/') }, 'confirmed'));
    assert.equal(criteriaFor({ from: '2026-12-02', to: '2026-12-02', userId: null, action }).action, action);
  }
});

test('consent channel cannot impersonate a staff user or store signatures, explanations or raw tokens', () => {
  const value = { ...clinicalAction(), actor: { type: 'consent_tablet', id: null }, sessionRef: null,
    previousStatus: 'viewed', nextStatus: 'signed' };
  assert.deepEqual(pack(value).event, value);
  for (const patch of [{ sessionRef: randomUUID() }, { actor: { type: 'consent_tablet', id: '18' } },
    { action: 'consent.revoked' }, { resource: { type: 'patient', id: '21' } }, { signature: 'fictional' },
    { nextStatus: 'confidential text' }, { sequence: -1 }, { sequence: 4294967296 }]) {
    assert.throws(() => pack({ ...value, ...patch }));
  }
  const child = clinicalAction('appointment.deleted_with_patient');
  assert.throws(() => pack({ ...child, appointmentId: '22' }));
  assert.throws(() => pack({ ...clinicalAction('appointment.status_changed'), nextStatus: 'pendiente' }));
});

test('access and configuration events identify the resource and reject older schemas and out-of-scope data', () => {
  const global = clinicalAction('consent.global_template_created');
  assert.throws(() => pack({ ...global, version: 34 }));
  assert.throws(() => pack({ ...global, scope: { type: 'clinic', id: '4' } }));
  assert.throws(() => pack({ ...global, patientId: '4' }));
  const job = clinicalAction('appointment.automation_status_changed');
  assert.throws(() => pack({ ...job, actor: { type: 'job', id: 'arbitrary_actor' } }));
  assert.throws(() => pack({ ...job, actor: { type: 'user', id: '4' } }));
});

test('signed cursor binds clinic, patient, appointment and consent criteria', () => {
  const criteria = criteriaFor({ from: '2026-12-02', to: '2026-12-02', userId: null,
    action: 'consent.signed', clinicId: '4', patientId: '5', appointmentId: '11', consentId: '21' });
  const now = Date.parse('2026-12-02T18:15:21.000Z');
  const value = { actorId: '18', sessionRef: randomUUID(), criteria, snapshot: new Date(now).toISOString(),
    expiresAt: now + 50000, lastAt: '2026-12-02T18:14:21.000Z', lastId: randomUUID() };
  const cursor = cursorCodec(randomBytes(32));
  const token = cursor.seal(value);
  assert.deepEqual(cursor.open(token, value.actorId, value.sessionRef, criteria, now), value);
  for (const key of ['clinicId', 'patientId', 'appointmentId', 'consentId']) {
    assert.throws(() => cursor.open(token, value.actorId, value.sessionRef, { ...criteria, [key]: '99' }, now));
  }
});
