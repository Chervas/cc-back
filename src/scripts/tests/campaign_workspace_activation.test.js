'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activateWorkspace } = require('../../services/campaignWorkspaceActivation.service');
const { workspaceSignalDecision } = require('../../services/campaignWorkspaceSignalPolicy.service');
const { normalizeCampaignConfig } = require('../../services/campaignMode.service');
const { workspaceActivationAvailable, workspaceSelectionActivationAvailable, workspaceSignalAvailable,
  workspaceSignalWorkerEnabled, workspaceOptimizationEnabled } = require('../../lib/campaignWorkspaceRollout');

function fixture() {
  const calls = []; const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const account = { provider: 'google_ads', account_id: '123', include_future: true, campaign_ids: ['7'] };
  const setting = { id: 'workspace-1', version: 2, accounts: [account], activation: null,
    preferences: { schema_version: 1, mode: 'measurement', signals: { enabled: false, events: [] }, optimization: null },
    update: async (patch, options) => { assert.equal(options.transaction, transaction); calls.push('settings'); Object.assign(setting, patch); return setting; } };
  const record = { id: 5, config: { features: { form_intercept_enabled: true }, texts: { privacy_url: '/privacidad' },
    campaigns: { last_onboarding_id: 9 }, google_ads: { enabled: true, customer_id: '123' }, meta_ads: { enabled: false } },
    update: async (patch, options) => { assert.equal(options.transaction, transaction); calls.push('intake'); Object.assign(record, patch); return record; } };
  const preparation = { revision: 'a'.repeat(64), selectionConfirmed: true, receptionReady: true, existing: null,
    campaigns: [{ campaign: { assigned: true }, configurationScope: { scope_type: 'clinic', scope_id: 1 } }] };
  const state = { policies: [], failAudit: false };
  const models = {
    sequelize: { transaction: async fn => {
      const oldSetting = structuredClone({ version: setting.version, activation: setting.activation });
      const oldConfig = structuredClone(record.config);
      try { return await fn(transaction); }
      catch (error) { Object.assign(setting, oldSetting); record.config = oldConfig; throw error; }
    } },
    Clinica: { findByPk: async (_id, options) => { assert.equal(options.lock, 'UPDATE'); calls.push('owner'); return { id_clinica: 1, estado_clinica: true }; } },
    CampaignWorkspaceSetting: { findOne: async () => setting },
    IntakeConfig: { findOne: async () => record },
    CampaignOptimizationPolicy: { findAll: async () => state.policies },
    CampaignWorkspaceEvent: { create: async (event, options) => { assert.equal(options.transaction, transaction); if (state.failAudit) throw new Error('audit_unavailable'); calls.push(event); } },
  };
  const input = { expected_version: 2, preparation_revision: preparation.revision, mode: 'measurement', signals: { enabled: false }, confirmed: true };
  const options = { models, scope: { clinicIds: [1] }, actorId: 7, input, deploymentReady: true,
    hasAccess: async () => true,
    loadPreparation: async options => { assert.equal(options.transaction, transaction); return preparation; },
    loadInventory: async () => ({ google: [{ customerId: '123' }], meta: [], campaigns: [{ provider: 'google_ads', account_id: '123', campaign_id: '7' }] }),
    now: () => new Date('2026-09-10T15:00:00Z') };
  return { options, input, setting, record, preparation, state, calls, run: extra => activateWorkspace({ ...options, ...extra }) };
}

