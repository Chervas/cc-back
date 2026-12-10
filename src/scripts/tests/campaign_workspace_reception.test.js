'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { destinationKey, destinationIdentifier, loadWebReceiptEvidence, combineReceptionEvidence } = require('../../services/campaignWorkspaceReception.service');
const now = new Date('2026-09-10T10:00:00Z');
const campaign = { id: 'g:1:2', assigned: true, clinicId: 1, destination: 'web', urls: ['https://clinic.example/landing'] };
const event = { clinic_id: 1, 'leadIntake.clinica_id': 1, page_url: campaign.urls[0], created_at: now };
async function load(rows, campaigns = [campaign], inspect = () => {}) {
  return loadWebReceiptEvidence({ models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async options => { inspect(options); return rows; } } },
    campaigns, captureByClinic: new Map([[1, { forms: true }]]), now });
}

test('destination matching ignores advertising parameters, not functional page parameters', () => {
  assert.equal(destinationKey('https://www.clinic.example/landing/?utm_campaign=a&gclid=b#form'), destinationKey(campaign.urls[0]));
  assert.equal(destinationKey('https://www.clinic.example/landing/?cc_meta_campaign_id=30&cc_meta_ad_id=10&fbclid=fictitious'),
    destinationKey(campaign.urls[0]));
  assert.notEqual(destinationKey('https://clinic.example/landing?service=1'), destinationKey('https://clinic.example/landing?service=2'));
  assert.notEqual(destinationKey('https://clinic.example/landing'), destinationKey('http://clinic.example/landing'));
  assert.equal(destinationKey('javascript:alert(1)'), null);
});
test('receipt query is scoped, bounded and projects no patient data', async () => {
  const result = await load([event], [campaign], options => {
    assert.deepEqual(options.where.clinic_id[Op.in], [1]);
    assert.equal(options.where.created_at[Op.between][0].toISOString(), '2026-09-03T10:00:00.000Z');
    assert.deepEqual(options.attributes.slice(0, 3), ['clinic_id', 'page_url', 'created_at']);
    assert.equal(options.attributes[3][0].path, 'payload_json.event_id');
    assert.equal(options.include[0].required, true);
    assert.deepEqual(options.include[0].attributes, ['id', 'clinica_id', 'source', 'external_source', 'event_id',
      'landing_url', 'google_ads_customer_id', 'google_ads_campaign_id']);
  });
  assert.equal(result.get(campaign.id).ready, true);
  assert.deepEqual(result.get(campaign.id).attributedKeys, []);
  assert.equal(JSON.stringify([...result]).includes('clinic.example'), false);
});
test('another clinic, another page or a cross-clinic lead cannot verify this destination', async () => {
  for (const row of [{ ...event, clinic_id: 2, 'leadIntake.clinica_id': 2 }, { ...event, page_url: 'https://clinic.example/contact' },
    { ...event, 'leadIntake.clinica_id': 2 }]) assert.equal((await load([row])).get(campaign.id).checked, false);
});
test('all advertised destinations need their own receipt; no event is not a proven failure', async () => {
  const result = await load([event], [{ ...campaign, urls: [...campaign.urls, 'https://clinic.example/second'] }]);
  assert.equal(result.get(campaign.id).checked, false);
  assert.equal((await load([])).get(campaign.id).checked, false);
});
test('a recent receipt on the exact linked booking form only proves that form in its clinic', async () => {
  const booking = 'https://clinic.example/pedir-hora/?service=1';
  const id = destinationIdentifier(destinationKey(campaign.urls[0]));
  const page = { id, bookingFormDestination: destinationIdentifier(destinationKey(booking)) };
  const pagesByCampaign = new Map([[campaign.id, [page]]]);
  const row = { ...event, page_url: booking + '&utm_source=google' };
  const observe = async (fixture, forms = true) => (await loadWebReceiptEvidence({
    models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async () => [fixture] } },
    campaigns: [campaign], captureByClinic: new Map([[1, { forms }], [2, { forms }]]), pagesByCampaign, now,
  })).get(campaign.id);
  const positive = await observe(row);
  assert.deepEqual(positive.bookingFormReceiptKeys, [id]);
  assert.deepEqual(positive.receivedKeys, []);
  assert.deepEqual(positive.attributedKeys, []);
  assert.equal(positive.ready, false);
  for (const mismatch of [{ page_url: 'https://clinic.example/pedir-hora/?service=2' },
    { clinic_id: 2, 'leadIntake.clinica_id': 2 }, { created_at: new Date('2026-09-01T10:00:00Z') },
    { 'leadIntake.external_source': 'meta_leadgen' }]) {
    assert.equal((await observe({ ...row, ...mismatch })).bookingFormReceiptKeys, undefined);
  }
  assert.equal((await observe(row, false)).bookingFormReceiptKeys, undefined);
});
test('a booking on another page proves only the selected Google campaign and same-site landing', async () => {
  const google = { ...campaign, provider: 'google_ads', account_id: '5369171649', campaign_id: '42' };
  const another = { ...google, id: 'g:1:3', campaign_id: '43' };
  const row = { ...event, page_url: 'https://clinic.example/pedir-cita/', 'leadIntake.external_source': 'wordpress_appointment',
    'leadIntake.landing_url': campaign.urls[0], 'leadIntake.google_ads_customer_id': '5369171649', 'leadIntake.google_ads_campaign_id': '42' };
  const observe = fixture => loadWebReceiptEvidence({ models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async () => [fixture] } },
    campaigns: [google, another], captureByClinic: new Map(), now });
  const result = await observe(row);
  assert.equal(result.get(google.id).ready, true);
  assert.deepEqual(result.get(google.id).attributedKeys, []);
  assert.equal(result.get(another.id).ready, false);
  for (const changes of [{ 'leadIntake.external_source': 'wordpress_elementor' }, { 'leadIntake.landing_url': 'https://elsewhere.example/landing' },
    { 'leadIntake.clinica_id': 2 }, { 'leadIntake.google_ads_customer_id': '1358171649' }, { 'leadIntake.google_ads_campaign_id': null }]) {
    assert.equal((await observe({ ...row, ...changes })).get(google.id).ready, false);
  }
});
test('a booking proves the Meta landing only for the signed receipt and its verified advertising identity', async () => {
  const meta = { ...campaign, id: 'm:30:42', provider: 'meta_ads', account_id: '30', campaign_id: '42' };
  const other = { ...meta, id: 'm:31:42', account_id: '31' };
  const row = { ...event, event_id: 'ccweb-fixture', page_url: 'https://clinic.example/pedir-cita/',
    'leadIntake.id': 8, 'leadIntake.source': 'web', 'leadIntake.external_source': 'wordpress_appointment',
    'leadIntake.landing_url': campaign.urls[0], 'leadIntake.event_id': 'ccweb-fixture' };
  const proof = { lead_intake_id: 8, identity: { version: 2, verified_by: 'workspace_web_inventory', provider: 'meta_ads',
    clinic_id: 1, account_id: '30', campaign_id: '42', intake_config_id: 9, web_fingerprint: 'a'.repeat(64), campaign_binding: 'b'.repeat(64) } };
  const observe = (fixture, proofs = [proof]) => loadWebReceiptEvidence({ models: { LeadIntake: {},
    FormSubmissionEvent: { findAll: async () => [fixture] }, LeadAttributionAudit: { findAll: async query =>
      query.where.lead_intake_id ? proofs : [] } }, campaigns: [meta, other], captureByClinic: new Map(), now });
  const result = await observe(row);
  assert.equal(result.get(meta.id).ready, true);
  assert.equal(result.get(other.id).ready, false);
  for (const fields of [{ event_id: null }, { event_id: 'later-form' }, { 'leadIntake.landing_url': 'https://elsewhere.example/landing' }]) {
    assert.equal((await observe({ ...row, ...fields })).get(meta.id).ready, false);
  }
  for (const proofs of [[], [{ ...proof, identity: { ...proof.identity, clinic_id: 2 } }],
    [proof, { ...proof, identity: { ...proof.identity, account_id: '31' } }]]) {
    assert.equal((await observe(row, proofs)).get(meta.id).ready, false);
  }
});
test('a contact form on another page proves only the original landing and its verified campaign', async () => {
  const google = { ...campaign, provider: 'google_ads', account_id: '5369171649', campaign_id: '42' };
  const meta = { ...campaign, id: 'm:30:42', provider: 'meta_ads', account_id: '30', campaign_id: '42' };
  const otherGoogle = { ...google, id: 'g:1:3', campaign_id: '43' };
  const form = { ...event, event_id: 'first-form', page_url: 'https://clinic.example/contacto/',
    'leadIntake.id': 8, 'leadIntake.source': 'web', 'leadIntake.external_source': 'web',
    'leadIntake.event_id': 'first-form', 'leadIntake.landing_url': google.urls[0],
    'leadIntake.google_ads_customer_id': google.account_id, 'leadIntake.google_ads_campaign_id': google.campaign_id };
  const googleAudit = { lead_intake_id: 8, web_ad_identity: { version: 1, verified_by: 'workspace_web_ad_inventory',
    provider: 'google_ads', clinic_id: 1, account_id: google.account_id, campaign_id: google.campaign_id,
    ad_id: '8', adgroup_id: '9', intake_config_id: 3, web_fingerprint: 'a'.repeat(64), verified_at: now.toISOString() } };
  const metaAudit = { lead_intake_id: 8, identity: { version: 2, verified_by: 'workspace_web_inventory', provider: 'meta_ads',
    clinic_id: 1, account_id: meta.account_id, campaign_id: meta.campaign_id, intake_config_id: 3,
    web_fingerprint: 'a'.repeat(64), campaign_binding: 'b'.repeat(64) } };
  const read = (rows, audits, campaigns = [google, meta, otherGoogle]) => loadWebReceiptEvidence({ models: { LeadIntake: {},
    FormSubmissionEvent: { findAll: async () => rows },
    LeadAttributionAudit: { findAll: async query => query.where.lead_intake_id ? audits : [] } },
    campaigns, captureByClinic: new Map([[1, { forms: true }]]), now });
  const result = await read([form], [googleAudit]);
  assert.equal(result.get(google.id).ready, true);
  assert.deepEqual(result.get(google.id).attributedKeys, [destinationIdentifier(destinationKey(google.urls[0]))]);
  assert.equal(result.get(otherGoogle.id).ready, false);
  assert.equal(result.get(meta.id).ready, false);
  const metaForm = { ...form, 'leadIntake.external_source': 'wordpress_elementor',
    'leadIntake.google_ads_customer_id': null, 'leadIntake.google_ads_campaign_id': null };
  assert.equal((await read([metaForm], [metaAudit])).get(meta.id).ready, true);
  for (const change of [{ event_id: null }, { event_id: 'second-form' }, { page_url: 'https://other.example/contacto/' },
    { 'leadIntake.clinica_id': 2 }, { 'leadIntake.external_source': 'meta_leadgen' },
    { 'leadIntake.landing_url': 'https://clinic.example/otra-oferta' }]) {
    assert.equal((await read([{ ...form, ...change }], [googleAudit])).get(google.id).ready, false);
  }
  assert.equal((await read([form], [])).get(google.id).ready, false);
  assert.equal((await read([form], [googleAudit, metaAudit])).get(google.id).ready, false);

  const sharedPage = { ...form, page_url: google.urls[0], 'leadIntake.landing_url': null };
  const shared = await read([sharedPage], [googleAudit]);
  assert.equal(shared.get(google.id).ready, true);
  assert.equal(shared.get(otherGoogle.id).ready, true);
  assert.equal(shared.get(meta.id).ready, true);
  assert.equal(shared.get(google.id).attributedKeys.length, 1);
  assert.deepEqual(shared.get(otherGoogle.id).attributedKeys, []);
  assert.deepEqual(shared.get(meta.id).attributedKeys, []);
  const repeated = await read([{ ...sharedPage, event_id: 'second-form' }], [googleAudit]);
  assert.equal(repeated.get(google.id).ready, true);
  assert.deepEqual(repeated.get(google.id).attributedKeys, []);
});
test('a WhatsApp receipt proves the exact campaign and page even when the existing lead has a different origin', async () => {
  const google = { ...campaign, provider: 'google_ads', account_id: '1', campaign_id: '2' };
  const samePageOtherCampaign = { ...google, id: 'g:1:3', campaign_id: '3' };
  const legacy = { 'leadIntake.clinica_id': 1, 'leadIntake.page_url': campaign.urls[0], 'leadIntake.source': 'google_ads',
    'leadIntake.source_detail': 'whatsapp_dm', created_at: now,
    campaign: JSON.stringify({ provider: 'google_ads', account_id: '1', campaign_id: '2' }) };
  const linked = { ...legacy, 'leadIntake.page_url': 'https://clinic.example/old', 'leadIntake.source': 'web',
    'leadIntake.source_detail': 'form', destination: destinationIdentifier(destinationKey(campaign.urls[0])) };
  const read = row => loadWebReceiptEvidence({ models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async () => [] }, LeadAttributionAudit: { findAll: async query => {
    assert.equal(query.where['attribution_steps.web_contact_receipt'], 'whatsapp_web');
    assert.deepEqual(query.include[0].where.clinica_id[Op.in], [1]);
    return [row];
  } } }, campaigns: [google, samePageOtherCampaign], now, captureByClinic: new Map() });
  for (const row of [legacy, linked]) {
    const result = await read(row);
    assert.equal(result.get(google.id).ready, true);
    assert.equal(result.get(google.id).attributedKeys.length, 1);
    assert.equal(result.get(samePageOtherCampaign.id).ready, false);
  }
  for (const destination of [null, 'unrecognized', destinationIdentifier('https://clinic.example/old')]) {
    assert.equal((await read({ ...linked, destination })).get(google.id).ready, false);
  }
});

