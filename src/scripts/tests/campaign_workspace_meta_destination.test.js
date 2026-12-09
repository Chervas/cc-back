'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { campaignReference, creativeDestinations, detectDestinations, graphList, revision, refreshMetaCampaignDestinations, metaCampaignContext, campaignPagePairs } = require('../../services/campaignWorkspaceMetaDestination.service');

const now = new Date('2026-09-10T15:00:00Z');
const ad = (id = '10', patch = {}) => ({ id, account_id: '20', campaign_id: '30', effective_status: 'ACTIVE',
  creative: { object_story_spec: { page_id: '40', link_data: { link: 'https://clinic.example',
    call_to_action: { type: 'SIGN_UP', value: { lead_gen_form_id: '50', link: 'https://clinic.example/privacy' } } } } }, ...patch });

test('Meta preparation only accepts exact provider IDs and a cache revision, never browser ownership or tokens', () => {
  const input = { account_id: '20', campaign_id: '30', revision: revision(null) };
  assert.equal(campaignReference(input, true).provider, 'meta_ads');
  for (const patch of [{ account_id: 'act_20' }, { campaign_id: '../me' }, { actorId: 3 }, { token: 'private' }, { campaign_id: 30 }, { revision: null }]) {
    assert.throws(() => campaignReference({ ...input, ...patch }, true), /invalid_meta_preparation/);
  }
});
test('a native CTA website link is not classified as a second reception destination', () => {
  const result = creativeDestinations(ad());
  assert.deepEqual(result.forms, [{ form_id: '50', page_id: '40', ad_ids: ['10'] }]);
  assert.deepEqual(result.urls, []);
});
test('different cohorts sharing one canonical connection do not enter each other\'s Page/account discovery', async () => {
  const prepared = [], requested = [];
  const owner = { enrollment_id: '11111111-1111-4111-8111-111111111111', scope_key: 'group:28', connection_ref: 'meta:shared' };
  const rows = [{ mapping_id: 8, ...owner }, { mapping_id: 99, enrollment_id: '22222222-2222-4222-8222-222222222222', scope_key: 'group:29', connection_ref: 'meta:shared' }];
  const models = { MetaMarketingBrokerBinding: { findAll: async ({ where }) => {
    requested.push(where); return where.mapping_id ? [owner] : rows.filter(row => ['enrollment_id', 'scope_key', 'connection_ref'].every(key => row[key] === where[key]));
  } } };
  const context = { accountAssetId: 11, accountContext: {}, connection: { id: 1 }, campaign: { clinicId: 1 }, reader: {
    assertAccount: async () => ({ scopeKey: 'group:28', connectionRef: 'meta:shared' }),
    preparePair: async pageId => { prepared.push(pageId); assert.equal(pageId, 8); return {}; },
    assertPair: async () => ({ page: { clinicIds: [1, 70] } }),
  } };
  assert.equal((await campaignPagePairs({ models, context })).length, 1);
  assert.deepEqual(prepared, [8]); assert.equal(requested[1].enrollment_id, owner.enrollment_id);
  assert.equal(requested[1].scope_key, 'group:28');
});
test('video, template and carousel CTA form references are detected and deduplicated across ads', () => {
  for (const block of ['video_data', 'template_data']) {
    assert.equal(creativeDestinations(ad('10', { creative: { object_story_spec: { page_id: '40', [block]: {
      call_to_action: { value: { lead_gen_form_id: '50' } },
    } } } })).forms[0].form_id, '50');
  }
  const result = detectDestinations([ad(), ad('11')], true, now);
  assert.equal(result.kind, 'lead_form'); assert.deepEqual(result.forms[0].ad_ids, ['10', '11']);
});
test('Meta dynamic CTAs report explicit native forms without guessing mixed or unsafe destinations', () => {
  const call = (value, type = 'SIGN_UP') => ({ type, value });
  const dynamic = (calls, types) => creativeDestinations(ad('10', { creative: { actor_id: '40',
    asset_feed_spec: { call_to_actions: calls, call_to_action_types: types } } }));
  assert.deepEqual(dynamic([call({ lead_gen_form_id: 50 }), call({ lead_gen_form_id: '50' }), call({ lead_gen_form_id: '51' })]), {
    known: true, urls: [], forms: [{ form_id: '50', page_id: '40', ad_ids: ['10'] }, { form_id: '51', page_id: '40', ad_ids: ['10'] }],
  });
  assert.equal(dynamic([call({ lead_gen_form_id: '50' }), call({ link: 'https://clinic.example/new' }, 'OPEN_LINK')]).known, false);
  assert.equal(dynamic([call({ lead_gen_form_id: '50' }), call({ lead_gen_form_id: '51' }, 'WHATSAPP_MESSAGE')]).known, false);
  assert.equal(dynamic([call({ lead_gen_form_id: '50' })], ['SIGN_UP', 'WHATSAPP_MESSAGE']).known, false);
  assert.equal(dynamic([call({ lead_gen_form_id: Number.MAX_SAFE_INTEGER + 1 })]).known, false);
  assert.equal(dynamic({ invalid: true }).known, false);
});

