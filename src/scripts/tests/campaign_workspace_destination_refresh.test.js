'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { DISPATCH_TYPE, JOB_TYPE, ORIGIN, SETUP_ORIGIN, PAGE_SIZE, enqueueDestinationRefreshes, requestSetupChecks, runDestinationRefresh,
  setupProviderEnabled } = require('../../services/campaignWorkspaceDestinationRefresh.service');
const { workspaceActivationAvailable, workspaceSignalAvailable, workspaceSignalWorkerEnabled } = require('../../lib/campaignWorkspaceRollout');
const { adsDestinationReaderEnabled } = require('../../services/campaignWorkspaceMetaDestination.service');
const { JOB_TYPES: FIRST_CHECK_TYPES, runFirstCheck } = require('../../services/campaignWorkspaceFirstCheck.service');

const NOW = new Date('2026-09-11T01:15:00.000Z');
const uid = index => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
const account = (provider = 'google_ads', account_id = '20') => ({ provider, account_id, include_future: true, campaign_ids: [] });
const flags = () => ({ CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'true', CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED: 'true' });
const scopedMetaFlags = () => ({ META_MARKETING_LEADGEN_ENABLED: 'true', META_MARKETING_ADS_SYNC_ENABLED: 'true',
  CAMPAIGN_WORKSPACE_META_RECEPTION_REFRESH_SCOPES: 'clinic:1:meta_ads:20' });
const job = () => ({ type: JOB_TYPE, origin: ORIGIN, requested_by: null });
const payload = (provider = 'google_ads') => ({ schema_version: 1, setting_id: uid(1), provider, account_id: '20', cycle_at: NOW.toISOString() });
const denied = code => Object.assign(new Error('private-provider-body'), { code });

function harness(provider = 'google_ads') {
  const state = { setting: { id: uid(1), scope_type: 'clinic', scope_id: 1, version: 1, updated_by_user_id: 7, accounts: [account(provider)] },
    members: [{ id_clinica: 1, estado_clinica: true }], clinicSettings: [], user: { id_usuario: 7, estado_cuenta: 'activo' }, access: true,
    env: flags(), campaigns: ['30', '31', '32'].map(campaign_id => ({ provider, account_id: '20', campaign_id,
      status: 'ENABLED', assigned: true, clinicId: 1 })), proofs: new Map(), queued: [], refreshed: [], calls: [], now: NOW };
  const models = {
    CampaignWorkspaceSetting: { findByPk: async () => structuredClone(state.setting), findAll: async () => state.clinicSettings,
      findOne: async options => state.clinicSettings.find(row => row.scope_id === options.where.scope_id) || null },
    Usuario: { findByPk: async userId => { assert.equal(userId, 7); return state.user; } },
    Clinica: { findByPk: async () => state.members[0] || null, findAll: async () => state.members },
  };
  const context = async ({ reference }) => {
    state.calls.push(reference); if (state.contextError) throw state.contextError;
    const proof = state.proofs.get(reference.campaign_id);
    return { revision: 'a'.repeat(64), detection: proof, cached: { destination_detection: proof }, account: { fingerprint: 'authorized' } };
  };
  const refresh = async options => {
    state.refreshed.push(options.input.campaign_id);
    assert.equal(options.input.revision, 'a'.repeat(64)); assert.equal(options.actorId, 7);
    await options.authorize();
    if (state.duringRead) state.duringRead();
    await options.authorize();
    if (state.refreshError) throw state.refreshError;
    state.proofs.set(options.input.campaign_id, state.refreshProof || { source: provider === 'google_ads' ? 'workspace_google_ads' : 'workspace_meta_graph',
      status: 'checked', checked_at: state.now.toISOString(), complete: true, access_fingerprint: 'authorized' });
  };
  const deps = { models, env: state.env, now: () => state.now,
    hasAccess: async options => { assert.equal(options.access, 'write'); assert.equal(options.userId, 7); return state.access; },
    loadInventory: async options => {
      assert.deepEqual(options.accountReference, { provider, account_id: '20' });
      return { campaigns: state.campaigns, accounts: state.accounts, google: state.google };
    },
    googleContext: context, metaContext: context, refreshGoogle: refresh, refreshMeta: refresh,
    enqueue: async request => { state.queued.push(request); if (state.enqueueError) throw state.enqueueError; return { created: true }; },
  };
  return { state, deps, run: (input = payload(provider), request = job()) => runDestinationRefresh(input, request, deps) };
}

test('closed gates do not read the database, enqueue work or touch a provider', async () => {
  const unavailable = new Proxy({}, { get: () => { throw new Error('unreachable'); } });
  assert.equal((await enqueueDestinationRefreshes({}, { env: {}, models: unavailable })).disabled, true);
  assert.equal((await runDestinationRefresh(payload(), job(), { env: {}, models: unavailable })).disabled, true);
  const h = harness('meta_ads'); delete h.state.env.CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED;
  assert.equal((await h.run()).disabled, true); assert.equal(h.state.calls.length, 0);
  const setup = setupHarness();
  assert.deepEqual(await setup.request({ env: { CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'false' } }), { success: true, pending: 0 });
  assert.equal(setup.state.calls.length, 0);
});

function setupHarness(provider = 'google_ads') {
  const h = harness(provider);
  const { state, deps } = h;
  state.setting.preferences = { mode: 'measurement' };
  state.campaigns.forEach(row => { row.lastSeenAt = NOW.toISOString(); });
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const jobs = new Map(), started = [];
  deps.models.sequelize = { transaction: fn => fn(transaction) };
  const lookup = deps.models.CampaignWorkspaceSetting.findOne;
  deps.models.CampaignWorkspaceSetting.findOne = async options => {
    if (options.lock !== 'UPDATE') return lookup(options);
    assert.equal(options.transaction, transaction);
    return structuredClone(state.setting);
  };
  const enqueue = async (item, options) => {
    assert.equal(options.transaction, transaction);
    if (jobs.has(item.dedupeScope)) return { created: false, job: jobs.get(item.dedupeScope) };
    const stored = { ...item, requested_by: item.requestedBy, status: 'pending', id: jobs.size + 1 };
    jobs.set(item.dedupeScope, stored);
    return { created: true, job: stored };
  };
  return { ...h, jobs, started, request: (overrides = {}) => requestSetupChecks({ ...deps, enqueue,
    loadInventory: async () => ({ campaigns: state.campaigns }), now: state.now, input: {},
    scope: { groupId: null, clinicIds: [1] }, actorId: 7, schedule: async id => { started.push(id); }, ...overrides }) };
}

test('the setup and worker discover a group-owned Google campaign before a clinic is selected', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  const groupId = 5;
  const scope = { groupId, clinicIds: [1, 2] };
  Object.assign(state.setting, { scope_type: 'group', scope_id: groupId,
    accounts: [{ ...account(), include_future: false, campaign_ids: [] }] });
  state.members.push({ id_clinica: 2, estado_clinica: true });
  state.campaigns = [{ ...state.campaigns[0], assigned: false, clinicId: null }];
  state.accounts = [{ provider: 'google_ads', id: '20', shared: true, sharedOutsideScope: false }];
  state.google = [{ assignmentScope: 'group', grupoClinicaId: groupId, customerId: '20' }];
  deps.models.GrupoClinica = { findByPk: async () => ({}) };
  const loadInventory = async () => ({ campaigns: state.campaigns, accounts: state.accounts, google: state.google,
    selectedClinics: state.members });
  assert.deepEqual(await h.request({ scope, loadInventory }), { success: true, pending: 1 });
  const [work] = h.jobs.values();
  assert.equal(work.type, JOB_TYPE);
  const result = await h.run(work.payload, work);
  assert.equal(result.status, 'completed');
  assert.equal(result.pending_assignment, 1);
  assert.equal(result.checked, 1);
  assert.deepEqual(state.refreshed, ['30']);
  assert.deepEqual(state.setting.accounts[0].campaign_ids, []);
  assert.equal(state.campaigns[0].assigned, false);

  state.accounts[0].sharedOutsideScope = true;
  assert.deepEqual(await h.request({ scope, loadInventory }), { success: true, pending: 0 });
  assert.equal((await h.run(work.payload, work)).checked, 0);
  assert.deepEqual(state.refreshed, ['30']);
});

test('saving measurement enqueues a first Google conversion check once, separate from reception', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  state.campaigns.forEach(row => { row.destinationCheckedAt = NOW.toISOString(); });
  state.setting.preferences.signals = { enabled: false, events: [] };
  assert.deepEqual(await h.request(), { success: true, pending: 0 });
  assert.equal(h.jobs.size, 0);
  state.setting.preferences.signals = { enabled: true, events: ['lead', 'schedule'] };
  const otherAccount = { ...account('google_ads', '99'), include_future: false, campaign_ids: [] };
  state.setting.accounts.push(otherAccount);
  for (let count = 0; count < 2; count++) assert.deepEqual(await h.request(), { success: true, pending: 0 });
  const [work] = h.jobs.values();
  assert.equal(h.jobs.size, 1);
  assert.deepEqual(h.started, [1]);
  assert.equal(work.type, FIRST_CHECK_TYPES.google_ads);
  assert.equal(work.payload.account_id, '20');
  assert.deepEqual(work.payload.clinic_ids, [1]);
  assert.equal(state.calls.length, 0);
  state.setting.version = 3;
  let verified = 0;
  const run = () => runFirstCheck(work.payload, work, {
    ...deps, checkGoogle: async ({ input, actorId, scope, hasAccess }) => {
      assert.deepEqual(input, { account_id: '20', expected_version: 3 });
      assert.equal(actorId, 7);
      assert.deepEqual(scope.clinicIds, [1]);
      assert.equal(await hasAccess({ userId: 7, clinicIds: [1], access: 'write' }), true);
      verified++;
      state.setting.signal_preparation = { google_ads: { '20': { status: 'checked',
        expires_at: new Date(+NOW + 86400000).toISOString() } } };
      return { success: true };
    },
  });
  assert.deepEqual(await run(), { status: 'completed', checked: true });
  assert.equal((await run()).reason, 'already_checked');
  assert.equal(verified, 1);
});

test('the first Google conversion check revalidates the selected events, campaign, scope and actor', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  state.setting.preferences.signals = { enabled: true, events: ['lead'] };
  await h.request();
  const [work] = h.jobs.values();
  const run = () => runFirstCheck(work.payload, work, {
    ...deps, checkGoogle: async () => assert.fail('invalid authority reached provider verification'),
  });
  state.setting.preferences.signals.events = ['schedule'];
  assert.equal((await run()).reason, 'selection_changed');
  state.setting.preferences.signals.events = ['lead'];
  state.access = false;
  assert.equal((await run()).reason, 'marketing_scope_forbidden');
  state.access = true;
  state.campaigns.forEach(row => { row.status = 'PAUSED'; });
  assert.equal((await run()).reason, 'no_active_campaign');
  assert.equal((await runFirstCheck({ ...work.payload, clinic_ids: [1, 2] }, work, deps)).reason, 'clinic_scope_changed');
});

