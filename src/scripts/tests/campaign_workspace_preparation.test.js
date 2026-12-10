'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessCampaignPreparation, loadWorkspacePreparation, verifiedMeasurementPlan } = require('../../services/campaignWorkspacePreparation.service');

const campaign = { id: 'google_ads:123:7', provider: 'google_ads', account_id: '123', campaign_id: '7',
  clinicId: 1, assigned: true, destination: 'web', urls: ['https://example.org/contacto'] };
const readyEvidence = { privacy: { checked: true, ready: true }, reception: { checked: true, ready: true, detail: 'Recibido' } };

test('preparation separates assignment, destination, privacy and real reception', () => {
  assert.equal(assessCampaignPreparation({ ...campaign, assigned: false }, readyEvidence).action, 'assign');
  assert.equal(assessCampaignPreparation({ ...campaign, destination: 'unknown' }, readyEvidence).reason, 'destination_unverified');
  assert.equal(assessCampaignPreparation(campaign).reason, 'web_preparation_required');
  assert.equal(assessCampaignPreparation(campaign, { privacy: readyEvidence.privacy }).reason, 'web_reception_unverified');
  assert.equal(assessCampaignPreparation(campaign, readyEvidence).ready, true);
});
test('OAuth alone cannot mark a native form ready, and native forms do not require a website', () => {
  const native = { ...campaign, destination: 'native' };
  assert.equal(assessCampaignPreparation(native).reason, 'native_reception_unverified');
  assert.equal(assessCampaignPreparation(native, { reception: readyEvidence.reception }).ready, true);
});
test('a verified web with form capture disabled needs configuration before checking its receipts', () => {
  const webReception = { state: 'action_required', checked: true, ready: false,
    detail: 'La captura de formularios está desactivada.' };
  for (const destination of ['web', 'mixed']) {
    const result = assessCampaignPreparation({ ...campaign, destination }, { ...readyEvidence, webReception });
    assert.equal(result.ready, false);
    assert.equal(result.action, 'web');
    assert.equal(result.reason, 'web_capture_required');
    assert.equal(result.detail, webReception.detail);
  }
});
test('mixed campaigns need native and web receipts, while incomplete discovery returns to destination review', () => {
  const mixed = { ...campaign, destination: 'mixed' };
  assert.equal(assessCampaignPreparation(mixed, readyEvidence).ready, false);
  assert.equal(assessCampaignPreparation(mixed, { ...readyEvidence, nativeReception: readyEvidence.reception }).ready, true);
  for (const evidence of [{ ...readyEvidence, reception: { checked: true, ready: false, state: 'unverified' } }, readyEvidence]) {
    assert.equal(assessCampaignPreparation({ ...mixed, destinationComplete: false, destinationCheckedAt: '2026-09-11' }, evidence).action, 'review');
  }
});

