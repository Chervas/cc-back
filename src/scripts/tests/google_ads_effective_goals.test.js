'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readGoogleEffectiveGoals } = require('../../services/googleAdsEffectiveGoals.service');

const customer = '1234567890';
const lead = { category: 'SUBMIT_LEAD_FORM', origin: 'WEBSITE', biddable: true };
const purchase = { category: 'PURCHASE', origin: 'WEBSITE', biddable: false };
const ref = id => `customers/${customer}/conversionActions/${id}`;
const action = (id, fields, primaryForGoal, extra) => ({ conversionAction: { ...fields, primaryForGoal, id, resourceName: ref(id),
  ownerCustomer: `customers/${customer}`, name: `Action ${id}`, status: 'ENABLED', type: 'WEBPAGE', ...extra } });
const campaign = (id, clinicId, extra) => ({ provider: 'google_ads', account_id: customer, campaign_id: id,
  name: `Campaign ${id}`, status: 'ENABLED', clinicId, assigned: true, ...extra });

function fixture() {
  const campaigns = [campaign('3', 12), campaign('4', 15), campaign('5', 17), campaign('6', 12), campaign('7', 12, { paused: true })];
  const configs = [{ campaign: { id: '3', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
    conversionGoalCampaignConfig: { goalConfigLevel: 'CUSTOMER' } },
  { campaign: { id: '4', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
    conversionGoalCampaignConfig: { goalConfigLevel: 'CAMPAIGN', customConversionGoal: `customers/${customer}/customConversionGoals/61` } }];
  const selection = ['3', '4', '5', '7'];
  const data = {
    tracking: [{ customer: { conversionTrackingSetting: { googleAdsConversionCustomer: `customers/${customer}` } } }],
    campaign_configs: configs,
    actions: [action('9', lead, true), action('10', lead, false), action('11', purchase, true), action('12', lead, true, { status: 'HIDDEN' })],
    customer_goals: [lead, purchase].map(customerConversionGoal => ({ customerConversionGoal })),
    campaign_goals: [{ campaign: { id: '4' }, campaignConversionGoal: { ...lead, biddable: false } }],
    custom_goals: [{ customConversionGoal: { resourceName: configs[1].conversionGoalCampaignConfig.customConversionGoal,
      status: 'ENABLED', conversionActions: [ref('10')] } }],
    activity: [{ conversionAction: { resourceName: ref('9') }, metrics: { conversionLastReceivedRequestDateTime: '2026-11-06' } }],
  };
  const calls = [];
  const input = {
    scope: { clinicIds: [12, 15], groupId: 10 },
    models: { CampaignWorkspaceSetting: { async findOne() { return { accounts: [{ provider: 'google_ads', account_id: customer, campaign_ids: selection }] }; } } },
    runtime: { deliveryMode: 'broker', customerId: customer, account: 'fixture', brokerContext: {},
      broker: { async read(account, context, family, payload) {
        assert.equal(account, 'fixture');
        calls.push({ family, payload }); return data[payload.section || 'activity'];
      } } },
    now: new Date('2026-12-07T07:15:00Z'),
    async loadInventory() { return { campaigns }; },
  };
  return { input, data, selection, calls };
}

test('distinguishes inherited and campaign-specific actions, including a secondary action in a custom goal', async () => {
  const { input, calls } = fixture();
  const result = await readGoogleEffectiveGoals(input);
  assert.equal(result.status, 'checked');
  assert.deepEqual(result.campaigns.map(c => [c.campaign_id, c.source, c.actions.map(a => [a.id, a.status])]),
    [['3', 'account', [['9', 'stale_tag']]], ['4', 'campaign', [['10', 'unverified']]]]);
  assert.deepEqual(calls[0].payload.campaignIds, ['3', '4']);
  assert.deepEqual(calls.find(call => call.payload.section === 'campaign_goals').payload.campaignIds, ['4']);
  assert.deepEqual(calls.find(call => call.payload.section === 'custom_goals').payload.customGoalIds, ['61']);
});

test('a shared conversion owner, incomplete provider result or moving scope cannot appear as confirmed', async () => {
  const shared = fixture();
  shared.data.tracking[0].customer.conversionTrackingSetting.googleAdsConversionCustomer = 'customers/2222222222';
  assert.deepEqual(await readGoogleEffectiveGoals(shared.input), { status: 'shared' });
  const incomplete = fixture();
  incomplete.data.custom_goals = [];
  assert.equal((await readGoogleEffectiveGoals(incomplete.input)).campaigns[1].source, 'unavailable');
  const revoked = fixture();
  const original = revoked.input.runtime.broker.read;
  revoked.input.runtime.broker.read = (...args) => { revoked.selection.splice(1, 1); return original(...args); };
  assert.deepEqual(await readGoogleEffectiveGoals(revoked.input), { status: 'unavailable' });
});