test('Google publication waits without resending and checks again once the scheduled time arrives', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  state.campaigns.forEach(row => { row.destinationCheckedAt = NOW.toISOString(); });
  state.setting.preferences.signals = { enabled: true, events: ['lead'] };
  await h.request();
  const [work] = h.jobs.values();
  const at = new Date(+NOW + 6 * 3600000);
  const attempts = [];
  const run = () => runFirstCheck(work.payload, work, { ...deps, checkGoogle: async () => {
    attempts.push(state.now);
    const proof = { status: 'checked', expires_at: new Date(+state.now + 86400000).toISOString(),
      ...(+state.now < +at ? { retry_at: at.toISOString() } : {}) };
    state.setting.signal_preparation = { google_ads: { '20': proof } };
    return { success: true, preparation: proof };
  } });
  assert.deepEqual(await run(), { status: 'waiting', nextAllowedAt: at, reason: 'google_action_publication_pending' });
  assert.equal((await run()).status, 'waiting');
  await h.request();
  assert.equal([...h.jobs.values()].find(job => job.nextRunAt)?.nextRunAt.toISOString(), at.toISOString());
  state.now = at;
  assert.deepEqual(await run(), { status: 'completed', checked: true });
  assert.equal((await run()).reason, 'already_checked');
  assert.equal(attempts.length, 2);
});

test('a saved generic rejection can be checked once after upgrading the Google transport', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  state.campaigns.forEach(row => { row.destinationCheckedAt = NOW.toISOString(); });
  state.setting.preferences.signals = { enabled: true, events: ['lead'] };
  const proof = { status: 'checked', expires_at: new Date(+NOW + 3600000).toISOString(),
    events: [{ action_id: '31', state: 'failed', error: 'data_manager_validation_rejected' }] };
  state.setting.signal_preparation = { google_ads: { '20': proof } };
  await h.request(); await h.request();
  assert.equal(h.jobs.size, 1);
  const [work] = h.jobs.values();
  const checkGoogle = async () => {
    proof.publication_detection_version = 1;
    return { success: true };
  };
  assert.deepEqual(await runFirstCheck(work.payload, work, { ...deps, checkGoogle }), { status: 'completed', checked: true });
  await h.request();
  assert.equal(h.jobs.size, 1);
});

test('saving measurement queues one scoped Meta pixel check even while delivery is pending', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  Object.assign(state.env, { CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES: 'clinic:1:google_ads:90',
    CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED: 'true' });
  state.setting.preferences.signals = { enabled: true, events: ['lead', 'schedule'] };
  state.campaigns.forEach(row => { row.destinationCheckedAt = NOW.toISOString(); row.destination = 'unknown'; });
  assert.deepEqual(await h.request(), { success: true, pending: 0 });
  assert.equal(h.jobs.size, 0);
  Object.assign(state.campaigns[0], { destination: 'web', urls: [] });
  for (let count = 0; count < 2; count++) assert.deepEqual(await h.request(), { success: true, pending: 0 });
  const [work] = h.jobs.values();
  assert.equal(h.jobs.size, 1);
  assert.deepEqual(h.started, [1]);
  assert.equal(work.type, FIRST_CHECK_TYPES.meta_ads);
  assert.equal(work.payload.account_id, '20');
  assert.deepEqual(work.payload.clinic_ids, [1]);
  assert.equal(state.calls.length, 0);
  state.setting.version = 3;
  const retryAt = new Date(+NOW + 1000);
  const attempts = [];
  const run = () => runFirstCheck(work.payload, work, { ...deps, checkMeta: async input => {
    assert.deepEqual(input.input, { account_id: '20', expected_version: 3, automatic: true });
    assert.equal(input.background, true);
    assert.deepEqual(input.scope.clinicIds, [1]);
    assert.equal(await input.hasAccess({ userId: 7, clinicIds: [1], access: 'write' }), true);
    attempts.push(state.now);
    return { success: true, capi_access: { targets: [+state.now === +NOW
      ? { check_issue: 'rate_limited', retry_at: retryAt.toISOString() } : { verified: true }] } };
  } });
  assert.deepEqual(await run(), { status: 'waiting', nextAllowedAt: retryAt, reason: 'meta_broker_cooldown' });
  state.now = retryAt;
  assert.deepEqual(await run(), { status: 'completed', checked: true });
  state.access = false;
  assert.equal((await run()).reason, 'marketing_scope_forbidden');
  state.access = true;
  state.setting.preferences.signals.events = ['schedule'];
  assert.equal((await run()).reason, 'selection_changed');
  assert.equal(attempts.length, 2);
});

test('preparation checks each known Meta Page once even when another ad destination is unknown', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  state.env = { META_MARKETING_LEADGEN_ENABLED: 'true', META_APP_ID: '9' };
  state.clinicSettings = [state.setting];
  state.campaigns.forEach((campaign, index) => Object.assign(campaign, { id: `meta_ads:20:${campaign.campaign_id}`,
    status: 'ACTIVE', destinationComplete: true, destinationCheckedAt: NOW.toISOString(),
    nativeForms: [{ id: String(60 + index), pageId: index === 2 ? '41' : '40', metadataAccessible: true }] }));
  Object.assign(state.campaigns[0], { destination: 'unknown', destinationComplete: false });
  Object.assign(state.setting.accounts[0], { include_future: false, campaign_ids: ['30', '31'] });
  const accountMapping = { id: 11, metaAssetId: 'act_20', metaConnectionId: 7, assignmentScope: 'clinic', clinicaId: 1 };
  const pageMapping = { ...accountMapping, id: 8, metaAssetId: '40' };
  const accountState = { id: '20', connectionId: 7, clinicIds: [1] };
  const pageState = { id: '40', appId: '9', clinicIds: [1] };
  deps.models.ExternalCampaignInventory = { findAll: async () => [{ destination_detection: { kind: 'lead_form' } }] };
  deps.models.ClinicMetaAsset = { findAll: async ({ where }) => where.assetType === 'facebook_page' ? [pageMapping] : [accountMapping] };
  deps.models.JobRequest = { findOne: async ({ where }) => [...h.jobs.values()].find(job =>
    Object.entries(where.payload).every(([key, value]) => job.payload[key] === value)) || null };
  const metaReader = {
    preparePair: async (page, account) => { assert.equal(page, 8); assert.equal(account, 11); return {}; },
    assertPair: async () => ({ page: pageState, account: accountState, fingerprint: 'granted' }),
    prepareAccount: async () => ({}), assertAccount: async () => accountState,
    read: async () => assert.fail('the HTTP request must not contact Meta'),
  };
  const request = () => h.request({ env: state.env, metaReader,
    loadInventory: async () => ({ campaigns: state.campaigns, selectedClinics: state.members }) });
  assert.deepEqual(await request(), { success: true, pending: 1 });
  assert.deepEqual(await request(), { success: true, pending: 1 });
  assert.deepEqual(h.started, [1]);
  const [work] = h.jobs.values();
  assert.equal(work.type, 'campaign_meta_page_reception');
  assert.equal(work.payload.action, 'check');
  assert.equal(work.payload.automatic, true);
  assert.equal(work.payload.page_id, '40');
  assert.equal(work.payload.campaign_id, '30');
  assert.equal(work.payload.confirmed, undefined);
  work.status = 'failed';
  assert.deepEqual(await request(), { success: true, pending: 0 });
  assert.equal(h.jobs.size, 1);
});

test('nightly refresh of the exact Meta account queues a read-only Page check for the form found in a partial campaign', async () => {
  const h = harness('meta_ads');
  const { state, deps } = h;
  const campaign = state.campaigns[0];
  state.campaigns = [campaign];
  state.setting.preferences = { mode: 'measurement' };
  state.clinicSettings = [state.setting];
  deps.env = { ...scopedMetaFlags(), META_APP_ID: '9' };
  Object.assign(campaign, { status: 'ACTIVE', lastSeenAt: NOW.toISOString(), destinationReadMethod: 'lead_forms' });
  const accountMapping = { id: 11, metaAssetId: 'act_20', metaConnectionId: 7, assignmentScope: 'clinic', clinicaId: 1 };
  const pageMapping = { ...accountMapping, id: 8, metaAssetId: '40' };
  const accountState = { id: '20', connectionId: 7, clinicIds: [1] };
  deps.models.ExternalCampaignInventory = { findAll: async () => [{ destination_detection: state.proofs.get(campaign.campaign_id) }] };
  deps.models.ClinicMetaAsset = { findAll: async ({ where }) => where.assetType === 'facebook_page' ? [pageMapping] : [accountMapping] };
  deps.models.JobRequest = { findOne: async () => null };
  deps.metaReader = {
    preparePair: async (page, account) => { assert.equal(page, 8); assert.equal(account, 11); return {}; },
    assertPair: async () => ({ page: { id: '40', appId: '9', clinicIds: [1] }, account: accountState, fingerprint: 'granted' }),
    prepareAccount: async () => ({}), assertAccount: async () => accountState,
    read: async () => assert.fail('Only the Page worker may read Meta'),
  };
  deps.loadInventory = async () => ({ campaigns: state.campaigns, selectedClinics: state.members });
  const refresh = deps.refreshMeta;
  deps.refreshMeta = async options => {
    await refresh(options);
    state.proofs.get(campaign.campaign_id).complete = false;
    Object.assign(campaign, { id: 'meta_ads:20:30', status: 'ACTIVE', lastSeenAt: NOW.toISOString(), destination: 'unknown',
      destinationComplete: false, destinationCheckedAt: NOW.toISOString(), nativeForms: [{ id: '50', pageId: '40', metadataAccessible: true }] });
  };
  deps.enqueue = async request => {
    state.queued.push(request);
    return { created: true, job: { id: state.queued.length, status: 'pending' } };
  };
  const result = await runDestinationRefresh(payload('meta_ads'), job(), deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.queued_meta_page_checks, 1);
  assert.equal(campaign.destinationComplete, false);
  assert.equal(state.queued.length, 1);
  assert.equal(state.queued[0].requestedBy, 7);
  assert.equal(state.queued[0].type, 'campaign_meta_page_reception');
  assert.deepEqual({ action: state.queued[0].payload.action, page: state.queued[0].payload.page_id, automatic: state.queued[0].payload.automatic },
    { action: 'check', page: '40', automatic: true });
});

