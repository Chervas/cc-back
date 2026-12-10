'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkInput, TTL_MS, CHECK_LEASE_MS, loadMetaSignalPreparation, checkMetaSignalPreparation } = require('../../services/campaignWorkspaceMetaSignalPreparation.service');
const { createWorkspaceConfigurationHandlers } = require('../../controllers/campaignWorkspace.controller');
const { selectConfiguredDataset, selectConfiguredDestinations } = require('../../services/campaignWorkspaceMetaDataset.service');
const { createMetaWorkspaceCapiBroker } = require('../../services/metaWorkspaceCapiBroker.service');
const { projection } = require('../../services/campaignWorkspaceCapiPreparation.service');

function harness() {
  const scope = { clinicIds: [1], groupId: null };
  const state = { date: new Date('2026-09-10T20:00:00Z'), allowed: true, calls: [], audits: [],
    clinics: [{ id_clinica: 1, grupoClinicaId: 8 }],
    setting: { id: 'setting', version: 1, accounts: [{ provider: 'meta_ads', account_id: '20', campaign_ids: [], include_future: true }],
      preferences: { mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] } }, activation: null, signal_preparation: null },
    mappings: [{ id: 3, metaAssetId: 'act_20', assetType: 'ad_account', isActive: true, assignmentScope: 'clinic', clinicaId: 1, metaConnectionId: 4 }],
    assignments: [{ id: 5, status: 'active', scopeKey: 'clinic:1', metaConnectionId: 4, connectedAt: '2026-09-01T00:00:00Z' }],
    connection: { id: 4, metaUserId: 'private-principal', accessToken: 'private-token', expiresAt: '2026-10-01T00:00:00Z' },
    datasets: [{ id: '30', name: 'Destino de la cuenta' }], permissions: [{ permission: 'ads_management', status: 'granted' }],
  };
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  state.setting.update = async (values, options) => { assert.equal(options.transaction, transaction); Object.assign(state.setting, values); };
  const models = { sequelize: { transaction: async (options, fn) => {
    if (typeof options === 'function') fn = options;
    else assert.equal(options.isolationLevel, 'REPEATABLE READ');
    const { update, ...values } = state.setting; const before = structuredClone(values); const audits = state.audits.length;
    state.inTransaction = true;
    try { return await fn(transaction); } catch (error) { Object.assign(state.setting, before); state.audits.length = audits; throw error; }
    finally { state.inTransaction = false; }
  } },
  Clinica: { findByPk: async () => state.clinics[0], findAll: async () => state.clinics },
  GrupoClinica: { findByPk: async () => ({ id: 8 }) },
  CampaignWorkspaceSetting: { findOne: async () => state.setting },
  CampaignWorkspaceEvent: { create: async (row, options) => {
    assert.equal(options.transaction, transaction); if (state.auditFailure === row.event_type) throw new Error('audit_failed'); state.audits.push(row);
  } },
  ClinicMetaAsset: { findAll: async () => state.mappings.filter(row => row.isActive) },
  MetaConnectionAssignment: { findAll: async () => state.assignments.filter(row => row.status === 'active') },
  MetaConnection: { findByPk: async () => state.connection },
  };
  const read = async (path, options) => {
    state.calls.push(path);
    assert.equal(options.accessToken, state.connection.accessToken);
    assert.equal(options.maxRetries, 0); assert.ok(options.timeout <= 8000); assert.equal(options.sensitivePayload, true);
    if (state.onRead) { const result = await state.onRead(path, options); if (result) return result; }
    if (path === 'me/permissions') return { data: { data: state.permissions } };
    if (path === 'act_20') return { data: { id: 'act_20', account_id: '20' } };
    assert.equal(path, 'act_20/adspixels'); return { data: { data: state.datasets } };
  };
  const deps = { models, scope, actorId: 7, hasAccess: async () => state.allowed, now: () => state.date, read,
    recommend: async () => state.recommended || null, recommendDestinations: async () => [] };
  return { state, scope, models,
    run: (input = { account_id: '20', dataset_id: '30', expected_version: state.setting.version }, options = {}) =>
      checkMetaSignalPreparation({ ...deps, ...options, input }),
    load: (options = {}) => loadMetaSignalPreparation({ ...deps, ...options, input: { account_id: '20' } }),
  };
}

test('an enrolled account reads only its pixel catalogue through the broker, without granting CAPI or loading a token', async () => {
  const h = harness();
  h.models.MetaConnection.findByPk = async (id, options) => {
    assert.equal(id, 4);
    assert.ok(!options.attributes.includes('accessToken'));
    return { id, credentials_external: true, broker_app_id: '42' };
  };
  const context = {};
  const meta = { id: '20', clinicIds: [1], enrollmentId: 'approved-account' };
  const pages = [];
  const adsReader = {
    async prepare(mappingId) { assert.equal(mappingId, 3); return context; },
    async assert(value) { assert.equal(value, context); return meta; },
    async read(value, family, { pageToken }) {
      assert.equal(value, context); assert.equal(family, 'pixels'); pages.push(pageToken);
      return pageToken === null
        ? { results: [{ id: '31', name: 'Otro píxel ficticio' }], nextPageToken: 'next' }
        : { results: [{ id: '30', name: 'El píxel ficticio' }], nextPageToken: null };
    },
  };
  h.state.recommended = '30';
  const result = await h.load({ adsReader });
  assert.deepEqual(pages, [null, 'next']);
  assert.equal(result.catalogue_only, true);
  assert.equal(result.preparation.state, null);
  assert.equal(result.recommended_dataset_id, '30');
  assert.deepEqual(result.datasets.map(item => item.id), ['30', '31']);
  await assert.rejects(h.run(), { code: 'workspace_meta_capi_pending' });
  await assert.rejects(h.run({ account_id: '20', automatic: true, expected_version: 1 }), { code: 'workspace_meta_capi_pending' });
  assert.equal(h.state.setting.version, 1);
  assert.deepEqual(h.state.calls, []);
  assert.deepEqual(h.state.audits, []);

  await assert.rejects(h.load({ adsReader: { ...adsReader,
    read: async () => { throw Object.assign(new Error('private data'), { code: 'scope_denied' }); },
  } }), { code: 'workspace_meta_pixel_catalogue_pending' });
  meta.clinicIds = [1, 2];
  await assert.rejects(h.load({ adsReader }), { code: 'workspace_meta_pixel_group_required' });
  assert.deepEqual(pages, [null, 'next']);
});

test('the broker catalogue identifies each configured clinic pixel and hides IDs outside the account catalogue', async () => {
  const h = harness();
  h.scope.groupId = 8; h.scope.clinicIds = [1, 2, 3];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 }, { id_clinica: 3, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  const adsReader = { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1, 2, 3] }),
    read: async () => ({ results: [{ id: '30', name: 'Píxel existente' }], nextPageToken: null }) };
  const result = await h.load({ adsReader, capiEnabled: () => false, recommendDestinations: async options => {
    assert.equal(options.includeLabels, true);
    assert.equal(options.accountId, '20');
    return [{ clinicId: 1, clinicName: 'Clínica A', datasetId: '30' },
      { clinicId: 2, clinicName: 'Clínica B', datasetId: '31' }, { clinicId: 3, clinicName: 'Clínica C', datasetId: null }];
  } });
  assert.deepEqual(result.clinic_pixels, [
    { clinic_id: 1, clinic_name: 'Clínica A', dataset_id: '30', status: 'configured' },
    { clinic_id: 2, clinic_name: 'Clínica B', dataset_id: null, status: 'access_required' },
    { clinic_id: 3, clinic_name: 'Clínica C', dataset_id: null, status: 'pixel_required' },
  ]);
  assert.equal(result.capi_access, undefined);
  assert.equal(result.recommended_dataset_id, undefined);
  assert.equal(h.state.setting.version, 1);
  assert.deepEqual(h.state.audits, []);
});

