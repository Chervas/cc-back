'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adsFixture, CUSTOMER, ACCESS } = require('./google-ads-fixture.cjs');
const { destinationRows } = require('./google-campaign-destinations-fixture.cjs');
const contract = require('../src/google-ads-contract');
const destinations = require('../src/google-campaign-destinations-contract');
const payload = section => ({ section, campaignId: '30', pageToken: null });

test('fixed destination queries preserve canonical customer IDs that start with zero', () => {
  assert.match(contract.query('campaign_destinations', payload('asset_groups'), { customerId: '0123456789' }), /customers\/0123456789\/campaigns\/30/);
});

test('active sitelink groups include their referenced status in the Google Ads query projection', () => {
  for (const resource of ['ad_group', 'asset_group']) {
    const query = contract.query('campaign_destinations', payload(`${resource}_sitelinks`), { customerId: CUSTOMER });
    const [projection, filters] = query.split(' WHERE ');
    assert.ok(projection.includes(`${resource}.status,`));
    assert.ok(filters.includes(`${resource}.status = 'ENABLED'`));
  }
});

test('tracking suffixes are classified and revalidated without disclosing their contents', async t => {
  const f = adsFixture(t);
  const campaign = destinationRows().campaign[0];
  campaign.customer.finalUrlSuffix = 'secretParameter=FICTITIOUS_NON_TRACKING_VALUE';
  campaign.campaign.finalUrlSuffix = `secretParameter=FICTITIOUS_NON_TRACKING_VALUE&cc_gads_customer_id=${CUSTOMER}&cc_gads_campaign_id={campaignid}`;
  campaign.campaign.biddingStrategyType = 'TARGET_SPEND';
  f.state.response = { results: [campaign] };
  const page = (await f.execute('campaign_destinations', payload('campaign'))).data;
  assert.equal(page.results[0].customer.attributionSuffix, 'other');
  assert.equal(page.results[0].campaign.attributionSuffix, 'clinicaclick');
  assert.equal(page.results[0].campaign.biddingStrategyType, 'TARGET_SPEND');
  assert.match(f.state.calls[0].json.query, /campaign\.bidding_strategy_type/);
  assert.doesNotMatch(JSON.stringify(page), /FICTITIOUS_NON_TRACKING_VALUE|finalUrlSuffix/);
  assert.deepEqual(contract.projectPage('campaign_destinations', page, payload('campaign'), { customerId: CUSTOMER },
    { projected: true }).results, page.results);
  assert.equal(destinations.attributionSuffix(`${campaign.campaign.finalUrlSuffix}&cc_gads_campaign_id=99`, CUSTOMER, '30'), 'conflicting');
  assert.equal(destinations.attributionSuffix(`cc_gads_customer_id=9999999999&cc_gads_campaign_id={campaignid}`, CUSTOMER, '30'), 'conflicting');
  assert.equal(destinations.attributionSuffix(undefined, CUSTOMER, '30'), 'inherited');
  const unexpectedStrategy = { ...campaign, campaign: { ...campaign.campaign, biddingStrategyType: 'unexpected provider data' } };
  assert.equal(destinations.project(unexpectedStrategy, payload('campaign'), { customerId: CUSTOMER }).campaign.biddingStrategyType, undefined);
  page.results[0].campaign.attributionSuffix = 'FICTITIOUS_NON_TRACKING_VALUE';
  assert.throws(() => contract.projectPage('campaign_destinations', page, payload('campaign'), { customerId: CUSTOMER }, { projected: true }), /provider_failed/);
});