test('scoped Meta refresh uses Ads read only for the selected reception account without enabling conversion activation', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  const scope = { scope_type: 'clinic', scope_id: 1 };
  const env = { ...scopedMetaFlags(), CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES: 'clinic:1:google_ads:90' };
  deps.env = env;
  state.setting.accounts.push(account('meta_ads', '21'), account('google_ads', '91'));
  deps.models.CampaignWorkspaceSetting.findAll = async ({ where }) => {
    assert.ok(where[Op.or].every(owner => owner.scope_type === 'clinic' && owner.scope_id === 1));
    return [state.setting, { ...state.setting, id: uid(2), scope_id: 2 }];
  };
  assert.equal((await enqueueDestinationRefreshes({}, deps)).queued, 1);
  assert.equal(state.queued[0].payload.provider, 'meta_ads');
  assert.equal(state.queued[0].payload.account_id, '20');
  assert.equal(adsDestinationReaderEnabled(env, scope, '20'), true);
  assert.equal(adsDestinationReaderEnabled(env, scope, '21'), false);
  assert.equal(adsDestinationReaderEnabled(env, { ...scope, scope_id: 2 }, '20'), false);
  assert.equal(workspaceSignalAvailable(scope, 'meta_ads', '20', env), false);
  assert.equal(workspaceActivationAvailable(scope, env, 'meta_ads'), false);
  assert.equal(workspaceSignalWorkerEnabled('meta_ads', env), false);
  for (const flag of ['META_MARKETING_LEADGEN_ENABLED', 'META_MARKETING_ADS_SYNC_ENABLED',
    'CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED', 'CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED',
    'CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED']) {
    assert.equal(setupProviderEnabled(scope, 'meta_ads', '20', { ...env, [flag]: 'false' }), false);
  }
  assert.equal(setupProviderEnabled(scope, 'meta_ads', '20', { ...env,
    CAMPAIGN_WORKSPACE_META_RECEPTION_REFRESH_SCOPES: 'clinic:1:meta_ads:20,clinic:1:google_ads:90' }), false);
  assert.equal(setupProviderEnabled(scope, 'meta_ads', '21', env), false);
});

test('opening preparation assigns a group in bounded batches even with provider checks closed', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  const scope = { groupId: 5, clinicIds: [1, 2] };
  Object.assign(state.setting, { scope_type: 'group', scope_id: 5 });
  state.members = [{ id_clinica: 1, nombre_clinica: 'Centro', estado_clinica: true },
    { id_clinica: 2, nombre_clinica: 'Norte', estado_clinica: true }];
  const eligible = Array.from({ length: 11 }, (_, i) => ({ id: `meta_ads:20:${100 + i}`, campaign_id: String(100 + i),
    provider: 'meta_ads', account_id: '20', name: '*Norte* | Campaña activa', status: 'ACTIVE', lastSeenAt: NOW.toISOString(), assigned: false }));
  const excluded = { ...eligible[0], id: 'meta_ads:20:200', campaign_id: '200' };
  const ambiguous = { ...eligible[0], id: 'meta_ads:20:201', campaign_id: '201', name: '*Norte* | *Centro* | Ambas clínicas' };
  const assignedBefore = { ...eligible[0], id: 'meta_ads:20:202', campaign_id: '202', assigned: true, clinicId: 1 };
  state.campaigns = [...eligible, excluded, ambiguous, assignedBefore];
  const selection = state.setting.accounts[0];
  selection.include_future = false;
  selection.campaign_ids = [...eligible, ambiguous, assignedBefore].map(row => row.campaign_id);
  const original = structuredClone(state.setting);
  state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
  deps.models.GrupoClinica = { findByPk: async () => ({ ads_assignment_mode: 'automatic', ads_assignment_delimiter: '*' }) };
  deps.loadInventory = async () => ({ campaigns: state.campaigns, selectedClinics: state.members,
    accounts: [{ provider: 'meta_ads', id: '20', shared: true }] });
  deps.reconcileAssignments = async options => {
    assert.deepEqual(options.scope, scope);
    assert.deepEqual(options.reference, { provider: 'meta_ads', account_id: '20' });
    assert.equal(options.actorId, 7);
    assert.equal(options.matchesSelection(state.setting), true);
    assert.equal(options.matchesSelection({ ...state.setting, accounts: [] }), false);
    const batch = eligible.filter(row => !row.assigned).slice(0, 10);
    for (const row of batch) Object.assign(row, { assigned: true, clinicId: 2 });
    return batch.length;
  };
  const request = () => h.request({ scope, loadInventory: deps.loadInventory });
  assert.deepEqual(await request(), { success: true, pending: 1 });
  assert.deepEqual(await request(), { success: true, pending: 1 });
  assert.deepEqual(h.started, [1]);
  const [work] = h.jobs.values();
  assert.equal(work.payload.landing_only, true);
  assert.deepEqual(await h.run(work.payload, work), { status: 'completed', checked: 0, continued: true, automatically_assigned: 10 });
  const [next] = state.queued;
  assert.deepEqual(await h.run(next.payload, { ...next, requested_by: next.requestedBy }),
    { status: 'completed', checked: 0, pending_assignment: 1, automatically_assigned: 1 });
  assert.equal(state.queued.length, 1);
  assert.ok(eligible.every(row => row.clinicId === 2));
  assert.equal(assignedBefore.clinicId, 1);
  assert.equal(ambiguous.assigned, false);
  assert.equal(excluded.assigned, false);
  assert.deepEqual(state.setting, original);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(await request(), { success: true, pending: 0 });
});

test('opening preparation still checks expired destinations for the exact Google pilot', async () => {
  const h = setupHarness();
  delete h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED;
  h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'clinic:1:google_ads:20';
  h.state.campaigns[0].destinationCheckedAt = new Date(+NOW - 86400000).toISOString();
  h.state.campaigns[1].destinationCheckedAt = NOW.toISOString();
  h.state.campaigns[2].status = 'PAUSED';
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  const [work] = h.jobs.values();
  assert.equal(work.payload.landing_only, undefined);
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  assert.deepEqual(h.started, [1]);
  assert.deepEqual(await h.run(work.payload, work), { status: 'completed', checked: 1, cached: 0,
    pending_assignment: 0, continued: false, campaign_id: '30' });
  assert.deepEqual(h.state.refreshed, ['30']);
});

test('the nightly pilot dispatches only the authorized account and checks only its expired active destinations', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  state.env = { CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES: 'clinic:1:google_ads:20' };
  deps.env = state.env;
  state.setting.accounts.push(account('google_ads', '21'), account('meta_ads'));
  deps.models.CampaignWorkspaceSetting.findAll = async ({ where }) => {
    assert.deepEqual(where[Op.or], [{ scope_type: 'clinic', scope_id: 1 }]);
    return [state.setting, { ...state.setting, id: uid(2), scope_id: 2 }];
  };
  state.campaigns[0].destinationCheckedAt = new Date(+NOW - 86400000).toISOString();
  state.campaigns[1].destinationCheckedAt = NOW.toISOString();
  state.campaigns[2].status = 'PAUSED';
  const dispatch = await enqueueDestinationRefreshes({}, deps);
  assert.equal(dispatch.queued, 1);
  const [work] = state.queued;
  assert.equal(work.origin, ORIGIN);
  assert.equal(work.payload.setting_id, state.setting.id);
  assert.deepEqual({ provider: work.payload.provider, accountId: work.payload.account_id }, { provider: 'google_ads', accountId: '20' });
  assert.deepEqual(await h.run(work.payload, work), { status: 'completed', checked: 1, cached: 0,
    pending_assignment: 0, continued: false, campaign_id: '30' });
  assert.deepEqual(state.refreshed, ['30']);
  state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'clinic:1:google_ads:21';
  assert.equal((await h.run(work.payload, work)).disabled, true);
  state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
  assert.equal((await enqueueDestinationRefreshes({}, deps)).disabled, true);
  assert.deepEqual(state.refreshed, ['30']);
});

test('Google self-service refreshes selected measurement accounts outside the pilot without expanding Meta', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  deps.env = { CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED: 'true',
    CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES: 'group:29:google_ads:90' };
  state.setting.accounts.push(account('meta_ads', '31'));
  state.campaigns[0].destinationCheckedAt = new Date(+NOW - 86400000).toISOString();
  state.campaigns[1].destinationCheckedAt = NOW.toISOString();
  state.campaigns[2].status = 'PAUSED';
  deps.models.CampaignWorkspaceSetting.findAll = async ({ where }) => {
    assert.deepEqual(where, {});
    return [state.setting,
      { ...state.setting, id: uid(2), scope_type: 'group', scope_id: 8, accounts: [account('google_ads', '21')] },
      { ...state.setting, id: uid(3), scope_id: 3, preferences: null },
      { ...state.setting, id: uid(4), scope_id: 4, accounts: [account('meta_ads', '32')] }];
  };
  assert.equal((await enqueueDestinationRefreshes({}, deps)).queued, 2);
  assert.deepEqual(state.queued.map(({ payload: p }) => [p.setting_id, p.provider, p.account_id]),
    [[uid(1), 'google_ads', '20'], [uid(2), 'google_ads', '21']]);
  const [work] = state.queued;
  assert.equal((await h.run(work.payload, work)).checked, 1);
  assert.deepEqual(state.refreshed, ['30']);
  state.access = false;
  assert.equal((await h.run(work.payload, work)).error_message, 'marketing_scope_forbidden');
  state.access = true;
  deps.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
  assert.equal((await h.run(work.payload, work)).disabled, true);
  assert.equal((await enqueueDestinationRefreshes({}, deps)).disabled, true);
  assert.deepEqual(state.refreshed, ['30']);
});

test('scoped preparation requires an exact Google account and honors disabling or removing the pilot', async () => {
  const h = setupHarness();
  delete h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED;
  for (const campaign of h.state.campaigns) campaign.destinationCheckedAt = new Date(+NOW - 86400000).toISOString();
  const scope = { scope_type: 'clinic', scope_id: 1 };
  for (const entry of ['group:1:google_ads:20', 'clinic:1:google_ads:21', 'clinic:1:meta_ads:20', 'clinic:1:google_ads:20,invalid']) {
    h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = entry;
    assert.equal(setupProviderEnabled(scope, 'google_ads', '20', h.state.env), false);
    assert.equal(setupProviderEnabled(scope, 'meta_ads', '20', h.state.env), false);
    assert.deepEqual(await h.request(), { success: true, pending: 0 });
  }
  h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'clinic:1:google_ads:20';
  h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
  assert.deepEqual(await h.request(), { success: true, pending: 0 });
  delete h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED;
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  const [work] = h.jobs.values();
  h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'clinic:1:google_ads:21';
  assert.deepEqual(await h.run(work.payload, work), { status: 'completed', disabled: true });
  assert.equal(h.state.calls.length, 0);
  h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'clinic:1:google_ads:20';
  h.state.duringRead = () => { delete h.state.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES; };
  assert.equal((await h.run(work.payload, work)).error_message, 'workspace_destination_refresh_disabled');
  assert.equal(h.state.proofs.size, 0);
});