test('a writable clinic can select an existing account pixel without granting consent or delivery', async () => {
  const h = harness();
  h.scope.groupId = 8; h.scope.clinicIds = [1, 2, 3];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 }, { id_clinica: 3, grupoClinicaId: 8 });
  h.state.connection = { id: 4, credentials_external: true, broker_app_id: '42' };
  const authority = { id: '20', clinicIds: [1, 2], enrollmentId: 'original-connection' };
  const checks = [];
  let canReadPixel = false;
  const options = { capiEnabled: () => true,
    recommendDestinations: async () => [{ clinicId: 1, datasetId: '30' }, { clinicId: 2, datasetId: null }, { clinicId: 3, datasetId: null }],
    adsReader: { prepare: async () => ({}), assert: async () => authority, read: async () => ({
      results: [{ id: '30', name: 'Sede A' }, { id: '31', name: 'Sede B' }], nextPageToken: null,
    }) },
    capiBroker: { check: async (_context, clinicId, datasetId) => {
      checks.push([clinicId, datasetId]);
      if (clinicId !== 1 && !(clinicId === 2 && datasetId === '31' && canReadPixel)) {
        throw Object.assign(Error(), { code: 'scope_denied' });
      }
      return { clinicId, datasetId, datasetReadVerified: true, deliveryVerified: false };
    } },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  const select = (clinic_id, dataset_id, expected_version = h.state.setting.version) =>
    h.run({ account_id: '20', clinic_id, dataset_id, expected_version }, options);
  await run();
  assert.deepEqual((await h.load(options)).selectable_clinic_ids, [2]);
  await assert.rejects(select(2, '999'), { code: 'workspace_meta_dataset_not_available' });
  await assert.rejects(select(2, '30'), { code: 'workspace_meta_dataset_selection_unavailable' });
  await assert.rejects(select(3, '31'), { code: 'workspace_meta_dataset_selection_unavailable' });
  await assert.rejects(select(2, '31', h.state.setting.version - 1), { code: 'workspace_version_conflict' });
  h.state.allowed = false;
  await assert.rejects(select(2, '31'), { code: 'marketing_scope_forbidden' });
  h.state.allowed = true;
  checks.length = 0;
  const selected = await select(2, '31');
  assert.deepEqual(selected.capi_access.targets[1], { clinic_id: 2, dataset_id: '31', verified: false, check_issue: 'access_required' });
  assert.ok(checks.some(([clinicId, datasetId]) => clinicId === 2 && datasetId === '31'));
  assert.equal(h.state.audits.filter(row => row.event_type === 'meta_capi_dataset_selected').length, 1);
  assert.equal(h.state.setting.activation, null);
  canReadPixel = true;
  assert.equal((await run()).capi_access.targets[1].verified, true);
  assert.deepEqual((await h.load(options)).selectable_clinic_ids, undefined);
  authority.enrollmentId = 'new-connection';
  assert.equal((await h.load(options)).capi_access.targets[1].dataset_id, null);
});

test('setup resumes when credential custody becomes available and does not retry revoked access', async () => {
  const h = harness();
  h.state.connection = { id: 4, credentials_external: true, broker_app_id: '42' };
  const supported = { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1] }) };
  let error = 'secret_unavailable';
  let checks = 0;
  const options = { adsReader: supported, capiEnabled: () => true,
    recommendDestinations: async () => [{ clinicId: 1, datasetId: '30' }],
    capiBroker: { check: async (_context, clinicId, datasetId) => {
      checks++;
      if (error) throw Object.assign(Error('Sensitive provider failure'), { code: error });
      return { clinicId, datasetId, datasetReadVerified: true, deliveryVerified: false };
    } } };
  const run = background => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version },
    { ...options, background });
  const result = await run(true);
  assert.equal(result.credential_recheck_at, '2026-09-10T22:00:00.000Z');
  assert.deepEqual(result.capi_access.targets[0], { clinic_id: 1, dataset_id: '30', verified: false,
    check_issue: 'check_unavailable', setup_pending: true });
  assert.equal((await run(true)).credential_recheck_at, result.credential_recheck_at);
  assert.equal(checks, 1);
  assert.equal((await run(false)).credential_recheck_at, undefined);
  assert.equal(checks, 2, 'The administrator can check immediately after adding the credential');
  h.state.date = new Date(result.credential_recheck_at);
  error = null;
  const recovered = await run(true);
  assert.equal(recovered.credential_recheck_at, undefined);
  assert.equal(recovered.capi_access.targets[0].verified, true);
  assert.equal(checks, 3);
  assert.equal(h.state.setting.activation, null);

  h.state.setting.signal_preparation = null;
  error = 'credential_revoked';
  assert.equal((await run(true)).credential_recheck_at, undefined);
  assert.equal((await run(true)).credential_recheck_at, undefined);
  assert.equal(checks, 4);
});

test('client input cannot supply events, permissions, alternate scopes or provider URLs', () => {
  for (const input of [null, [], {}, { account_id: 20 }, { account_id: 'act_20' }, { account_id: 'https://invalid' },
    { account_id: '20', dataset_id: '30', expected_version: 0 }, { account_id: '20', dataset_id: '30', expected_version: 1, events: ['purchase'] },
    { account_id: '20', dataset_id: '30', expected_version: 1, authorized: true },
    { account_id: '20', automatic: false, expected_version: 1 },
    { account_id: '20', automatic: true, dataset_id: '30', expected_version: 1 }]) assert.throws(() => checkInput(input, true));
  assert.throws(() => checkInput({ account_id: '20', dataset_id: '30' }));
});