function fixture() {
  const account = { provider: 'google_ads', account_id: '123', include_future: true, campaign_ids: ['7'] };
  const state = { setting: { id: 'setting', version: 2, accounts: [account], activation: null },
    evidence: new Map([[campaign.id, readyEvidence]]), campaigns: [campaign],
    clinicConfig: null,
    groupConfig: { assignment_scope: 'group', group_id: 28, config: { campaigns: { active_mode: 'guided_improvement' } } } };
  const models = {
    CampaignWorkspaceSetting: { findOne: async () => state.setting },
    IntakeConfig: { findOne: async ({ where }) => where.group_id === 28 ? state.groupConfig : state.clinicConfig },
    CampaignRequest: { findAll: async () => [] },
    Clinica: { findAll: async () => [{ id_clinica: 1 }] },
  };
  const read = (extra = {}) => loadWorkspacePreparation({ models, scope: { clinicIds: [1] },
    now: new Date('2026-09-10T14:00:00Z'),
    loadInventory: async () => ({ campaigns: state.campaigns, selectedClinics: [{ id_clinica: 1, grupoClinicaId: 28 }], groups: [28] }),
    loadEvidence: async () => state.evidence, ...extra });
  return { state, read };
}
test('real mode inheritance is reused without exposing runtime credentials or expanding authorization', async () => {
  const f = fixture();
  const result = await f.read();
  assert.deepEqual(result.existing, { mode: 'guided_improvement', label: 'Optimiza' });
  assert.equal(result.selectionConfirmed, true); assert.equal(result.configuration.activation, null);
  assert.equal(result.receptionReady, true);
  assert.equal(JSON.stringify(result).includes('mode_contract'), false);
});
test('native evidence receives the same authorized group scope as the preparation request', async () => {
  const f = fixture(); const scope = { groupId: 28, clinicIds: [1] };
  let observed = null;
  await f.read({ scope, loadEvidence: async options => { observed = options.scope; return f.state.evidence; } });
  assert.deepEqual(observed, scope);
});
test('a native workspace can report its active mode without inventing a website config', async () => {
  const f = fixture(); f.state.setting.activation = { schema_version: 2, mode: 'measurement', status: 'active' };
  const result = await f.read({ resolveMode: async () => null });
  assert.deepEqual(result.existing, { mode: 'connect_only', label: 'Medición de interesados (leads)' });
  assert.equal(f.state.clinicConfig, null);
  assert.equal((await f.read()).existing.mode, 'guided_improvement');
});
test('a review revision changes with settings or readiness but not with polling time', async () => {
  const f = fixture(); const first = await f.read();
  assert.equal((await f.read({ now: new Date('2026-09-10T15:00:00Z') })).revision, first.revision);
  f.state.setting.version++; assert.notEqual((await f.read()).revision, first.revision);
  f.state.setting.version--; f.state.evidence.clear();
  assert.notEqual((await f.read()).revision, first.revision); assert.equal((await f.read()).receptionReady, false);
});
test('a Meta page retry date and informational receipt do not invalidate an activation review', async () => {
  const f = fixture();
  const native = { ...campaign, id: 'meta_ads:123:7', provider: 'meta_ads', destination: 'native' };
  f.state.campaigns = [native];
  f.state.setting.accounts[0].provider = 'meta_ads';
  const observation = { reception: { checked: true, ready: false, state: 'unverified' } };
  f.state.evidence = new Map([[native.id, observation]]);
  const before = await f.read();
  observation.metaFormReception = { lastReceivedAt: '2026-09-10T12:00:00.000Z', retryAt: '2026-09-10T14:30:00.000Z' };
  const after = await f.read();
  assert.deepEqual(after.campaigns[0].metaFormReception, observation.metaFormReception);
  assert.equal(after.revision, before.revision);
});
test('a Meta access check hint does not invalidate the reviewed Google authorization', async () => {
  const f = fixture();
  const google = { provider: 'google_ads', account_id: '123', ready: true };
  const meta = { provider: 'meta_ads', account_id: '456', ready: false,
    status: 'pending', error: 'workspace_signal_rollout_pending' };
  const read = account => f.read({ loadSignalReview: async () => ({ review: { enabled: true, ready: false,
    accounts: [google, account] }, readyAuthorization: { destinations: [{ ...google,
      events: [{ event: 'lead', destination_id: '10' }] }] } }) });

  const displayed = await read({ ...meta, status: 'checking', meta_check_available: true, meta_check_pending: false,
    retry_at: '2026-09-10T14:30:00Z' });
  const locked = await read(meta);
  assert.equal(displayed.signals.accounts[1].meta_check_available, true);
  assert.equal(displayed.revision, locked.revision);
  google.ready = false;
  assert.notEqual((await read(meta)).revision, displayed.revision);
});
test('the workspace mode takes precedence only over its own reception contract', async () => {
  const f = fixture(); f.state.setting.activation = { schema_version: 2, mode: 'optimize', status: 'active' };
  f.state.clinicConfig = { assignment_scope: 'clinic', clinic_id: 1, config: { campaigns: {
    active_mode: 'connect_only', workspace_policy: { setting_id: 'setting' },
  } } };
  assert.equal((await f.read()).existing.mode, 'guided_improvement');
  f.state.clinicConfig.config.campaigns.workspace_policy.setting_id = 'another-setting';
  assert.equal((await f.read()).existing.mode, 'connect_only');
  f.state.clinicConfig.config.campaigns.workspace_policy.setting_id = 'setting';
  f.state.clinicConfig.config.campaigns.active_mode = 'managed_service';
  assert.equal((await f.read()).existing.mode, 'managed_service');
});
test('the preparation respects saved account selections, including an explicitly empty selection', async () => {
  const f = fixture(); f.state.setting.accounts = [];
  const result = await f.read(); assert.deepEqual(result.campaigns, []);
  assert.equal(result.receptionReady, false); assert.equal(result.selectionConfirmed, false);
});
test('unassigned campaigns remain pending without blocking explicitly covered campaigns', async () => {
  const f = fixture(); f.state.campaigns.push({ ...campaign, id: 'google_ads:123:8', campaign_id: '8', assigned: false, clinicId: null });
  f.state.setting.preferences = { mode: 'measurement', signals: { enabled: false, events: [] }, optimization: null };
  const result = await f.read();
  assert.deepEqual(result.counts, { total: 2, assigned: 1, ready: 1, unassigned: 1 });
  assert.equal(result.campaigns[1].ready, false);
  assert.equal(result.receptionReady, false);
  assert.deepEqual(result.partialReception, { ready: 1, pending: 1, signals: null });
});