test('first Google discovery only inspects selected, active campaigns without a previous assessment', async () => {
  const h = setupHarness();
  const { state, deps } = h;
  deps.env = {};
  const [first, expired, failed] = state.campaigns;
  expired.destinationCheckedAt = new Date(+NOW - 2 * 86400000).toISOString();
  failed.destinationCheck = { status: 'failed' };
  state.campaigns.push({ ...first, campaign_id: '33', assigned: false }, { ...first, campaign_id: '34', status: 'PAUSED' },
    { ...first, campaign_id: '35', account_id: '99' }, { ...first, campaign_id: '36' });
  const expected = { success: true, pending: 1 };
  assert.deepEqual(await h.request(), expected);
  assert.deepEqual(await h.request(), expected);
  assert.deepEqual(h.started, [1]);
  const [work] = h.jobs.values();
  assert.equal(work.payload.initial_google, true);
  assert.equal((await h.run(work.payload, work)).continued, true);
  const [continuation] = state.queued;
  assert.equal(continuation.payload.initial_google, true);
  assert.equal((await h.run(continuation.payload, { ...continuation, requested_by: continuation.requestedBy })).continued, false);
  assert.deepEqual(state.refreshed, ['30', '36']);
  assert.equal((await h.run()).disabled, true);
  assert.equal(workspaceSignalWorkerEnabled('google_ads', deps.env), false);
});

test('first Google discovery stops when the standard connection rejects access or a saved assessment arrives', async () => {
  const h = setupHarness();
  h.deps.env = {};
  h.state.campaigns.length = 1;
  await h.request();
  const [work] = h.jobs.values();
  h.state.contextError = denied('workspace_google_permissions_required');
  assert.equal((await h.run(work.payload, work)).error_message, 'workspace_google_permissions_required');
  delete h.state.contextError;
  h.state.proofs.set('30', { source: 'workspace_google_ads', status: 'checked', complete: true, checked_at: NOW.toISOString() });
  assert.equal((await h.run(work.payload, work)).cached, 1);
  assert.deepEqual(h.state.refreshed, []);
  h.deps.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
  assert.equal((await h.run(work.payload, work)).disabled, true);
});

test('a failed first Google destination check retries the same campaign and keeps the remaining campaigns in the queue', async () => {
  for (const recover of [true, false]) {
    const h = setupHarness();
    const { state, deps } = h;
    deps.env = {};
    state.campaigns.length = 2;
    await h.request();
    const [work] = h.jobs.values();
    const error = 'workspace_google_check_failed';
    state.refreshProof = { source: 'workspace_google_ads', status: 'failed', error, checked_at: NOW.toISOString() };
    const failed = await h.run(work.payload, { ...work, attempts: 1, max_attempts: 2 });
    assert.equal(failed.error_message, error);
    assert.equal(failed.retryable, true);
    assert.equal(state.queued.length, 0);

    Object.assign(state.campaigns[0], { destinationCheckedAt: NOW.toISOString(), destinationCheck: { status: 'failed', error } });
    state.now = new Date(+NOW + 60000);
    if (recover) state.refreshProof = null;
    else state.refreshProof.checked_at = state.now.toISOString();
    const retried = await h.run(work.payload, { ...work, attempts: 2, max_attempts: 2 });
    assert.equal(retried.status, recover ? 'completed' : 'failed');
    assert.deepEqual(state.refreshed, ['30', '30']);
    const [next] = state.queued;
    assert.equal(next.payload.after_campaign_id, '30');
    state.refreshProof = null;
    assert.equal((await h.run(next.payload, { ...next, requested_by: next.requestedBy })).status, 'completed');
    assert.deepEqual(state.refreshed, ['30', '30', '31']);
  }
});

test('first Meta Ads discovery checks selected campaigns and upgrades incomplete form-only information', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  deps.env = { META_MARKETING_ADS_SYNC_ENABLED: 'true', META_MARKETING_LEADGEN_ENABLED: 'true' };
  const [unread, partial, alreadyRead] = state.campaigns;
  Object.assign(partial, { destinationCheckedAt: NOW.toISOString(), destinationReadMethod: 'lead_forms', destinationComplete: false });
  Object.assign(alreadyRead, { destinationCheckedAt: NOW.toISOString(), destinationReadMethod: 'ads', destinationComplete: true });
  state.campaigns.push({ ...unread, campaign_id: '33', account_id: '99' }, { ...unread, campaign_id: '34', assigned: false });
  state.proofs.set('31', { source: 'workspace_meta_graph', read_method: 'lead_forms', checked_at: NOW.toISOString(), complete: false });
  const refresh = deps.refreshMeta;
  deps.refreshMeta = async input => {
    assert.equal(input.initialAdsDiscovery, true);
    await refresh(input);
  };
  assert.equal((await h.request()).pending, 1);
  assert.equal((await h.request()).pending, 1);
  assert.deepEqual(h.started, [1]);
  const [work] = h.jobs.values();
  assert.equal(work.payload.initial_meta, true);
  assert.equal((await h.run(work.payload, work)).continued, true);
  const [continuation] = state.queued;
  assert.equal(continuation.payload.initial_meta, true);
  assert.equal((await h.run(continuation.payload, { ...continuation, requested_by: continuation.requestedBy })).continued, false);
  assert.deepEqual(state.refreshed, ['30', '31']);
  assert.equal((await h.run()).disabled, true);
  assert.equal(workspaceSignalWorkerEnabled('meta_ads', deps.env), false);
  for (const flag of ['META_MARKETING_ADS_SYNC_ENABLED', 'META_MARKETING_LEADGEN_ENABLED',
    'CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED', 'CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED',
    'CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED']) {
    const snapshot = { ...deps.env, [flag]: 'false' };
    assert.equal((await h.request({ env: snapshot })).pending, 0);
    assert.equal((await runDestinationRefresh(work.payload, work, { ...deps, env: snapshot })).disabled, true);
  }
});

test('a newly identified Meta destination queues conversion preparation with no browser open', async () => {
  const h = setupHarness('meta_ads');
  const { state, deps } = h;
  deps.env = { META_MARKETING_ADS_SYNC_ENABLED: 'true', META_MARKETING_LEADGEN_ENABLED: 'true',
    CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED: 'true' };
  state.campaigns = [{ ...state.campaigns[0], destination: 'unknown' }];
  state.setting.preferences.signals = { enabled: true, events: ['lead', 'schedule'] };
  const refresh = deps.refreshMeta;
  deps.refreshMeta = async input => {
    await refresh(input);
    Object.assign(state.campaigns[0], { destination: 'web', destinationCheckedAt: NOW.toISOString(), destinationComplete: true, urls: [] });
  };
  assert.equal((await h.request()).pending, 1);
  const [discovery] = h.jobs.values();
  assert.equal(discovery.payload.initial_meta, true);
  assert.equal((await h.run(discovery.payload, discovery)).status, 'completed');
  assert.equal(state.queued.length, 1);
  const [work] = state.queued;
  assert.equal(work.type, FIRST_CHECK_TYPES.meta_ads);
  assert.equal(work.origin, SETUP_ORIGIN);
  assert.equal(work.requestedBy, 7);
  assert.equal((await runFirstCheck(work.payload, { ...work, requested_by: work.requestedBy }, {
    ...deps, checkMeta: async ({ input }) => {
      assert.deepEqual(input, { account_id: '20', expected_version: 1, automatic: true });
      return { success: true, capi_access: { targets: [{ verified: true }] } };
    },
  })).checked, true);
});

test('scheduled Meta refresh resumes conversion setup from cached campaign data', async () => {
  const h = harness('meta_ads');
  const { state, deps } = h;
  deps.env = { META_MARKETING_ADS_SYNC_ENABLED: 'true', META_MARKETING_LEADGEN_ENABLED: 'true',
    CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED: 'true',
    CAMPAIGN_WORKSPACE_META_RECEPTION_REFRESH_SCOPES: 'clinic:1:meta_ads:20' };
  state.setting.preferences = { mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] } };
  state.campaigns = [{ ...state.campaigns[0], destination: 'native', destinationComplete: true, destinationCheckedAt: NOW.toISOString() }];
  assert.equal((await h.run()).status, 'completed');
  const [work] = state.queued;
  assert.equal(state.queued.length, 1);
  assert.deepEqual(state.refreshed, []);
  assert.equal(work.type, FIRST_CHECK_TYPES.meta_ads);
  assert.equal(work.origin, SETUP_ORIGIN);
  assert.equal(work.requestedBy, 7);
  assert.deepEqual(work.payload.clinic_ids, [1]);
  const continuation = { ...payload('meta_ads'), after_campaign_id: '30' };
  assert.equal((await h.run(continuation)).status, 'completed');
  assert.equal(state.queued.length, 1);
  const request = { ...work, requested_by: work.requestedBy, attempts: 1, max_attempts: work.maxAttempts };
  async function checkMeta({ input, background }) {
    assert.deepEqual(input, { account_id: '20', expected_version: 1, automatic: true });
    assert.equal(background, true);
    return { success: true, capi_access: { targets: [{ verified: false, setup_pending: true }] },
      credential_recheck_at: new Date(+NOW + 7200000).toISOString() };
  }
  const retry = await runFirstCheck(work.payload, request, { ...deps, checkMeta });
  assert.deepEqual(retry, { status: 'waiting', nextAllowedAt: new Date(+NOW + 7200000), reason: 'workspace_meta_credential_pending' });
  state.access = false;
  assert.equal((await runFirstCheck(work.payload, request, { ...deps, checkMeta })).reason, 'marketing_scope_forbidden');
  assert.equal((await h.run()).error_message, 'marketing_scope_forbidden');
  assert.equal(state.queued.length, 1);
});

test('scheduled Google refresh rechecks expired conversion proof without a browser or new activation', async () => {
  const h = harness();
  const { state, deps } = h;
  state.env.CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED = 'true';
  state.setting.preferences = { mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] } };
  state.campaigns = [{ ...state.campaigns[0], destination: 'web', destinationComplete: true, destinationCheckedAt: NOW.toISOString() }];
  state.proofs.set('30', { source: 'workspace_google_ads', status: 'checked', complete: true, checked_at: NOW.toISOString(),
    access_fingerprint: 'authorized' });
  const proof = { status: 'checked', expires_at: new Date(+NOW + 7200000).toISOString() };
  state.setting.signal_preparation = { google_ads: { '20': proof } };

  assert.equal((await h.run()).status, 'completed');
  assert.equal(state.queued.length, 0);
  proof.expires_at = new Date(+NOW + 30000).toISOString();
  assert.equal((await h.run()).status, 'completed');
  assert.equal(state.queued.length, 1);
  const [renewal] = state.queued.splice(0, 1);
  assert.equal(renewal.status, 'waiting');
  assert.equal(+renewal.nextRunAt, +NOW + 30000);
  proof.expires_at = NOW.toISOString();
  proof.retry_at = new Date(+NOW + 60000).toISOString();
  assert.equal((await h.run()).status, 'completed');
  assert.deepEqual(state.refreshed, []);
  const [work] = state.queued;
  assert.equal(state.queued.length, 1);
  assert.equal(work.type, FIRST_CHECK_TYPES.google_ads);
  assert.equal(work.priority, 'low');
  assert.equal(work.requestedBy, 7);
  assert.equal(work.nextRunAt, undefined);
  const run = () => runFirstCheck(work.payload, { ...work, requested_by: work.requestedBy }, {
    ...deps, checkGoogle: async ({ input }) => {
      assert.deepEqual(input, { account_id: '20', expected_version: 1 });
      proof.expires_at = new Date(+NOW + 86400000).toISOString();
      delete proof.retry_at;
      return { success: true };
    },
  });
  assert.deepEqual(await run(), { status: 'completed', checked: true });
  assert.equal((await run()).reason, 'already_checked');
});