test('every ad matters: mixed, unknown, missing, or incompletely paginated creatives never become fully prepared', () => {
  const web = ad('11', { creative: { link_url: 'https://clinic.example/landing' } });
  assert.equal(detectDestinations([ad(), web], true, now).kind, 'mixed');
  const partial = detectDestinations([ad(), ad('11', { creative: {} })], true, now);
  assert.equal(partial.complete, false);
  assert.equal(partial.unknown_ad_count, 1);
  assert.deepEqual(partial.unknown_ad_ids, ['11']);
  assert.equal(detectDestinations([ad(), ad('11', { creative: {} })], false, now).unknown_ad_ids, undefined);
  assert.equal(detectDestinations([ad()], false, now).kind, 'unknown');
  assert.equal(detectDestinations([], true, now).complete, false);
});
test('dynamic website URLs are all retained but credentials, internal Meta destinations and calls are not treated as forms', () => {
  const result = creativeDestinations(ad('1', { creative: { call_to_action_type: 'MAKE_AN_APPOINTMENT',
    asset_feed_spec: { link_urls: [{ website_url: 'https://a.example/' }, { website_url: 'https://b.example/' }] } } }));
  assert.deepEqual(result.urls, ['https://a.example/', 'https://b.example/']); assert.equal(result.known, true);
  for (const link_url of ['javascript:alert(1)', 'https://user:secret@example.org', 'https://wa.me/123', '//example.org']) {
    assert.equal(creativeDestinations(ad('1', { creative: { link_url } })).known, false);
  }
  assert.equal(creativeDestinations(ad('1', { creative: { call_to_action_type: 'CALL_NOW', link_url: 'https://a.example/' } })).known, false);
  assert.equal(creativeDestinations(ad('1', { creative: { link_url: 'https://a.example/branch?form=private' } })).known, false);
  assert.deepEqual(creativeDestinations(ad('1', { creative: { object_url: 'https://a.example/branch?cc_meta_campaign_id=1' } })).urls,
    ['https://a.example/branch']);
  assert.equal(creativeDestinations(ad('1', { creative: { asset_feed_spec: {
    call_to_action_types: ['WHATSAPP_MESSAGE'], link_urls: [{ website_url: 'https://a.example/' }],
  } } })).known, false);
});
test('paging uses opaque cursors on the authorized endpoint, never next URLs; repeated and missing cursors are incomplete', async () => {
  const calls = [];
  const result = await graphList('30/ads', 'id', 'private', async (path, options) => {
    calls.push({ path, options }); return calls.length === 1
      ? { data: { data: [ad()], paging: { next: 'https://evil.example/?access_token=steal', cursors: { after: 'opaque' } } } }
      : { data: { data: [ad('11')] } };
  });
  assert.equal(result.rows.length, 2); assert.equal(result.complete, true);
  assert.ok(calls.every(call => call.path === '30/ads')); assert.equal(calls[1].options.params.after, 'opaque');
  for (const cursors of [undefined, { after: 'repeat' }]) {
    const partial = await graphList('30/ads', 'id', 'private', async () => ({ data: { data: [], paging: { next: 'next', cursors } } }));
    assert.equal(partial.complete, false);
  }
});

