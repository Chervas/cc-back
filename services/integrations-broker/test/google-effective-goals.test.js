'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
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

test('website tag reads request bound action IDs and return a single target hash without snippets', async t => {
  const f = adsFixture(t);
  const tags = { ...payload, section: 'web_tags', actionIds: ['21', '22'] };
  const row = (id, tagSnippets) => ({ customer: { id: CUSTOMER }, conversionAction: { id,
    resourceName: `customers/${CUSTOMER}/conversionActions/${id}`, tagSnippets } });
  const target = 'AW-1234567/Formulario_test';
  const code = `gtag('event', 'conversion', {'send_to':'${target}', 'transaction_id':'fictitious-private-value'});`;
  const response = { results: [row('21', [{ eventSnippet: code }]), row('22', [{ eventSnippet: code },
    { eventSnippet: `gtag('event', 'conversion', {send_to:'AW-1234567/Otra'});` }])] };
  f.state.response = response;
  await f.execute('effective_goals', tags);
  assert.match(f.state.calls[0].json.query, /type = 'WEBPAGE' AND conversion_action.id IN \(21, 22\) LIMIT 3$/);
  const projected = contract.projectPage('effective_goals', response, tags, { customerId: CUSTOMER });
  assert.deepEqual(projected.results.map(item => item.conversionAction.webTagTarget), [createHash('sha256').update(target).digest('hex'), null]);
  assert.doesNotMatch(JSON.stringify(projected), /fictitious-private-value|Formulario_test|tagSnippets/);
  assert.deepEqual(contract.projectPage('effective_goals', projected, tags, { customerId: CUSTOMER }, { projected: true }), projected);
  f.state.response = { results: [row('23', [{ eventSnippet: code }])] };
  await assert.rejects(f.execute('effective_goals', tags), { code: 'provider_failed' });
  assert.throws(() => contract.validate(operation, { ...tags, actionIds: ['1 OR TRUE'] }), { code: 'invalid_request' });
});