for (const provider of ['google_ads', 'meta_ads']) {
  test(`${provider}: setup queues one authorized account, reuses it on reload and scans only assigned active stale destinations`, async () => {
    const h = setupHarness(provider);
    h.state.setting.updated_by_user_id = 8; // This request uses the logged-in editor, not its predecessor.
    h.state.campaigns[1].destinationCheckedAt = NOW.toISOString();
    h.state.campaigns[2].status = 'PAUSED';
    h.state.campaigns.push({ ...h.state.campaigns[0], campaign_id: '33', assigned: false },
      { ...h.state.campaigns[0], campaign_id: '34', destinationCheck: { status: 'failed' } },
      { ...h.state.campaigns[0], campaign_id: '35', lastSeenAt: '2026-09-01T00:00:00Z' },
      { ...h.state.campaigns[0], campaign_id: '36', account_id: '99' });
    assert.deepEqual(await h.request(), { success: true, pending: 1 });
    assert.deepEqual(await h.request({ now: new Date(+NOW + 1000) }), { success: true, pending: 1 });
    assert.equal(h.jobs.size, 1);
    assert.deepEqual(h.started, [1]);
    const [queued] = h.jobs.values();
    assert.equal(queued.origin, SETUP_ORIGIN);
    assert.deepEqual(Object.keys(queued.payload).sort(), ['account_id', 'cycle_at', 'provider', 'schema_version', 'selection_revision', 'setting_id']);
    assert.equal(h.state.calls.length, 0);
    h.state.duringRead = () => { h.state.setting.version++; };
    const result = await h.run(queued.payload, queued);
    assert.equal(result.status, 'completed');
    assert.deepEqual(h.state.refreshed, ['30']);
    assert.equal(result.continued, false);
  });
}

test('setup rejects caller-supplied targets, changed workspace selections and revoked permission before external checks', async () => {
  const h = setupHarness();
  await assert.rejects(h.request({ input: { provider: 'meta_ads' } }), { code: 'workspace_reception_check_invalid' });
  await assert.rejects(h.request({ scope: { clinicIds: [2], groupId: null } }), { code: 'workspace_scope_changed' });
  await h.request();
  const [work] = h.jobs.values();
  h.state.access = false;
  assert.equal((await h.run(work.payload, work)).error_message, 'marketing_scope_forbidden');
  h.state.access = true;
  h.state.setting.accounts[0].campaign_ids.push('33');
  assert.equal((await h.run(work.payload, work)).error_message, 'workspace_destination_scope_changed');
  assert.equal(h.state.calls.length, 0);
});

test('within one cooldown, finishing a check reuses the setup job and a resumed campaign creates new work', async () => {
  const h = setupHarness();
  const [first, second, resumed] = h.state.campaigns;
  resumed.status = 'PAUSED';
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  const [previous] = h.jobs.values();
  previous.status = 'completed';
  first.destinationCheckedAt = NOW.toISOString();
  assert.deepEqual(await h.request({ now: new Date(+NOW + 1000) }), { success: true, pending: 0 });
  assert.equal(h.jobs.size, 1);

  second.destinationCheckedAt = NOW.toISOString();
  resumed.status = 'ENABLED';
  h.state.now = new Date(+NOW + 2000);
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  assert.equal(h.jobs.size, 2);
  assert.deepEqual(h.started, [1, 2]);
  const work = [...h.jobs.values()][1];
  assert.equal((await h.run(work.payload, work)).status, 'completed');
  assert.deepEqual(h.state.refreshed, [resumed.campaign_id]);
});

test('switching Meta destination readers revisits an old Page failure just once', async () => {
  const h = setupHarness('meta_ads');
  h.state.campaigns = h.state.campaigns.slice(0, 1);
  const [campaign] = h.state.campaigns;
  campaign.destinationReadMethod = 'lead_forms';
  campaign.destinationCheck = { status: 'failed', error: 'workspace_meta_permissions_required' };
  h.state.proofs.set(campaign.campaign_id, { source: 'workspace_meta_graph', check_status: 'failed',
    check_error: 'workspace_meta_permissions_required', read_method: 'lead_forms' });
  assert.deepEqual(await h.request(), { success: true, pending: 0 });
  Object.assign(h.state.env, { CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED: 'true', META_MARKETING_ADS_SYNC_ENABLED: 'true' });
  assert.deepEqual(await h.request(), { success: true, pending: 1 });
  const [work] = h.jobs.values();
  assert.equal((await h.run(work.payload, work)).status, 'completed');
  assert.deepEqual(h.state.refreshed, [campaign.campaign_id]);

  campaign.destinationReadMethod = 'ads';
  h.state.proofs.set(campaign.campaign_id, { source: 'workspace_meta_graph', check_status: 'failed',
    check_error: 'workspace_meta_permissions_required', read_method: 'ads' });
  assert.deepEqual(await h.request(), { success: true, pending: 0 });
  assert.equal((await h.run()).error_message, 'workspace_meta_permissions_required');
  assert.deepEqual(h.state.refreshed, [campaign.campaign_id]);
});

test('the dispatcher pages all settings by immutable ID and continues without tokens or provider calls', async () => {
  const settings = Array.from({ length: PAGE_SIZE * 2 + 3 }, (_, index) => ({ id: uid(index + 1), accounts: [account(), account(), account('meta_ads')] }));
  const queued = []; const queries = []; let created = 0; const continuations = [{}];
  const deps = { env: flags(), now: () => NOW,
    models: { CampaignWorkspaceSetting: { findAll: async options => {
      queries.push(options); return settings.filter(row => !options.where.id || row.id > options.where.id[Op.gt]).slice(0, options.limit);
    } } }, enqueue: async item => { queued.push(item); if (item.type === DISPATCH_TYPE) continuations.push(item.payload); return { created: true }; } };
  while (continuations.length) {
    const result = await enqueueDestinationRefreshes(continuations.shift(), deps);
    assert.equal(result.status, 'completed'); created += result.queued;
  }
  assert.equal(created, settings.length * 2); assert.equal(queries.length, 3);
  assert.ok(queries.every(query => query.limit === PAGE_SIZE + 1 && query.order[0][0] === 'id'));
  for (const request of queued.filter(row => row.type === JOB_TYPE)) {
    assert.deepEqual(Object.keys(request.payload).sort(), ['account_id', 'cycle_at', 'provider', 'schema_version', 'setting_id']);
    assert.equal(request.origin, ORIGIN); assert.equal(request.maxAttempts, 3); assert.equal(request.requested_by, undefined);
  }
});

test('the dispatcher can refresh Google while Meta remains independently blocked', async () => {
  const queued = [];
  const result = await enqueueDestinationRefreshes({}, { now: () => NOW, env: { CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED: 'true' },
    models: { CampaignWorkspaceSetting: { findAll: async () => [{ id: uid(1), accounts: [account(), account('meta_ads'), account('unknown')] }] } },
    enqueue: async request => { queued.push(request); return { created: false }; } });
  assert.equal(result.queued, 0); assert.equal(result.duplicates, 1); assert.equal(queued[0].payload.provider, 'google_ads');
});

test('a partially enqueued dispatcher retry retains the persisted root timestamp and dedupe scopes', async () => {
  const requests = []; let shouldFail = true;
  const deps = { jobRequestId: 12, env: flags(), now: () => new Date(+NOW + 10000),
    models: { JobRequest: { findByPk: async id => { assert.equal(id, 12); return { created_at: NOW }; } },
      CampaignWorkspaceSetting: { findAll: async () => [{ id: uid(1), accounts: [account(), account('meta_ads')] }] } },
    enqueue: async request => { requests.push(request); if (requests.length === 2 && shouldFail) throw new Error('queue unavailable'); return { created: true }; } };
  assert.equal((await enqueueDestinationRefreshes({}, deps)).retryable, true);
  shouldFail = false;
  assert.equal((await enqueueDestinationRefreshes({}, deps)).status, 'completed');
  assert.equal(requests[0].dedupeScope, requests[2].dedupeScope);
  assert.equal(requests[0].payload.cycle_at, NOW.toISOString());
});