test('all destination sections use fixed read-only queries and project only metadata', async t => {
  const f = adsFixture(t); const data = destinationRows();
  for (const section of destinations.SECTIONS) {
    const input = data[section][0];
    input.ignored = ACCESS;
    if (input.asset?.leadFormAsset) input.asset.leadFormAsset.deliveryMethods = [{ webhook: { advertiserWebhookKey: ACCESS } }];
    if (section.endsWith('_sitelinks')) input.asset.finalUrlSuffix = `internalTracking=${ACCESS}`;
    f.state.response = { results: [input] };
    const response = await f.execute('campaign_destinations', payload(section));
    assert.equal(response.data.results.length, 1);
    assert.doesNotMatch(JSON.stringify(response), /FICTITIOUS_ADS_ACCESS|ignored|deliveryMethods|advertiserWebhookKey/);
    assert.equal(response.data.nextPageToken, null);
  }
  assert.equal(f.state.calls.length, destinations.SECTIONS.length);
  for (const call of f.state.calls) {
    assert.match(call.json.query, /^SELECT .* LIMIT (2001|100)$/);
    assert.doesNotMatch(call.json.query, /submission|delivery_method|webhook|email|phone/);
    assert.equal(call.path, `/v24/customers/${CUSTOMER}/googleAds:search`);
  }
});
test('expanded Google landing URLs are scoped and discard tracking identifiers before leaving the broker', async t => {
  const f = adsFixture(t);
  const observed = url => ({ customer: { id: CUSTOMER }, campaign: { id: '30' }, expandedLandingPageView: { expandedFinalUrl: url } });
  f.state.response = { results: [
    observed('https://clinic.example/visit?gclid=FICTITIOUS_CLICK&cc_gads_campaign_id=30'),
    observed('https://clinic.example/visit?utm_campaign=FICTITIOUS_TRACKING#contact'),
    observed('https://clinic.example/another?route=FICTITIOUS_PARAMETER'),
    observed('https://clinic.example/second'),
  ] };
  const input = payload('expanded_landing_pages');
  const page = (await f.execute('campaign_destinations', input)).data;
  const query = f.state.calls[0].json.query;
  assert.match(query, /FROM expanded_landing_page_view WHERE campaign.id = 30 AND segments.date DURING LAST_7_DAYS AND metrics.clicks > 0/);
  assert.deepEqual(page.results.map(row => row.expandedLandingPageView.expandedFinalUrl), [
    'https://clinic.example/visit', null, 'https://clinic.example/second',
  ]);
  assert.doesNotMatch(JSON.stringify(page), /FICTITIOUS_|\/another/);
  assert.deepEqual(contract.projectPage('campaign_destinations', page, input, { customerId: CUSTOMER }, { projected: true }).results, page.results);
  for (const bad of [{ ...observed('https://clinic.example/second'), campaign: { id: '31' } },
    observed('https://secret:password@clinic.example/'), observed('javascript:alert(1)')]) {
    f.state.response = { results: [bad] };
    await assert.rejects(f.execute('campaign_destinations', input), { code: 'provider_failed' });
  }
});
test('destination operation refuses arbitrary queries, owners, injected identifiers and sections before secret reads', async t => {
  const f = adsFixture(t);
  for (const change of [{ section: 'leads' }, { campaignId: null }, { campaignId: '30 OR 1=1' },
    { query: 'SELECT * FROM customer' }, { customerId: CUSTOMER }, { loginCustomerId: '9999999999' }, { section: undefined }]) {
    await assert.rejects(f.execute('campaign_destinations', { ...payload('campaign'), ...change }), { code: 'invalid_request' });
  }
  assert.equal(f.state.sdk.length, 0); assert.equal(f.state.calls.length, 0);
});
test('destination projection rejects foreign identities, disabled links and malformed metadata', async t => {
  const f = adsFixture(t);
  for (const [section, mutate] of [
    ['campaign', row => { row.customer.id = '9999999999'; }],
    ['campaign', row => { row.campaign.id = '31'; }],
    ['campaign', row => { row.campaign.assetAutomationSettings = [{ assetAutomationType: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION' }]; }],
    ['asset_groups', row => { row.assetGroup.campaign = `customers/${CUSTOMER}/campaigns/31`; }],
    ['campaign_forms', row => { row.campaignAsset.status = 'PAUSED'; }],
    ['account_forms', row => { row.asset.leadFormAsset.headline = ''; }],
    ['ads', row => { row.adGroupAd.ad.finalUrls = ['https://user:password@clinic.example']; }],
    ['account_sitelinks', row => { row.customerAsset.status = 'PAUSED'; }],
    ['ad_group_sitelinks', row => { row.campaign.id = '31'; }],
    ['asset_group_sitelinks', row => { row.assetGroup.campaign = `customers/${CUSTOMER}/campaigns/31`; }],
    ['campaign_sitelinks', row => { row.asset.finalMobileUrls = ['https://user:password@clinic.example']; }],
  ]) {
    const row = destinationRows()[section][0]; mutate(row); f.state.response = { results: [row] };
    await assert.rejects(f.execute('campaign_destinations', payload(section)), { code: 'provider_failed' });
  }
});
test('destination pagination retains multiple form links and binds cursors to section and campaign', async t => {
  const f = adsFixture(t);
  f.state.response = { results: Array.from({ length: 300 }, (_, i) => {
    const row = destinationRows().ad_group_forms[0]; row.asset.id = String(100 + i); return row;
  }) };
  const first = (await f.execute('campaign_destinations', payload('ad_group_forms'))).data;
  assert.equal(first.results.length, 250);
  assert.equal(new Set(first.results.map(contract.rowKey)).size, 250);
  const second = (await f.execute('campaign_destinations', { ...payload('ad_group_forms'), pageToken: first.nextPageToken })).data;
  assert.equal(second.results.length, 50); assert.equal(second.nextPageToken, null); assert.equal(f.state.calls.length, 1);
  for (const change of [{ section: 'account_forms' }, { campaignId: '31' }]) {
    await assert.rejects(f.execute('campaign_destinations', { ...payload('ad_group_forms'), pageToken: first.nextPageToken, ...change }), { code: 'invalid_request' });
  }
  f.state.response = { results: Array(2001).fill(destinationRows().ad_groups[0]) };
  await assert.rejects(f.execute('campaign_destinations', payload('ad_groups')), { code: 'provider_failed' });
});
test('destination responses are discarded on revocation and metadata never becomes durable command output', async t => {
  const f = adsFixture(t); f.state.response = { results: destinationRows().ads };
  await f.execute('campaign_destinations', payload('ads'));
  const durable = JSON.stringify(f.store.db.prepare('SELECT * FROM commands').all()) + JSON.stringify(f.store.db.prepare('SELECT * FROM audit_outbox').all());
  assert.doesNotMatch(durable, /clinic\.example|RESPONSIVE_SEARCH_AD|FICTITIOUS_ADS/);
  f.state.onRead = () => f.revoke();
  await assert.rejects(f.execute('campaign_destinations', payload('ads')));
  const count = f.state.sdk.length;
  await assert.rejects(f.execute('campaign_destinations', payload('ads')), { code: 'asset_revoked' });
  assert.equal(f.state.sdk.length, count);
});
test('account-level form cursors cannot be moved to another campaign even though the underlying GAQL is identical', async t => {
  const f = adsFixture(t);
  f.state.response = { results: Array.from({ length: 300 }, (_, i) => {
    const row = destinationRows().account_forms[0]; row.asset.id = String(100 + i); return row;
  }) };
  const first = (await f.execute('campaign_destinations', payload('account_forms'))).data;
  assert.ok(first.nextPageToken);
  await assert.rejects(f.execute('campaign_destinations', { ...payload('account_forms'), pageToken: first.nextPageToken, campaignId: '31' }), { code: 'invalid_request' });
  assert.equal(f.state.calls.length, 1);
});