test('a shared account checks the configured pixel separately for each clinic and leaves signal activation untouched', async () => {
  const h = harness();
  h.scope.groupId = 8;
  h.scope.clinicIds = [1, 2];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async (id, options) => {
    assert(!options.attributes.includes('accessToken'));
    return { id, credentials_external: true, broker_app_id: '42' };
  };
  const brokerContext = {};
  const sites = [{ clinicId: 1, datasetId: '30' }, { clinicId: 2, datasetId: '31' }];
  const checked = [];
  const catalogueReads = [];
  let catalogueError = null;
  let catalogueReadHook = () => {};
  let secondAvailable = false;
  const options = {
    capiEnabled: () => true,
    recommendDestinations: async () => sites,
    adsReader: {
      async prepare() { return brokerContext; },
      async assert(context) {
        assert.equal(context, brokerContext);
        return { id: '20', clinicIds: [1, 2] };
      },
      async read(context, family, payload, { timeoutMs }) {
        assert.equal(context, brokerContext);
        assert.equal(family, 'pixels');
        assert(timeoutMs > 0 && timeoutMs <= 8000);
        catalogueReads.push(payload.pageToken);
        if (catalogueError) throw Object.assign(Error('Sensitive provider response'), { code: catalogueError });
        catalogueReadHook();
        return { results: [{ id: '31', name: 'Píxel existente de la clínica' }], nextPageToken: null };
      },
    },
    capiBroker: {
      async check(context, clinicId, datasetId) {
        assert.equal(context, brokerContext);
        checked.push([clinicId, datasetId]);
        if (clinicId === 2 && !secondAvailable) throw Object.assign(Error('Fictitious missing CAPI grant'), { code: 'scope_denied' });
        return { clinicId, datasetId, datasetReadVerified: true, deliveryVerified: false };
      },
    },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  assert.equal((await h.load(options)).capi_access.status, 'unchecked');
  assert.deepEqual(catalogueReads, []);
  const pending = (await run()).capi_access;
  assert.deepEqual(pending.targets.map(row => row.verified), [true, false]);
  assert.equal(pending.targets[1].check_issue, 'access_required');
  assert(!JSON.stringify(pending).includes('Fictitious missing CAPI grant'));
  const partial = await h.load(options);
  assert.deepEqual(partial.capi_access, pending);
  assert.deepEqual(partial.datasets, []);
  assert.deepEqual(partial.account_pixels, [{ id: '31', name: 'Píxel existente de la clínica' }]);
  assert.deepEqual(catalogueReads, [null]);
  const checkedVersion = h.state.setting.version;
  catalogueError = 'scope_denied';
  const denied = await h.load(options);
  assert.deepEqual(denied.capi_access, pending);
  assert.equal(denied.account_pixels, undefined);
  assert.equal(h.state.setting.version, checkedVersion);
  catalogueError = null;
  catalogueReadHook = () => { sites[1] = { clinicId: 2, datasetId: '33' }; };
  await assert.rejects(h.load(options), { code: 'workspace_meta_check_conflict' });
  sites[1] = { clinicId: 2, datasetId: '31' };
  catalogueReadHook = () => {};
  secondAvailable = true;
  const result = await run();
  assert.equal(result.catalogue_only, true);
  assert.deepEqual(result.capi_access, { status: 'checked', targets: [
    { clinic_id: 1, dataset_id: '30', verified: true }, { clinic_id: 2, dataset_id: '31', verified: true },
  ] });
  assert.deepEqual(checked, [[1, '30'], [2, '31'], [2, '31']]);
  assert.equal(h.state.setting.activation, null);
  assert.equal(result.preparation.state, null);
  assert.deepEqual((await h.load(options)).capi_access, result.capi_access);
  assert.deepEqual(catalogueReads, [null, null, null]);
  assert.deepEqual((await run()).capi_access, result.capi_access);
  assert.equal(checked.length, 3);
  assert(!h.state.setting.signal_preparation.meta_ads);
  assert.deepEqual(h.state.audits.map(row => row.event_type), [
    'meta_capi_check_started', 'meta_capi_check_completed', 'meta_capi_check_started', 'meta_capi_check_completed',
  ]);

  sites[1] = { clinicId: 2, datasetId: '39' };
  assert.equal((await h.load(options)).capi_access.status, 'unchecked');
  assert.equal(checked.length, 3);
});

test('CRM CAPI check is signed for the account and only accepts a current read proof for the requested clinic and pixel', async () => {
  const context = {};
  const now = 1796000000000;
  const calls = [];
  let asserted = 0;
  let gate = true;
  const safe = { clinicId: 2, datasetId: '31', credentialVerified: true, datasetReadVerified: true,
    deliveryVerified: false, destinationRevision: '1'.repeat(64), verifiedAt: now };
  let data = safe;
  const client = createMetaWorkspaceCapiBroker({
    now: () => now, enabled: () => gate,
    scope: { async assertContext(current) {
      asserted++; assert.equal(current, context);
      return { kind: 'ad_account', clinicIds: [1, 2], tenantRef: 'clinic:1', assetRef: 'meta-ad_account:20', connectionRef: 'connection:meta-test' };
    } },
    reader: { async execute(command) { calls.push(command); return { requestId: command.requestId, data }; } },
  });
  assert.deepEqual(await client.check(context, 2, '31'), safe);
  assert.equal(asserted, 2);
  assert.deepEqual(calls[0].payload, { clinicId: 2, datasetId: '31' });
  assert.equal(calls[0].assetRef, 'meta-ad_account:20');
  assert.equal(calls[0].tenantRef, 'clinic:1');
  await assert.rejects(client.check(context, 3, '31'), { code: 'scope_denied' });
  assert.equal(calls.length, 1);
  for (const patch of [{ clinicId: 1 }, { datasetId: '30' }, { deliveryVerified: true }, { verifiedAt: now - 60001 }, { token: 'fictitious' },
    { eligibleEvents: ['Lead', 'Lead'], eligibleWebOrigins: ['https://clinic.example'] },
    { eligibleEvents: ['Purchase'], eligibleWebOrigins: [] },
    { eligibleEvents: ['Lead'], eligibleWebOrigins: ['https://clinic.example/private'] },
    { eligibleEvents: ['Lead'], eligibleWebOrigins: [] }]) {
    data = { ...safe, ...patch };
    await assert.rejects(client.check(context, 2, '31'), { code: 'broker_response_invalid' });
  }
  data = { ...safe, eligibleEvents: ['Lead'], eligibleWebOrigins: ['https://clinic.example'] };
  assert.deepEqual(await client.check(context, 2, '31'), data);
  const withEligibility = data;
  for (const credentialExpiresAt of [null, now + 60000]) {
    data = { ...withEligibility, credentialExpiresAt };
    assert.deepEqual(await client.check(context, 2, '31'), data);
  }
  for (const credentialExpiresAt of [now, now - 1, '1796001000000']) {
    data = { ...withEligibility, credentialExpiresAt };
    await assert.rejects(client.check(context, 2, '31'), { code: 'broker_response_invalid' });
  }
  data = withEligibility;
  assert.deepEqual(await client.check(context, 2, null), data);
  assert.deepEqual(calls.at(-1).payload, { clinicId: 2, datasetId: null });
  data = { ...data, datasetId: 'invalid' };
  await assert.rejects(client.check(context, 2, null), { code: 'broker_response_invalid' });
  gate = false;
  await assert.rejects(client.check(context, 2, '31'), { code: 'workspace_meta_capi_pending' });
});

test('pixel access reports only current conversions compatible with the clinic campaign sources', () => {
  const now = new Date('2026-09-10T20:00:00Z');
  const checked = { clinicId: 1, datasetId: '30', credentialVerified: true, datasetReadVerified: true, deliveryVerified: false,
    destinationRevision: '1'.repeat(64), eligibleEvents: ['Lead', 'Schedule'], eligibleWebOrigins: ['https://clinic.example'] };
  const target = { clinicId: 1, datasetId: '30', hasNative: true,
    webCampaigns: [{ id: '90', origins: ['https://clinic.example', 'https://other.example'] }] };
  const record = { status: 'checked', targets: [{ clinicId: 1, datasetId: '30', checked, checked_at: now.toISOString() }] };
  const view = (input = target, at = now) => projection(record, [input], at, ['lead', 'schedule']).targets[0];
  assert.deepEqual(view().eligible_events, ['schedule']);
  assert.deepEqual(view({ ...target, hasNative: false }).eligible_events, []);
  assert.equal(view({ ...target, hasNative: false }).delivery_setup_pending, undefined);
  assert.deepEqual(view({ ...target, webCampaigns: [{ id: '90', origins: ['https://clinic.example'] }] }).eligible_events, ['lead', 'schedule']);
  assert.equal(view(target, new Date(+now + TTL_MS)).eligible_events, undefined);
  checked.eligibleEvents = [];
  checked.eligibleWebOrigins = [];
  assert.deepEqual(view().eligible_events, []);
  assert.equal(view().delivery_setup_pending, true);
  assert.equal(view().verified, true);
});

test('a CAPI check stops being reusable when the credential expires and then checks Meta again', async () => {
  const h = harness();
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  const context = {};
  const expires = +h.state.date + 60000;
  let checks = 0;
  const options = { capiEnabled: () => true, recommendDestinations: async () => [{ clinicId: 1, datasetId: '30' }],
    adsReader: { prepare: async () => context, assert: async () => ({ id: '20', clinicIds: [1] }),
      read: async () => assert.fail('CAPI destination proof must not depend on the catalogue') },
    capiBroker: { async check(_, clinicId, datasetId) {
      checks++;
      return { clinicId, datasetId, credentialVerified: true, datasetReadVerified: true, deliveryVerified: false,
        destinationRevision: '1'.repeat(64), verifiedAt: +h.state.date, credentialExpiresAt: checks === 1 ? expires : expires + 60000 };
    } },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  assert.equal((await run()).capi_access.targets[0].verified, true);
  h.state.date = new Date(expires - 1);
  assert.equal((await run()).capi_access.targets[0].verified, true);
  assert.equal(checks, 1);
  h.state.date = new Date(expires);
  const [expired] = (await h.load(options)).capi_access.targets;
  assert.equal(expired.verified, false);
  assert.equal(expired.check_issue, 'check_unavailable');
  assert.equal(expired.setup_pending, true);
  assert.equal((await run()).capi_access.targets[0].verified, true);
  assert.equal(checks, 2);
});

test('a pending CAPI installation keeps reception and does not ask the clinic for Meta permissions', async () => {
  const h = harness();
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  let issue = 'operation_denied';
  const options = { capiEnabled: () => true, recommendDestinations: async () => [{ clinicId: 1, datasetId: '30' }],
    adsReader: { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1] }),
      read: async () => assert.fail('an internal installation does not need the Meta catalogue') },
    capiBroker: { async check() {
      if (issue) throw Object.assign(Error('Sensitive internal cause'), { code: issue });
      return { clinicId: 1, datasetId: '30', datasetReadVerified: true, deliveryVerified: false };
    } },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  for (const reason of ['operation_denied', 'secret_unavailable', 'credential_revoked', 'secret_version_changed']) {
    issue = reason;
    const result = await run();
    assert.deepEqual(result.capi_access.targets[0], {
      clinic_id: 1, dataset_id: '30', verified: false, check_issue: 'check_unavailable', setup_pending: true,
    });
    assert(!JSON.stringify(result).includes('Sensitive internal cause'));
    assert.deepEqual((await h.load(options)).capi_access, result.capi_access);
  }
  issue = null;
  assert.equal((await run()).capi_access.targets[0].verified, true);
});