for (const provider of ['google_ads', 'meta_ads']) {
  test(`${provider}: walks every included campaign, not only the first table page, with durable cursors`, async () => {
    const h = harness(provider);
    h.state.campaigns = Array.from({ length: 37 }, (_, index) => ({ ...h.state.campaigns[0], campaign_id: String(30 + index) }));
    let input = payload(provider);
    for (let index = 0; index < h.state.campaigns.length; index++) {
      const result = await h.run(input);
      assert.equal(result.status, 'completed'); assert.equal(result.checked, 1);
      assert.equal(result.continued, index < 36);
      input = h.state.queued.at(-1)?.payload;
    }
    assert.equal(h.state.refreshed.length, 37); assert.equal(new Set(h.state.refreshed).size, 37);
    assert.equal(h.state.queued.length, 36);
    assert.ok(h.state.queued.every(row => row.type === JOB_TYPE && row.origin === ORIGIN && row.payload.cycle_at === NOW.toISOString()));
  });

  test(`${provider}: explicit selections exclude future campaigns, unassigned and archived campaigns`, async () => {
    const h = harness(provider); h.state.setting.accounts[0] = { ...account(provider), include_future: false, campaign_ids: ['30', '31', '32', '33'] };
    h.state.campaigns[0].assigned = false; h.state.campaigns[1].status = 'ARCHIVED';
    h.state.campaigns.push({ ...h.state.campaigns[2], campaign_id: '34' });
    const result = await h.run();
    assert.equal(result.pending_assignment, 1); assert.equal(result.continued, false); assert.deepEqual(h.state.refreshed, ['32']);
  });

  test(`${provider}: include_future discovers a newly cached campaign without a manual reconciliation`, async () => {
    const h = harness(provider); h.state.campaigns = [h.state.campaigns[0]];
    await h.run(); h.state.campaigns.push({ ...h.state.campaigns[0], campaign_id: '41' });
    h.state.now = new Date(+NOW + 86400000);
    await h.run({ ...payload(provider), cycle_at: h.state.now.toISOString() });
    await h.run(h.state.queued.at(-1).payload);
    assert.deepEqual(h.state.refreshed, ['30', '30', '41']);
  });

  test(`${provider}: retry after a cache commit and queue error does not repeat provider reads`, async () => {
    const h = harness(provider); h.state.enqueueError = new Error('queue error');
    assert.equal((await h.run()).retryable, true);
    h.state.enqueueError = null;
    const second = await h.run();
    assert.equal(second.status, 'completed'); assert.equal(second.cached, 1); assert.deepEqual(h.state.refreshed, ['30']);
  });

  test(`${provider}: rejects private job payload fields, invalid identities, foreign origins and stale cycles`, async () => {
    const h = harness(provider);
    for (const patch of [{ token: 'never-persist-this' }, { actor_id: 1 }, { account_id: '../me' }, { after_campaign_id: 30 },
      { cycle_at: 'yesterday' }, { cycle_at: new Date(+NOW + 1).toISOString() }, { cycle_at: new Date(+NOW - 86400000).toISOString() }, { setting_id: 'invalid' }]) {
      const result = await h.run({ ...payload(provider), ...patch });
      assert.equal(result.status, 'failed'); assert.equal(result.retryable, false);
    }
    for (const request of [null, { ...job(), origin: 'manual' }, { ...job(), requested_by: 7 }, { ...job(), type: 'another' }]) {
      assert.equal((await h.run(payload(provider), request)).error_message, 'workspace_destination_job_invalid');
    }
    assert.equal(h.state.calls.length, 0); assert.equal(h.state.queued.length, 0);
  });

  test(`${provider}: no fallback to a privileged user or another account after permission or scope revocation`, async () => {
    for (const mutate of [h => { h.state.user = null; }, h => { h.state.user.estado_cuenta = 'bloqueado'; },
      h => { h.state.access = false; }, h => { h.state.setting.accounts = []; }, h => { h.state.setting = null; },
      h => { h.state.members[0].estado_clinica = false; }, h => { h.state.members = []; }]) {
      const h = harness(provider); mutate(h);
      const result = await h.run(); assert.equal(result.status, 'failed'); assert.equal(result.retryable, false);
      assert.equal(h.state.calls.length, 0); assert.equal(h.state.refreshed.length, 0);
    }
  });

  test(`${provider}: group scope includes every current member and is checked again during I/O`, async () => {
    const h = harness(provider); h.state.setting.scope_type = 'group';
    h.state.members.push({ id_clinica: 2, estado_clinica: true });
    h.state.duringRead = () => h.state.members.push({ id_clinica: 3, estado_clinica: true });
    const result = await h.run();
    assert.equal(result.error_message, 'workspace_destination_scope_changed'); assert.equal(h.state.proofs.size, 0); assert.equal(h.state.queued.length, 0);
  });

  test(`${provider}: configuration, actor permissions and runtime gates are rechecked before committing`, async () => {
    for (const mutate of [h => { h.state.setting.version++; }, h => { h.state.setting.accounts = []; },
      h => { h.state.access = false; }, h => { h.state.user.estado_cuenta = 'bloqueado'; },
      h => { h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false'; }]) {
      const h = harness(provider); h.state.duringRead = () => mutate(h);
      const result = await h.run(); assert.equal(result.status, 'failed'); assert.equal(result.retryable, false);
      assert.equal(h.state.proofs.size, 0); assert.equal(h.state.queued.length, 0);
    }
  });

  test(`${provider}: a clinic exclusion overrides a group selection, also when changed during a check`, async () => {
    const h = harness(provider); h.state.setting.scope_type = 'group';
    h.state.clinicSettings = [{ scope_id: 1, accounts: [] }];
    assert.equal((await h.run()).checked, 0); assert.equal(h.state.refreshed.length, 0);
    h.state.clinicSettings = [];
    h.state.duringRead = () => { h.state.clinicSettings = [{ scope_id: 1, accounts: [] }]; };
    assert.equal((await h.run()).error_message, 'workspace_destination_account_not_selected');
    assert.equal(h.state.proofs.size, 0); assert.equal(h.state.queued.length, 0);
  });

  test(`${provider}: a persisted permission rejection stops the account until an explicit check`, async () => {
    const h = harness(provider); const error = `workspace_${provider === 'google_ads' ? 'google' : 'meta'}_permissions_required`;
    h.state.proofs.set('30', { status: 'failed', error, check_status: 'failed', check_error: error });
    const result = await h.run(); assert.equal(result.error_message, error); assert.equal(result.retryable, false);
    assert.equal(h.state.refreshed.length, 0); assert.equal(h.state.queued.length, 0);
  });

  test(`${provider}: provider errors are sanitized; auth is terminal, throttling has bounded retries`, async () => {
    for (const suffix of ['permissions_required', 'rate_limited', 'unavailable']) {
      const h = harness(provider); const code = `workspace_${provider === 'google_ads' ? 'google' : 'meta'}_${suffix}`;
      if (provider === 'google_ads') h.state.refreshProof = { status: 'failed', error: code };
      else h.state.refreshError = denied(code);
      const result = await h.run();
      assert.equal(result.error_message, code); assert.equal(result.retryable, suffix !== 'permissions_required');
      assert.ok(!JSON.stringify(result).includes('private-provider-body')); assert.equal(h.state.queued.length, 0);
    }
  });
}

test('the Google cache must belong to the current grant before suppressing a repeated check', async () => {
  const h = harness(); h.state.proofs.set('30', { status: 'checked', complete: true, checked_at: NOW.toISOString(), access_fingerprint: 'old-grant' });
  assert.equal((await h.run()).checked, 1); assert.deepEqual(h.state.refreshed, ['30']);
});

test('a recent legacy timestamp is not a completed workspace destination check', async () => {
  for (const provider of ['google_ads', 'meta_ads']) {
    const h = harness(provider); h.state.proofs.set('30', { source: 'legacy_observed_urls', status: 'checked',
      checked_at: NOW.toISOString(), complete: true, access_fingerprint: 'authorized' });
    assert.equal((await h.run()).checked, 1); assert.deepEqual(h.state.refreshed, ['30']);
  }
});

test('a missing destination or incomplete response is cached without pretending reception is ready', async () => {
  const h = harness(); h.state.refreshProof = { status: 'checked', complete: false, kind: 'unknown', checked_at: NOW.toISOString(), access_fingerprint: 'authorized' };
  assert.equal((await h.run()).status, 'completed'); assert.equal(h.state.proofs.get('30').complete, false);
  assert.equal(h.state.queued.length, 1);
});

test('an unexpected exception cannot leak credentials in a job result or use a different token', async () => {
  const h = harness('meta_ads'); h.state.refreshError = new Error('access_token=private-content');
  const result = await h.run(); assert.equal(result.error_message, 'workspace_destination_refresh_failed');
  assert.ok(!JSON.stringify(result).includes('private-content')); assert.equal(h.state.refreshed.length, 1); assert.equal(h.state.queued.length, 0);
});

test('setup checks the exact advertised page from fresh cached inventory without reading Google again', async () => {
  const h = setupHarness();
  delete h.state.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED;
  const [campaign] = h.state.campaigns;
  Object.assign(campaign, { destination: 'web', destinationComplete: true, destinationCheckedAt: new Date(+NOW - 3000).toISOString(),
    urls: ['https://www.example.test/ads/ficha/?oferta=17&utm_campaign=example'] });
  h.state.campaigns.slice(1).forEach(item => { item.status = 'PAUSED'; });
  const selectedClinics = [{ id_clinica: 1 }], inventory = { campaigns: h.state.campaigns, selectedClinics, groups: [] };
  h.deps.models.IntakeConfig = { findAll: async () => [{ id: 5, clinic_id: 1, assignment_scope: 'clinic',
    domains: ['example.test'], config: { features: { consent_mode_enabled: true, consent_provider: 'clinicaclick' } } }] };
  h.deps.loadInventory = async () => inventory;
  h.state.proofs.set(campaign.campaign_id, { source: 'workspace_google_ads', status: 'checked',
    checked_at: campaign.destinationCheckedAt, access_fingerprint: 'authorized' });
  assert.deepEqual(await h.request({ loadInventory: h.deps.loadInventory }), { success: true, pending: 1 });
  h.deps.refreshLandings = async options => {
    assert.equal(options.campaign, campaign);
    assert.deepEqual(options.installation.domains, ['example.test']);
    const { landingPages, inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
    const [page] = landingPages(options.campaign, options.installation, NOW);
    assert.equal(page.url, 'https://www.example.test/ads/ficha/?oferta=17');
    assert.equal(page.status, 'pending');
    const createInspection = () => ({
      fetchFirstHtml: async (urls, bypass, restrictHost) => {
        assert.deepEqual(urls, [page.url]);
        assert.equal(bypass, false); assert.equal(restrictHost, true);
        return { html: 'fixture', finalUrl: page.url.replace('oferta=17', 'oferta=18') };
      },
      evaluateSnippetHtml: () => assert.fail('the other offer cannot verify the selected destination'),
    });
    assert.deepEqual(await inspectLanding(page, options.installation.record, { createInspection }), { status: 'destination_changed' });
    return 1;
  };
  const [queued] = h.jobs.values();
  assert.equal(queued.payload.landing_only, true);
  assert.equal((await h.run(queued.payload, queued)).checked_pages, 1);
  assert.deepEqual(h.state.calls, []);
  assert.deepEqual(h.state.refreshed, []);
});

test('landings share one legal check per origin and keep prior verified observations', async () => {
  const { CHECK_VERSION, landingPages, inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const legalChecks = new Map();
  const site = 'https://example.test';
  const record = { config: { texts: { legal_url: '/legal/', cookies_url: '/cookies/', privacy_url: '/privacy/' } } };
  const fetched = [];
  let legalRequests = 0;
  const createInspection = () => ({
    fetchFirstHtml: async ([url]) => {
      fetched.push(url);
      return { html: 'fixture', finalUrl: url };
    },
    evaluateSnippetHtml: async () => ({ installed: true, runtime_compatible: true,
      consent_mode_detected: true, google_consent_mode_detected: true }),
    verifyConfiguredLegalPages: async () => {
      legalRequests++;
      return { legal_urls_detected: true };
    },
  });
  const [first, second, third] = [site + '/first/', site + '/second/', site + '/third/'];
  const pages = landingPages({ urls: [first, second, third] }, { domains: ['example.test'], observations: {} }, NOW);
  const observations = Object.fromEntries(pages.map((page, index) => [page.id, {
    status: index === 1 ? 'verified' : 'unreachable', checked_at: NOW.toISOString(),
    ...(index === 2 ? { version: CHECK_VERSION } : {}),
  }]));
  const fromCache = landingPages({ urls: [first, second, third] }, { domains: ['example.test'], observations }, NOW);
  assert.deepEqual(fromCache.map(page => [page.status, page.due]), [
    ['pending', true], ['verified', false], ['unreachable', false],
  ]);
  for (const page of pages.slice(0, 2)) {
    assert.deepEqual(await inspectLanding(page, record, { createInspection, legalChecks }), {
      status: 'verified', google_web_tags: [], contact_actions: { form: false, phone: false, whatsapp: false },
    });
  }
  assert.deepEqual(fetched, [first, second]);
  assert.equal(legalRequests, 1);
});

test('the inventory lists public contact actions and follows the same-site booking form once', async () => {
  const { CHECK_VERSION, landingPages, inspectLanding, refreshLandingChecks } = require('../../services/campaignWorkspaceLandingChecks.service');
  const site = 'https://example.test';
  const booking = `${site}/pedir-cita/?tratamiento=facial`;
  const { destinationIdentifier, destinationKey } = require('../../services/campaignWorkspaceReception.service');
  const bookingTag = require('node:crypto').createHash('sha256').update('AW-123456789/Cita').digest('hex');
  const campaign = { provider: 'google_ads', destination: 'web', destinationCheckedAt: NOW.toISOString(), destinationComplete: true,
    urls: [`${site}/ads/labios/`, `${site}/ads/ficha/?oferta=17`] };
  const html = `<form><input type="email" autocomplete="username"><input type="password"></form>
    <template><form><input type="email"></form></template><a hidden href="tel:+34966000000">Hidden</a>
    <a href="tel:+34966000001">Llama</a><a href="https://wa.me/34600000000">WhatsApp</a>
    <a href="/pedir-cita/?tratamiento=facial&amp;utm_source=google">Pide tu cita</a>
    <script>gtag('event', 'conversion', {send_to: 'AW-123456789/Formulario'});</script>
    <script>// gtag('event', 'conversion', {send_to: 'AW-123456789/Comentada'});</script>
    <script type="application/json">{"send_to":"AW-123456789/Datos"}</script>
    <script type="text/plain" data-cmplz-src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST01"></script>
    <template><script>gtag('event', 'conversion', {send_to: 'AW-123456789/Inerte'});</script></template>`;
  const verified = { installed: true, runtime_compatible: true, consent_mode_detected: true, google_consent_mode_detected: true,
    security_transport: 'same_origin_server_bridge' };
  const landingRecord = { id: 8, assignment_scope: 'clinic', clinic_id: 1, domains: ['example.test'], config: {} };
  const { preparationRevision } = require('../../lib/intake-campaign-preparation');
  const revision = preparationRevision(landingRecord);
  const installation = { record: landingRecord, domains: ['example.test'], observations: {}, revision };
  const seen = [];
  const createInspection = () => ({ fetchFirstHtml: async ([url], _bypass, restrictHost, policy) => {
    assert.equal(restrictHost, true);
    if (url === booking) assert.deepEqual(policy, { sameOrigin: site });
    seen.push(url);
    return { html: url === booking ? `<form method="post" action="/pedir-cita/#solicitud" data-cc-server-intake="true" data-cc-ignore="true"><input type="tel"></form>
      <script>gtag('event', 'conversion', {send_to: 'AW-123456789/Cita'});</script>
      <script src="https://www.googletagmanager.com/gtm.js?id=GTM-BOOK01"></script>` : html,
      finalUrl: url };
  }, evaluateSnippetHtml: async () => verified, verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }) });
  let publishedConfig;
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const models = { sequelize: { transaction: run => run(transaction) }, IntakeConfig: {
    findByPk: async () => landingRecord, update: async ({ config }) => { publishedConfig = config; },
  } };
  assert.equal(await refreshLandingChecks({ models, campaign, installation, now: () => NOW,
    authorize: async () => true,
    inspect: (page, record, options) => inspectLanding(page, record, { ...options, createInspection }),
  }), 2);
  assert.deepEqual(seen, [campaign.urls[0], booking, campaign.urls[1]]);
  const actions = { form: false, phone: true, whatsapp: true, booking: 'form_detected' };
  const cache = publishedConfig.campaign_landing_checks.observations;
  for (const page of landingPages(campaign, { ...installation, observations: cache }, NOW)) {
    assert.deepEqual(page.contactActions, actions);
    assert.deepEqual(page.whatsappDestinationKeys, [destinationIdentifier('34600000000')]);
    assert(!JSON.stringify(cache[page.id]).includes('34600000000'));
    assert.equal(page.serverForm, true);
    assert.equal(page.bookingFormDestination, destinationIdentifier(destinationKey(booking)));
    assert.equal(page.googleTagManagerDeclared, true);
    assert.equal(cache[page.id].version, CHECK_VERSION);
    assert.deepEqual(page.googleWebTags, [require('node:crypto').createHash('sha256').update('AW-123456789/Formulario').digest('hex')]);
    assert.deepEqual(page.googleBookingTags,
      [{ id: destinationIdentifier(destinationKey(booking)), tags: [bookingTag], tagManager: true, checkedAt: +NOW }]);
    assert.equal(page.due, false);
  }
  assert.ok(!JSON.stringify(cache).includes('34600000000'));
  assert.ok(!JSON.stringify(cache).includes('/pedir-cita/'));
  assert.ok(!JSON.stringify(cache).includes('AW-123456789'));
  assert.ok(!JSON.stringify(cache).includes('GTM-TEST01'));
  assert.ok(!JSON.stringify(cache).includes('GTM-BOOK01'));
});

test('a same-site booking form needs compatible capture, consent and one known route', async () => {
  const { inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const { destinationIdentifier, destinationKey } = require('../../services/campaignWorkspaceReception.service');
  const page = { url: 'https://example.test/ads/', key: 'https://example.test/ads', domain: 'example.test' };
  const booking = 'https://example.test/pedir-hora/';
  const appointmentLink = '<a href="/pedir-hora/">Pedir hora</a>';
  const inspect = ({ enabled = true, consent = true, trackBookingTags = true, links = appointmentLink } = {}) => inspectLanding(
    page, { config: { features: { form_intercept_enabled: enabled } } }, { trackBookingTags, createInspection: () => ({
      fetchFirstHtml: async ([url]) => ({ finalUrl: url, html: url === page.url ? links : '<form><input type="tel"></form>' }),
      evaluateSnippetHtml: async (_html, url) => ({
        installed: true, runtime_compatible: true, consent_mode_detected: url === page.url || consent,
        google_consent_mode_detected: url === page.url || consent,
      }),
      verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }),
    }) });
  assert.equal((await inspect({ links: appointmentLink.repeat(2) })).booking_form_destination,
    destinationIdentifier(destinationKey(booking)));
  for (const options of [{ enabled: false }, { consent: false }, { trackBookingTags: false },
    { links: appointmentLink + '<a href="https://other.example/pedir-hora/">Pedir hora</a>' },
    { links: appointmentLink + '<a href="/pedir-cita/">Pedir cita</a>' }]) {
    assert.equal((await inspect(options)).booking_form_destination, undefined);
  }
});

test('only nonempty Tag Manager declarations on observed landings count', async () => {
  const { inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const page = { url: 'https://example.test/ads/', key: 'https://example.test/ads', domain: 'example.test' };
  const inspect = html => inspectLanding(page, { config: {} }, { createInspection: () => ({
    fetchFirstHtml: async () => ({ html, finalUrl: page.url }),
    evaluateSnippetHtml: async () => ({ installed: true, runtime_compatible: true,
      consent_mode_detected: true, google_consent_mode_detected: true }),
    verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }),
  }) });
  const script = '<script src="//www.googletagmanager.com/gtm.js?id=GTM-VALID"></script>';
  assert.equal((await inspect(script)).google_tag_manager_declared, true);
  assert.equal((await inspect(`<script>(function(i){var src='https://www.googletagmanager.com/gtm.js?id='+i})('GTM-VALID');</script>`)).google_tag_manager_declared, true);
  assert.equal((await inspect(`<template>${script}</template>
    <script src="https://www.googletagmanager.com/gtm.js?id="></script>
    <script src="https://example.test/gtm.js?id=GTM-VALID"></script>`)).google_tag_manager_declared, undefined);
});

