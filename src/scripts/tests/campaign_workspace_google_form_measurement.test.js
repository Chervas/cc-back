'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readGoogleFormMeasurement } = require('../../services/campaignWorkspaceGoogleFormMeasurement.service');
const { conversionFingerprint } = require('../../services/googleAdsConversionPreparation.service');

const accountId = '1234567890';
const formAction = { id: '18', resource_name: `customers/${accountId}/conversionActions/18`,
  name: 'Lead - ClinicaClick', type: 'UPLOAD_CLICKS', category: 'SUBMIT_LEAD_FORM', counting_type: 'MANY_PER_CLICK',
  status: 'ENABLED', primary_for_goal: false };
const period = { start: '2026-11-07', end: '2026-12-06' };

function fixture() {
  const now = new Date('2026-12-07T06:35:00Z');
  const campaign = { id: 'google_ads:1234567890:3', campaign_id: '3', account_id: accountId, provider: 'google_ads',
    name: 'Facial', clinicId: 12, status: 'ENABLED', assigned: true, destination: 'web' };
  const account = { provider: 'google_ads', account_id: accountId, include_future: false, campaign_ids: ['3'] };
  const proof = { schema_version: 1, status: 'checked', run_id: 'fa9aecb7-9c88-4441-a6d5-11ec50cef036', fingerprint: 'fixture', checked_at: now.toISOString(),
    expires_at: new Date(+now + 86400000).toISOString(), events: [{ event: 'lead', action_id: formAction.id,
      action_fingerprint: conversionFingerprint(formAction), state: 'verified', error: null }] };
  const setting = { id: 'setting', version: 3, accounts: [account], signal_preparation: { google_ads: { [accountId]: proof } } };
  const hits = [{ count: 18.5, clinic_id: 12, campaign_id: '3', event: 'lead', action_id: '18' }];
  const observed = { checked: true, received: 2, processed: 1 };
  const state = { hits, observed, attributionStatus: 'checked' };
  const calls = [];
  const input = {
    models: { CampaignWorkspaceSetting: { findOne: async () => ({ ...setting }) } },
    scope: { clinicIds: [12, 15], groupId: 101 },
    runtime: { customerId: accountId, deliveryMode: 'broker' },
    listed: { clinicaclick_mapping: { lead: formAction.id }, actions: [{ ...formAction }] }, now, campaignId: '3',
    loadInventory: async () => ({ campaigns: [campaign], selectedClinics: [{ id_clinica: 12 }] }),
    loadContext: async () => ({ setting: { ...setting }, brokerGrant: {}, fingerprint: 'fixture', accountId, events: ['lead'] }),
    async readDelivery(query) {
      calls.push('delivery');
      assert.deepEqual(query.campaigns.map(row => row.campaign_id), ['3']);
      assert.equal(query.webLeadAction, formAction.resource_name);
      if (state.reassign) campaign.clinicId = 15;
      if (state.versionChanged) setting.version++;
      return state.observed ? new Map([[campaign.id, state.observed]]) : new Map();
    },
    async readAttribution(query) {
      calls.push('attribution');
      assert.deepEqual(query.webForm, { campaignId: '3', clinicId: 12 });
      return { status: state.attributionStatus, period, conversions: state.hits, campaigns_checked: 1 };
    },
  };
  return { input, state, campaign, proof, account, calls };
}

test('form measurement separates a valid test, confirmed delivery and campaign attribution', async () => {
  const { input, calls } = fixture();
  const result = await readGoogleFormMeasurement(input);
  assert.deepEqual(result, { status: 'checked', campaign_id: '3', clinic_id: 12, google_test: 'verified',
    delivery: { processed: 1, received: 2 }, attribution: { count: 18.5, period } });
  assert.deepEqual(calls, ['delivery', 'attribution']);
});

test('form detail preserves each result when other evidence is absent or outdated', async () => {
  const { input, state, proof } = fixture();
  state.hits = [];
  state.observed = null;
  proof.expires_at = '2026-12-07T06:30:00Z';
  const result = await readGoogleFormMeasurement(input);
  assert.deepEqual(result, { status: 'checked', campaign_id: '3', clinic_id: 12, google_test: 'pending',
    delivery: null, attribution: { count: 0, period } });
  state.attributionStatus = 'unavailable';
  assert.equal((await readGoogleFormMeasurement(input)).attribution, null);
});

test('a failed attempt is visible before any delivery is received', async () => {
  const { input, state } = fixture();
  state.observed = { checked: true, received: 0, processed: 0, failed: 1 };
  state.hits = [];
  const { delivery, attribution, google_test } = await readGoogleFormMeasurement(input);
  assert.deepEqual(delivery, { received: 0, processed: 0, failed: 1 });
  assert.deepEqual(attribution, { count: 0, period });
  assert.equal(google_test, 'verified');
});

test('scope changes and a different action cannot be shown as evidence for the requested form', async t => {
  for (const [label, change, allowedCalls] of [
    ['not selected', f => { f.account.campaign_ids = []; }, []],
    ['native campaign', f => { f.campaign.destination = 'native'; }, []],
    ['clinic changed while checking', f => { f.state.reassign = true; }, ['delivery', 'attribution']],
    ['workspace changed while checking', f => { f.state.versionChanged = true; }, ['delivery', 'attribution']],
  ]) await t.test(label, async () => {
    const example = fixture();
    change(example);
    assert.deepEqual(await readGoogleFormMeasurement(example.input), { status: 'unavailable' });
    assert.deepEqual(example.calls, allowedCalls);
  });
  const { input, state, proof } = fixture();
  state.hits = [{ ...state.hits[0], clinic_id: 15 }];
  proof.events[0].action_id = '17';
  const result = await readGoogleFormMeasurement(input);
  assert.equal(result.google_test, 'pending');
  assert.equal(result.attribution, null);
});