test('activation atomically binds the scope policy, canonical measurement mode and audit without enabling signals', async () => {
  const f = fixture(); const result = await f.run();
  assert.equal(result.configuration.version, 3);
  assert.equal(f.record.config.features.form_intercept_enabled, true);
  assert.equal(f.record.config.texts.privacy_url, '/privacidad');
  assert.equal(f.record.config.campaigns.last_onboarding_id, 9);
  assert.equal(f.record.config.google_ads.enabled, true); assert.equal(f.record.config.google_ads.customer_id, '123');
  assert.equal(f.record.config.meta_ads.enabled, false);
  assert.deepEqual(f.record.config.campaigns.workspace_policy, { schema_version: 1, setting_id: 'workspace-1', scope_type: 'clinic', scope_id: 1 });
  assert.equal(f.setting.activation.status, 'active'); assert.equal(f.setting.activation.signals.enabled, false);
  assert.equal(f.setting.activation.schema_version, 2);
  assert.deepEqual(f.setting.activation.account_authorizations, f.setting.accounts);
  assert.equal(f.calls.at(-1).event_type, 'measurement_activated'); assert.equal(f.calls.at(-1).actor_user_id, 7);
  assert.equal(normalizeCampaignConfig(f.record.config.campaigns).mode_contract.consented_conversion_uploads, false);
});
test('independent website provider settings survive a CRM-only authorization change', async () => {
  const f = fixture(); f.record.config.meta_ads = { enabled: true, pixel_id: '456', connection_id: 3 };
  const original = structuredClone(f.record.config.meta_ads);
  await f.run(); assert.deepEqual(f.record.config.meta_ads, original);
  assert.equal(f.setting.activation.signals.enabled, false);
});
test('deployment compatibility is required before touching a client configuration', async () => {
  const f = fixture(); await assert.rejects(f.run({ deploymentReady: false }), /workspace_activation_deployment_pending/);
  assert.deepEqual(f.calls, []);
});
test('a scoped rollout opens only the selected owner and cannot open optimization', async t => {
  const key = 'CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const env = { CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED: 'true', CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED: 'true',
    [key]: 'clinic:2:google_ads:123,invalid' };
  assert.equal(workspaceActivationAvailable({ scope_type: 'clinic', scope_id: 2 }, env), false);
  assert.equal(workspaceOptimizationEnabled({ ...env, [key]: 'clinic:2:google_ads:123' }), false);
  process.env[key] = 'group:1:google_ads:123,clinic:2:google_ads:123';
  const denied = fixture();
  await assert.rejects(denied.run({ deploymentReady: undefined }), /workspace_activation_deployment_pending/);
  assert.deepEqual(denied.calls, []);
  process.env[key] = 'clinic:1:google_ads:123';
  const allowed = fixture();
  assert.equal((await allowed.run({ deploymentReady: undefined })).configuration.activation.mode, 'measurement');
});
test('Google self-service opens measurement with a selected Google account, independently of Meta and optimization', async t => {
  const flag = 'CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED';
  const pilot = 'CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES';
  const original = Object.fromEntries([flag, pilot].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env[flag] = 'true';
  process.env[pilot] = 'group:29:google_ads:987';
  const owner = { scope_type: 'clinic', scope_id: 1 };
  const f = fixture();
  assert.equal(workspaceActivationAvailable(owner), false);
  assert.equal(workspaceSelectionActivationAvailable(owner, f.setting.accounts), true);
  assert.equal(workspaceSignalAvailable(owner, 'google_ads', '123'), true);
  assert.equal(workspaceSignalAvailable(owner, 'meta_ads', '456'), false);
  assert.equal(workspaceSignalAvailable(owner, 'meta_ads', '456', { [flag]: 'true' }), false);
  assert.equal(workspaceSignalWorkerEnabled('meta_ads'), false);
  assert.equal(workspaceOptimizationEnabled(), false);
  assert.equal((await f.run({ deploymentReady: undefined })).configuration.activation.mode, 'measurement');

  const metaOnly = fixture();
  metaOnly.setting.accounts = [{ provider: 'meta_ads', account_id: '456', include_future: true, campaign_ids: [] }];
  await assert.rejects(metaOnly.run({ deploymentReady: undefined }), /workspace_activation_deployment_pending/);
  assert.equal(metaOnly.setting.activation, null);
  const withoutProof = fixture();
  withoutProof.input.signals.enabled = true;
  withoutProof.setting.preferences.signals = { enabled: true, events: ['lead', 'schedule'] };
  await assert.rejects(withoutProof.run({ deploymentReady: undefined,
    loadSignalReview: async () => ({ review: { ready: false }, authorization: null }) }), /workspace_signal_preparation_required/);
  assert.equal(withoutProof.setting.activation, null);
});
test('an authorized account selection never substitutes for explicit activation confirmation', async () => {
  for (const patch of [{ confirmed: false }, { mode: 'unknown' }, { mutate_budget: true }, { expected_version: 0 }]) {
    const f = fixture(); await assert.rejects(f.run({ input: { ...f.input, ...patch } }), /invalid_workspace_activation/);
    assert.deepEqual(f.calls, []);
  }
});
test('optimization has an independent deployment gate before touching settings', async () => {
  const f = fixture(); f.input.mode = 'optimize';
  await assert.rejects(f.run({ optimizationDeploymentReady: false }), /workspace_optimization_deployment_pending/);
  assert.deepEqual(f.calls, []);
});
test('signals cannot be activated without current provider proofs', async () => {
  const f = fixture(); f.input.signals.enabled = true;
  f.setting.preferences.signals = { enabled: true, events: ['lead'] };
  await assert.rejects(f.run({ loadSignalReview: async () => ({ review: { ready: false }, authorization: null }) }), /workspace_signal_preparation_required/);
  assert.deepEqual(f.calls, ['owner']);
});
test('a saved request for optimization or signals cannot silently become measurement without signals', async () => {
  for (const preferences of [{ mode: 'optimize', signals: { enabled: false } }, { mode: 'measurement', signals: { enabled: true } }]) {
    const f = fixture(); f.setting.preferences = preferences;
    await assert.rejects(f.run(), /workspace_preferences_mismatch/);
    assert.deepEqual(f.calls, ['owner']); assert.equal(f.setting.activation, null);
  }
});
test('stale version and stale review evidence fail before any write', async () => {
  const f = fixture(); f.input.expected_version = 1;
  await assert.rejects(f.run(), /workspace_version_conflict/); assert.deepEqual(f.calls, ['owner']);
  f.input.expected_version = 2; f.input.preparation_revision = 'b'.repeat(64);
  await assert.rejects(f.run(), /workspace_preparation_changed/); assert.equal(f.setting.activation, null);
});
test('receiving no form or having no confirmed selection cannot turn measurement green', async () => {
  for (const field of ['receptionReady', 'selectionConfirmed']) {
    const f = fixture(); f.preparation[field] = false;
    await assert.rejects(f.run(), /workspace_reception_pending/); assert.deepEqual(f.calls, ['owner']);
  }
});
test('a clinic cannot migrate a shared group web policy through its own configuration', async () => {
  const f = fixture(); f.preparation.campaigns[0].configurationScope = { scope_type: 'group', scope_id: 28 };
  await assert.rejects(f.run(), /workspace_shared_web_scope_required/); assert.deepEqual(f.calls, ['owner']);
});

function independentGroupFixture() {
  const f = signalFixture();
  const { models } = f.options;
  f.options.scope = { clinicIds: [1, 2], groupId: 28 };
  f.authorization.clinic_ids = [1, 2];
  const secondCampaign = { ...f.preparation.campaigns[0].campaign, campaign_id: '8', clinicId: 2 };
  f.preparation.campaigns.push({ campaign: secondCampaign, configurationScope: { scope_type: 'clinic', scope_id: 2 } });
  models.GrupoClinica = { findByPk: async () => ({ id_grupo: 28 }) };
  models.Clinica.findAll = async () => [1, 2].map(id_clinica => ({ id_clinica, grupoClinicaId: 28, estado_clinica: true }));
  models.IntakeConfig.findOne = async () => null;
  models.IntakeConfig.findAll = async ({ where, lock }) => {
    assert.equal(where.assignment_scope, 'clinic');
    assert.equal(lock, 'UPDATE');
    assert.deepEqual(where.clinic_id[require('sequelize').Op.in], [1, 2]);
    f.calls.push('member sites locked');
    return [{ id: 5 }, { id: 6 }];
  };
  models.CampaignWorkspaceSetting.findAll = async ({ where, lock }) => {
    assert.equal(where.scope_type, 'clinic');
    assert.equal(lock, 'UPDATE');
    return [];
  };
  f.options.resolveMemberMode = async () => null;
  const inventory = f.options.loadInventory;
  f.options.loadInventory = async () => {
    const result = await inventory(); result.campaigns.push(secondCampaign); return result;
  };
  return f;
}

test('a group can activate Mide y mejora with separate verified clinic sites and one group mandate', async () => {
  const f = independentGroupFixture();
  const routes = [];
  const resolveRoute = f.options.resolveRoute;
  f.options.resolveRoute = async options => { routes.push([options.clinicId, options.campaignId]); return resolveRoute(options); };
  const result = await f.run();
  assert.equal(result.configuration.activation.signals.enabled, true);
  assert.deepEqual(routes, [[1, '7'], [1, '7'], [2, '8'], [2, '8']]);
  assert.ok(f.calls.includes('member sites locked'));
  assert.equal(f.calls.includes('intake'), false);
  assert.equal(f.calls.filter(call => call === 'settings').length, 1);
});

test('separate clinic sites do not permit cross-clinic configuration or replace a local mandate', async () => {
  for (const [kind, code] of [
    ['another clinic', 'workspace_shared_web_scope_required'],
    ['another group', 'workspace_shared_web_scope_required'],
    ['own activation', 'workspace_group_clinic_measurement_exists'],
    ['legacy managed', 'workspace_mode_transition_required'],
  ]) {
    const f = independentGroupFixture();
    const site = f.preparation.campaigns[1].configurationScope;
    if (kind === 'another clinic') site.scope_id = 1;
    if (kind === 'another group') Object.assign(site, { scope_type: 'group', scope_id: 29 });
    if (kind === 'own activation') f.options.models.CampaignWorkspaceSetting.findAll = async () => [{ activation: { mode: 'measurement' } }];
    if (kind === 'legacy managed') f.options.resolveMemberMode = async ({ clinic_id }) => clinic_id === 2 ? 'managed_service' : null;
    await assert.rejects(f.run(), { code });
    assert.equal(f.setting.activation, null);
    assert.equal(f.calls.includes('settings'), false);
  }
});
test('existing optimization and managed modes are never silently downgraded', async () => {
  const f = fixture(); f.preparation.existing = { mode: 'guided_improvement' };
  await assert.rejects(f.run(), /workspace_mode_transition_required/); assert.deepEqual(f.calls, ['owner']);
});
test('an active or paused optimization policy blocks migration even without a mode snapshot', async () => {
  const f = fixture(); f.state.policies = [{ id: 5 }];
  await assert.rejects(f.run(), /workspace_active_optimization_policy/); assert.deepEqual(f.calls, ['owner']);
});
test('audit failure rolls back both the settings and canonical intake configuration', async () => {
  const f = fixture(); f.state.failAudit = true;
  await assert.rejects(f.run(), /audit_unavailable/);
  assert.equal(f.setting.version, 2); assert.equal(f.setting.activation, null); assert.equal(f.record.config.google_ads.enabled, true);
  assert.equal(f.record.config.campaigns.workspace_policy, undefined);
});

function signalFixture() {
  const f = fixture();
  f.input.signals.enabled = true;
  f.setting.preferences.signals = { enabled: true, events: ['lead', 'schedule'] };
  f.preparation.signals = { enabled: true, ready: true };
  Object.assign(f.preparation.campaigns[0].campaign, { provider: 'google_ads', account_id: '123', campaign_id: '7', clinicId: 1 });
  const authorization = { schema_version: 1, clinic_ids: [1], destinations: [{ provider: 'google_ads', account_id: '123',
    grant_fingerprint: 'private-grant', events: [{ event: 'lead', destination_id: '10' }, { event: 'schedule', destination_id: '11' }] }] };
  f.options.loadSignalReview = async args => {
    assert.ok(args.transaction); assert.equal(args.setting, f.setting);
    return { review: { ready: true }, authorization };
  };
  f.options.resolveRoute = async args => {
    assert.ok(args.transaction); assert.equal(f.setting.activation.schema_version, 2);
    assert.ok(['lead', 'schedule'].includes(args.eventName)); return { destinationId: '10' };
  };
  return { ...f, authorization };
}

test('the atomic mandate snapshots only server-checked destinations and selected events', async () => {
  const f = signalFixture(); const result = await f.run();
  assert.deepEqual(f.setting.activation.signals.authorization, f.authorization);
  assert.deepEqual(f.setting.activation.signals.events, ['lead', 'schedule']);
  assert.notEqual(f.setting.activation.signals.authorization, f.authorization);
  assert.doesNotMatch(JSON.stringify(result), /private-grant|grant_fingerprint|destination_id/);
  assert.equal(f.record.config.campaigns.mode_contract.consented_conversion_uploads, true);
  assert.equal(f.calls.at(-1).event_type, 'measurement_activated');
});

function partialSignalFixture() {
  const f = signalFixture();
  const google = { provider: 'google_ads', account_id: '123' }, meta = { provider: 'meta_ads', account_id: '456' };
  const metaCampaign = { ...meta, assigned: true, campaign_id: '8', clinicId: 1 };
  f.setting.accounts.push({ ...meta, include_future: true, campaign_ids: [] });
  f.preparation.campaigns.push({ campaign: metaCampaign, configurationScope: { scope_type: 'clinic', scope_id: 1 } });
  const baseInventory = f.options.loadInventory;
  f.options.loadInventory = async () => {
    const inventory = await baseInventory();
    return { ...inventory, meta: [{ metaAssetId: 'act_456' }], campaigns: [...inventory.campaigns, metaCampaign] };
  };
  const review = { enabled: true, ready: false, accounts: [{ ...google, ready: true }, { ...meta, ready: false }] };
  f.preparation.signals = review;
  f.options.loadSignalReview = async () => ({ review, authorization: null, readyAuthorization: f.authorization });
  return { ...f, google, meta, review };
}

test('a confirmed prepared account activates conversions only for that account while the other account stays selected', async () => {
  const f = partialSignalFixture();
  f.input.signals.accounts = [f.google];
  const baseRoute = f.options.resolveRoute;
  f.options.resolveRoute = async input => {
    assert.equal(input.accountId, f.google.account_id);
    return baseRoute(input);
  };
  const result = await f.run();
  assert.equal(f.setting.accounts.length, 2);
  assert.deepEqual(result.configuration.activation.signals.accounts, [f.google]);
  assert.deepEqual(f.setting.activation.account_authorizations, [f.setting.accounts[0]]);
  assert.deepEqual(f.setting.activation.signals.authorization.destinations, f.authorization.destinations);
  const decision = workspaceSignalDecision({ setting: f.setting, provider: f.meta.provider,
    accountId: f.meta.account_id, campaignId: '8', eventName: 'Lead' });
  assert.equal(decision.reason, 'workspace_account_not_authorized');
  assert.equal(decision.allowed, false);
  assert.doesNotMatch(JSON.stringify(result), /private-grant|grant_fingerprint|destination_id/);
});

test('a partial authorization requires explicit, fresh scope and preserves prior active accounts', async () => {
  for (const kind of ['omitted', 'pending', 'foreign', 'expired', 'previously_authorized']) {
    const f = partialSignalFixture();
    if (kind === 'pending') f.input.signals.accounts = [f.meta];
    if (kind === 'foreign') f.input.signals.accounts = [{ ...f.google, account_id: '777' }];
    if (kind === 'expired') {
      f.input.signals.accounts = [f.google];
      f.options.loadSignalReview = async () => ({ review: { ready: false }, authorization: null, readyAuthorization: null });
    }
    if (kind === 'previously_authorized') {
      f.input.signals.accounts = [f.google];
      f.setting.activation = { schema_version: 2, status: 'active', signals: {
        enabled: true, authorization: { destinations: [f.meta] },
      } };
    }
    const before = structuredClone(f.setting.activation);
    await assert.rejects(f.run(), { code: kind === 'previously_authorized'
      ? 'workspace_signal_existing_accounts_required' : 'workspace_signal_preparation_required' });
    assert.equal(f.setting.version, 2);
    assert.deepEqual(f.setting.activation, before);
    assert.ok(!f.calls.includes('intake'));
  }
});

function partialCampaignFixture() {
  const f = signalFixture();
  const google = { provider: 'google_ads', account_id: '123' };
  f.preparation.receptionReady = false;
  f.preparation.campaigns[0].ready = true;
  const pending = { ...f.preparation.campaigns[0].campaign, campaign_id: '9' };
  f.preparation.campaigns.push({ campaign: pending, ready: false });
  f.preparation.signals.accounts = [{ ...google, ready: true }];
  f.input.signals.accounts = [google];
  const inventory = f.options.loadInventory;
  f.options.loadInventory = async () => {
    const result = await inventory(); result.campaigns.push(pending); return result;
  };
  return f;
}

test('one verified campaign can activate while another in the same account stays pending', async () => {
  const f = partialCampaignFixture();
  const routed = [];
  f.options.resolveRoute = async args => { routed.push(args.campaignId); return { destinationId: '10' }; };
  await f.run();
  assert.equal(f.setting.activation.partial_reception, true);
  assert.equal(f.setting.accounts[0].include_future, true);
  assert.deepEqual(f.setting.activation.account_authorizations, [{ ...f.setting.accounts[0], include_future: false, campaign_ids: ['7'] }]);
  assert.deepEqual(routed, ['7', '7']);
  const check = campaignId => workspaceSignalDecision({ setting: f.setting, provider: 'google_ads', accountId: '123', campaignId, eventName: 'Lead' });
  assert.equal(check('7').allowed, true);
  assert.equal(check('9').reason, 'workspace_campaign_not_authorized');
  assert.equal(check('15').reason, 'workspace_campaign_not_authorized');

  const current = f.setting.activation;
  f.input.expected_version++;
  f.preparation.campaigns[1].ready = true;
  f.preparation.campaigns[0].ready = false;
  await assert.rejects(f.run(), { code: 'workspace_existing_campaigns_required' });
  assert.deepEqual(f.setting.activation, current);

  f.preparation.campaigns[0].ready = true;
  f.preparation.receptionReady = true;
  await f.run();
  assert.equal(f.setting.activation.partial_reception, undefined);
  assert.equal(f.setting.activation.account_authorizations[0].include_future, true);
  assert.equal(check('9').allowed, true);
});

test('partial reception cannot authorize conversions without identifying the reviewed accounts', async () => {
  const f = partialCampaignFixture();
  delete f.input.signals.accounts;
  await assert.rejects(f.run(), { code: 'workspace_signal_preparation_required' });
  assert.equal(f.setting.activation, null);
});

test('passing a Google form test authorizes only the confirmed campaign, with real reception still pending', async () => {
  const f = partialCampaignFixture();
  const first = f.preparation.campaigns[0];
  first.ready = false;
  first.googleFormTestVerified = true;
  f.preparation.partialReception = { ready: 0, pending: 2, googleTested: 1,
    signals: { campaignRefs: [first.campaign.id], accounts: f.input.signals.accounts } };
  const received = [];
  f.options.resolveRoute = async args => { received.push(args.campaignId); return { destinationId: '10' }; };
  const result = await f.run();
  assert.equal(result.configuration.activation.partial_reception, true);
  assert.deepEqual(f.setting.activation.account_authorizations.map(row => [row.campaign_ids, row.include_future]), [[['7'], false]]);
  assert.deepEqual(received, ['7', '7']);
});

test('the same Meta account only activates verified campaigns even when all campaigns can receive leads', async () => {
  const f = signalFixture();
  const meta = { provider: 'meta_ads', account_id: '456' };
  const selection = { ...meta, include_future: true, campaign_ids: [] };
  const web = { ...meta, id: 'meta_ads:456:7', assigned: true, clinicId: 1, destination: 'web', campaign_id: '7' };
  const native = { ...web, id: 'meta_ads:456:8', destination: 'native', campaign_id: '8' };
  f.setting.accounts = [selection];
  f.preparation.campaigns = [{ campaign: web, ready: true }, { campaign: native, ready: true }];
  f.preparation.partialSignalCoverage = { accounts: [meta], campaignRefs: [web.id] };
  f.preparation.signals.accounts = [{ ...meta, ready: true }];
  f.options.loadInventory = async () => ({
    google: [], meta: [{ metaAssetId: 'act_456' }], campaigns: [web, native],
  });
  f.authorization.destinations = [{ ...meta, transport: 'meta_capi_broker', clinic_destinations: [
    { clinic_id: 1, dataset_id: '30', destination_revision: 'f'.repeat(64), events: ['lead'] },
  ] }];
  const routed = [];
  f.options.resolveRoute = async args => { routed.push([args.campaignId, args.eventName]); return { destinationId: '30' }; };
  await assert.rejects(f.run(), { code: 'workspace_signal_preparation_required' });
  f.input.signals.accounts = [meta];
  f.preparation.partialSignalCoverage.campaignRefs = [native.id];
  await assert.rejects(f.run(), { code: 'workspace_preparation_changed' });
  f.preparation.partialSignalCoverage.campaignRefs = [web.id];
  await f.run();
  assert.equal(f.setting.activation.partial_reception, undefined);
  assert.deepEqual(f.setting.activation.account_authorizations, [{ ...selection, include_future: false, campaign_ids: ['7'] }]);
  assert.deepEqual(routed, [['7', 'lead']]);
  const decision = workspaceSignalDecision({ setting: f.setting, provider: meta.provider,
    accountId: meta.account_id, campaignId: '8', eventName: 'Lead' });
  assert.equal(decision.reason, 'workspace_campaign_not_authorized');
});

test('a native-only scope stores its mandate without creating a website', async () => {
  const f = signalFixture(); f.options.models.IntakeConfig = { findOne: async () => null,
    create: async () => assert.fail('Native reception must not create a website') };
  f.preparation.campaigns[0].configurationScope = null;
  await f.run(); assert.equal(f.setting.activation.schema_version, 2); assert.equal(f.setting.activation.signals.enabled, true);
  assert.equal(f.calls.includes('intake'), false);
});

test('effective scope conflicts and last-moment permission loss roll back mandate and mode together', async () => {
  for (const kind of ['route', 'permission', 'audit']) {
    const f = signalFixture();
    if (kind === 'route') f.options.resolveRoute = async () => { throw Object.assign(new Error('conflict'), { code: 'workspace_signal_routes_conflict' }); };
    if (kind === 'permission') { let reads = 0; f.options.hasAccess = async () => ++reads < 3; }
    if (kind === 'audit') f.state.failAudit = true;
    await assert.rejects(f.run());
    assert.equal(f.setting.activation, null); assert.equal(f.setting.version, 2);
    assert.equal(f.record.config.campaigns.workspace_policy, undefined);
  }
});

test('a changed group membership, inactive clinic or revoked write permission cannot be activated', async () => {
  for (const kind of ['members', 'inactive', 'permission']) {
    const f = fixture();
    if (kind === 'members') {
      f.options.scope = { clinicIds: [1], groupId: 28 };
      f.options.models.GrupoClinica = { findByPk: async () => ({ id: 28 }) };
      f.options.models.Clinica.findAll = async () => [{ id_clinica: 1, estado_clinica: true }, { id_clinica: 2, estado_clinica: true }];
    }
    if (kind === 'inactive') f.options.models.Clinica.findByPk = async () => ({ id_clinica: 1, estado_clinica: false });
    if (kind === 'permission') f.options.hasAccess = async () => false;
    await assert.rejects(f.run(), error => ['workspace_scope_changed', 'marketing_scope_forbidden'].includes(error.code));
    assert.equal(f.setting.activation, null); assert.equal(f.calls.includes('settings'), false);
  }
});

test('activation does not accept destinations, event lists or grant fingerprints from the browser', async () => {
  for (const signals of [{ enabled: true, events: ['lead'] }, { enabled: true, authorization: {} },
    { enabled: true, accounts: [{ provider: 'google_ads', account_id: '123', destination: '10' }] },
    { enabled: false, accounts: [{ provider: 'google_ads', account_id: '123' }] }]) {
    const f = signalFixture(); f.input.signals = signals;
    await assert.rejects(f.run(), /invalid_workspace_activation/); assert.deepEqual(f.calls, []);
  }
});

function optimizationFixture() {
  const f = signalFixture();
  f.input.mode = 'optimize'; f.setting.preferences.mode = 'optimize';
  f.setting.preferences.optimization = { actions: ['adjust_bids'], budget_changes: false, monthly_limit_cents: null, max_budget_change_pct: 10 };
  const authorization = { schema_version: 1, clinic_ids: [1], limits: { actions: ['adjust_bids'], max_bid_change_pct: 10, monthly_limit_cents: null },
    campaigns: [{ provider: 'google_ads', account_id: '123', campaign_id: '7', clinic_id: 1, grant_fingerprint: 'private-optimization-grant', targets: [] }] };
  const review = { enabled: true, ready: true, campaigns: [{ campaign_key: '7', status: 'ready' }], limits: authorization.limits };
  f.preparation.optimization = review;
  f.options.optimizationDeploymentReady = true;
  f.options.loadOptimizationReview = async args => { assert.ok(args.transaction); assert.equal(args.setting, f.setting); return { review, authorization }; };
  f.options.checkOptimizationOverlap = async args => { assert.ok(args.transaction); assert.deepEqual(args.authorization, authorization); };
  return { ...f, optimizationAuthorization: authorization };
}

test('Optimiza stores a separate scoped mandate and preserves the checked CRM signal authorization', async () => {
  const f = optimizationFixture(); const result = await f.run();
  assert.equal(f.setting.activation.mode, 'optimize'); assert.equal(f.setting.activation.optimization.status, 'active');
  assert.deepEqual(f.setting.activation.optimization.authorization, f.optimizationAuthorization);
  assert.deepEqual(f.setting.activation.signals.authorization, f.authorization);
  assert.equal(f.record.config.campaigns.active_mode, 'connect_only');
  assert.equal(f.record.config.campaigns.mode_contract.mutate_bids, false);
  assert.equal(f.calls.at(-1).event_type, 'optimization_activated');
  assert.doesNotMatch(JSON.stringify(result), /private-optimization-grant|grant_fingerprint|targets/);
  assert.equal(result.configuration.activation.optimization.campaigns, 1);
});
test('Optimiza refuses expired reviews, overlapping owners and audit failures without changing current service', async () => {
  for (const mutate of [f => { f.options.loadOptimizationReview = async () => ({ review: { ready: false }, authorization: null }); },
    f => { f.options.checkOptimizationOverlap = async () => { throw Object.assign(new Error('workspace_optimization_conflict'), { code: 'workspace_optimization_conflict' }); }; },
    f => { f.state.failAudit = true; }]) {
    const f = optimizationFixture(); mutate(f); await assert.rejects(f.run());
    assert.equal(f.setting.activation, null); assert.equal(f.setting.version, 2);
    assert.equal(f.record.config.campaigns.workspace_policy, undefined);
  }
});
test('confirming measurement removes only the new optimization mandate; it does not relabel the old guided contract', async () => {
  const f = optimizationFixture(); await f.run(); f.input.expected_version = f.setting.version;
  f.input.mode = 'measurement'; f.setting.preferences.mode = 'measurement'; f.setting.preferences.optimization = null;
  f.preparation.existing = { mode: 'guided_improvement' };
  await f.run(); assert.equal(f.setting.activation.mode, 'measurement'); assert.equal(f.setting.activation.optimization, undefined);
  assert.deepEqual(f.setting.activation.signals.authorization, f.authorization);
});