test('background CAPI preparation revisits a pending permission after two hours and picks up approved access', async () => {
  const h = harness();
  const input = () => ({ account_id: '20', automatic: true, expected_version: h.state.setting.version });
  const options = { capiEnabled: () => true, recommendDestinations: async () => [{ clinicId: 1, datasetId: '30' }],
    adsReader: { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1] }) } };
  await assert.rejects(h.run(input(), { ...options, background: true }), { code: 'workspace_meta_capi_pending' });
  assert.deepEqual(h.state.calls, []);
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  let checks = 0;
  let authorized = false;
  options.capiBroker = { async check() {
    checks++;
    if (!authorized) throw Object.assign(Error('no access'), { code: 'scope_denied' });
    return { clinicId: 1, datasetId: '30', datasetReadVerified: true, deliveryVerified: false };
  } };
  const first = await h.run(input(), { ...options, background: true });
  assert.equal(first.capi_access.targets[0].check_issue, 'access_required');
  const retryAt = +h.state.date + 7200000;
  assert.equal(first.credential_recheck_at, new Date(retryAt).toISOString());
  // Persisted pending targets from before the change still use the original deadline.
  delete h.state.setting.signal_preparation.meta_capi['20'].targets[0].retry_at;
  h.state.date = new Date(retryAt - 1);
  assert.deepEqual(await h.run(input(), { ...options, background: true }), first);
  assert.equal(checks, 1);
  authorized = true;
  h.state.date = new Date(retryAt);
  const resumed = await h.run(input(), { ...options, background: true });
  assert.equal(resumed.capi_access.targets[0].verified, true);
  assert.equal(resumed.credential_recheck_at, undefined);
  assert.equal(checks, 2);
});

test('a verified pixel awaiting delivery is rechecked manually or when its scheduled retry is due', async () => {
  const h = harness();
  h.scope.groupId = 8;
  h.scope.clinicIds = [1, 2];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  const targets = [
    { clinicId: 1, datasetId: '30', hasNative: true, webCampaigns: [] },
    { clinicId: 2, datasetId: '31', hasNative: true, webCampaigns: [] },
  ];
  const calls = [];
  let firstDeliveryReady = false;
  const options = { capiEnabled: () => true, recommendDestinations: async () => targets,
    adsReader: { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1, 2] }) },
    capiBroker: { async check(_, clinicId, datasetId) {
      calls.push(clinicId);
      return { clinicId, datasetId, datasetReadVerified: true, credentialVerified: true, deliveryVerified: false,
        destinationRevision: '1'.repeat(64), eligibleEvents: clinicId === 2 || firstDeliveryReady ? ['Schedule'] : [], eligibleWebOrigins: [] };
    } },
  };
  const run = background => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version },
    { ...options, background });
  const initial = await run(true);
  assert.deepEqual(initial.capi_access.targets, [
    { clinic_id: 1, dataset_id: '30', verified: true, eligible_events: [], delivery_setup_pending: true },
    { clinic_id: 2, dataset_id: '31', verified: true, eligible_events: ['schedule'] },
  ]);
  assert.equal(initial.credential_recheck_at, '2026-09-10T22:00:00.000Z');
  h.state.date = new Date('2026-09-10T20:05:00Z');
  const manual = await run(false);
  assert.deepEqual(manual.capi_access, initial.capi_access);
  assert.deepEqual(calls, [1, 2, 1]);
  // Legacy proofs have a clinic-specific observation but no persisted retry time.
  delete h.state.setting.signal_preparation.meta_capi['20'].targets[0].retry_at;
  const version = h.state.setting.version;
  assert.equal((await run(true)).credential_recheck_at, '2026-09-10T22:05:00.000Z');
  assert.equal(h.state.setting.version, version);
  h.state.date = new Date('2026-09-10T22:05:00Z');
  firstDeliveryReady = true;
  const resumed = await run(true);
  assert.deepEqual(calls, [1, 2, 1, 1]);
  assert.deepEqual(resumed.capi_access.targets.map(row => row.eligible_events), [['schedule'], ['schedule']]);
  assert.equal(resumed.capi_access.targets[0].delivery_setup_pending, undefined);
  assert.equal(resumed.credential_recheck_at, undefined);
  assert.equal(h.state.setting.activation, null);
});

