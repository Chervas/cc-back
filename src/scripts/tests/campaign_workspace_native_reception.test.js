'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nativeForms, loadNativeFormEvidence, loadNativePageStates, automaticPageTargets } = require('../../services/campaignWorkspaceNativeReception.service');
const { pageFingerprint } = require('../../services/campaignWorkspaceMetaPage.service');

const now = new Date('2026-09-10T15:00:00Z');
const receipt = (form = '50', patch = {}) => ({ lead_intake_id: Number(form), 'leadIntake.clinica_id': 1, received_at: '2026-09-10T12:00:00Z',
  identity: { version: 1, verified_by: 'meta_graph', provider: 'meta_ads', clinic_id: 1,
    account_id: '20', campaign_id: '30', ad_id: '10', page_id: '40', form_id: form }, ...patch });
function harness() {
  const campaign = { id: 'meta_ads:20:30', provider: 'meta_ads', account_id: '20', campaign_id: '30', clinicId: 1,
    assigned: true, destination: 'native', destinationComplete: true, destinationCheckedAt: '2026-09-10T14:00:00Z',
    status: 'ACTIVE', lastSeenAt: now.toISOString(),
    nativeForms: [{ id: '50', pageId: '40', name: 'Visit', metadataAccessible: true }, { id: '51', pageId: '40', name: 'Contact', metadataAccessible: true }] };
  const state = { campaign, queries: [], audits: [receipt(), receipt('51')],
    pages: [{ id: 8, metaAssetId: '40', metaAssetName: 'Page', assignmentScope: 'group', grupoClinicaId: 28, metaConnectionId: 7 }],
    accounts: [{ id: 11, metaAssetId: 'act_20', assignmentScope: 'group', grupoClinicaId: 28, metaConnectionId: 7 }],
    assignments: [{ scopeKey: 'group:28', metaConnectionId: 7 }], connections: [{ id: 7, expiresAt: '2099-01-01' }] };
  const models = { ClinicMetaAsset: { findAll: async ({ where }) => where.assetType === 'facebook_page' ? state.pages : state.accounts },
    MetaConnectionAssignment: { findAll: async () => state.assignments }, MetaConnection: { findAll: async () => state.connections },
    LeadAttributionAudit: { findAll: async query => { state.queries.push(query); return state.audits; } }, LeadIntake: {},
    JobRequest: { findOne: async ({ where }) => state.jobs.find(job =>
      Object.entries(where.payload).every(([key, value]) => job.payload[key] === value)) || null } };
  const fingerprint = pageFingerprint({ ...state.pages[0], bindingFingerprint: 'bound' });
  state.jobs = [{ id: 3, status: 'completed', payload: { asset_id: 8, account_asset_id: 11, fingerprint }, result_summary: { proof: {
    version: 2, app_id: '9', fingerprint,
    checked_at: '2026-09-10T14:59:00Z', state: 'verified', job_id: 3, page_asset_id: 8, account_asset_id: 11 } } }];
  const reader = { preparePair: async () => ({}), assertPair: async () => {
    if (!state.assignments.length || !state.connections[0]?.expiresAt || !Number.isFinite(+new Date(state.connections[0].expiresAt))
      || +new Date(state.connections[0].expiresAt) < Date.now()) throw Error('unavailable');
    return { page: { appId: '9', clinicIds: [1] }, account: { clinicIds: [1] },
      fingerprint: state.bindingFingerprint || 'bound', receptionFingerprint: state.receptionFingerprint };
  } };
  const options = { models, campaigns: [state.campaign], selectedClinics: [{ id_clinica: 1, grupoClinicaId: 28 }], now, reader };
  return { state, read: () => loadNativeFormEvidence(options),
    targets: async env => automaticPageTargets(campaign, (await loadNativePageStates(options)).get(campaign.id), now, env) };
}
test('only a versioned exhaustive detector supplies native form IDs; legacy single-form guesses are not proof', () => {
  assert.deepEqual(nativeForms({ kind: 'lead_form', instant_form: { id: '50' } }), []);
  assert.deepEqual(nativeForms({ version: 1, source: 'workspace_meta_graph', forms: [{ form_id: '../me' }] }), []);
});
test('all forms need a real receipt linked to the same clinic, account, campaign, page and form', async () => {
  const h = harness(); const result = (await h.read()).get(h.state.campaign.id);
  assert.equal(result.reception.ready, true); assert.ok(result.forms.every(form => form.state === 'receiving'));
  h.state.audits = [receipt()]; assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
  assert.equal(h.state.queries[0].include[0].required, true);
  assert.deepEqual(h.state.queries[0].include[0].attributes, ['clinica_id']);
  const columns = h.state.queries[0].attributes.map(value => typeof value === 'string' ? value : value[1]);
  assert.deepEqual(columns, ['lead_intake_id', 'identity', 'received_at', 'historical_recovery']);
});
test('a saved pixel check leaves the Page proof current while changing the destination of the Page invalidates it', async () => {
  const h = harness();
  const { state } = h;
  state.receptionFingerprint = 'page-binding';
  const ready = async () => (await h.read()).get(state.campaign.id).reception.ready;
  assert.equal(await ready(), true, 'unchanged legacy proof remains compatible');
  const [job] = state.jobs;
  const newFingerprint = pageFingerprint({ ...state.pages[0], bindingFingerprint: state.receptionFingerprint });
  state.jobs.push({ ...job, id: 4, payload: { ...job.payload, fingerprint: newFingerprint },
    result_summary: { proof: { ...job.result_summary.proof, fingerprint: newFingerprint, job_id: 4 } } });
  state.bindingFingerprint = 'pixel-check-updated-settings';
  assert.equal(await ready(), true);
  state.jobs.push({ ...job, id: 5, status: 'failed', payload: { ...job.payload,
    fingerprint: pageFingerprint({ ...state.pages[0], bindingFingerprint: state.bindingFingerprint }) } });
  assert.equal(await ready(), false, 'a newer check with the old fingerprint can still invalidate a ready result');
  state.jobs.pop();
  state.receptionFingerprint = 'different-recipient';
  assert.equal(await ready(), false);
});
test('historical recovery remains visible without proving automatic reception, even with a second audit of the same lead', async () => {
  const h = harness();
  h.state.audits = [receipt('50', { historical_recovery: { source: 'accepted_receipt' } }), receipt(), receipt('51')];
  const partial = (await h.read()).get(h.state.campaign.id);
  assert.equal(partial.reception.ready, false);
  assert.equal(partial.reception.configured, true);
  assert.match(partial.reception.detail, /Ya hay interesados recuperados/);
  assert.equal(partial.forms[0].state, 'prepared');
  assert.equal(partial.forms[0].receivedAt, null);
  assert.equal(partial.forms[0].recoveredAt, '2026-09-10T12:00:00.000Z');
  assert.equal(partial.forms[1].state, 'receiving');
  h.state.audits.push(receipt('50', { lead_intake_id: 80, received_at: '2026-09-10T12:30:00Z' }));
  assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, true);
});
test('a deferred page check reports its schedule alongside the last exact automatic receipt', async () => {
  const h = harness();
  const env = { META_MARKETING_LEADGEN_ENABLED: 'true', META_APP_ID: '9' };
  const [proof] = h.state.jobs;
  const resumeAt = '2026-09-10T15:40:00.000Z';
  h.state.jobs.unshift({ ...proof, id: 4, status: 'waiting', next_run_at: resumeAt, result_summary: null });
  h.state.audits = [receipt(), receipt('51', { received_at: '2026-09-10T14:00:00Z' }),
    receipt('50', { lead_intake_id: 99, received_at: '2026-09-10T14:30:00Z', historical_recovery: { source: 'accepted_receipt' } })];
  const result = (await h.read()).get(h.state.campaign.id);
  assert.deepEqual(result.metaFormReception, { lastReceivedAt: '2026-09-10T14:00:00.000Z', retryAt: resumeAt });
  assert.equal(result.nativePageCheckPending, false);
  assert.equal((await h.targets(env))[0].job.id, 4, 'the scheduler still owns the original job');
  assert.equal(result.reception.ready, false);
  assert.ok(result.forms.every(form => form.state === 'waiting' && form.pageCheckRetryAt === resumeAt));
  h.state.campaign.nativeForms[1].metadataAccessible = false;
  const withAccessIssue = (await h.read()).get(h.state.campaign.id);
  assert.equal(withAccessIssue.reception.state, 'action_required');
  assert.equal(withAccessIssue.metaFormReception.retryAt, null, 'the campaign surfaces permissions before the scheduled retry');
  assert.equal(withAccessIssue.forms[0].pageCheckRetryAt, resumeAt);
  h.state.jobs.shift();
  assert.equal((await h.read()).get(h.state.campaign.id).metaFormReception.retryAt, null);
});
test('expired, revoked, wrong-group or missing page/account authorization cannot appear ready', async () => {
  for (const mutate of [h => { h.state.assignments = []; }, h => { h.state.connections[0].expiresAt = '2020-01-01'; },
    h => { h.state.connections[0].expiresAt = null; }, h => { h.state.connections[0].expiresAt = 'invalid'; },
    h => { h.state.pages[0].grupoClinicaId = 99; }, h => { h.state.pages = []; }, h => { h.state.accounts = []; }]) {
    const h = harness(); mutate(h); assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
  }
});
test('stale and incomplete destination inventories remain pending even when one form is receiving', async () => {
  for (const patch of [{ destinationCheckedAt: '2026-09-01' }, { destinationCheckedAt: '2099-01-01' },
    { destinationCheckedAt: 'invalid' }, { destinationComplete: false }]) {
    const h = harness(); Object.assign(h.state.campaign, patch); assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
  }
});
test('known Meta forms can have their page checked without treating an incomplete campaign as ready', async () => {
  const h = harness();
  h.state.jobs = [];
  const env = { META_MARKETING_LEADGEN_ENABLED: 'true', META_APP_ID: '9' };
  const campaign = h.state.campaign;
  Object.assign(campaign, { destination: 'unknown', destinationComplete: false });
  assert.equal((await h.targets(env)).length, 1);
  const { reception } = (await h.read()).get(campaign.id);
  assert.equal(reception.ready, false);
  assert.equal(reception.configured, false);
  const checkedAt = campaign.destinationCheckedAt;
  for (const date of ['2099-01-01', '2026-09-01', 'invalid', null]) {
    campaign.destinationCheckedAt = date;
    assert.deepEqual(await h.targets(env), []);
  }
  campaign.destinationCheckedAt = checkedAt;
  campaign.destinationCheck = { status: 'checking' };
  assert.deepEqual(await h.targets(env), []);
  campaign.destinationCheck = { status: 'failed' };
  assert.deepEqual(await h.targets(env), []);
});
test('old, future, unverified or foreign-clinic evidence never promotes native reception', async () => {
  for (const patch of [{ received_at: '2026-09-01T12:00:00Z' }, { received_at: '2099-01-01' },
    { 'leadIntake.clinica_id': 999 }, { identity: { ...receipt().identity, verified_by: 'browser' } },
    { identity: { ...receipt().identity, account_id: '999' } }, { identity: { ...receipt().identity, campaign_id: '999' } }]) {
    const h = harness(); h.state.campaign.nativeForms = [h.state.campaign.nativeForms[0]];
    h.state.audits = [receipt('50', patch)]; assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
  }
});
test('one campaign receipt cannot satisfy a different campaign reusing the same form', async () => {
  const h = harness(); h.state.campaign.campaign_id = '31';
  assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
});
test('conflicting identities on one lead cannot prove reception of two forms', async () => {
  const h = harness(); h.state.audits = [receipt(), receipt('51', { lead_intake_id: 50 })];
  const result = (await h.read()).get(h.state.campaign.id);
  assert.equal(result.reception.ready, false); assert.ok(result.forms.every(form => !form.receivedAt));
});
test('an explicit form permission failure supersedes an older successful receipt', async () => {
  const h = harness(); h.state.campaign.nativeForms[0].metadataAccessible = false;
  const result = (await h.read()).get(h.state.campaign.id);
  assert.equal(result.reception.ready, false); assert.equal(result.forms[0].state, 'access_required');
});
test('a newer failed or unfinished destination check supersedes previous receipts and page proofs', async () => {
  for (const check of [{ status: 'failed', error: 'workspace_meta_permissions_required' }, { status: 'checking', error: null }]) {
    const h = harness(); h.state.campaign.destinationCheck = check;
    const result = (await h.read()).get(h.state.campaign.id);
    assert.equal(result.reception.ready, false); assert.equal(result.reception.configured, false);
    assert.ok(result.forms.every(form => form.receivedAt && form.state !== 'receiving' && !form.subscription && !form.canCheckPage));
    if (check.error) assert.ok(result.forms.every(form => form.state === 'access_required'));
  }
});
test('native checks never query form evidence for unassigned or non-native campaigns', async () => {
  const h = harness(); h.state.campaign.assigned = false;
  assert.equal((await h.read()).size, 0); assert.equal(h.state.queries.length, 0);
});
test('duplicate effective page connections are not resolved arbitrarily', async () => {
  const h = harness(); h.state.pages.push({ ...h.state.pages[0], id: 9 });
  assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, false);
});
test('only the current page and account proof can affect reception or defer an automatic check', async () => {
  const h = harness();
  const env = { META_MARKETING_LEADGEN_ENABLED: 'true', META_APP_ID: '9' };
  const [proof] = h.state.jobs;
  h.state.jobs.unshift(...Array.from({ length: 1100 }, (_, i) => ({ id: i + 4, status: 'failed',
    payload: { ...proof.payload, account_asset_id: 99 } })), { ...proof, id: 9999, status: 'failed',
    payload: { ...proof.payload, fingerprint: 'old-grant' } });
  assert.equal((await h.read()).get(h.state.campaign.id).reception.ready, true);
  assert.deepEqual(await h.targets(env), []);
  h.state.jobs.pop();
  const [target] = await h.targets(env);
  assert.equal(target.pageId, '40');
  assert.equal(target.job, null);
  assert.equal((await h.targets(env)).length, 1, 'two forms share one page status check');
  h.state.jobs.unshift({ ...proof, status: 'running' });
  assert.equal((await h.targets(env))[0].job.status, 'running');
  h.state.jobs[0].status = 'failed';
  h.state.jobs[0].error_message = 'workspace_meta_permissions_required';
  assert.equal((await h.read()).get(h.state.campaign.id).forms[0].state, 'access_required');
  assert.deepEqual(await h.targets(env), [], 'a recent terminal attempt does not rerun on page reload');
  h.state.jobs.shift();
  assert.deepEqual(await h.targets({ ...env, META_APP_ID: '7' }), []);
  assert.deepEqual(await h.targets({ ...env, META_MARKETING_LEADGEN_ENABLED: 'false' }), []);
  h.state.campaign.status = 'PAUSED';
  assert.deepEqual(await h.targets(env), []);
});
test('verified setup does not invent a received lead, and missing subscription overrides earlier receipts', async () => {
  const previous = process.env.META_APP_ID; process.env.META_APP_ID = '9';
  try {
    const h = harness(); h.state.audits = [];
    let result = (await h.read()).get(h.state.campaign.id);
    assert.equal(result.reception.ready, false); assert.ok(result.forms.every(form => form.state === 'prepared'));
    assert.ok(result.forms.every(form => form.receivedAt === null)); assert.ok(!JSON.stringify(result).includes('private'));
    h.state.audits = [receipt(), receipt('51')]; h.state.jobs[0].result_summary.proof.state = 'subscription_required';
    result = (await h.read()).get(h.state.campaign.id);
    assert.equal(result.reception.ready, false); assert.ok(result.forms.every(form => form.state === 'subscription_required'));
  } finally { if (previous === undefined) delete process.env.META_APP_ID; else process.env.META_APP_ID = previous; }
});
