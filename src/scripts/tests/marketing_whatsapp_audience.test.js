'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, patientDecision } = require('../../services/marketingWhatsappAudience.service');

const patient = { id_paciente: 1, clinica_id: 72, telefono_movil: '+34 600 000 001' };
const row = { id: 1, paciente_id: 1, clinica_id: 72, phone: '+34 600 000 001', selected: true, status: 'ready' };
const no = [{ flag: 'NO', created_at: '2026-11-24T00:00:00Z' }];
const yes = [{ id: 4, answer: 'yes', date: '2026-11-26T00:00:00Z' }];
const now = new Date('2026-12-03T08:00:00Z');
function evidence() {
  return {
    owners: new Map([['72:34600000001', [patient]]]),
    history: new Map(), documents: new Map(), attestations: new Map(),
    incidents: new Set(), rejected: new Set(), channelRefusals: new Set(),
    optOutByPhone: new Map(), optOutByPatient: new Map(),
  };
}

function assess(rows, facts, options = {}) {
  return evaluate(rows, facts, { clinicId: 72, now, ...options });
}

test('requires positive evidence and preserves the historical negative unless a later explicit choice is verified', () => {
  assert.equal(patientDecision(patient, {}), 'no_evidence');
  assert.equal(patientDecision(patient, { history: no }), 'historical_refusal');
  assert.equal(patientDecision(patient, { history: no, documents: yes }), null);
  assert.equal(patientDecision(patient, { history: no, documents: [{ ...yes[0], date: '2026-11-22' }] }), 'historical_refusal');
  assert.equal(patientDecision(patient, { history: no, documents: [...yes, { id: 5, answer: 'no', date: '2026-11-29' }] }), 'signed_refusal');
});

test('an attestation requires the originating affirmative evidence and does not erase a historical negative', () => {
  const attestations = [{ clinic_id: 72, actor_user_id: 4, source: 'clinic_historical_attestation', metadata: {
    attestation_ref: 'bs-medical-commercial-channels-2026-11-25', channels: ['whatsapp'],
    original_evidence: { kind: 'clinic_cloud_marketing_yes', id: 14 },
  } }];
  assert.equal(patientDecision(patient, { attestations }), 'no_evidence');
  assert.equal(patientDecision(patient, { attestations, history: [{ id: 14, flag: 'SI' }] }), null);
  assert.equal(patientDecision(patient, { attestations, history: [{ id: 14, flag: 'SI' }, ...no] }), 'historical_refusal');
});

test('a later channel opt-out or an incident wins over a prior positive decision without changing the email row', () => {
  const facts = evidence();
  facts.documents.set('72:1', yes);
  assert.equal(assess([row], facts).stats.recipients, 1);
  facts.optOutByPhone.set('72:34600000001', [{ scope: 'whatsapp_channel' }]);
  assert.equal(assess([row], facts).reasons.get(1), 'channel_opt_out');
  facts.optOutByPhone.clear();
  facts.incidents.add(1);
  assert.equal(assess([row], facts).reasons.get(1), 'incident');
  assert.equal(row.selected, true);
});

test('a conflicting shared phone is held even when only the positive patient is selected', () => {
  const facts = evidence();
  facts.documents.set('72:1', yes);
  facts.history.set('72:2', no);
  facts.owners.get('72:34600000001').push({ ...patient, id_paciente: 2 });
  assert.equal(assess([row], facts).reasons.get(1), 'shared_mobile');
});

test('same endpoint is counted once, and provider or local send bindings preclude reattempts', () => {
  const facts = evidence();
  facts.documents.set('72:1', yes);
  const duplicate = { ...row, id: 2, phone: '600000001' };
  assert.deepEqual(assess([row, duplicate], facts).stats, { calculated_at: now.toISOString(), selected: 2, unique_mobiles: 1,
    recipients: 1, excluded: 1, exclusions: { duplicate_mobile: 1 }, unpriced: 0 });
  for (const binding of [{ provider_message_id: 'mock-wamid' }, { app_message_id: 10, dispatch_status: 'queued' }]) {
    const claimed = { ...row, ...binding };
    assert.equal(assess([claimed, duplicate], facts).stats.recipients, 0);
    assert.equal(assess([claimed], facts, { inFlightId: 1 }).stats.recipients, 1);
  }
});

test('a list attestation covers an external contact only if the clinic has no matching patient', () => {
  const facts = evidence();
  const imported = { ...row, paciente_id: null };
  assert.equal(assess([imported], facts, { externalConsent: true }).reasons.get(1), 'no_evidence');
  facts.owners.clear();
  assert.equal(assess([imported], facts, { externalConsent: true }).stats.recipients, 1);
  assert.equal(assess([imported], facts).reasons.get(1), 'no_evidence');
});