test('a CAPI cooldown keeps a verified clinic and skips repeated checks until the Owner deadline', async () => {
  const h = harness();
  h.scope.groupId = 8;
  h.scope.clinicIds = [1, 2, 3];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 }, { id_clinica: 3, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  const targets = [1, 2, 3].map(clinicId => ({ clinicId, datasetId: String(30 + clinicId) }));
  const checked = [];
  const delay = 5400000;
  const initialTime = +h.state.date;
  const resume = new Date(initialTime + delay).toISOString();
  const context = {};
  const options = { capiEnabled: () => true, recommendDestinations: async () => targets,
    adsReader: { prepare: async () => context, assert: async () => ({ id: '20', clinicIds: [1, 2, 3] }),
      read: async () => assert.fail('CAPI quota should not trigger a catalogue call') },
    capiBroker: createMetaWorkspaceCapiBroker({ enabled: () => true, now: () => +h.state.date,
      scope: { assertContext: async () => ({ kind: 'ad_account', clinicIds: [1, 2, 3], tenantRef: 'clinic:1',
        assetRef: 'meta-ad_account:20', connectionRef: 'connection:meta-test' }) },
      reader: { async execute(command) {
        const { clinicId, datasetId } = command.payload;
        checked.push(clinicId);
        if (clinicId === 2 && +h.state.date === initialTime) throw Object.assign(Error('Sensitive provider response'), { code: 'rate_limited', retryAfterMs: delay });
        return { requestId: command.requestId, data: { clinicId, datasetId, credentialVerified: true, datasetReadVerified: true,
          deliveryVerified: false, destinationRevision: '1'.repeat(64), verifiedAt: +h.state.date } };
      } },
    }),
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  const waiting = (await run()).capi_access;
  assert.deepEqual(checked, [1, 2]);
  assert.equal(waiting.retry_at, resume);
  assert.deepEqual(waiting.targets.map(row => [row.verified, row.check_issue, row.retry_at]), [
    [true, undefined, undefined], [false, 'rate_limited', resume], [false, 'rate_limited', resume],
  ]);
  assert(!JSON.stringify(waiting).includes('Sensitive provider response'));
  const version = h.state.setting.version;
  assert.deepEqual((await h.load(options)).capi_access, waiting);
  assert.deepEqual((await run()).capi_access, waiting);
  assert.deepEqual(checked, [1, 2]);
  assert.equal(h.state.setting.version, version);
  h.state.date = new Date(resume);
  assert.equal((await h.load(options)).capi_access.retry_at, undefined);
  h.state.allowed = false;
  await assert.rejects(run(), { code: 'marketing_scope_forbidden' });
  h.state.allowed = true;
  const complete = (await run()).capi_access;
  assert.deepEqual(checked, [1, 2, 2, 3]);
  assert(complete.targets.every(row => row.verified));
  assert.equal(complete.retry_at, undefined);
  assert.equal(h.state.setting.activation, null);
});

test('a resumed CAPI check reuses verified clinics after an interrupted final commit', async () => {
  const h = harness();
  h.scope.groupId = 8;
  h.scope.clinicIds = [1, 2];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async () => ({ id: 4, credentials_external: true, broker_app_id: '42' });
  const targets = [
    { clinicId: 1, datasetId: '30', clinicName: 'Centro A', sourceKey: 'original', hasNative: true, webCampaigns: [] },
    { clinicId: 2, datasetId: '31', clinicName: 'Centro B', hasNative: true, webCampaigns: [] },
  ];
  const calls = [];
  let inspect = false;
  const options = { capiEnabled: () => true, recommendDestinations: async () => targets,
    adsReader: { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1, 2] }),
      read: async () => assert.fail('an in-progress CAPI check should not open the Ads catalogue') },
    capiBroker: { async check(_, clinicId, datasetId) {
      calls.push(clinicId);
      if (clinicId === 2 && !inspect) throw Object.assign(Error('refresh pending'), { code: 'secret_unavailable' });
      if (clinicId === 2) {
        const { capi_access: access } = await h.load(options);
        assert.equal(access.status, 'checking');
        assert.equal(access.targets[0].verified, false);
        assert.equal(access.targets[0].previously_verified, true);
        assert.equal(access.targets[0].eligible_events, undefined);
        assert.equal(access.targets[1].verified, false);
        assert.equal(access.targets[1].check_issue, undefined);
        assert(!Object.hasOwn(access, 'previous'));
        const lease = h.state.setting.signal_preparation.meta_capi['20'];
        const changed = [{ ...targets[0], sourceKey: 'different' }, targets[1]];
        assert.equal(projection(lease, changed, h.state.date).targets[0].previously_verified, undefined);
      }
      return { clinicId, datasetId, datasetReadVerified: true, credentialVerified: true, deliveryVerified: false,
        destinationRevision: '1'.repeat(64), eligibleEvents: ['Schedule'], eligibleWebOrigins: [] };
    } },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version },
    { ...options, background: true });
  const initial = await run();
  assert.deepEqual(initial.capi_access.targets.map(row => row.verified), [true, false]);
  h.state.date = new Date(initial.credential_recheck_at);
  h.state.auditFailure = 'meta_capi_check_completed';
  inspect = true;
  await assert.rejects(run(), /audit_failed/);
  assert.deepEqual(calls, [1, 2, 2]);
  await assert.rejects(run(), { code: 'workspace_meta_check_busy' });

  h.state.date = new Date(+h.state.date + CHECK_LEASE_MS);
  h.state.auditFailure = undefined;
  const resumed = await run();
  assert.deepEqual(calls, [1, 2, 2, 2]);
  assert(resumed.capi_access.targets.every(row => row.verified));
  assert.equal(h.state.setting.signal_preparation.meta_capi['20'].previous, undefined);
  assert.equal(h.state.setting.activation, null);
});

test('an authorized existing pixel can be prepared without a configured ID or the Ads pixel catalogue', async () => {
  const h = harness();
  h.models.MetaConnection.findByPk = async id => ({ id, credentials_external: true, broker_app_id: '42' });
  const brokerContext = {};
  const targets = [{ clinicId: 1, datasetId: null, clinicName: 'Centro' }];
  const checks = [];
  let fenced = false;
  const findSetting = h.models.CampaignWorkspaceSetting.findOne;
  h.models.CampaignWorkspaceSetting.findOne = async options => {
    if (h.state.inTransaction) {
      assert.equal(fenced, true, 'the admitted account must be fenced before locking workspace settings');
      fenced = false;
    }
    return findSetting(options);
  };
  const options = {
    capiEnabled: () => true,
    recommendDestinations: async ({ includeLabels }) => { assert.equal(includeLabels, true); return targets; },
    adsReader: {
      prepare: async () => {
        assert.ok(!h.state.inTransaction, 'prepare must not open another transaction under workspace locks');
        return brokerContext;
      },
      assert: async (context, options) => {
        assert.equal(context, brokerContext);
        assert.equal(Boolean(options?.transaction), Boolean(h.state.inTransaction));
        if (options?.transaction) fenced = true;
        return { id: '20', clinicIds: [1] };
      },
      read: async () => assert.fail('CAPI destination proof must not depend on the catalogue'),
    },
    capiBroker: { check: async (context, clinicId, datasetId) => {
      assert.equal(context, brokerContext);
      checks.push([clinicId, datasetId]);
      return { clinicId, datasetId: datasetId || '30', datasetReadVerified: true, deliveryVerified: false };
    } },
  };
  const initial = await h.load(options);
  assert.deepEqual(initial.datasets, []);
  assert.deepEqual(initial.capi_access.targets, [{ clinic_id: 1, dataset_id: null, clinic_name: 'Centro', verified: false }]);
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  const result = await run();
  assert.deepEqual(result.capi_access.targets, [{ clinic_id: 1, dataset_id: '30', clinic_name: 'Centro', verified: true }]);
  assert.equal(result.preparation.state, null);
  assert.equal(h.state.setting.activation, null);
  assert.deepEqual((await h.load(options)).capi_access, result.capi_access);
  await run();
  assert.deepEqual(checks, [[1, null]]);
  targets[0].datasetId = '31';
  assert.equal((await h.load(options)).capi_access.status, 'unchecked');
  assert.equal((await run()).capi_access.targets[0].dataset_id, '31');
  assert.deepEqual(checks, [[1, null], [1, '31']]);
});