function harness() {
  const campaign = { id: 'meta_ads:20:30', provider: 'meta_ads', account_id: '20', campaign_id: '30', clinicId: 1,
    assigned: true, name: 'Campaign', accountName: 'Account', status: 'ACTIVE', lastSeenAt: now };
  const state = { campaigns: [campaign], setting: null, cached: null, writes: [], calls: [], assignments: [{ scopeKey: 'clinic:1', metaConnectionId: 7 }],
    connection: { id: 7, accessToken: 'private-token', expiresAt: '2099-01-01' }, graphRows: [ad()], beforeTransaction: null,
    transactions: 0, now };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const models = {
    Clinica: { findByPk: async () => ({ id_clinica: 1 }) },
    CampaignWorkspaceSetting: { findOne: async () => structuredClone(state.setting) },
    ClinicMetaAsset: { findAll: async () => [{ id: 11, assignmentScope: 'clinic', clinicaId: 1, metaConnectionId: 7 }] },
    MetaMarketingBrokerBinding: { findAll: async ({ where }) => where.mapping_id ? [{ enrollment_id: '11111111-1111-4111-8111-111111111111',
      scope_key: 'clinic:1', connection_ref: 'meta:fixture' }] : [{ mapping_id: 8 }] },
    MetaConnectionAssignment: { findAll: async () => state.assignments },
    MetaConnection: { findByPk: async () => structuredClone(state.connection) },
    ExternalCampaignInventory: { findAll: async () => state.cached ? [state.cached] : [],
      create: async (value, options) => { assert.equal(options.transaction, transaction); state.writes.push(value); state.cached = { id: 1, ...value }; },
      update: async (value, options) => { assert.equal(options.transaction, transaction); state.writes.push(value); state.cached = { ...state.cached, ...value }; } },
    sequelize: { transaction: async fn => { state.beforeTransaction?.(++state.transactions); return fn(transaction); } },
  };
  const loadInventory = async () => ({ campaigns: state.campaigns, selectedClinics: [{ id_clinica: 1, estado_clinica: 1 }] });
  const read = async (path, options) => {
    state.calls.push({ path, options });
    await state.beforeRead?.(path);
    if (state.graphError) throw state.graphError;
    if (path !== '30/ads' && state.formError) throw state.formError;
    return path === '30/ads' ? { data: { data: state.graphRows } }
      : { data: { id: '50', page_id: '40', name: 'First visit', status: 'ACTIVE', ...state.form } };
  };
  const account = () => {
    if (!state.assignments.length || !state.connection.expiresAt || !Number.isFinite(+new Date(state.connection.expiresAt))
      || +new Date(state.connection.expiresAt) < Date.now()) throw Object.assign(Error('revoked'), { code: 'asset_revoked' });
    return { id: '20', mappingId: 11, connectionId: 7, clinicIds: [1], scopeKey: 'clinic:1', tenantRef: 'clinic:1',
      connectionRef: 'meta:fixture', generation: revision(state.connection) };
  };
  const reader = { prepareAccount: async () => ({}), assertAccount: async () => account(), preparePair: async () => ({}),
    assertPair: async () => ({ page: { id: '40', clinicIds: [1] }, account: account(), fingerprint: 'binding' }),
    read: async (_pair, family, payload, budget) => {
      const response = await read(family === 'destinations' ? '30/ads' : payload.formId, { timeout: budget.timeoutMs, maxRetries: 0 });
      if (family === 'form') return { form: response.data };
      return { results: response.data.data.map(row => ({ ...row, adset_id: '25', creative: { id: '99', page_id: row.creative?.object_story_spec?.page_id || null,
        lead_gen_form_id: creativeDestinations(row).forms[0]?.form_id || null } })), nextCursor: null };
    } };
  return { state, models, loadInventory, read, reader, run: (options = {}) => refreshMetaCampaignDestinations({ models, scope: { clinicIds: [1] },
    input: { account_id: '20', campaign_id: '30', revision: revision(state.cached?.destination_detection) }, loadInventory, now: () => state.now, reader, ...options }) };
}
test('nightly Meta worker invokes the real scoped detector, saves the cache and makes no publication or lead request', async () => {
  const { JOB_TYPE, ORIGIN, runDestinationRefresh } = require('../../services/campaignWorkspaceDestinationRefresh.service');
  const h = harness();
  h.state.setting = { id: '11111111-1111-4111-8111-111111111111', version: 1, scope_type: 'clinic', scope_id: 1,
    updated_by_user_id: 7, accounts: [{ provider: 'meta_ads', account_id: '20', include_future: true, campaign_ids: [] }] };
  h.models.CampaignWorkspaceSetting.findByPk = async () => structuredClone(h.state.setting);
  h.models.Usuario = { findByPk: async () => ({ id_usuario: 7, estado_cuenta: 'activo' }) };
  h.models.Clinica.findByPk = async () => ({ id_clinica: 1, estado_clinica: true });
  const deps = { models: h.models, loadInventory: h.loadInventory, hasAccess: async () => true, now: () => now,
    env: { CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'true', CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED: 'true' },
    refreshMeta: args => refreshMetaCampaignDestinations({ ...args, reader: h.reader }),
    metaContext: args => metaCampaignContext({ ...args, reader: h.reader }),
    enqueue: async () => { throw new Error('only_one_campaign'); } };
  const payload = { schema_version: 1, setting_id: h.state.setting.id, provider: 'meta_ads', account_id: '20', cycle_at: now.toISOString() };
  const request = { type: JOB_TYPE, origin: ORIGIN, requested_by: null };
  const result = await runDestinationRefresh(payload, request, deps);
  assert.equal(result.status, 'completed'); assert.equal(result.checked, 1);
  assert.equal(h.state.cached.destination_detection.complete, true);
  assert.deepEqual(h.state.calls.map(row => row.path), ['30/ads', '50']);
  assert.equal((await runDestinationRefresh(payload, request, deps)).cached, 1);
  assert.equal(h.state.calls.length, 2);
  h.state.graphError = { response: { status: 401, data: { error: { code: 190 } } } };
  const nextCycle = { ...payload, cycle_at: new Date(+now + 86400000).toISOString() };
  deps.now = () => new Date(nextCycle.cycle_at);
  assert.equal((await runDestinationRefresh(nextCycle, request, deps)).retryable, false);
  assert.equal(h.state.cached.destination_detection.complete, false);
  assert.equal((await runDestinationRefresh(nextCycle, request, deps)).retryable, false);
  assert.equal(h.state.calls.length, 3, 'a rejected credential is not retried by the nightly worker');
});
for (const { code, delay, expected, rejectedReads } of [
  { code: 'rate_limited', delay: 95 * 60000, expected: 'workspace_meta_rate_limited', rejectedReads: 1 },
  { code: 'oauth_flow_busy', delay: 30000, expected: 'workspace_meta_check_busy', rejectedReads: 2 },
]) test(`${code} resumes the same Meta campaign without spending its retry budget`, async () => {
  const { JOB_TYPE, ORIGIN, runDestinationRefresh, needsSetupCheck } = require('../../services/campaignWorkspaceDestinationRefresh.service');
  const { createMetaMarketingAdsReader } = require('../../services/metaMarketingAdsReader.service');
  const { retryBudgetProof } = require('../../lib/metaLeadBrokerCooldown');
  const h = harness();
  const { state, models } = h;
  state.setting = { id: '11111111-1111-4111-8111-111111111111', version: 1, scope_type: 'clinic', scope_id: 1,
    updated_by_user_id: 7, accounts: [{ provider: 'meta_ads', account_id: '20', include_future: true, campaign_ids: [] }] };
  models.CampaignWorkspaceSetting.findByPk = async () => structuredClone(state.setting);
  models.Usuario = { findByPk: async () => ({ id_usuario: 7, estado_cuenta: 'activo' }) };
  models.Clinica.findByPk = async () => ({ id_clinica: 1, estado_clinica: true });
  const assertAccount = h.reader.assertAccount;
  h.reader.assertAccount = async () => ({ ...await assertAccount(), kind: 'ad_account' });
  let calls = 0;
  const adsReader = createMetaMarketingAdsReader({ enabled: () => true,
    scope: { prepare: async () => ({}), assertContext: h.reader.assertAccount },
    client: { execute: async ({ requestId, operation }) => {
      assert.equal(operation, 'meta.marketing.ads.destinations.read.v1');
      if (++calls <= rejectedReads) throw Object.assign(Error(code), { code, ...(code === 'rate_limited' ? { retryAfterMs: delay } : {}) });
      return { requestId, data: { results: [{ id: '10', account_id: '20', campaign_id: '30',
        effective_status: 'ACTIVE', destination: { page_id: null, form_ids: [], urls: ['https://clinic.example/'], known: true } }],
        nextPageToken: null, usage: { nextAllowedAt: 0, pauseUntil: 0, usagePct: 0 } } };
    } },
  });
  const deps = { models, loadInventory: h.loadInventory, hasAccess: async () => true, now: () => state.now,
    env: { CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'true', CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED: 'true' },
    refreshMeta: args => refreshMetaCampaignDestinations({ ...args, reader: h.reader, adsReader }),
    metaContext: args => metaCampaignContext({ ...args, reader: h.reader }) };
  const payload = { schema_version: 1, setting_id: state.setting.id, provider: 'meta_ads', account_id: '20', cycle_at: now.toISOString() };
  const job = { id: 8, type: JOB_TYPE, origin: ORIGIN, requested_by: null, attempts: 2, max_attempts: 2 };
  const run = () => runDestinationRefresh(payload, job, deps);
  const wait = await run();
  assert.equal(wait.status, 'waiting');
  assert.equal(+wait.nextAllowedAt, +now + delay);
  assert.ok(retryBudgetProof(job, { status: 'waiting', nextRunAt: wait.nextAllowedAt, result: wait }, +now));
  const cached = state.cached.destination_detection;
  assert.equal(cached.complete, false);
  assert.equal(cached.check_error, expected);
  assert.equal(cached.check_retry_at, wait.nextAllowedAt.toISOString());
  const campaign = { ...state.campaigns[0], destinationReadMethod: 'ads',
    destinationCheck: { status: 'failed', error: expected, retryAt: cached.check_retry_at } };
  assert.equal(needsSetupCheck(campaign, now), false);
  state.now = new Date(+now + delay / 2);
  await assert.rejects(h.run({ adsReader }), { code: expected });
  const repeat = await run();
  assert.equal(+repeat.nextAllowedAt, +wait.nextAllowedAt);
  assert.ok(retryBudgetProof(job, { status: 'waiting', nextRunAt: repeat.nextAllowedAt, result: repeat }, +state.now));
  assert.equal(calls, rejectedReads);
  state.now = wait.nextAllowedAt;
  assert.equal(needsSetupCheck(campaign, state.now), true);
  const accounts = state.setting.accounts;
  state.setting.accounts = [];
  assert.equal((await run()).error_message, 'workspace_destination_account_not_selected');
  assert.equal(calls, rejectedReads);
  state.setting.accounts = accounts;
  assert.equal((await run()).status, 'completed');
  assert.equal(calls, rejectedReads + 1);
  assert.equal(state.cached.destination_detection.complete, true);
  assert.equal(state.cached.destination_detection.check_retry_at, undefined);
});
test('a background check revalidates its workspace actor before I/O and before the cache commit', async () => {
  for (const deniedAt of [1, 2]) {
    const h = harness(); let checks = 0;
    await assert.rejects(h.run({ authorize: async ({ transaction }) => {
      assert.ok(transaction); if (++checks === deniedAt) throw new Error('actor_revoked');
    } }), /actor_revoked/);
    assert.equal(h.state.writes.length, deniedAt === 1 ? 0 : 1);
    assert.equal(h.state.calls.length, deniedAt === 1 ? 0 : 2);
  }
});