test('only a same-origin signed form can prepare reception without browser interception', async () => {
  const { inspectLanding, landingPages } = require('../../services/campaignWorkspaceLandingChecks.service');
  const site = 'https://example.test';
  const url = site + '/ads/oferta/';
  const page = landingPages({ urls: [url] }, { domains: ['example.test'], observations: {} }, NOW)[0];
  const valid = '<form method="post" action="/_clinicaclick/intake" data-cc-native-intake="true"><input type="email"></form>';
  for (const [html, flags, expected] of [
    [valid, {}, true],
    [valid.replace('post', 'get'), {}, undefined],
    [valid.replace('/_clinicaclick/intake', 'https://otro.example.test/_clinicaclick/intake'), {}, undefined],
    [valid.replace('/_clinicaclick/intake', '/_clinicaclick/intake?operation=other'), {}, undefined],
    [valid, { security_transport: 'legacy_browser_hmac' }, undefined],
    ['<a href="/pedir-cita/">Pide cita</a>', { consent_mode_detected: false }, undefined],
  ]) {
    const outcome = await inspectLanding(page, { config: {} }, { createInspection: () => ({
      fetchFirstHtml: async ([target]) => ({ finalUrl: target, html: target === url ? html
        : '<form method="post" action="/pedir-cita/" data-cc-server-intake="true"><input type="tel"></form>' }),
      evaluateSnippetHtml: async (_html, target) => ({ installed: true, runtime_compatible: true,
        security_transport: 'same_origin_server_bridge', consent_mode_detected: true, google_consent_mode_detected: true,
        ...(html === valid || target !== url ? flags : {}) }),
      verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }),
    }) });
    assert.equal(outcome.server_form, expected);
    assert.equal(outcome.status, 'verified');
  }
});

test('an unchecked, redirected or throttled booking link never removes the landing check', async () => {
  const { inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const site = 'https://example.test';
  const page = { url: `${site}/ad/`, domain: 'example.test', key: `${site}/ad` };
  const verified = { installed: true, runtime_compatible: true, consent_mode_detected: true, google_consent_mode_detected: true };
  for (const option of ['foreign', 'action_parameter', 'redirected', 'no_form', 'no_capture', 'limited']) {
    const observed = [];
    const createInspection = () => ({ fetchFirstHtml: async ([url]) => {
      observed.push(url);
      if (url === page.url) return { html: `<a href="${option === 'foreign' ? 'https://otro.example.test' : ''}/pedir-cita/${option === 'action_parameter' ? '?action=discard' : ''}">Pedir cita</a>`, finalUrl: url };
      if (option === 'limited') return { lastError: { response: { status: 429 } } };
      return { html: option === 'no_form' ? '<p>Contacto</p>' : '<form><input name="tel" type="text"></form>',
        finalUrl: option === 'redirected' ? `${site}/otra-pagina/` : url };
    }, evaluateSnippetHtml: async (_html, url) => url !== page.url && option === 'no_capture' ? { installed: false } : verified,
    verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }) });
    const outcome = await inspectLanding(page, { config: {} }, { createInspection });
    assert.deepEqual(outcome, { status: 'verified', google_web_tags: [], contact_actions: { form: false, phone: false, whatsapp: false, booking: 'unverified' } });
    assert.deepEqual(observed, ['foreign', 'action_parameter'].includes(option) ? [page.url] : [page.url, `${site}/pedir-cita/`]);
  }
});