test('a pending website does not stop another clinic, and preparing it only checks the new source', async () => {
  const h = harness(); h.scope.groupId = 8; h.scope.clinicIds = [1, 2];
  h.state.clinics.push({ id_clinica: 2, grupoClinicaId: 8 });
  h.models.MetaConnection.findByPk = async id => ({ id, credentials_external: true, broker_app_id: '42' });
  const sites = [{ clinicId: 1, datasetId: '30', sourceKey: 'a'.repeat(64) },
    { clinicId: 2, datasetId: null, blockedReason: 'website_required', sourceKey: 'b'.repeat(64) }];
  const calls = [];
  const options = { capiEnabled: () => true, recommendDestinations: async () => sites,
    adsReader: { prepare: async () => ({}), assert: async () => ({ id: '20', clinicIds: [1, 2] }),
      read: async () => assert.fail('CAPI checks must not require the Ads catalogue') },
    capiBroker: { check: async (_context, clinicId, datasetId) => {
      calls.push(clinicId);
      return { clinicId, datasetId, datasetReadVerified: true, deliveryVerified: false };
    } },
  };
  const run = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version }, options);
  const result = await run();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(result.capi_access.targets, [{ clinic_id: 1, dataset_id: '30', verified: true },
    { clinic_id: 2, dataset_id: null, verified: false, blocked_reason: 'website_required' }]);
  assert.deepEqual((await run()).capi_access, result.capi_access);
  assert.deepEqual(calls, [1]);
  sites[1] = { clinicId: 2, datasetId: '31', sourceKey: 'c'.repeat(64) };
  assert.equal((await run()).capi_access.targets[1].verified, true);
  assert.deepEqual(calls, [1, 2]);
  sites[0].sourceKey = 'd'.repeat(64);
  assert.equal((await h.load(options)).capi_access.status, 'unchecked');
  assert.equal((await run()).capi_access.targets[0].verified, true);
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(h.state.setting.activation, null);
  assert.doesNotMatch(JSON.stringify(result), /sourceKey|[a-f0-9]{64}/);
});

test('only the separate sender executes a permitted conversion with a stable broker request identity', async () => {
  const { createMetaWorkspaceCapiBroker } = require('../../services/metaWorkspaceCapiBroker.service');
  const context = {};
  const commands = [];
  let gate = true;
  const client = createMetaWorkspaceCapiBroker({
    canDeliver: () => gate,
    scope: { async assertContext(current) {
      assert.equal(current, context);
      return { kind: 'ad_account', clinicIds: [1], tenantRef: 'clinic:1', assetRef: 'meta-ad_account:20', connectionRef: 'fixture' };
    } },
    reader: { execute() { assert.fail('CAPI must not use the reader identity'); } },
    sender: { async execute(command) {
      commands.push(command);
      return { requestId: command.requestId, data: { status: 'accepted', eventsReceived: 1, warningCount: 0 } };
    } },
  });
  const payload = { clinicId: 1, datasetId: '31', destinationRevision: '1'.repeat(64), event: {
    event_name: 'Schedule', event_id: 'a'.repeat(64), event_time: 1789074000, action_source: 'system_generated',
    user_data: { lead_id: '123' }, custom_data: { event_source: 'crm', lead_event_source: 'ClinicaClick' },
  } };
  assert.equal((await client.send(context, payload)).eventsReceived, 1);
  await client.send(context, structuredClone(payload));
  assert.equal(commands[0].requestId, commands[1].requestId);
  assert.equal(commands[0].operation, 'meta.marketing.capi.event.send.v1');
  await assert.rejects(client.send(context, { ...payload, clinicId: 2 }), { code: 'scope_denied' });
  gate = false;
  await assert.rejects(client.send(context, payload), { code: 'workspace_meta_capi_pending' });
  assert.equal(commands.length, 2);
});

test('automatic verification requires the installed dataset and checks the account before saving', async () => {
  const h = harness();
  const request = () => h.run({ account_id: '20', automatic: true, expected_version: h.state.setting.version });
  await assert.rejects(request(), { code: 'workspace_meta_automatic_destination_unavailable' });
  assert.deepEqual(h.state.calls, []);
  assert.deepEqual(h.state.audits, []);

  h.state.recommended = '99';
  assert.equal((await h.load()).recommended_dataset_id, undefined);
  assert.equal((await request()).preparation.error, 'workspace_meta_dataset_not_available');
  h.state.date = new Date(+h.state.date + TTL_MS);
  h.state.recommended = '30';
  assert.equal((await h.load()).recommended_dataset_id, '30');
  assert.equal((await request()).preparation.state, 'access_verified');
  assert.ok(h.state.audits.every(row => row.changes.automatic && row.changes.provider_mutation === false));
  assert.equal(h.state.setting.activation, null);
  await assert.rejects(request(), { code: 'workspace_meta_automatic_destination_unavailable' });
});

test('automatic results are rejected when the installed dataset changes during the read', async () => {
  const h = harness();
  h.state.recommended = '30';
  h.state.onRead = path => { if (path.endsWith('/adspixels')) h.state.recommended = '31'; };
  await assert.rejects(h.run({ account_id: '20', automatic: true, expected_version: 1 }), { code: 'workspace_meta_check_conflict' });
  assert.deepEqual(h.state.audits.map(row => row.event_type), ['meta_signal_check_started']);
  assert.equal((await h.load()).preparation.state, null);
});

