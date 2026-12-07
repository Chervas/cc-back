'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adsFixture, CUSTOMER } = require('./google-ads-fixture.cjs');
const contract = require('../src/google-ads-contract');
const family = 'campaign_attribution';
const operation = `google.ads.${family}.read.v1`;
const payload = { pageToken: null, campaignIds: ['4', '5'], actionIds: ['101', '102'],
  startDate: '2026-12-01', endDate: '2026-12-07' };
const row = (campaignId, actionId, value) => ({ customer: { id: CUSTOMER }, campaign: { id: campaignId },
  segments: { conversionAction: `customers/${CUSTOMER}/conversionActions/${actionId}` },
  metrics: { allConversionsByConversionDate: value } });

test('reads the exact actions by campaign and conversion date with no advertising mutation', async t => {
  const f = adsFixture(t);
  f.state.response = { results: [row('4', '101', 2), row('4', '102', 0.5), row('5', '101', '1.5')] };
  const result = await f.execute(family, payload);
  assert.equal(f.engine.operations[operation].effect, 'read');
  assert.equal(f.engine.operations[operation].persistResult, false);
  assert.equal(result.data.results.length, 3);
  assert.equal(result.data.results[2].metrics.allConversionsByConversionDate, 1.5);
  assert.match(f.state.calls[0].json.query, /FROM campaign WHERE campaign.id IN \(4, 5\)/);
  assert.match(f.state.calls[0].json.query, new RegExp(`segments\\.conversion_action IN \\('customers/${CUSTOMER}/conversionActions/101', 'customers/${CUSTOMER}/conversionActions/102'\\)`));
  assert.match(f.state.calls[0].json.query, /AND segments.date BETWEEN '2026-12-01' AND '2026-12-07' LIMIT 5$/);
  assert.equal(f.state.calls[0].path, `/v24/customers/${CUSTOMER}/googleAds:search`);
});

test('refuses foreign, unexpected or repeated conversion actions and partial results', async t => {
  const f = adsFixture(t);
  const foreign = row('4', '101', 1);
  foreign.segments.conversionAction = 'customers/9000000000/conversionActions/101';
  for (const response of [
    { results: [foreign] }, { results: [row('7', '101', 1)] }, { results: [row('4', '105', 1)] },
    { results: [row('4', '101', null)] }, { results: [row('4', '101', 1), row('4', '101', 1)] },
    { results: [row('4', '101', 1)], partialFailureError: { code: 1 } },
  ]) {
    f.state.response = response;
    await assert.rejects(f.execute(family, payload), { code: 'provider_failed' });
  }
  f.state.response = {};
  assert.deepEqual((await f.execute(family, payload)).data.results, []);
});

test('existing read grants do not automatically include attribution and queries stay bounded', async t => {
  const f = adsFixture(t);
  f.policy.grants[0].operations = f.policy.grants[0].operations.filter(op => op !== operation);
  const broker = f.make(f.store);
  const signed = f.signed(f.command(family, payload));
  await assert.rejects(broker.execute(signed.raw, signed.headers), { code: 'scope_denied' });
  for (const patch of [
    { startDate: '2026-02-31' }, { endDate: '2027-01-02' }, { actionIds: ['101 OR 1=1'] },
    { campaignIds: ['4', '4'] }, { query: 'SELECT * FROM customer' }, { actionIds: [] },
  ]) assert.throws(() => contract.validate(operation, { ...payload, ...patch }), { code: 'invalid_request' });
  assert.equal(f.state.calls.length, 0);
});
