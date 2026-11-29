'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { evaluate } = require('../../services/leadAutoReplySendHours.service');

const clinicId = 72;
const db = {
  Clinica: { findByPk: async () => ({ id_clinica: clinicId, configuracion: { timezone: 'Europe/Madrid' } }) },
  ClinicaHorario: { findAll: async () => [{ dia_semana: 1, hora_inicio: '09:00', hora_fin: '20:00', activo: true }] },
};

test('only a recent inbound from the closed period can get a night reply', async () => {
  const now = new Date('2026-11-29T21:03:00Z');
  const check = (receivedAt, extra = {}) => evaluate({ db, clinicId, now, receivedAt: Date.parse(receivedAt),
    allowFreshOutside: true, ...extra });
  assert.deepEqual(await check('2026-11-29T07:48:00Z'), { allowed: false });
  assert.deepEqual(await check('2026-11-29T21:01:00Z'), { allowed: true });
  assert.deepEqual(await check('2026-11-29T21:01:00Z', { allowFreshOutside: false }), { allowed: false });
  assert.deepEqual(await check('2026-11-29T21:04:00Z'), { allowed: false });
});

test('pending messages wait for the next safe opening within their channel deadline', async () => {
  const request = { db, clinicId, now: new Date('2026-11-29T21:03:00Z'), findOpening: true };
  const later = await evaluate(request);
  assert.equal(later.allowed, false);
  assert.equal(later.waitUntil.toISOString(), '2026-11-30T08:00:00.000Z');
  const expired = await evaluate({ ...request, expiresAt: '2026-11-30T07:48:00.000Z' });
  assert.deepEqual(expired, { allowed: false });
  assert.deepEqual(await evaluate({ ...request, now: later.waitUntil }), { allowed: true });
});