test('recommendation needs a matching verified website for every selected web campaign', () => {
  const now = new Date('2026-09-10T20:00:00Z');
  const fixture = () => {
    const campaign = id => ({ provider: 'meta_ads', account_id: '20', campaign_id: String(30 + id), assigned: true,
      clinicId: id, urls: [`https://www.clinic-${id}.example/landing`], destinationCheckedAt: now, destinationComplete: true,
      paused: false, destination: 'web' });
    const inventory = { accounts: [{ provider: 'meta_ads', id: '20', sharedOutsideScope: false }], inventory: [],
      campaigns: [campaign(1), { ...campaign(2), destination: 'mixed' },
      { ...campaign(1), campaign_id: '33', destination: 'native', urls: [] }],
    selectedClinics: [{ id_clinica: 1, grupoClinicaId: 8, estado_clinica: true }, { id_clinica: 2, grupoClinicaId: 8, estado_clinica: 1 }] };
    const records = [1, 2].map(clinic_id => ({ assignment_scope: 'clinic', clinic_id, domains: [`clinic-${clinic_id}.example`],
      config: { meta_ads: { connection_id: 4, ad_account_id: 'act_20', pixel_id: '30' } } }));
    return { now, accountId: '20', connectionId: 4, inventory, records,
      setting: { accounts: [{ provider: 'meta_ads', account_id: '20', campaign_ids: [], include_future: true }] },
      assess: state => ({ ready: true, domains: (state.records.clinicRecord || state.records.groupRecord).domains }) };
  };
  assert.equal(selectConfiguredDataset(fixture()), '30');
  const shared = fixture();
  shared.records[1].config.meta_ads.pixel_id = '31';
  assert.deepEqual(selectConfiguredDestinations(shared), [{ clinicId: 1, datasetId: '30' }, { clinicId: 2, datasetId: '31' }]);
  assert.equal(selectConfiguredDataset(shared), null);
  const discovered = fixture();
  delete discovered.records[1].config.meta_ads.pixel_id;
  assert.deepEqual(selectConfiguredDestinations({ ...discovered, allowAutomatic: true }),
    [{ clinicId: 1, datasetId: '30' }, { clinicId: 2, datasetId: null }]);
  const webPending = fixture();
  webPending.inventory.campaigns[1].urls = ['https://unverified.example'];
  const capi = { ...webPending, allowAutomatic: true, allowNative: true, includeSources: true };
  assert.deepEqual(selectConfiguredDestinations(capi), [
    { clinicId: 1, datasetId: '30', webCampaigns: [{ id: '31', origins: ['https://www.clinic-1.example'] }], hasNative: true },
    { clinicId: 2, datasetId: '30', webCampaigns: [], hasNative: true, webPending: true },
  ]);
  const pendingCampaigns = [
    { ...capi.inventory.campaigns[0], campaign_id: '98', destinationCheckedAt: null },
    { ...capi.inventory.campaigns[0], campaign_id: '99', assigned: false, clinicId: null },
    { ...capi.inventory.campaigns[0], campaign_id: '100', destination: 'unknown' },
  ];
  capi.inventory.campaigns.unshift(...pendingCampaigns);
  assert.deepEqual(selectConfiguredDestinations(capi)[0], {
    clinicId: 1, datasetId: '30', webCampaigns: [{ id: '31', origins: ['https://www.clinic-1.example'] }], hasNative: true, webPending: true,
  });
  capi.inventory.campaigns.splice(0, pendingCampaigns.length);
  capi.inventory.campaigns[1].destination = 'web';
  assert.deepEqual(selectConfiguredDestinations(capi)[1], {
    clinicId: 2, datasetId: null, webCampaigns: [], hasNative: false, blockedReason: 'website_required',
  });
  capi.records[1].config.meta_ads.enabled = false;
  assert.equal(selectConfiguredDestinations(capi)[1].blockedReason, 'measurement_disabled');
  const nativeOnly = fixture();
  nativeOnly.inventory.campaigns = nativeOnly.inventory.campaigns.slice(2);
  const options = { ...nativeOnly, allowNative: true, includeSources: true };
  assert.deepEqual(selectConfiguredDestinations(options), [{ clinicId: 1, datasetId: '30', webCampaigns: [], hasNative: true }]);
  // A group fallback, or a pixel attached to a different account, never supplies a native clinic destination.
  Object.assign(nativeOnly.records[0], { assignment_scope: 'group', group_id: 8, clinic_id: null });
  assert.deepEqual(selectConfiguredDestinations(options), []);
  assert.deepEqual(selectConfiguredDestinations({ ...options, records: [], allowAutomatic: true }),
    [{ clinicId: 1, datasetId: null, webCampaigns: [], hasNative: true }]);
  Object.assign(nativeOnly.records[0], { assignment_scope: 'clinic', group_id: null, clinic_id: 1 });
  nativeOnly.records[0].config.meta_ads.ad_account_id = 'act_21';
  assert.deepEqual(selectConfiguredDestinations(options), []);
  for (const change of [
    f => { f.inventory.accounts[0].sharedOutsideScope = true; },
    f => { f.inventory.inventory.push({ provider: 'meta_ads', customer_id: 'act_20', campaign_id: '45', status: 'ACTIVE' }); },
    f => { f.inventory.campaigns[1].assigned = false; },
    f => { f.inventory.campaigns[1].destination = 'unknown'; },
    f => { f.inventory.campaigns[1].destinationComplete = false; },
    f => { f.inventory.campaigns[1].destinationCheckedAt = new Date(+now - TTL_MS); },
    f => { f.inventory.campaigns[1].urls = ['https://other.example/offer']; },
    f => { f.inventory.campaigns[1].urls = ['http://clinic-2.example/offer']; },
    f => { f.inventory.campaigns = f.inventory.campaigns.slice(2); },
    f => { f.records[1].config.meta_ads.pixel_id = '31'; },
    f => { f.records[1].config.meta_ads.ad_account_id = 'act_21'; },
    f => { f.records[1].config.meta_ads.connection_id = 5; },
    f => { f.records[1].config.meta_ads.enabled = false; },
    f => { Object.assign(f.records[1], { assignment_scope: 'group', group_id: 8, clinic_id: null }); },
    f => { f.inventory.selectedClinics[1].estado_clinica = false; },
    f => { f.assess = () => ({ ready: false, domains: [] }); },
    f => { f.setting.signal_preparation = { meta_ads: { '20': { dataset_id: '31' } } }; },
  ]) {
    const input = fixture(); change(input); assert.equal(selectConfiguredDataset(input), null, change.toString());
  }
  const paused = fixture();
  Object.assign(paused.inventory.campaigns[1], { paused: true, destination: 'unknown', assigned: false });
  assert.equal(selectConfiguredDataset(paused), '30');
  const excluded = fixture();
  Object.assign(excluded.setting.accounts[0], { include_future: false, campaign_ids: ['31'] });
  excluded.inventory.campaigns[1].destination = 'unknown';
  assert.equal(selectConfiguredDataset(excluded), '30');
});

test('native-independent destination check persists and reopens, without installing a web or authorizing events', async () => {
  const h = harness(); const initial = await h.load();
  assert.equal(initial.preparation.status, 'unchecked'); assert.equal(h.state.setting.version, 1);
  const result = await h.run(); assert.equal(result.configuration.version, 3);
  assert.equal(result.preparation.state, 'access_verified'); assert.equal(result.preparation.dataset_id, '30');
  assert.deepEqual(result.preparation.events, ['lead', 'schedule']);
  assert.deepEqual((await h.load()).preparation, result.preparation); assert.equal(h.state.setting.activation, null);
  assert.deepEqual([...new Set(h.state.calls)], ['me/permissions', 'act_20', 'act_20/adspixels']);
  assert.deepEqual(h.state.audits.map(row => row.event_type), ['meta_signal_check_started', 'meta_signal_check_completed']);
  assert.ok(h.state.audits.every(row => row.changes.provider_mutation === false));
  assert.doesNotMatch(JSON.stringify([result, h.state.audits]), /private-token|private-principal|fingerprint/);
});

test('an in-flight or interrupted recheck invalidates the old green proof', async () => {
  const h = harness(); await h.run(); let inspected = false;
  h.state.onRead = async path => {
    if (path !== 'act_20/adspixels' || inspected) return; inspected = true;
    const proof = (await h.load()).preparation;
    assert.equal(proof.status, 'checking'); assert.equal(proof.state, null);
    await assert.rejects(h.run(), /workspace_meta_check_busy/);
  };
  await h.run(); h.state.onRead = null;
  Object.assign(h.state.setting.signal_preparation.meta_ads['20'], { status: 'checking', started_at: h.state.date.toISOString() });
  h.state.date = new Date(+h.state.date + CHECK_LEASE_MS);
  assert.equal((await h.load()).preparation.status, 'stale'); assert.equal((await h.run()).preparation.state, 'access_verified');
});

test('failed rechecks replace previous proof and sanitize provider errors', async () => {
  for (const [failure, expected] of [[{ response: { status: 403 } }, 'workspace_meta_permissions_required'],
    [{ code: 'META_RATE_LIMIT_LOCAL' }, 'workspace_meta_rate_limited'], [{ response: { status: 429 } }, 'workspace_meta_rate_limited'],
    [{ response: { data: { error: { code: 190 } } } }, 'workspace_meta_permissions_required'], [{}, 'workspace_meta_unavailable']]) {
    const h = harness(); await h.run();
    h.state.onRead = () => { throw Object.assign(new Error('private-patient-token-payload'), failure); };
    const result = await h.run(); assert.equal(result.preparation.state, 'failed'); assert.equal(result.preparation.error, expected);
    assert.doesNotMatch(JSON.stringify(h.state.setting.signal_preparation), /private-patient-token-payload/);
    h.state.onRead = null; assert.equal((await h.load()).preparation.state, 'failed');
  }
});

