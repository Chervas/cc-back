'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { supersededPhoneIds } = require('../../services/whatsappPermissionInventory.service');

function phone(id, options = {}) {
  const { stop, number = '+34 600 000 100', ...fields } = options;
  const row = { id, isActive: true, phoneNumberId: String(1000 + id), wabaId: String(2000 + id),
    whatsappAuthorizationId: String(3000 + id), metaAssetName: number, assignmentScope: 'clinic', clinicaId: 7,
    additionalData: { registration: { status: 'registered' } }, ...fields };
  if (stop) row.additionalData.whatsappManualDisconnect = { state: stop, phoneId: row.phoneNumberId,
    wabaId: row.wabaId, localAuthorizationId: row.whatsappAuthorizationId };
  return row;
}

test('only hides completed withdrawals superseded by a registered number of the same owner', () => {
  const old = phone(1, { stop: 'disconnected' });
  const active = phone(2, { number: '0034 600-000-100' });
  const pending = phone(3, { stop: 'pending' });
  const other = phone(4, { stop: 'disconnected', number: '+34 600 000 200' });
  assert.deepEqual([...supersededPhoneIds([active, other, pending, old])], [1]);
  active.additionalData.whatsappHealth = { state: 'disconnected', reason_code: 'provider_phone_unavailable' };
  assert.deepEqual([...supersededPhoneIds([old, active])], [1]);
  assert.deepEqual([...supersededPhoneIds([old, phone(2, { stop: 'disconnected' })])], [1]);
});

test('an unrelated, ambiguous, unregistered or older record cannot supersede a number', () => {
  const old = phone(10, { stop: 'disconnected' });
  for (const candidate of [
    phone(2), phone(11, { clinicaId: 8 }), phone(11, { assignmentScope: 'group', grupoClinicaId: 7 }),
    phone(11, { isActive: false }), phone(11, { stop: 'pending' }), phone(11, { whatsappAuthorizationId: null }),
    phone(11, { additionalData: { activationState: 'awaiting_activation' } }),
    phone(11, { additionalData: { registration: { status: 'registered' }, whatsappArchive: { archivedAt: '2026-10-01' } } }),
  ]) assert.equal(supersededPhoneIds([old, candidate]).size, 0);
  const newer = phone(11);
  old.additionalData.whatsappManualDisconnect.wabaId = 'previous-binding';
  assert.equal(supersededPhoneIds([old, newer]).size, 0);
});

test('group replacements stay within the same group, including when a clinic has the same number', () => {
  const group = { assignmentScope: 'group', grupoClinicaId: 4, clinicaId: null };
  const retired = phone(1, { ...group, stop: 'disconnected' });
  assert.equal(supersededPhoneIds([retired, phone(2), phone(3, { ...group, grupoClinicaId: 5 })]).size, 0);
  assert.deepEqual([...supersededPhoneIds([retired, phone(4, group)])], [1]);
});