test('first Meta Ads discovery reads the authorized campaign, resumes after a limit and checks the found form', async t => {
  const { requestSetupChecks, runDestinationRefresh } = require('../../services/campaignWorkspaceDestinationRefresh.service');
  const adsService = require('../../services/metaMarketingAdsReader.service');
  const h = harness();
  const { state, models } = h;
  const env = { META_MARKETING_ADS_SYNC_ENABLED: 'true', META_MARKETING_LEADGEN_ENABLED: 'true' };
  state.setting = { id: '11111111-1111-4111-8111-111111111111', version: 1, scope_type: 'clinic', scope_id: 1,
    updated_by_user_id: 7, preferences: { mode: 'measurement' },
    accounts: [{ provider: 'meta_ads', account_id: '20', include_future: true, campaign_ids: [] }] };
  models.CampaignWorkspaceSetting.findByPk = async () => structuredClone(state.setting);
  models.Usuario = { findByPk: async () => ({ id_usuario: 7, estado_cuenta: 'activo' }) };
  models.Clinica.findByPk = async () => ({ id_clinica: 1, estado_clinica: true });

  const assertAccount = h.reader.assertAccount;
  h.reader.assertAccount = async () => ({ ...await assertAccount(), kind: 'ad_account' });
  let requests = 0;
  const adsReader = adsService.createMetaMarketingAdsReader({ enabled: () => true,
    scope: { prepare: async mappingId => { assert.equal(mappingId, 11); return {}; }, assertContext: h.reader.assertAccount },
    client: { execute: async ({ requestId, operation, payload, tenantRef }) => {
      assert.equal(operation, 'meta.marketing.ads.destinations.read.v1');
      assert.deepEqual(payload, { campaignId: '30', pageToken: null });
      assert.equal(tenantRef, 'clinic:1');
      if (++requests === 1) throw Object.assign(Error('rate_limited'), { code: 'rate_limited', retryAfterMs: 120000 });
      return { requestId, data: { results: [{ id: '10', account_id: '20', campaign_id: '30', effective_status: 'ACTIVE',
        destination: { page_id: '40', form_ids: ['50'], urls: [], known: true } }],
      nextPageToken: null, usage: { nextAllowedAt: 0, pauseUntil: 0, usagePct: 0 } } };
    } },
  });
  t.mock.method(adsService, 'forModels', db => { assert.equal(db, models); return adsReader; });
  let work;
  const deps = { models, env, loadInventory: h.loadInventory, hasAccess: async () => true,
    enqueue: async item => {
      work = { ...item, id: 8, requested_by: item.requestedBy, status: 'pending', attempts: 2, max_attempts: 2 };
      return { created: true, job: work };
    } };
  assert.deepEqual(await requestSetupChecks({ ...deps, scope: { groupId: null, clinicIds: [1] }, actorId: 7, input: {}, now,
    schedule: async () => {} }), { success: true, pending: 1 });
  assert.equal(work.payload.initial_meta, true);
  const run = () => runDestinationRefresh(work.payload, work, {
    ...deps, now: () => state.now, metaContext: args => metaCampaignContext({ ...args, reader: h.reader }),
    refreshMeta: args => refreshMetaCampaignDestinations({ ...args, reader: h.reader }),
  });
  const wait = await run();
  assert.equal(+wait.nextAllowedAt, +now + 120000);
  Object.assign(state.campaigns[0], { destinationReadMethod: 'ads', destinationCheckedAt: now,
    destinationCheck: { status: 'failed', error: 'workspace_meta_rate_limited', retryAt: wait.nextAllowedAt.toISOString() } });
  assert.equal((await run()).status, 'waiting');
  assert.equal(requests, 1);
  state.now = wait.nextAllowedAt;
  assert.equal((await run()).status, 'completed');
  assert.equal(requests, 2);
  const result = state.cached.destination_detection;
  assert.equal(result.check_retry_at, undefined);
  assert.equal(result.kind, 'lead_form');
  assert.equal(result.complete, true);
  assert.equal(result.read_method, 'ads');
  assert.deepEqual(h.state.calls.map(row => row.path), ['50']);
  assert.equal(result.forms[0].metadata_accessible, true);
});
test('a busy Ads enrollment retries the same page once, retaining the first page and rechecking scope', async () => {
  const { createMetaMarketingAdsReader } = require('../../services/metaMarketingAdsReader.service');
  const h = harness();
  const assertAccount = h.reader.assertAccount;
  let preRetryChecks = 0;
  const cursor = 'a'.repeat(48);
  h.reader.assertAccount = async () => ({ ...await assertAccount(), kind: 'ad_account' });
  const commands = [];
  const adsReader = createMetaMarketingAdsReader({ enabled: () => true,
    scope: { prepare: async () => ({}), assertContext: h.reader.assertAccount },
    client: { execute: async ({ requestId, operation, payload }) => {
      assert.equal(operation, 'meta.marketing.ads.destinations.read.v1');
      commands.push({ requestId, ...payload });
      if (commands.length === 2) throw Object.assign(Error('owner busy'), { code: 'oauth_flow_busy' });
      if (commands.length === 3) assert.equal(preRetryChecks, 1);
      return { requestId, data: { results: [{ id: commands.length === 1 ? '10' : '11', account_id: '20', campaign_id: '30',
        effective_status: 'ACTIVE', destination: { page_id: null, form_ids: [], urls: ['https://clinic.example/'], known: true } }],
        nextPageToken: commands.length === 1 ? cursor : null, usage: { nextAllowedAt: 0, pauseUntil: 0, usagePct: 0 } } };
    } },
  });
  await h.run({ adsReader, authorize: async ({ transaction } = {}) => { if (!transaction) preRetryChecks++; } });
  assert.deepEqual(commands.map(({ campaignId, pageToken }) => [campaignId, pageToken]), [['30', null], ['30', cursor], ['30', cursor]]);
  assert.equal(new Set(commands.map(row => row.requestId)).size, 3);
  assert.equal(preRetryChecks, 1);
  assert.equal(h.state.cached.destination_detection.ad_count, 2);
  assert.equal(h.state.cached.destination_detection.complete, true);
  assert.equal(h.state.writes.length, 2);
});
test('a scoped check persists only destination metadata, with no asset, subscription, signal or advertising mutation', async () => {
  const h = harness(); await h.run();
  assert.equal(h.state.writes.length, 2); const detection = h.state.writes.at(-1).destination_detection;
  assert.equal(h.state.writes[0].destination_detection.complete, false);
  assert.equal(h.state.writes[0].destination_detection.check_status, 'checking');
  assert.equal(detection.kind, 'lead_form'); assert.equal(detection.forms[0].name, 'First visit');
  assert.ok(!JSON.stringify(h.state.writes).includes('private-token'));
  assert.ok(h.state.calls.every(call => !/leads|subscribed_apps/.test(call.path)));
  assert.ok(h.state.calls.every(call => call.options.maxRetries === 0 && call.options.timeout <= 30000));
});
test('unknown, unassigned, excluded and unauthorized campaigns cannot trigger provider queries', async () => {
  for (const mutate of [h => { h.state.campaigns = []; }, h => { h.state.campaigns[0].assigned = false; },
    h => { h.state.setting = { accounts: [] }; }, h => { h.state.assignments = []; },
    h => { h.state.connection.expiresAt = '2020-01-01'; }, h => { h.state.connection.expiresAt = 'invalid'; },
    h => { h.state.connection.expiresAt = null; }]) {
    const h = harness(); mutate(h); await assert.rejects(h.run()); assert.equal(h.state.calls.length, 0); assert.equal(h.state.writes.length, 0);
  }
});
test('a scope revocation or cache edit during provider IO cannot be committed', async () => {
  for (const mutate of [h => { h.state.assignments = []; }, h => { h.state.cached = { id: 1, destination_detection: { changed: true } }; },
    h => { h.state.setting = { accounts: [] }; }, h => { h.state.connection.accessToken = 'replaced-private-token'; }]) {
    const h = harness(); h.state.beforeTransaction = count => { if (count === 2) mutate(h); };
    await assert.rejects(h.run()); assert.equal(h.state.writes.length, 1);
    assert.equal(h.state.writes[0].destination_detection.complete, false);
  }
});
test('a Meta check can finish after MySQL reorders the JSON keys of its saved lease', async () => {
  const h = harness();
  h.state.beforeTransaction = count => {
    if (count !== 2) return;
    const pending = h.state.cached.destination_detection;
    h.state.cached.destination_detection = Object.fromEntries(Object.entries(pending).reverse());
    assert.notEqual(revision(h.state.cached.destination_detection), revision(pending));
  };
  await h.run();
  assert.equal(h.state.cached.destination_detection.complete, true);
  assert.equal(h.state.cached.destination_detection.check_status, undefined);
  assert.equal(h.state.writes.length, 2);
});
test('provider identities are checked against the chosen account and campaign, including forms and conflicting duplicates', async () => {
  for (const patch of [{ account_id: '999' }, { campaign_id: '999' }, { id: 10 }]) {
    const h = harness(); h.state.graphRows = [ad('10', patch)];
    await assert.rejects(h.run(), /identity_mismatch/); assert.equal(h.state.cached.destination_detection.complete, false);
  }
  const h = harness(); h.state.form = { page_id: '999' };
  await assert.rejects(h.run(), /identity_mismatch/);
  const duplicate = harness(); duplicate.state.graphRows = [ad(), ad('10', { creative: {} })];
  await assert.rejects(duplicate.run(), /identity_mismatch/);
});
test('permission and rate-limit errors preserve historical destinations but invalidate the previous successful proof', async () => {
  for (const code of [190, 4, 500]) {
    const h = harness(); await h.run(); const before = structuredClone(h.state.cached.destination_detection);
    h.state.graphError = { response: { data: { error: { code, message: 'private-contact' } } }, config: { token: 'private-token' } };
    await assert.rejects(h.run(), error => { assert.equal(error.status, 409); assert.ok(!JSON.stringify(error).includes('private')); return true; });
    const after = h.state.cached.destination_detection;
    assert.equal(after.complete, false); assert.equal(after.check_status, 'failed');
    assert.deepEqual(after.forms, before.forms); assert.deepEqual(after.urls, before.urls);
    assert.equal(after.checked_at, before.checked_at);
    assert.ok(!JSON.stringify(after).includes('private'));
  }
});
test('partial form metadata is not advertised as a proven permission to retrieve leads', async () => {
  const h = harness(); h.state.form = { name: null };
  await h.run();
  const form = h.state.writes.at(-1).destination_detection.forms[0];
  assert.equal(form.metadata_accessible, true); assert.equal(form.leads_accessible, undefined);
});