test('only datasets returned by the selected account are accepted; disappearance never stays green', async () => {
  const h = harness(); await h.run(); h.state.datasets = [{ id: '31', name: 'Otro destino' }];
  assert.equal((await h.load()).preparation.status, 'stale');
  const result = await h.run(); assert.equal(result.preparation.error, 'workspace_meta_dataset_not_available');
  h.state.onRead = path => path === 'act_20' ? { data: { id: 'act_21', account_id: '21' } } : null;
  assert.equal((await h.run()).preparation.error, 'workspace_meta_permissions_required');
});

test('permissions and inventory must be complete, unambiguous and structurally valid', async () => {
  for (const permissions of [[], [{ permission: 'ads_read', status: 'granted' }], [{ permission: 'ads_management', status: 'declined' }],
    [{ permission: 'ads_management', status: 'granted' }, { permission: 'ads_management', status: 'declined' }]]) {
    const h = harness(); h.state.permissions = permissions;
    assert.equal((await h.run()).preparation.error, 'workspace_meta_permissions_required');
    assert.deepEqual(h.state.calls, ['me/permissions']);
  }
  for (const datasets of [[{ id: 30, name: 'Invalid' }], [{ id: '30', name: 'a'.repeat(256) }], [{ id: '30' }],
    [{ id: '30', name: 'a' }, { id: '30', name: 'b' }]]) {
    const h = harness(); h.state.datasets = datasets;
    assert.equal((await h.run()).preparation.error, 'workspace_meta_inventory_incomplete');
  }
});

test('pagination is bounded and never follows credential-bearing next URLs', async () => {
  const h = harness();
  h.state.onRead = (path, options) => path.endsWith('/adspixels') && !options.params.after
    ? { data: { data: [{ id: '31', name: 'Primero' }], paging: { next: 'https://untrusted.example/steal', cursors: { after: 'cursor-1' } } } } : null;
  assert.equal((await h.run()).preparation.state, 'access_verified'); assert.equal(h.state.calls.length, 4);
  h.state.onRead = path => path.endsWith('/adspixels')
    ? { data: { data: h.state.datasets, paging: { next: 'https://untrusted.example/steal', cursors: { after: 'repeated' } } } } : null;
  assert.equal((await h.run()).preparation.error, 'workspace_meta_inventory_incomplete');
  assert.ok(h.state.calls.every(path => !path.startsWith('http')));
  let cursor = 0; h.state.onRead = path => path.endsWith('/adspixels')
    ? { data: { data: h.state.datasets, paging: { next: 'next', cursors: { after: String(++cursor) } } } } : null;
  assert.equal((await h.run()).preparation.error, 'workspace_meta_inventory_incomplete'); assert.equal(cursor, 5);
});

test('expired, future, corrupt or configuration-mismatched checks are never presented as verified', async () => {
  for (const mutate of [h => { h.state.date = new Date(+h.state.date + TTL_MS); },
    h => { h.state.setting.preferences.signals.events = ['lead']; }, h => { h.state.setting.accounts[0].include_future = false; },
    h => { h.state.assignments[0].connectedAt = '2026-09-10T19:00:00Z'; },
    h => { h.state.setting.signal_preparation.meta_ads['20'].checked_at = '2026-09-11T00:00:00Z'; },
    h => { h.state.setting.signal_preparation.meta_ads['20'].state = 'success'; },
    h => { h.state.setting.signal_preparation.meta_ads['20'].expires_at = '2028-01-01T00:00:00Z'; }]) {
    const h = harness(); await h.run(); mutate(h); assert.equal((await h.load()).preparation.status, 'stale');
  }
  const h = harness(); await h.run(); h.state.connection.accessToken = 'rotated';
  assert.equal((await h.load()).preparation.status, 'checked');
});

test('selection, local grant and expiry errors fail before provider reads or audit writes', async () => {
  for (const mutate of [h => { h.state.setting.accounts = []; }, h => { h.state.assignments[0].status = 'revoked'; },
    h => { h.state.connection.expiresAt = h.state.date; }, h => { h.state.connection.expiresAt = 'invalid'; },
    h => { h.state.assignments[0].connectedAt = null; }, h => { h.state.connection.id = 9; },
    h => { h.state.setting.preferences.signals.events = ['purchase']; }, h => { h.state.allowed = false; }]) {
    const h = harness(); mutate(h); await assert.rejects(h.run());
    assert.equal(h.state.calls.length, 0); assert.equal(h.state.audits.length, 0);
  }
  const h = harness(); await assert.rejects(h.run({ account_id: '20', dataset_id: '30', expected_version: 9 }), /workspace_version_conflict/);
  h.state.mappings.push({ ...h.state.mappings[0], id: 7, metaConnectionId: 9 });
  h.state.assignments.push({ ...h.state.assignments[0], id: 8, metaConnectionId: 9 });
  await assert.rejects(h.run(), /workspace_meta_connection_ambiguous/); assert.equal(h.state.calls.length, 0);
});

test('late results are rejected after ACL, group membership, selection, grant or proof changes', async () => {
  for (const mutate of [s => { s.allowed = false; }, s => { s.clinics.push({ id_clinica: 2, grupoClinicaId: 8 }); },
    s => { s.setting.accounts[0].campaign_ids.push('44'); }, s => { s.assignments[0].status = 'revoked'; },
    s => { s.setting.signal_preparation = null; }]) {
    const h = harness(); h.scope.groupId = 8; h.state.onRead = path => { if (path.endsWith('/adspixels')) mutate(h.state); };
    await assert.rejects(h.run(), /marketing_scope_forbidden|workspace_scope_changed|workspace_meta_check_conflict|workspace_meta_permissions_required/);
    assert.equal(h.state.audits.length, 1);
  }
  const h = harness(); h.state.onRead = () => { h.state.allowed = false; };
  await assert.rejects(h.load(), /marketing_scope_forbidden/); assert.equal(h.state.audits.length, 0);
});

test('proof and audit writes share a transaction and preserve other provider preparations', async () => {
  const h = harness(); h.state.setting.signal_preparation = { google_ads: { 40: { existing: true } }, meta_ads: { 21: { existing: true } } };
  h.state.auditFailure = 'meta_signal_check_started'; await assert.rejects(h.run(), /audit_failed/);
  assert.equal(h.state.setting.version, 1); assert.equal(h.state.calls.length, 0);
  h.state.auditFailure = 'meta_signal_check_completed'; await assert.rejects(h.run(), /audit_failed/);
  assert.equal(h.state.setting.version, 2); assert.equal(h.state.setting.signal_preparation.meta_ads['20'].status, 'checking');
  assert.deepEqual(h.state.setting.signal_preparation.google_ads, { 40: { existing: true } });
  assert.deepEqual(h.state.setting.signal_preparation.meta_ads['21'], { existing: true });
});

test('read and check endpoints enforce distinct ACLs and never cache private configuration', async () => {
  for (const name of ['metaSignals', 'checkMetaSignals']) {
    const accesses = []; let called = false;
    const endpoint = async args => { called = true; assert.equal(typeof args.hasAccess, 'function'); return { success: true }; };
    const handlers = createWorkspaceConfigurationHandlers({ models: {}, resolveScope: async () => ({ isValid: true, clinicIds: [1] }),
      hasAccess: async args => { accesses.push(args.access); return true; }, metaSignals: endpoint, checkMetaSignals: endpoint });
    const res = { set: (key, value) => { assert.equal(key, 'Cache-Control'); assert.equal(value, 'private, no-store'); }, json: value => value };
    await handlers[name]({ userData: { userId: 7 }, query: { scope: '1', account_id: '20' }, body: {} }, res);
    assert.equal(called, true); assert.deepEqual(accesses, [name === 'metaSignals' ? 'read' : 'write']);
  }
});