test('a verified Google web form can start measuring before its first real contact', async () => {
  const f = fixture();
  const tested = { ...campaign, status: 'ENABLED', destinationComplete: true };
  const pending = { ...tested, id: 'google_ads:123:8', campaign_id: '8' };
  f.state.campaigns = [tested, pending];
  f.state.setting.preferences = { mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] } };
  const webReception = { configured: true, checked: true, ready: false, state: 'pending_confirmation' };
  const page = { url: campaign.urls[0], status: 'verified', received: false, formProbe: 'verified' };
  const observation = { privacy: readyEvidence.privacy, reception: webReception, webReception, webPages: [page] };
  f.state.evidence = new Map([[tested.id, observation], [pending.id, { ...observation, webPages: [{ ...page, formProbe: 'pending' }] }]]);
  const account = { provider: 'google_ads', account_id: '123' };
  const destination = { ...account, events: [{ event: 'lead', destination_id: '10' }, { event: 'schedule', destination_id: '11' }] };
  const prepared = await f.read({ loadSignalReview: async () => ({ review: { enabled: true, ready: true }, authorization: { destinations: [destination] } }) });
  assert.equal(prepared.receptionReady, false);
  assert.equal(prepared.counts.ready, 0);
  assert.equal(prepared.campaigns[0].ready, false);
  assert.equal(prepared.campaigns[0].googleFormTestVerified, true);
  assert.equal(prepared.campaigns[1].googleFormTestVerified, undefined);
  assert.deepEqual(prepared.partialReception, { ready: 0, pending: 2, googleTested: 1,
    signals: { campaignRefs: [tested.id], accounts: [account], wouldRemoveActiveCampaigns: false } });
  assert.equal((await f.read()).partialReception, undefined);
  assert.equal(assessCampaignPreparation({ ...tested, provider: 'meta_ads' }, observation).googleFormTestVerified, undefined);
  assert.equal(assessCampaignPreparation(tested, { ...observation, webPages: [page, { ...page, status: 'pending' }] }).googleFormTestVerified, undefined);
});
test('a linked form can prepare Google measurement while direct campaign reception stays pending', () => {
  const tested = { ...campaign, status: 'ENABLED', destinationComplete: true, destinationCheckedAt: '2026-09-10T10:00:00Z' };
  const webReception = { configured: true, checked: true, ready: false, state: 'pending_confirmation' };
  const page = { url: campaign.urls[0], status: 'verified', received: false, bookingFormReceived: true };
  const observation = { privacy: readyEvidence.privacy, reception: webReception, webReception, webPages: [page] };
  const result = assessCampaignPreparation(tested, observation);
  assert.equal(result.googleFormTestVerified, true);
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'web_reception_unverified');
  assert.equal(assessCampaignPreparation(tested, { ...observation, webPages: [page, { ...page, bookingFormReceived: false }] })
    .googleFormTestVerified, undefined);
  for (const override of [{ destinationComplete: false }, { provider: 'meta_ads' }, { paused: true }]) {
    assert.equal(assessCampaignPreparation({ ...tested, ...override }, observation).googleFormTestVerified, undefined);
  }
});
test('known dynamic Google pages remain separate from permission to send conversions for the whole campaign', () => {
  const dynamic = { ...campaign, status: 'ENABLED', destinationComplete: false, googleDynamicDestinations: 'observed' };
  const checked = assessCampaignPreparation(dynamic, readyEvidence);
  assert.equal(checked.title, 'Destinos de Google Ads');
  assert.match(checked.detail, /Google puede usar otras páginas/);
  assert.equal(checked.ready, false);
  assert.equal(checked.googleFormTestVerified, undefined);
  assert.match(assessCampaignPreparation({ ...dynamic, googleDynamicDestinations: 'no_clicks' }, readyEvidence).detail, /7 días/);
});
test('a verified Meta campaign can only authorize the events for its type of reception', () => {
  const account = { provider: 'meta_ads', account_id: '20', include_future: true, campaign_ids: [] };
  const base = { ...account, assigned: true, clinicId: 1, paused: false };
  const checks = [
    { campaign: { ...base, campaign_id: '31', destination: 'web' }, ready: true },
    { campaign: { ...base, campaign_id: '32', destination: 'native' }, ready: false },
    { campaign: { ...base, campaign_id: '33', destination: 'native', clinicId: 2 }, ready: true },
  ];
  const events = ['lead', 'schedule'];
  const destinations = [{ ...account, transport: 'meta_capi_broker', clinic_destinations: [
    { clinic_id: 1, dataset_id: '30', destination_revision: 'f'.repeat(64), events },
    { clinic_id: 2, dataset_id: '40', destination_revision: 'e'.repeat(64), events: ['lead'] },
  ] }];
  const plan = verifiedMeasurementPlan({ accounts: [account], checks, events, authorization: { destinations } });
  assert.deepEqual(plan.accounts, [{ ...account, include_future: false, campaign_ids: ['31'] }]);
  assert.deepEqual(plan.authorization.destinations[0].clinic_destinations, [
    { ...destinations[0].clinic_destinations[0], events: ['lead'] },
  ]);
});
test('complete reception still identifies the subset of campaigns that can send conversions', async () => {
  const f = fixture();
  const meta = { provider: 'meta_ads', account_id: '20' };
  const selection = { ...meta, include_future: true, campaign_ids: [] };
  const web = { ...campaign, ...meta, id: 'meta_ads:20:7' };
  const native = { ...web, id: 'meta_ads:20:8', campaign_id: '8', clinicId: 2, destination: 'native' };
  f.state.setting.preferences = { mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] } };
  f.state.setting.accounts = [selection];
  f.state.campaigns = [web, native];
  f.state.evidence = new Map([[web.id, readyEvidence], [native.id, readyEvidence]]);
  const authorization = { destinations: [{ ...meta, transport: 'meta_capi_broker', clinic_destinations: [
    { clinic_id: 1, dataset_id: '30', destination_revision: 'f'.repeat(64), events: ['lead'] },
  ] }] };
  const result = await f.read({ loadSignalReview: async () => ({ review: { enabled: true, ready: true }, authorization }) });
  assert.equal(result.receptionReady, true);
  assert.equal(result.partialReception, undefined);
  assert.deepEqual(result.partialSignalCoverage, {
    campaignRefs: [web.id], accounts: [meta], wouldRemoveActiveCampaigns: false,
  });
  assert.equal(result.configuration.accounts[0].include_future, true);
});
test('measurement checks selected campaigns when they run and keeps inactive ones in the saved selection', async () => {
  const f = fixture();
  const inactive = { ...campaign, id: 'google_ads:123:8', campaign_id: '8', paused: true, status: 'PAUSED' };
  f.state.setting.preferences = { mode: 'measurement', signals: { enabled: false, events: [] }, optimization: null };
  f.state.campaigns.push(inactive);
  const prepared = await f.read();
  assert.deepEqual(prepared.counts, { total: 1, assigned: 1, ready: 1, unassigned: 0, inactive: 1 });
  assert.equal(prepared.receptionReady, true);
  assert.equal(prepared.configuration.accounts[0].include_future, true);
  assert.equal(f.state.campaigns.length, 2);
  f.state.campaigns.push({ ...inactive, id: 'google_ads:123:9', campaign_id: '9' });
  const withOlderHistory = await f.read();
  assert.equal(withOlderHistory.counts.inactive, 2);
  assert.equal(withOlderHistory.revision, prepared.revision);

  inactive.paused = false; inactive.status = 'ENABLED';
  const resumed = await f.read();
  assert.notEqual(resumed.revision, prepared.revision);
  assert.equal(resumed.counts.total, 2);
  assert.equal(resumed.receptionReady, false);

  inactive.paused = true; inactive.status = 'PAUSED';
  f.state.campaigns = [inactive];
  const withoutActive = await f.read();
  assert.equal(withoutActive.counts.inactive, 1);
  assert.equal(withoutActive.counts.total, 0);
  assert.equal(withoutActive.receptionReady, false);
  f.state.setting.preferences.mode = 'optimize';
  assert.equal((await f.read()).counts.total, 1);
});
test('a mapped account is not itself confirmation of the campaign selection', async () => {
  const f = fixture(); f.state.setting = null;
  assert.equal((await f.read()).selectionConfirmed, false);
});
test('a changed runtime invalidates the review without exposing its tokens', async () => {
  const f = fixture(); const first = await f.read();
  f.state.clinicConfig = { assignment_scope: 'clinic', clinic_id: 1, hmac_key: 'private-key', config: { google_ads: { enabled: true } } };
  const second = await f.read();
  assert.notEqual(first.revision, second.revision); assert.equal(JSON.stringify(second).includes('private-key'), false);
});
test('a member installation changes the group review even when the visible reception summary is identical', async () => {
  const f = fixture();
  const options = { scope: { clinicIds: [1], groupId: 28 }, resolveMode: async () => null };
  const evidence = { ...readyEvidence, configurationScope: { scope_type: 'clinic', scope_id: 1 },
    installationRevision: [5, 'first-private-hash'] };
  f.state.evidence.set(campaign.id, evidence);
  const first = await f.read(options);
  f.state.evidence.set(campaign.id, { ...evidence, installationRevision: [5, 'next-private-hash'] });
  const next = await f.read(options);
  assert.deepEqual(next.campaigns, first.campaigns);
  assert.notEqual(next.revision, first.revision);
  assert.doesNotMatch(JSON.stringify(next), /private-hash/);
});