test('a check invalidates a cached success before the first provider call and prevents concurrent reads', async () => {
  const h = harness(); await h.run(); h.state.calls = [];
  h.state.beforeRead = async path => {
    if (path !== '30/ads') return;
    assert.equal(h.state.cached.destination_detection.complete, false);
    assert.equal(h.state.cached.destination_detection.check_status, 'checking');
    await assert.rejects(h.run(), /workspace_meta_check_busy/);
  };
  await h.run(); assert.equal(h.state.calls.length, 2);
  assert.equal(h.state.cached.destination_detection.complete, true);
  assert.equal(h.state.cached.destination_detection.check_status, undefined);
});

test('an invalid session encountered in form metadata stops the check, without trying another form or token', async () => {
  const h = harness(); h.state.graphRows = [ad(), ad('11', { creative: { call_to_action: { value: { lead_gen_form_id: '51' } } } })];
  h.state.formError = { response: { status: 401, data: { error: { code: 190, error_subcode: 460 } } } };
  await assert.rejects(h.run(), error => error.code === 'workspace_meta_permissions_required');
  assert.deepEqual(h.state.calls.map(call => call.path), ['30/ads', '50']);
  assert.equal(h.state.cached.destination_detection.check_error, 'workspace_meta_permissions_required');
});

test('an expired check can be replaced, but its delayed response cannot overwrite the newer proof', async () => {
  const h = harness(); let entered; let release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  h.state.beforeRead = async () => { h.state.beforeRead = null; entered(); await blocked; };
  const first = h.run(); await waiting;
  h.state.now = new Date(+now + 121000);
  await h.run(); const newer = structuredClone(h.state.cached.destination_detection);
  release(); await assert.rejects(first, /workspace_meta_check_conflict/);
  assert.deepEqual(h.state.cached.destination_detection, newer);
  assert.equal(newer.complete, true);
});
