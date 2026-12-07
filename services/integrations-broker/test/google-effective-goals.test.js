'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adsFixture, CUSTOMER } = require('./google-ads-fixture.cjs');
const contract = require('../src/google-ads-contract');
const operation = 'google.ads.effective_goals.read.v1';
const payload = { pageToken: null, section: 'campaign_configs', campaignIds: ['4', '5'] };
const config = id => ({ customer: { id: CUSTOMER }, campaign: { id, name: 'Search', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
  conversionGoalCampaignConfig: { campaign: `customers/${CUSTOMER}/campaigns/${id}`,
    resourceName: `customers/${CUSTOMER}/conversionGoalCampaignConfigs/${id}`, goalConfigLevel: 'CUSTOMER' } });

test('effective goal reads scope campaign and custom queries and reject unrequested rows', async t => {
  const f = adsFixture(t);
  f.state.response = { results: [config('4'), config('5')] };
  await f.execute('effective_goals', payload);
  assert.match(f.state.calls[0].json.query, /AND campaign.id IN \(4, 5\) LIMIT 3$/);
  assert.equal(f.engine.operations[operation].effect, 'read');
  f.state.response = { results: [config('7')] };
  await assert.rejects(f.execute('effective_goals', payload), { code: 'provider_failed' });
  const custom = { ...payload, section: 'custom_goals', customGoalIds: ['7'] };
  assert.match(contract.query('effective_goals', custom), /WHERE custom_conversion_goal.id IN \(7\) LIMIT 2$/);
  assert.throws(() => contract.validate(operation, { ...custom, customGoalIds: ['7) OR (1=1'] }), { code: 'invalid_request' });
  assert.throws(() => contract.validate(operation, { ...payload, customerId: CUSTOMER }), { code: 'invalid_request' });
});