test('signal readiness participates in the review revision without publishing the private mandate', async () => {
  const f = fixture(); const transaction = { id: 'read-transaction' };
  const review = { enabled: true, ready: true, accounts: [{ provider: 'google_ads', account_id: '123', status: 'ready' }] };
  const options = { transaction, loadSignalReview: async input => {
    assert.equal(input.transaction, transaction); assert.equal(input.setting, f.state.setting);
    assert.deepEqual(input.scope.clinicIds, [1]);
    return { review, authorization: { grant_fingerprint: 'private-grant', destinations: [] } };
  } };
  const first = await f.read(options); assert.deepEqual(first.signals, review);
  assert.doesNotMatch(JSON.stringify(first), /private-grant|grant_fingerprint/);
  const firstRevision = first.revision;
  const changedGrant = await f.read({ ...options, loadSignalReview: async () => ({ review,
    authorization: { grant_fingerprint: 'changed-private-grant', destinations: [] } }) });
  assert.notEqual(changedGrant.revision, firstRevision);
  assert.doesNotMatch(JSON.stringify(changedGrant), /changed-private-grant/);
  review.ready = false; review.accounts[0].status = 'stale';
  assert.notEqual((await f.read(options)).revision, firstRevision);
  assert.equal(f.state.setting.activation, null);
});
