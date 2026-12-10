'use strict';
const { installGoogleAdsLegacyModels } = require('./fixtures/google_ads_legacy_models.fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { googleCampaignReference, inspectGoogleDestinations, googleDestinationContext, refreshGoogleDestinations } = require('../../services/campaignWorkspaceGoogleDestination.service');
const { GOOGLE_ADS_SCOPE } = require('../../services/googleAdsScopedRuntime.service');

const now = new Date('2026-09-11T12:00:00Z');
const reference = { account_id: '20', campaign_id: '30' };
const row = patch => ({ customer: { id: '20' }, campaign: { id: '30' }, ...patch });
const form = id => row({ asset: { id, name: `Form ${id}`, leadFormAsset: { headline: 'Contact' } } });
function discovery() {
  const data = { campaign: [row({ campaign: { id: '30', advertisingChannelType: 'SEARCH' } })],
    ad_group: [row({ adGroup: { id: '40' } })], campaign_asset: [form('50')], customer_asset: [], ad_group_asset: [],
    asset_group: [], asset_group_asset: [], ad_group_ad: [row({ adGroup: { id: '40' }, adGroupAd: { ad: { id: '60', type: 'RESPONSIVE_SEARCH_AD', finalUrls: ['https://clinic.example/visit'] } } })],
    campaign_asset_sitelinks: [], customer_asset_sitelinks: [], ad_group_asset_sitelinks: [], asset_group_asset_sitelinks: [],
    expanded_landing_page_view: [] };
  const calls = [];
  const read = async input => {
    calls.push(input);
    const resource = input.query.match(/FROM (\w+)/)[1];
    return structuredClone(data[input.query.includes("field_type = 'SITELINK'") ? `${resource}_sitelinks` : resource]);
  };
  return { data, calls, read, run: () => inspectGoogleDestinations({ reference, accessToken: 'private', read, now }) };
}
test('strict Google references reject ownership, tokens, numeric coercion and injected IDs', () => {
  assert.equal(googleCampaignReference(reference).provider, 'google_ads');
  for (const patch of [{ account_id: 20 }, { campaign_id: '30 OR 1=1' }, { clinic_id: 1 }, { token: 'secret' }, { revision: 'bad' }]) {
    assert.throws(() => googleCampaignReference({ ...reference, ...patch }), /invalid_google_destination/);
  }
});
test('Google configuration discovery includes web and native paths without reading submissions or changing ads', async () => {
  const h = discovery();
  h.data.campaign[0].campaign.biddingStrategyType = 'TARGET_SPEND';
  const result = await h.run();
  assert.equal(result.kind, 'mixed'); assert.equal(result.complete, true);
  assert.equal(result.bidding_strategy_type, 'TARGET_SPEND');
  assert.deepEqual(result.forms.map(value => value.form_id), ['50']); assert.deepEqual(result.urls, ['https://clinic.example/visit']);
  assert.ok(h.calls.every(call => call.query.startsWith('SELECT') && /LIMIT 2001$/.test(call.query) && call.timeoutMs <= 50000));
  assert.match(h.calls[0].query, /campaign\.asset_automation_settings/);
  assert.match(h.calls[0].query, /campaign\.bidding_strategy_type/);
  assert.equal(h.calls.length, 9);
  assert.ok(h.calls.every(call => !call.query.includes('campaign.url_expansion_opt_out')));
  assert.ok(!JSON.stringify(h.calls.map(call => call.query)).match(/submission|webhook|delivery_method|phone|email/));
  assert.ok(!JSON.stringify(result).includes('private'));
});
test('configured links from the three Search scopes add their desktop and mobile destinations and their own tracking', async () => {
  const h = discovery();
  const tagged = 'cc_gads_customer_id=20&cc_gads_campaign_id={campaignid}';
  const asset = (id, path, extra = {}) => ({ id, finalUrls: [`https://clinic.example/${path}`], ...extra });
  h.data.campaign[0].campaign.finalUrlSuffix = tagged;
  h.data.customer_asset_sitelinks = [row({ customerAsset: { status: 'ENABLED' }, asset: asset('70', 'account') })];
  h.data.campaign_asset_sitelinks = [row({ campaignAsset: { status: 'ENABLED' },
    asset: asset('71', 'campaign', { finalMobileUrls: ['https://clinic.example/mobile'], finalUrlSuffix: 'utm_source=asset' }) })];
  h.data.ad_group_asset_sitelinks = [row({ adGroup: { id: '40' }, adGroupAsset: { status: 'ENABLED' },
    asset: asset('72', 'group') })];
  const result = await h.run();
  assert.equal(result.complete, true);
  assert.deepEqual(result.urls, ['visit', 'campaign', 'mobile', 'account', 'group'].map(path => `https://clinic.example/${path}`));
  assert.deepEqual(result.tracking_suffix, { configured: 3, campaign: 0, specific: 1, inherited: 0, conflicting: 0 });
  // An enabled asset with no readable web destination makes coverage incomplete.
  h.data.customer_asset_sitelinks[0].asset.finalUrls = [];
  assert.ok((await h.run()).unknown_reasons.includes('unsupported_sitelink_destination'));
  h.data.ad_group_asset_sitelinks[0].adGroup.id = '41';
  await assert.rejects(h.run(), { code: 'workspace_google_destination_identity_mismatch' });
});
test('the fresh destination check separates native forms from the URL suffix hierarchy', async () => {
  const h = discovery();
  const tagged = 'cc_gads_customer_id=20&cc_gads_campaign_id={campaignid}';
  assert.deepEqual((await h.run()).tracking_suffix, { configured: 0, campaign: 1, specific: 0, inherited: 0, conflicting: 0 });
  h.data.campaign[0].customer.finalUrlSuffix = 'utm_source=google';
  assert.deepEqual((await h.run()).tracking_suffix, { configured: 0, campaign: 0, specific: 0, inherited: 1, conflicting: 0 });
  h.data.campaign[0].campaign.finalUrlSuffix = tagged;
  assert.deepEqual((await h.run()).tracking_suffix, { configured: 1, campaign: 0, specific: 0, inherited: 0, conflicting: 0 });
  h.data.ad_group[0].adGroup.finalUrlSuffix = 'utm_source=custom';
  const result = await h.run();
  assert.deepEqual(result.tracking_suffix, { configured: 0, campaign: 0, specific: 1, inherited: 0, conflicting: 0 });
  assert.equal(result.complete, true); assert.doesNotMatch(JSON.stringify(result), /utm_source/);
  h.data.ad_group_ad[0].adGroupAd.ad.finalUrlSuffix = tagged;
  assert.deepEqual((await h.run()).tracking_suffix, { configured: 1, campaign: 0, specific: 0, inherited: 0, conflicting: 0 });
  h.data.ad_group_ad[0].adGroupAd.ad.finalUrls = ['https://clinic.example/new?' + tagged];
  assert.deepEqual((await h.run()).tracking_suffix, { configured: 0, campaign: 0, specific: 0, inherited: 0, conflicting: 1 });
});
test('specific form links override inherited ones while other groups retain their inherited coverage', async () => {
  const h = discovery(); h.data.customer_asset = [form('49')];
  h.data.ad_group_asset = [row({ ...form('51'), adGroup: { id: '40' } })];
  let result = await h.run(); assert.deepEqual(result.forms.map(value => value.form_id), ['51']);
  h.data.ad_group.push(row({ adGroup: { id: '41' } }));
  result = await h.run(); assert.deepEqual(result.forms.map(value => value.form_id), ['50', '51']);
  h.data.campaign_asset = [];
  result = await h.run(); assert.deepEqual(result.forms.map(value => value.form_id), ['49', '51']);
});
test('PMax includes asset group desktop and mobile URLs and does not claim exhaustive dynamic destinations', async () => {
  const h = discovery(); h.data.campaign[0].campaign.advertisingChannelType = 'PERFORMANCE_MAX';
  h.data.ad_group_ad = []; h.data.ad_group = [];
  h.data.asset_group = [row({ assetGroup: { id: '80', campaign: 'customers/20/campaigns/30',
    finalUrls: ['https://clinic.example/visit'], finalMobileUrls: ['https://clinic.example/mobile'] } })];
  let result = await h.run(); assert.equal(result.complete, false); assert.ok(result.unknown_reasons.includes('dynamic_web_destinations'));
  assert.equal(result.urls.length, 2);
  assert.equal(result.expanded_landing_pages.status, 'no_clicks');
  h.data.expanded_landing_page_view = [
    row({ expandedLandingPageView: { expandedFinalUrl: 'https://clinic.example/observed?gclid=FAKE_CLICK' } }),
    row({ expandedLandingPageView: { expandedFinalUrl: 'https://clinic.example/booking?campaign=FAKE_VALUE' } }),
  ];
  result = await h.run();
  assert.equal(result.complete, false);
  assert.deepEqual(result.expanded_landing_pages, { status: 'observed', urls: ['https://clinic.example/observed'], unresolved: true });
  h.data.expanded_landing_page_view[0].campaign.id = '31';
  result = await h.run();
  assert.equal(result.expanded_landing_pages.status, 'unavailable');
  assert.equal(result.urls.length, 2);
  h.data.campaign[0].campaign.assetAutomationSettings = [{
    assetAutomationType: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'OPTED_OUT',
  }];
  result = await h.run(); assert.equal(result.complete, true);
  assert.equal(result.expanded_landing_pages, undefined);
  for (const settings of [[], [{ assetAutomationType: 'TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'OPTED_OUT' }],
    [{ assetAutomationType: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'OPTED_IN' }],
    [{ assetAutomationType: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'UNKNOWN' }]]) {
    h.data.campaign[0].campaign.assetAutomationSettings = settings;
    assert.equal((await h.run()).complete, false);
  }
});
test('foreign identities, partial responses and malformed form metadata fail the whole check', async () => {
  for (const mutate of [h => { h.data.campaign_asset[0].customer.id = '99'; },
    h => { h.data.ad_group_ad[0].campaign.id = '99'; }, h => { h.data.campaign_asset[0].asset.leadFormAsset = {}; },
    h => { h.data.ad_group = Array(2001).fill(row({ adGroup: { id: '40' } })); }]) {
    const h = discovery(); mutate(h); await assert.rejects(h.run(), /workspace_google_/);
  }
});
test('a response arriving after the inspection deadline cannot become a successful proof', async t => {
  const h = discovery(); let at = 1;
  t.mock.method(Date, 'now', () => at);
  await assert.rejects(inspectGoogleDestinations({ reference, now, read: async input => {
    const result = await h.read(input); at += 50001; return result;
  } }), { code: 'workspace_google_check_timeout' });
  assert.equal(h.calls.length, 1);
});
test('destination reads overlap within a bounded batch and settle before a failed check returns', async () => {
  const h = discovery();
  let running = 0;
  let mostRunning = 0;
  await assert.rejects(inspectGoogleDestinations({ reference, now, read: async input => {
    running++;
    mostRunning = Math.max(mostRunning, running);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (input.query.includes('FROM campaign_asset')) throw Object.assign(Error('provider_error'), { code: 'provider_error' });
      return await h.read(input);
    } finally { running--; }
  } }), { code: 'provider_error' });
  assert.equal(mostRunning, 3);
  assert.equal(running, 0);
  assert.ok(h.calls.every(call => !call.query.includes("field_type = 'SITELINK'")));
});
test('unsafe URLs, calls and missing ads remain incomplete instead of proving form coverage', async () => {
  for (const url of ['javascript:alert(1)', 'https://user:password@clinic.example/']) {
    const h = discovery(); h.data.ad_group_ad[0].adGroupAd.ad.finalUrls = [url];
    const result = await h.run(); assert.equal(result.complete, false); assert.deepEqual(result.urls, []);
  }
  const h = discovery(); h.data.ad_group_ad[0].adGroupAd.ad.type = 'CALL_AD';
  assert.equal((await h.run()).complete, false);
  h.data.ad_group_ad = []; assert.ok((await h.run()).unknown_reasons.includes('no_ads'));
});

function runtime() {
  const h = discovery();
  const setting = { id: 'setting', scope_type: 'clinic', scope_id: 1, accounts: [{ provider: 'google_ads', account_id: '20', include_future: true, campaign_ids: [] }] };
  const clinic = { id_clinica: 1, estado_clinica: true };
  const campaign = { ...reference, provider: 'google_ads', id: 'google_ads:20:30', assigned: true, clinicId: 1 };
  const state = { setting, assignments: [{ id: 1, scopeKey: 'clinic:1', status: 'active', googleConnectionId: 7 }],
    cached: { id: 1, destination_detection: { legacy_urls: true } }, writes: [], permitted: true, beforeRead: null };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const models = { sequelize: { transaction: async fn => fn(transaction) }, Clinica: { findByPk: async () => clinic },
    CampaignWorkspaceSetting: { findOne: async () => state.setting, findByPk: async () => state.setting, findAll: async () => [state.setting] },
    ClinicGoogleAdsAccount: { findAll: async () => [{ id: 1, customerId: '20', assignmentScope: 'clinic', clinicaId: 1, googleConnectionId: 7 }] },
    GoogleConnectionAssignment: { findAll: async () => state.assignments },
    GoogleConnection: { findByPk: async () => ({ id: 7, googleUserId: 'fictitious-subject', accessToken: 'private', expiresAt: '2099-01-01', scopes: GOOGLE_ADS_SCOPE }) },
    ExternalCampaignAssignment: { findAll: async () => [] },
    ExternalCampaignInventory: { findAll: async () => [state.cached], update: async (value, options) => {
      assert.equal(options.transaction, transaction); state.writes.push(value); state.cached = { ...state.cached, ...value };
    } },
  };
  installGoogleAdsLegacyModels(models);
  const dependencies = { models, scope: { clinicIds: [1] }, actorId: 7, loadInventory: async () => ({ campaigns: [campaign] }),
    hasAccess: async () => state.permitted, now: () => now, ensureToken: async () => ({ accessToken: 'private' }),
    read: async input => { state.beforeRead?.(); return h.read(input); } };
  const context = () => googleDestinationContext({ ...dependencies, reference: googleCampaignReference(reference), now });
  return { ...h, state, dependencies, context,
    run: async revision => refreshGoogleDestinations({ ...dependencies, input: { ...reference, revision: revision || (await context()).revision } }) };
}
test('refresh writes only versioned destination metadata and preserves other caches', async () => {
  const h = runtime(); await h.run();
  assert.equal(h.state.writes.length, 2);
  assert.equal(h.state.cached.destination_detection.legacy_urls, true);
  assert.equal(h.state.cached.destination_detection.workspace_google.status, 'checked');
  assert.ok(h.state.cached.destination_detection.workspace_google.access_fingerprint);
  assert.ok(!JSON.stringify(h.state.writes).includes('private'));
});
test('a provider timeout is persisted as retryable destination metadata', async () => {
  const h = runtime();
  h.state.beforeRead = () => { throw Object.assign(new Error('private'), { code: 'provider_timeout' }); };
  await h.run();
  const { status, error, complete } = h.state.cached.destination_detection.workspace_google;
  assert.deepEqual({ status, error, complete }, { status: 'failed', error: 'workspace_google_check_timeout', complete: false });
  assert.ok(!JSON.stringify(h.state.writes).includes('private'));
});
test('claim and finalization retry database contention without repeating Google reads', async () => {
  const h = runtime();
  const sequelize = h.dependencies.models.sequelize;
  const transact = sequelize.transaction;
  const healthy = runtime(); await healthy.run();
  let attempts = 0;
  sequelize.transaction = async run => {
    attempts++;
    if (attempts === 1 || attempts === 3) {
      throw Object.assign(new Error('fictitious contention'), { original: { code: 'ER_LOCK_DEADLOCK' } });
    }
    return transact(run);
  };
  await h.run();
  assert.equal(attempts, 4);
  assert.deepEqual(h.calls.map(call => call.query), healthy.calls.map(call => call.query));
  assert.equal(h.state.writes.length, 2);
  assert.equal(h.state.cached.destination_detection.workspace_google.status, 'checked');
});
test('retrying local finalization still aborts if access changed', async () => {
  const h = runtime();
  const sequelize = h.dependencies.models.sequelize;
  const transact = sequelize.transaction;
  let attempts = 0;
  sequelize.transaction = async run => {
    if (++attempts === 2) {
      h.state.permitted = false;
      throw Object.assign(new Error('fictitious timeout'), { original: { code: 'ER_LOCK_WAIT_TIMEOUT' } });
    }
    return transact(run);
  };
  await assert.rejects(h.run(), { code: 'marketing_scope_forbidden' });
  assert.equal(attempts, 3);
  assert.equal(h.state.writes.length, 1);
});
test('revoked write access, stale revision and unselected accounts cannot start provider IO', async () => {
  for (const mutate of [h => { h.state.permitted = false; }, h => { h.state.setting.accounts = []; }]) {
    const h = runtime(); mutate(h); await assert.rejects(h.run()); assert.equal(h.calls.length, 0); assert.equal(h.state.writes.length, 0);
  }
  const h = runtime(); await assert.rejects(h.run('a'.repeat(64)), /conflict/); assert.equal(h.calls.length, 0);
});
test('scope changes during a query cannot commit a successful destination proof', async () => {
  for (const mutate of [h => { h.state.permitted = false; }, h => { h.state.assignments = []; }]) {
    const h = runtime(); h.state.beforeRead = () => mutate(h); await assert.rejects(h.run());
    assert.equal(h.state.writes.length, 1); assert.equal(h.state.cached.destination_detection.workspace_google.complete, false);
  }
});
test('provider failures replace old green metadata with a sanitized failed check', async () => {
  const h = runtime(); h.dependencies.read = async () => { throw Object.assign(new Error('private token'), { status: 403 }); };
  await h.run(); const detection = h.state.cached.destination_detection.workspace_google;
  assert.equal(detection.status, 'failed'); assert.equal(detection.complete, false); assert.equal(detection.forms.length, 0);
  assert.ok(!JSON.stringify(detection).includes('private'));
});

test('nightly Google worker uses the real scoped detector and preserves the existing observed URL cache', async () => {
  const { JOB_TYPE, ORIGIN, runDestinationRefresh } = require('../../services/campaignWorkspaceDestinationRefresh.service');
  const h = runtime();
  Object.assign(h.state.setting, { id: '11111111-1111-4111-8111-111111111111', version: 1, updated_by_user_id: 7 });
  h.dependencies.models.Usuario = { findByPk: async () => ({ id_usuario: 7, estado_cuenta: 'activo' }) };
  const dependencies = { ...h.dependencies, env: { CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'true' },
    refreshGoogle: args => refreshGoogleDestinations({ ...args, read: h.dependencies.read, ensureToken: h.dependencies.ensureToken }),
    enqueue: async () => { throw new Error('only_one_campaign'); } };
  const input = { schema_version: 1, setting_id: h.state.setting.id, provider: 'google_ads', account_id: '20', cycle_at: now.toISOString() };
  const job = { type: JOB_TYPE, origin: ORIGIN, requested_by: null };
  const result = await runDestinationRefresh(input, job, dependencies);
  assert.equal(result.status, 'completed', JSON.stringify(result)); assert.equal(result.checked, 1);
  const detection = h.state.cached.destination_detection;
  assert.equal(detection.workspace_google.complete, true); assert.equal(detection.legacy_urls, true);
  assert.equal(detection.workspace_google.kind, 'mixed');
  const reads = h.calls.length;
  assert.equal((await runDestinationRefresh(input, job, dependencies)).cached, 1);
  assert.equal(h.calls.length, reads);
});