test('a same-page valuation link can reveal a form without treating a telephone or an arbitrary query as booking', async () => {
  const { inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const page = { url: 'https://example.test/medicina-estetica/cyclone/', domain: 'example.test',
    key: 'https://example.test/medicina-estetica/cyclone' };
  const phone = '<a href="tel:+34966000000">Pedir cita de valoración</a>';
  for (const [href, booking, extraRequest] of [
    ['', undefined, false],
    ['?contactar=1#formulario-valoracion', 'form_detected', true],
    ['?contactar=1&action=delete#formulario-valoracion', 'unverified', false],
    ['?contactar=0#formulario-valoracion', 'unverified', false],
    ['/otra/?contactar=1#formulario-valoracion', 'unverified', false],
    ['?contactar=1&contactar=1#formulario-valoracion', 'unverified', false],
  ]) {
    const observed = [];
    const createInspection = () => ({ fetchFirstHtml: async ([url], _bypass, restrictHost, target) => {
      observed.push(url);
      assert.equal(restrictHost, true);
      if (url !== page.url) assert.deepEqual(target, { sameOrigin: 'https://example.test' });
      return { html: url === page.url ? phone + (href ? `<a href="${href.replaceAll('&', '&amp;')}">Formulario de valoración</a>` : '')
        : '<form class="elementor-form"><input type="email"></form>', finalUrl: url };
    }, evaluateSnippetHtml: async () => ({ installed: true, runtime_compatible: true,
      consent_mode_detected: true, google_consent_mode_detected: true }),
    verifyConfiguredLegalPages: async () => ({ legal_urls_detected: true }) });
    const result = await inspectLanding(page, { config: {} }, { createInspection });
    assert.deepEqual(result, { status: 'verified', google_web_tags: [], contact_actions: { form: false, phone: true, whatsapp: false,
      ...(booking ? { booking } : {}) } });
    assert.deepEqual(observed, extraRequest ? [page.url, page.url + '?contactar=1'] : [page.url]);
  }
});

test('hosting throttling cannot be saved as an inaccessible page or a broken legal link', async () => {
  const { inspectLanding } = require('../../services/campaignWorkspaceLandingChecks.service');
  const page = { url: 'https://example.test/ad/', domain: 'example.test', key: 'https://example.test/ad' };
  for (const throttledStep of ['landing', 'legal']) {
    const createInspection = () => ({
      fetchFirstHtml: async () => throttledStep === 'landing'
        ? { lastError: { response: { status: 429 } } }
        : { html: 'fixture', finalUrl: page.url },
      evaluateSnippetHtml: async () => ({ installed: true, runtime_compatible: true,
        consent_mode_detected: true, google_consent_mode_detected: true }),
      verifyConfiguredLegalPages: async () => ({ legal_urls_detected: false,
        legal_pages: { legal: { reason: 'rate_limited' } } }),
    });
    await assert.rejects(inspectLanding(page, { config: {} }, { createInspection }), {
      code: 'workspace_destination_site_rate_limited',
    });
  }
});

test('a hosting limit saves the verified pages and the retry resumes at the first pending page', async () => {
  const { landingPages, refreshLandingChecks } = require('../../services/campaignWorkspaceLandingChecks.service');
  const { preparationRevision } = require('../../lib/intake-campaign-preparation');
  const record = { id: 8, assignment_scope: 'clinic', clinic_id: 1, domains: ['example.test'], config: {} };
  const revision = preparationRevision(record);
  const campaign = { destination: 'web', destinationCheckedAt: NOW.toISOString(), destinationComplete: true,
    urls: ['https://example.test/ads/primera/', 'https://example.test/ads/segunda/', 'https://example.test/ads/tercera/'] };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const models = { sequelize: { transaction: run => run(transaction) }, IntakeConfig: {
    findByPk: async () => record, update: async ({ config }) => { record.config = config; },
  } };
  const installation = () => ({ record, domains: record.domains, revision,
    observations: record.config.campaign_landing_checks?.observations || {} });
  const statuses = () => landingPages(campaign, installation(), NOW).map(page => page.status);
  const inspected = [];
  const args = { models, campaign, authorize: async () => {}, now: () => NOW };
  await assert.rejects(refreshLandingChecks({ ...args, installation: installation(), inspect: async page => {
    inspected.push(page.url);
    if (page.url === campaign.urls[1]) throw Object.assign(new Error(), { code: 'workspace_destination_site_rate_limited' });
    return { status: 'verified', contact_actions: { form: true } };
  } }), { code: 'workspace_destination_site_rate_limited' });
  assert.deepEqual(inspected, campaign.urls.slice(0, 2));
  assert.deepEqual(statuses(), ['verified', 'pending', 'pending']);
  inspected.length = 0;
  assert.equal(await refreshLandingChecks({ ...args, installation: installation(), inspect: async page => {
    inspected.push(page.url);
    return { status: 'verified', contact_actions: { form: true } };
  } }), 2);
  assert.deepEqual(inspected, campaign.urls.slice(1));
  assert.deepEqual(statuses(), ['verified', 'verified', 'verified']);
});

test('a signed form proof can be shown with cached consent independently of reception', async () => {
  const { landingPages, refreshLandingChecks } = require('../../services/campaignWorkspaceLandingChecks.service');
  const { preparationRevision } = require('../../lib/intake-campaign-preparation');
  const record = { id: 8, assignment_scope: 'clinic', clinic_id: 1, domains: ['example.test'], config: {} };
  const campaign = { destination: 'web', destinationCheckedAt: NOW.toISOString(), destinationComplete: true,
    urls: ['https://example.test/ads/primera/', 'https://example.test/ads/segunda/', 'https://example.test/ads/tercera/'] };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const models = { sequelize: { transaction: run => run(transaction) }, IntakeConfig: {
    findByPk: async () => record, update: async ({ config }) => { record.config = config; },
  } };
  const installation = () => ({ record, domains: record.domains, revision: preparationRevision(record),
    observations: record.config.campaign_landing_checks?.observations || {} });
  const statuses = ['verified', 'consent_unverified', 'capture_missing'];
  assert.equal(await refreshLandingChecks({ models, campaign, installation: installation(), authorize: async () => {},
    now: () => NOW, inspect: async page => ({ status: statuses[campaign.urls.indexOf(page.url)],
      consent_cache_stale: true, server_form: true, form_probe: 'verified' }) }), 3);
  const pages = landingPages(campaign, installation(), NOW);
  assert.equal(pages[0].formProbe, 'verified');
  assert.equal(pages[1].formProbe, 'verified');
  assert.equal(pages[1].status, 'consent_unverified');
  assert.deepEqual(pages.map(page => page.consentCacheStale), [undefined, true, undefined]);
  assert.equal(pages[2].formProbe, undefined);
  assert(pages.every(page => page.received === undefined));
  assert(landingPages(campaign, installation(), new Date(+NOW + 86400000)).every(page => page.formProbe === undefined));
});

test('existing server form evidence stays visible during the Google booking tag refresh', () => {
  const { landingPages } = require('../../services/campaignWorkspaceLandingChecks.service');
  const domain = 'example.test';
  const urls = [`https://${domain}/ads/offer/`];
  const installation = { domains: [domain], observations: {} };
  const [unobserved] = landingPages({ urls }, installation, NOW);
  installation.observations[unobserved.id] = {
    status: 'verified', version: 5, server_form: true,
    contact_actions: { form: true, phone: false, whatsapp: false }, google_web_tags: [],
    checked_at: new Date(+NOW - 20 * 60_000).toISOString(),
  };
  const [google] = landingPages({ urls, provider: 'google_ads' }, installation, NOW);
  const [meta] = landingPages({ urls, provider: 'meta_ads' }, installation, NOW);
  assert.equal(google.serverForm, true);
  assert.equal(google.due, true);
  assert.equal(meta.serverForm, true);
  assert.equal(meta.due, false);
  assert.equal(meta.googleBookingTags, undefined);
});

test('a later HTML check retains fresh JavaScript controls without renewing or transferring their evidence', async () => {
  const { landingPages, refreshLandingChecks, recordRenderedContactActions } = require('../../services/campaignWorkspaceLandingChecks.service');
  const { preparationRevision } = require('../../lib/intake-campaign-preparation');
  const url = 'https://example.test/ads/offer/?oferta=first';
  const domain = 'example.test';
  const htmlActions = { form: false, phone: true, whatsapp: false };
  const record = { id: 8, assignment_scope: 'clinic', clinic_id: 1, domains: [domain],
    config: { features: { webevents_enabled: true } } };
  const revision = preparationRevision(record);
  const pageId = landingPages({ urls: [url] }, { domains: [domain], observations: {} }, NOW)[0].id;
  const cache = () => record.config.campaign_landing_checks;
  record.config.campaign_landing_checks = { revision, observations: {
    [pageId]: { status: 'consent_unverified', version: 4, server_form: true,
      contact_actions: htmlActions, checked_at: NOW.toISOString(), rendered_actions: { whatsapp: true } },
  } };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  let writes = 0;
  const models = { sequelize: { transaction: run => run(transaction) }, IntakeConfig: {
    findByPk: async () => record, update: async ({ config }) => { writes++; record.config = config; },
  } };
  const installation = () => ({ record, revision, domains: [domain], observations: cache().observations });
  const read = date => landingPages({ urls: [url] }, installation(), date)[0].contactActions;
  const later = minutes => new Date(+NOW + minutes * 60_000);
  const refresh = (date, status = 'consent_unverified') => refreshLandingChecks({ models, campaign: {
    urls: [url], destination: 'web', destinationComplete: true, destinationCheckedAt: date.toISOString(),
  }, installation: installation(), authorize: async () => {}, now: () => date,
  inspect: async () => ({ status, contact_actions: htmlActions }) });
  const report = (date, page_url = url) => recordRenderedContactActions({ models, record, domain, eventSourceUrl: url, now: date,
    payload: { version: 1, page_url, actions: { form: true, booking: true } } });

  assert.equal(landingPages({ urls: [url] }, installation(), NOW)[0].serverForm, undefined);
  await report(later(20), url.replace('first', 'another'));
  assert.equal(writes, 0);
  await report(later(20));
  assert.equal(writes, 1);
  await report(later(21));
  assert.equal(writes, 1);
  assert.equal(await refresh(later(25)), 1);
  assert.deepEqual(read(later(25)), { form: true, phone: true, whatsapp: true, booking: 'unverified' });
  assert.deepEqual(cache().observations[pageId].rendered_actions, { form: later(20).toISOString(),
    whatsapp: NOW.toISOString(), booking: later(20).toISOString() });

  assert.equal(await refresh(later(1441)), 1);
  assert.deepEqual(read(later(1441)), { form: true, phone: true, whatsapp: false, booking: 'unverified' });
  assert.deepEqual(read(later(1461)), htmlActions);
  await report(later(1461));
  assert.equal(await refresh(later(1462), 'capture_missing'), 1);
  assert.equal(cache().observations[pageId].rendered_actions, undefined);
  const before = writes;
  await report(later(1463));
  assert.equal(writes, before);
});
