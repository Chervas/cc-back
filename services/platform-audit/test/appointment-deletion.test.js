'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pack, unpack, keyFor } = require('../src/event');
const { criteriaFor, cursorCodec } = require('../src/view-contract');
const { refFor, signRequest: signRead } = require('../src/reader-protocol');
const { signRequest: signWrite, resultFor } = require('../src/writer-protocol');
const { readBatch } = require('../src/reader');
const { ACCOUNT, KEY_ARN } = require('../src/s3');

function event() {
  return { version: 33, eventId: randomUUID(), correlationId: randomUUID(), occurredAt: '2026-12-02T18:44:12.123Z',
    action: 'appointment.deleted', stage: 'completed', outcome: 'success', reason: 'cancelled_appointment_removed',
    actor: { type: 'user', id: '12' }, sessionRef: randomUUID(), scope: { type: 'clinic', id: '72' },
    resource: { type: 'appointment', id: '90' }, previousStatus: 'cancelada', capturePolicy: 'appointment-deletion-v1' };
}

test('clinic and appointment filters extend the audit contract without changing old criteria or allowing cursor substitution', () => {
  const original = { from: '2026-12-02', to: '2026-12-02', action: null, userId: '12' };
  assert.deepEqual(criteriaFor(original), original);
  const criteria = { ...original, action: 'appointment.deleted', clinicId: '72', appointmentId: '90' };
  assert.deepEqual(criteriaFor(criteria), criteria);
  for (const patch of [{ clinicId: '0' }, { appointmentId: '90x' }, { appointmentId: 90 }, { patientId: 'unknown' }]) {
    assert.throws(() => criteriaFor({ ...criteria, ...patch }));
  }
  const actorId = '1', sessionRef = randomUUID(), started = Date.parse('2026-12-02T18:44:12.123Z');
  const codec = cursorCodec(randomBytes(32));
  const state = { actorId, sessionRef, criteria, snapshot: new Date(started).toISOString(), expiresAt: started + 600000,
    lastAt: new Date(started).toISOString(), lastId: randomUUID() };
  const cursor = codec.seal(state);
  assert.deepEqual(codec.open(cursor, actorId, sessionRef, criteria, started + 50), state);
  assert.throws(() => codec.open(cursor, actorId, sessionRef, { ...criteria, clinicId: '73' }, started + 50));
});

test('appointment deletion has a signed writer receipt and a version-verified reader response without clinical content', async () => {
  const value = event();
  const row = pack(value);
  assert.deepEqual(unpack(row).event, value);
  for (const patch of [{ patientId: '9' }, { title: 'private' }, { outcome: 'error' },
    { previousStatus: 'pendiente' }, { scope: { type: 'group', id: '72' } }, { actor: { type: 'job', id: '12' } }]) {
    assert.throws(() => pack({ ...value, ...patch }));
  }
  const ref = { key: keyFor(row), digest: row.digest, versionId: 'owned-version-v33' };
  assert.match(ref.key, /^app\/platform\/v33\//);
  assert.throws(() => refFor({ ...ref, key: ref.key.replace('/v33/', '/v35/') }, 'confirmed'));
  const privateKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  const options = { keyId: 'fixture', privateKey };
  const { input: write } = signWrite({ version: 1, sourceRoleArn: `arn:aws:iam::${ACCOUNT}:role/fixture-runtime`,
    records: [{ body: row.body, digest: row.digest }] }, options);
  const acknowledged = { eventId: value.eventId, digest: row.digest, status: 'delivered', receipt: ref };
  assert.deepEqual(resultFor(write, { version: 1, requestId: write.requestId, batch: { version: 1, results: [acknowledged] } }).batch.results[0], acknowledged);
  const { input: read } = signRead({ mode: 'confirmed', actorId: '1', sessionRef: randomUUID(), refs: [ref] }, options);
  const result = await readBatch(read, { send: async command => {
    assert.equal(command.input.VersionId, ref.versionId);
    return { ContentLength: Buffer.byteLength(row.body), ContentType: 'application/json', VersionId: ref.versionId,
      ChecksumSHA256: Buffer.from(row.digest, 'hex').toString('base64'), ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: KEY_ARN, Body: Readable.from([row.body]) };
  } });
  assert.deepEqual(result.results[0], { status: 'verified', receipt: ref, body: row.body });
});
