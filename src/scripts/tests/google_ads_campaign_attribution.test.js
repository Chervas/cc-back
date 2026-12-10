'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readGoogleCampaignAttribution } = require('../../services/googleAdsCampaignAttribution.service');

const accountId = '1234567890';
const conversion = (campaignId, actionId, value) => ({ customer: { id: accountId }, campaign: { id: campaignId },
  segments: { conversionAction: `customers/${accountId}/conversionActions/${actionId}` },
  metrics: { allConversionsByConversionDate: value } });
const campaign = (id, clinicId, extra = {}) => ({ provider: 'google_ads', account_id: accountId,
  campaign_id: id, clinicId, assigned: true, ...extra });

function fixture() {
  const state = {
    campaigns: [campaign('3', 12), campaign('4', 15), campaign('5', 17), campaign('6', 12, { assigned: false })],
    rows: [conversion('3', '7', 1.5), conversion('4', '7', 0)],
    calls: [],
  };
  const input = {
    models: {},
    scope: { clinicIds: [12, 15], groupId: 10 },
    runtime: { deliveryMode: 'broker', customerId: accountId, account: 'fixture', brokerContext: {},
      broker: { async read(account, context, family, payload) {
        assert.equal(account, input.runtime.account);
        assert.equal(family, 'campaign_attribution');
        state.calls.push(payload);
        if (state.reassign) state.campaigns[0].clinicId = 15;
        if (state.providerError) throw Object.assign(Error('fixture private error'), { code: state.providerError });
        return state.rows;
      } } },
    listed: { clinicaclick_mapping: { lead: '7', schedule: '8' }, actions: [
      { id: '7', name: 'Lead - ClinicaClick', resource_name: `customers/${accountId}/conversionActions/7`,
        type: 'UPLOAD_CLICKS', category: 'SUBMIT_LEAD_FORM', counting_type: 'MANY_PER_CLICK', status: 'ENABLED', primary_for_goal: false },
      { id: '8', name: 'Schedule - ClinicaClick', type: 'WEBPAGE', status: 'ENABLED' },
    ] },
    now: new Date('2026-12-07T06:35:00Z'),
    async loadInventory({ accountReference }) {
      assert.deepEqual(accountReference, { provider: 'google_ads', account_id: accountId });
      return { campaigns: state.campaigns };
    },
  };
  return { state, input };
}

test('reads only assigned campaigns in scope and verified conversion action IDs', async () => {
  const { state, input } = fixture();
  const result = await readGoogleCampaignAttribution(input);
  assert.deepEqual(state.calls, [{ campaignIds: ['3', '4'], actionIds: ['7'], startDate: '2026-11-07', endDate: '2026-12-06' }]);
  assert.deepEqual(result, { status: 'checked', period: { start: '2026-11-07', end: '2026-12-06' },
    campaigns_checked: 2, conversions: [{ campaign_id: '3', clinic_id: 12, action_id: '7', event: 'lead', count: 1.5 }] });
});

test('closes the 30-day attribution period in the advertising account timezone', async () => {
  const { state, input } = fixture();
  input.runtime.account = { timeZone: 'America/Los_Angeles' };
  input.now = new Date('2026-12-07T04:30:00Z');
  const result = await readGoogleCampaignAttribution(input);
  assert.deepEqual(result.period, { start: '2026-11-06', end: '2026-12-05' });
  assert.deepEqual(state.calls, [{ campaignIds: ['3', '4'], actionIds: ['7'], startDate: '2026-11-06', endDate: '2026-12-05' }]);
});

test('a group report includes a selected shared campaign once without assigning Google results to a clinic', async () => {
  const { state, input } = fixture();
  const shared = state.campaigns.find(row => row.campaign_id === '6');
  input.includeShared = true;
  input.loadShared = async () => [shared];
  state.rows = [conversion('6', '7', 2)];
  const result = await readGoogleCampaignAttribution(input);
  assert.deepEqual(state.calls[0].campaignIds, ['3', '4', '6']);
  assert.deepEqual(result.conversions, [{ campaign_id: '6', action_id: '7', event: 'lead', count: 2 }]);
  state.rows = [];
  const withCoverage = await readGoogleCampaignAttribution({ ...input, withCoverage: true });
  assert.equal(withCoverage.campaigns_checked, 3);
  assert.equal(withCoverage.coverage.campaigns.has('6'), false);
  assert.equal((await readGoogleCampaignAttribution({ ...input, scope: { groupId: null, clinicIds: [12] } })).campaigns_checked, 1);
  let reads = 0;
  input.loadShared = async () => ++reads === 1 ? [shared] : [];
  assert.deepEqual(await readGoogleCampaignAttribution(input), { status: 'unavailable' });
});

test('distinguishes an empty provider report from a refused or inconsistent read', async () => {
  for (const patch of [{ rows: [] }, { providerError: 'scope_denied' }, { reassign: true },
    { rows: [conversion('5', '7', 1)] }, { rows: [conversion('3', '8', 1)] },
    { rows: [conversion('3', '7', 1), conversion('3', '7', 1)] }]) {
    const { state, input } = fixture();
    Object.assign(state, patch);
    const result = await readGoogleCampaignAttribution({ ...input, withCoverage: true });
    assert.equal(result.status, patch.rows?.length === 0 ? 'checked' : 'unavailable');
    assert.ok(!result.conversions?.length);
    if (result.status === 'checked') {
      assert.deepEqual([...result.coverage.campaigns], [['3', 12], ['4', 15]]);
      assert.deepEqual([...result.coverage.actions], [['7', 'lead']]);
    } else {
      assert.equal(result.coverage, undefined);
    }
    assert.doesNotMatch(JSON.stringify(result), /private error/);
  }
});

test('form attribution requests exactly one campaign, its assigned clinic and the managed lead action', async () => {
  const { state, input } = fixture();
  const webForm = { campaignId: '3', clinicId: 12 };
  state.rows = [];
  assert.equal((await readGoogleCampaignAttribution({ ...input, webForm })).status, 'checked');
  assert.deepEqual(state.calls[0].campaignIds, ['3']);
  assert.deepEqual(state.calls[0].actionIds, ['7']);
  for (const patch of [{ rows: [conversion('4', '7', 1)] }, { rows: [conversion('3', '7', -1)] }, { rows: [], reassign: true }]) {
    Object.assign(state, patch);
    assert.equal((await readGoogleCampaignAttribution({ ...input, webForm })).status, 'unavailable');
  }
});