test('only the original phone contact can use the campaign identity of its lead', async () => {
  const meta = { ...campaign, provider: 'meta_ads', account_id: '30', campaign_id: '42' };
  const other = { ...meta, id: 'm:30:43', campaign_id: '43' };
  const eventId = 'original-phone-contact';
  const destination = destinationIdentifier(destinationKey(meta.urls[0]));
  const row = { 'leadIntake.clinica_id': 1, 'leadIntake.id': 8, 'leadIntake.page_url': meta.urls[0],
    'leadIntake.event_id': eventId, 'leadIntake.source': 'web', 'leadIntake.source_detail': 'tel_modal', created_at: now,
    destination, receipt_event: destinationIdentifier(eventId) };
  const proof = { lead_intake_id: 8, identity: { version: 2, verified_by: 'workspace_web_inventory', provider: 'meta_ads',
    clinic_id: 1, account_id: '30', campaign_id: '42', intake_config_id: 9, web_fingerprint: 'a'.repeat(64), campaign_binding: 'b'.repeat(64) } };
  const read = receipt => loadWebReceiptEvidence({ models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async () => [] },
    LeadAttributionAudit: { findAll: async query => query.where.lead_intake_id ? [proof]
      : query.where['attribution_steps.web_contact_receipt'] === 'tel_modal' ? [receipt] : [] } },
    campaigns: [meta, other], captureByClinic: new Map([[1, { phone: true }]]), now });
  const result = await read(row);
  assert.deepEqual(result.get(meta.id).attributedKeys, [destination]);
  assert.equal(result.get(other.id).ready, true);
  assert.deepEqual(result.get(other.id).attributedKeys, []);
  const repeated = await read({ ...row, receipt_event: destinationIdentifier('later-phone-contact') });
  assert.equal(repeated.get(meta.id).ready, true);
  assert.deepEqual(repeated.get(meta.id).attributedKeys, []);
});
test('phone reception accepts the repeat receipt and still reads older audits for original phone leads', async () => {
  const row = { 'leadIntake.clinica_id': 1, 'leadIntake.page_url': 'https://clinic.example/other',
    'leadIntake.source': 'web', 'leadIntake.source_detail': 'web_form', created_at: now,
    destination: destinationIdentifier(destinationKey(campaign.urls[0])) };
  const loadPhone = async row => (await loadWebReceiptEvidence({ models: { LeadIntake: {}, FormSubmissionEvent: { findAll: async () => [] }, LeadAttributionAudit: { findAll: async query =>
    query.where['attribution_steps.web_contact_receipt'] === 'tel_modal' ? [row] : [] } },
    campaigns: [campaign], captureByClinic: new Map([[1, { phone: true }]]), now })).get(campaign.id);
  assert.equal((await loadPhone(row)).ready, true);
  assert.equal((await loadPhone({ ...row, destination: null })).ready, false);
  const legacy = { ...row, destination: null, 'leadIntake.page_url': campaign.urls[0],
    'leadIntake.source_detail': 'tel_modal', 'leadIntake.created_at': now };
  assert.equal((await loadPhone(legacy)).ready, true);
  assert.equal((await loadPhone({ ...legacy, 'leadIntake.created_at': '2026-09-01T10:00:00Z' })).ready, false);
});
test('old and future events are not current evidence; freshness uses server receipt time', async () => {
  for (const date of ['2026-08-01', '2026-09-11', 'invalid']) {
    assert.equal((await load([{ ...event, created_at: date }])).get(campaign.id).ready, false);
  }
});
test('native forms and unassigned shared campaigns never use web reception evidence', async () => {
  const result = await load([], [{ ...campaign, destination: 'native' }, { ...campaign, assigned: false }], () => assert.fail('must not query'));
  assert.equal(result.size, 0);
});
test('mixed campaigns retain web proof and require both reception channels, without inventing a failure for missing receipts', async () => {
  assert.equal((await load([event], [{ ...campaign, destination: 'mixed' }])).get(campaign.id).ready, true);
  const verified = { checked: true, ready: true, configured: true, state: 'verified' };
  const pending = { checked: true, ready: false, configured: true, state: 'pending_confirmation' };
  assert.equal(combineReceptionEvidence([verified, verified]).ready, true);
  assert.equal(combineReceptionEvidence([verified, pending]).state, 'pending_confirmation');
  assert.equal(combineReceptionEvidence([verified, undefined]).ready, false);
  assert.equal(combineReceptionEvidence([pending, { checked: true, ready: false, state: 'action_required' }]).state, 'action_required');
});
