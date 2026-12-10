'use strict';

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const { settingScope, publicSettings } = require('./campaignWorkspaceSettings.service');
const { EVENTS, eventsForProvider } = require('./campaignWorkspacePreferences.service');
const { graphId, graphList, revision } = require('./campaignWorkspaceMetaDestination.service');
const { loadRecommendedMetaDataset, loadRecommendedMetaDestinations, withMetaDatasetChoices } = require('./campaignWorkspaceMetaDataset.service');
const capi = require('./campaignWorkspaceCapiPreparation.service');

const TTL_MS = 24 * 3600000;
const CHECK_LEASE_MS = 120000;
const ERRORS = ['workspace_meta_inventory_incomplete', 'workspace_meta_dataset_not_available', 'workspace_meta_check_timeout',
  'workspace_meta_permissions_required', 'workspace_meta_rate_limited', 'workspace_meta_unavailable'];
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const scopeKey = row => row.assignmentScope === 'group' ? `group:${row.grupoClinicaId}` : `clinic:${row.clinicaId}`;
const options = transaction => ({ transaction, ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) });
const sorted = rows => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

function checkInput(input, write = false) {
  const keys = write ? ['account_id', 'dataset_id', 'expected_version', 'automatic', 'clinic_id'] : ['account_id'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))
    || !graphId(input.account_id) || write && (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1
      || (Object.hasOwn(input, 'automatic') ? input.automatic !== true || Object.hasOwn(input, 'dataset_id') : !graphId(input.dataset_id))
      || Object.hasOwn(input, 'clinic_id') && (!Number.isSafeInteger(input.clinic_id) || input.clinic_id < 1 || input.automatic))) {
    fail('invalid_meta_signal_preparation', 400);
  }
  return input;
}

async function metaSignalPreparationContext({ models, scope, accountId, now = new Date(), transaction = null, signalEvents = null,
  catalogueOnly = false, adsReader, preparedBroker = null }) {
  // Fence the admitted account before acquiring workspace locks. Preparing it
  // from inside this transaction would open a second connection for the same rows.
  const brokerAuthority = preparedBroker
    ? await preparedBroker.reader.assert(preparedBroker.brokerContext, { transaction }) : null;
  const owner = settingScope(scope); const query = options(transaction);
  const ownerRow = await (scope.groupId ? models.GrupoClinica : models.Clinica).findByPk(owner.scope_id, query);
  if (!ownerRow) fail('scope_not_found', 404);
  const clinics = scope.groupId ? await models.Clinica.findAll({ where: { grupoClinicaId: scope.groupId }, ...query }) : [ownerRow];
  const clinicIds = clinics.map(row => Number(row.id_clinica)).sort((a, b) => a - b);
  if (JSON.stringify(clinicIds) !== JSON.stringify([...scope.clinicIds].sort((a, b) => a - b))) fail('workspace_scope_changed');
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: owner, ...query });
  if (setting?.accounts?.filter(row => row.provider === 'meta_ads' && row.account_id === accountId).length !== 1) fail('workspace_account_not_selected', 403);
  const signals = signalEvents ? { enabled: true, events: signalEvents } : setting.preferences?.signals;
  if (!signals?.enabled || !Array.isArray(signals.events) || !signals.events.length || signals.events.some(event => !EVENTS.includes(event))) {
    fail('workspace_signal_preferences_required');
  }
  const events = [...new Set(eventsForProvider(signals.events, 'meta_ads'))].sort();
  if (!events.length) fail('workspace_signal_preferences_required');
  const groups = [...new Set(clinics.map(row => Number(row.grupoClinicaId)).filter(Boolean))];
  const mappings = await models.ClinicMetaAsset.findAll({ where: { isActive: true, assetType: 'ad_account',
    metaAssetId: { [Op.in]: [accountId, `act_${accountId}`] },
    [Op.or]: [{ assignmentScope: 'clinic', clinicaId: { [Op.in]: clinicIds } },
      ...(groups.length ? [{ assignmentScope: 'group', grupoClinicaId: { [Op.in]: groups } }] : [])],
  }, attributes: ['id', 'metaConnectionId', 'metaAssetId', 'assignmentScope', 'clinicaId', 'grupoClinicaId'], ...query });
  const bindings = mappings.length && models.MetaMarketingBrokerBinding
    ? await models.MetaMarketingBrokerBinding.findAll({ where: { mapping_id: { [Op.in]: mappings.map(row => row.id) } },
      attributes: ['mapping_id', 'state'], ...query })
    : [];
  const connectionIds = [...new Set(mappings.map(row => Number(row.metaConnectionId)))];
  const identities = await Promise.all(connectionIds.map(id => models.MetaConnection.findByPk(id,
    { attributes: ['id', 'credentials_external', 'broker_app_id'], ...query })));
  const externalIds = new Set(identities.filter(row => row?.credentials_external || row?.broker_app_id).map(row => Number(row.id)));
  const brokerMappings = mappings.filter(row => externalIds.has(Number(row.metaConnectionId))
    || bindings.some(binding => Number(binding.mapping_id) === Number(row.id)));
  if (brokerMappings.length) {
    if (!catalogueOnly) fail('workspace_meta_capi_pending');
    const preferred = brokerMappings.filter(row => scopeKey(row) === `${owner.scope_type}:${owner.scope_id}`);
    const eligible = preferred.length ? preferred : brokerMappings;
    if (eligible.length !== 1) fail('workspace_meta_connection_ambiguous');
    const mappingId = Number(eligible[0].id);
    if (preparedBroker && preparedBroker.mappingId !== mappingId) fail('workspace_meta_check_conflict');
    const reader = preparedBroker?.reader || adsReader || require('./metaMarketingAdsReader.service').forModels(models);
    const brokerContext = preparedBroker?.brokerContext || await reader.prepare(mappingId);
    const authority = brokerAuthority || await reader.assert(brokerContext);
    if (authority.id !== accountId || !authority.clinicIds.length) fail('workspace_meta_permissions_required');
    if (authority.clinicIds.some(id => !clinicIds.includes(id))) fail('workspace_meta_pixel_group_required');
    const connectionId = Number(eligible[0].metaConnectionId);
    return { setting, accountId, connectionId, connection: { id: connectionId }, reader, brokerContext, mappingId,
      authorizedClinicIds: authority.clinicIds, catalogueOnly: true,
      grantFingerprint: revision([owner, mappingId, authority]),
      capiFingerprint: revision([authority, setting.preferences, setting.accounts]),
      fingerprint: revision([authority, setting.version]), events };
  }
  if (preparedBroker) fail('workspace_meta_check_conflict');
  const assignments = mappings.length ? await models.MetaConnectionAssignment.findAll({ where: { status: 'active',
    scopeKey: { [Op.in]: mappings.map(scopeKey) } }, ...query }) : [];
  const authorized = mappings.filter(row => assignments.some(assignment => assignment.scopeKey === scopeKey(row)
    && Number(assignment.metaConnectionId) === Number(row.metaConnectionId)
    && assignment.status === 'active' && assignment.connectedAt && Number.isFinite(+new Date(assignment.connectedAt))
    && +new Date(assignment.connectedAt) <= +now));
  const preferred = authorized.filter(row => scopeKey(row) === `${owner.scope_type}:${owner.scope_id}`);
  const eligible = preferred.length ? preferred : authorized;
  if (!eligible.length) fail('workspace_meta_permissions_required');
  if (new Set(eligible.map(row => Number(row.metaConnectionId))).size !== 1) fail('workspace_meta_connection_ambiguous');
  const connection = await models.MetaConnection.findByPk(eligible[0].metaConnectionId,
    { attributes: ['id', 'metaUserId', 'accessToken', 'expiresAt', 'credentials_external', 'broker_app_id'], ...query });
  if (connection?.credentials_external || connection?.broker_app_id) fail('workspace_meta_capi_pending');
  if (Number(connection?.id) !== Number(eligible[0].metaConnectionId) || !connection?.accessToken || !connection.metaUserId || connection.expiresAt && (!Number.isFinite(+new Date(connection.expiresAt))
    || +new Date(connection.expiresAt) <= +now)) fail('workspace_meta_permissions_required');
  const grants = assignments.filter(assignment => eligible.some(row => assignment.scopeKey === scopeKey(row)
    && Number(assignment.metaConnectionId) === Number(row.metaConnectionId)));
  const grantFingerprint = revision([owner, clinicIds,
    sorted(eligible.map(row => [row.id, scopeKey(row), row.metaConnectionId, row.metaAssetId])),
    sorted(grants.map(row => [row.id, row.scopeKey, row.metaConnectionId, row.status, row.connectedAt])),
    connection.id, connection.metaUserId]);
  const fingerprint = revision([grantFingerprint, setting.preferences,
    sorted(setting.accounts.map(row => ({ ...row, campaign_ids: [...row.campaign_ids].sort() })))]);
  return { setting, accountId, connection, connectionId: Number(connection.id), fingerprint, grantFingerprint, events };
}

function publicProof(context, now = new Date()) {
  const proof = context.setting.signal_preparation?.meta_ads?.[context.accountId];
  const base = { account_id: context.accountId, status: 'unchecked', dataset_id: null, dataset_name: null,
    checked_at: null, expires_at: null, events: context.events, state: null, error: null };
  if (!proof) return base;
  if (proof.schema_version !== 1 || proof.fingerprint !== context.fingerprint) return { ...base, status: 'stale' };
  if (proof.status === 'checking') return { ...base, status: validDate(proof.started_at) && +new Date(proof.started_at) <= +now
    && +new Date(proof.started_at) + CHECK_LEASE_MS > +now ? 'checking' : 'stale' };
  if (proof.status !== 'checked' || !validDate(proof.checked_at) || !validDate(proof.expires_at)
    || +new Date(proof.checked_at) > +now || +new Date(proof.expires_at) <= +now
    || +new Date(proof.expires_at) !== +new Date(proof.checked_at) + TTL_MS || !graphId(proof.dataset_id)
    || !['access_verified', 'failed'].includes(proof.state)
    || (proof.state === 'access_verified' ? proof.error !== null || typeof proof.dataset_name !== 'string' || proof.dataset_name.length > 255
      : !ERRORS.includes(proof.error))) return { ...base, status: 'stale' };
  return { ...base, status: 'checked', dataset_id: proof.dataset_id, dataset_name: proof.dataset_name,
    checked_at: proof.checked_at, expires_at: proof.expires_at, state: proof.state, error: proof.error };
}

function checkError(error) {
  const code = Number(error.response?.data?.error?.code);
  if (ERRORS.includes(error.code)) return error.code;
  if (['broker_cohort_disabled', 'meta_ads_sync_disabled', 'operation_denied', 'broker_configuration_invalid'].includes(error.code)) return 'workspace_meta_pixel_catalogue_pending';
  if (['workspace_meta_pixel_group_required', 'workspace_meta_connection_ambiguous', 'workspace_meta_capi_pending',
    'workspace_account_not_selected', 'workspace_scope_changed', 'scope_not_found', 'workspace_signal_preferences_required'].includes(error.code)) return error.code;
  if (error.code === 'scope_denied') return 'workspace_meta_pixel_catalogue_pending';
  if (['provider_unauthorized', 'asset_revoked', 'credential_revoked', 'meta_credential_renewal_required'].includes(error.code)) return 'workspace_meta_permissions_required';
  if (['broker_timeout', 'provider_timeout'].includes(error.code)) return 'workspace_meta_check_timeout';
  if (error.code === 'meta_broker_scope_changed') return 'workspace_meta_check_conflict';
  if (error.code === 'rate_limited') return 'workspace_meta_rate_limited';
  if (/^META_RATE_LIMIT/.test(error.code || '') || [4, 17, 613].includes(code) || error.response?.status === 429) return 'workspace_meta_rate_limited';
  if ([10, 190, 200].includes(code) || [401, 403].includes(error.response?.status)) return 'workspace_meta_permissions_required';
  return 'workspace_meta_unavailable';
}

async function listAccountDatasets(context, read = require('../lib/metaClient').metaGet) {
  const deadline = Date.now() + 40000;
  const boundedRead = (path, options) => {
    const remaining = deadline - Date.now();
    if (remaining < 1000) fail('workspace_meta_check_timeout');
    return read(path, { ...options, timeout: Math.min(8000, remaining), maxRetries: 0, sensitivePayload: true,
      source: 'campaign_workspace', operation: 'meta_signal_destination_check' });
  };
  const permissions = await graphList('me/permissions', 'permission,status', context.connection.accessToken, boundedRead, 3);
  if (!permissions.complete || !permissions.rows.some(row => row.permission === 'ads_management' && row.status === 'granted')
    || permissions.rows.some(row => row.permission === 'ads_management' && row.status !== 'granted')) fail('workspace_meta_permissions_required');
  const account = await boundedRead(`act_${context.accountId}`, { accessToken: context.connection.accessToken, params: { fields: 'id,account_id' } });
  if (account.data?.id !== `act_${context.accountId}` || account.data?.account_id !== context.accountId) fail('workspace_meta_permissions_required');
  const inventory = await graphList(`act_${context.accountId}/adspixels`, 'id,name', context.connection.accessToken, boundedRead, 5);
  if (!inventory.complete || inventory.rows.some(row => !graphId(row.id) || typeof row.name !== 'string' || row.name.length > 255)) fail('workspace_meta_inventory_incomplete');
  const unique = new Map();
  for (const row of inventory.rows) {
    if (unique.has(row.id) && unique.get(row.id).name !== row.name) fail('workspace_meta_inventory_incomplete');
    unique.set(row.id, { id: row.id, name: row.name });
  }
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function listBrokerDatasets(context, authorize, budgetMs = 40000) {
  const deadline = Date.now() + budgetMs;
  const datasets = new Map(), cursors = new Set();
  let pageToken = null;
  for (let page = 0; page < 5; page++) {
    await authorize();
    const timeoutMs = Math.min(30000, deadline - Date.now());
    if (timeoutMs < 1000) fail('workspace_meta_check_timeout');
    const result = await context.reader.read(context.brokerContext, 'pixels', { pageToken }, { timeoutMs });
    for (const row of result.results) {
      if (datasets.has(row.id)) fail('workspace_meta_inventory_incomplete');
      datasets.set(row.id, row);
    }
    if (result.nextPageToken === null) return [...datasets.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (cursors.has(result.nextPageToken)) fail('workspace_meta_inventory_incomplete');
    cursors.add(result.nextPageToken);
    pageToken = result.nextPageToken;
  }
  fail('workspace_meta_inventory_incomplete');
}

function catalogueClinics(targets, datasets) {
  const visible = new Set(datasets.map(row => row.id));
  return targets.map(({ clinicId, clinicName, datasetId, blockedReason, webPending }) => {
    const available = !blockedReason && !!datasetId && visible.has(datasetId);
    return { clinic_id: clinicId, ...(clinicName ? { clinic_name: clinicName } : {}),
      dataset_id: available ? datasetId : null,
      status: blockedReason || (available ? 'configured' : datasetId ? 'access_required' : 'pixel_required'),
      ...(webPending ? { web_pending: true } : {}) };
  });
}

function activeMetaDestinations(context) {
  return context.setting.activation?.signals?.authorization?.destinations?.find(row => row.provider === 'meta_ads'
    && row.account_id === context.accountId)?.clinic_destinations || [];
}

function selectionAvailable(context, target, proof) {
  return !target.blockedReason && (!target.datasetId || target.selectedDataset)
    && context.authorizedClinicIds.includes(target.clinicId)
    && !proof.targets.some(row => row.clinic_id === target.clinicId && row.verified)
    && !activeMetaDestinations(context).some(row => row.clinic_id === target.clinicId);
}

function assignedToAnotherClinic(context, proof, clinicId, datasetId) {
  return [...proof.targets, ...activeMetaDestinations(context)].some(row => row.clinic_id !== clinicId && row.dataset_id === datasetId);
}

async function selectBrokerDataset({ models, actorId, input, context, loadContext, loadTargets, permitted, capiEnabled, now }) {
  // An Ads catalogue entry is only a selection. The destination still needs
  // separate CAPI proof from the Owner for this specific clinic and dataset.
  let datasets;
  try { datasets = await listBrokerDatasets(context, permitted, 8000); }
  catch (error) {
    if (error.code === 'marketing_scope_forbidden') throw error;
    fail(checkError(error));
  }
  if (!datasets.some(row => row.id === input.dataset_id)) fail('workspace_meta_dataset_not_available');
  return models.sequelize.transaction({ isolationLevel: 'REPEATABLE READ' }, async transaction => {
    await permitted();
    const current = await loadContext(transaction, context);
    if (!capiEnabled() || current.fingerprint !== context.fingerprint) fail('workspace_meta_check_conflict');
    const setting = current.setting;
    if (Number(setting.version) !== input.expected_version) fail('workspace_version_conflict');
    const targets = await loadTargets(current, transaction);
    const record = capi.currentProof(current, targets, now());
    if (record?.status === 'checking') fail('workspace_meta_check_busy');
    const proof = capi.projection(record, targets, now());
    const target = targets.find(row => row.clinicId === input.clinic_id);
    if (!target || !selectionAvailable(current, target, proof)
      || assignedToAnotherClinic(current, proof, input.clinic_id, input.dataset_id)) {
      fail('workspace_meta_dataset_selection_unavailable');
    }
    if (target.datasetId === input.dataset_id) return Number(setting.version);
    const config = setting.signal_preparation;
    const choices = config?.meta_capi_choices?.[current.accountId];
    const clinics = choices?.grant_fingerprint === current.grantFingerprint ? choices.clinics : {};
    const version = Number(setting.version) + 1;
    await setting.update({ version, updated_by_user_id: actorId, signal_preparation: { ...config,
      meta_capi_choices: { ...config?.meta_capi_choices, [current.accountId]: {
        grant_fingerprint: current.grantFingerprint, clinics: { ...clinics, [input.clinic_id]: input.dataset_id },
      } },
    } }, { transaction });
    await models.CampaignWorkspaceEvent.create({ id: crypto.randomUUID(), setting_id: setting.id, version, actor_user_id: actorId,
      event_type: 'meta_capi_dataset_selected', created_at: now(), changes: { account_id: current.accountId,
        clinic_id: input.clinic_id, dataset_id: input.dataset_id, provider_mutation: false } }, { transaction });
    return version;
  });
}

async function loadMetaSignalPreparation({ models, scope, input, actorId, hasAccess, now = () => new Date(), read, adsReader,
  recommend = loadRecommendedMetaDataset, recommendDestinations = loadRecommendedMetaDestinations, capiEnabled = capi.enabled }) {
  const accountId = checkInput(input).account_id;
  const authorize = async () => {
    if (!hasAccess || !await hasAccess({ userId: actorId, clinicIds: scope.clinicIds, access: 'read' })) fail('marketing_scope_forbidden', 403);
  };
  const loadContext = () => metaSignalPreparationContext({ models, scope, accountId, now: now(), catalogueOnly: true, adsReader });
  await authorize();
  let context, current, datasets, targets, targetRevision, accountPixels;
  try {
    context = await loadContext();
    targets = context.catalogueOnly && capiEnabled() ? withMetaDatasetChoices(await recommendDestinations({ models, scope, accountId,
      connectionId: context.connectionId, setting: context.setting, now: now(), includeLabels: true }), context) : [];
    // The clinic's dedicated CAPI proof does not need the Ads catalogue grant.
    datasets = targets.length ? [] : context.catalogueOnly ? await listBrokerDatasets(context, authorize) : await listAccountDatasets(context, read);
    if (targets.length) {
      const observedAt = now();
      const access = capi.projection(capi.currentProof(context, targets, observedAt), targets, observedAt);
      if (access.targets.some(target => ['access_required', 'pixel_required'].includes(target.check_issue))) {
        targetRevision = revision(targets);
        try {
          accountPixels = await listBrokerDatasets(context, authorize, 8000);
        } catch (error) {
          if (!['workspace_meta_pixel_catalogue_pending', 'workspace_meta_permissions_required',
            'workspace_meta_rate_limited', 'workspace_meta_check_timeout', 'workspace_meta_inventory_incomplete',
            'workspace_meta_unavailable'].includes(checkError(error)) || error.code === 'marketing_scope_forbidden') throw error;
        }
      }
    }
    current = await loadContext();
  } catch (error) {
    if (error.code === 'marketing_scope_forbidden' || error.code?.startsWith('workspace_') || error.code === 'scope_not_found') throw error;
    fail(checkError(error));
  }
  await authorize();
  if (current.fingerprint !== context.fingerprint) fail('workspace_meta_check_conflict');
  let preparation = publicProof(current, now());
  if (preparation.state === 'access_verified' && !datasets.some(row => row.id === preparation.dataset_id)) preparation = { ...preparation, status: 'stale', state: null };
  const candidateInput = { models, scope, accountId, connectionId: current.connectionId, setting: current.setting, now: now() };
  const clinicPixels = context.catalogueOnly && !targets.length ? catalogueClinics(
    await recommendDestinations({ ...candidateInput, includeLabels: true }), datasets) : [];
  const suggested = !clinicPixels.length && datasets.length ? await recommend(candidateInput) : null;
  if (accountPixels) {
    const currentTargets = withMetaDatasetChoices(await recommendDestinations({ ...candidateInput, includeLabels: true }), current);
    if (!capiEnabled() || targetRevision !== revision(currentTargets)) fail('workspace_meta_check_conflict');
  }
  const observedAt = now();
  const capiAccess = targets.length ? capi.projection(capi.currentProof(current, targets, observedAt), targets, observedAt, current.events) : null;
  const selectableClinics = accountPixels?.length && capiAccess?.status === 'checked'
    ? targets.filter(row => selectionAvailable(current, row, capiAccess)
      && accountPixels.some(pixel => !assignedToAnotherClinic(current, capiAccess, row.clinicId, pixel.id))
      && capiAccess.targets.some(target => target.clinic_id === row.clinicId && ['pixel_required', 'access_required'].includes(target.check_issue)))
      .map(row => row.clinicId) : [];
  await authorize();
  return { success: true, configuration: publicSettings(current.setting, scope), preparation, datasets,
    ...(suggested && datasets.some(row => row.id === suggested) ? { recommended_dataset_id: suggested } : {}),
    ...(clinicPixels.length ? { clinic_pixels: clinicPixels } : {}),
    ...(capiAccess ? { capi_access: capiAccess } : {}),
    ...(accountPixels ? { account_pixels: accountPixels } : {}),
    ...(selectableClinics.length ? { selectable_clinic_ids: selectableClinics } : {}),
    ...(current.catalogueOnly ? { catalogue_only: true } : {}) };
}

async function saveProof({ models, context, scope, actorId, record, transaction, now, eventType, automatic }) {
  const setting = context.setting;
  const signal_preparation = { ...setting.signal_preparation, meta_ads: { ...setting.signal_preparation?.meta_ads,
    [context.accountId]: { ...record, schema_version: 1 } } };
  const version = Number(setting.version) + 1;
  await setting.update({ signal_preparation, version, updated_by_user_id: actorId }, { transaction });
  await models.CampaignWorkspaceEvent.create({ id: crypto.randomUUID(), setting_id: setting.id, version,
    actor_user_id: actorId, event_type: eventType, created_at: now(), changes: { account_id: context.accountId,
      dataset_id: record.dataset_id, state: record.state || 'checking', error: record.error || null, run_id: record.run_id,
      events: context.events, ...(automatic ? { automatic: true } : {}), provider_mutation: false } }, { transaction });
  return { success: true, configuration: publicSettings(setting, scope), preparation: publicProof(context, now()) };
}

async function checkMetaSignalPreparation({ models, scope, actorId, input, hasAccess, now = () => new Date(), read, adsReader,
  recommend = loadRecommendedMetaDataset, recommendDestinations = loadRecommendedMetaDestinations, capiEnabled = capi.enabled,
  capiBroker, background = false }) {
  checkInput(input, true);
  if (!Number.isSafeInteger(actorId) || actorId < 1) fail('unauthenticated', 401);
  const permitted = async () => {
    if (!hasAccess || !await hasAccess({ userId: actorId, clinicIds: scope.clinicIds, access: 'write' })) fail('marketing_scope_forbidden', 403);
  };
  const automatic = input.automatic === true;
  const selection = input.clinic_id !== undefined;
  if (selection && (background || !capiEnabled())) fail('workspace_meta_capi_pending');
  const recommendFor = (context, transaction) => recommend({ models, scope, accountId: input.account_id,
    connectionId: context.connectionId, setting: context.setting, now: now(), transaction });
  if (capiEnabled()) {
    const loadContext = (transaction, preparedBroker) => metaSignalPreparationContext({ models, scope, accountId: input.account_id,
      now: now(), catalogueOnly: true, adsReader, transaction, preparedBroker });
    await permitted();
    const context = await loadContext(null);
    if (context.catalogueOnly) {
      const loadTargets = async (current, transaction) => withMetaDatasetChoices(await recommendDestinations({ models, scope, accountId: current.accountId,
        connectionId: current.connectionId, setting: current.setting, now: now(), transaction, includeLabels: true }), current);
      const check = selection ? { account_id: input.account_id, automatic: true,
        expected_version: await selectBrokerDataset({ models, actorId, input, context, loadContext, loadTargets, permitted, capiEnabled, now }) } : input;
      const { context: result, proof, credentialRecheck } = await capi.checkBrokerPreparation({ models, scope, actorId, input: check, permitted,
        loadContext: transaction => loadContext(transaction, context),
        loadTargets,
        assureEnabled: capiEnabled, broker: capiBroker, now, background });
      return { success: true, configuration: publicSettings(result.setting, scope),
        preparation: publicProof(result, now()), catalogue_only: true, capi_access: proof,
        ...(credentialRecheck ? { credential_recheck_at: credentialRecheck } : {}) };
    }
  }
  if (background || selection) fail('workspace_meta_capi_pending');
  const runId = crypto.randomUUID();
  const started = await models.sequelize.transaction(async transaction => {
    await permitted();
    const context = await metaSignalPreparationContext({ models, scope, accountId: input.account_id, now: now(), transaction });
    if (Number(context.setting.version) !== input.expected_version) fail('workspace_version_conflict');
    const status = publicProof(context, now()).status;
    if (status === 'checking') fail('workspace_meta_check_busy');
    const datasetId = automatic && status !== 'checked' ? await recommendFor(context, transaction) : input.dataset_id;
    if (!graphId(datasetId)) fail('workspace_meta_automatic_destination_unavailable');
    await saveProof({ models, context, actorId, scope, transaction, now, automatic, eventType: 'meta_signal_check_started', record: {
      status: 'checking', fingerprint: context.fingerprint, run_id: runId, dataset_id: datasetId, started_at: now().toISOString() } });
    return { ...context, datasetId };
  });
  let dataset = null; let error = null;
  try {
    const datasets = await listAccountDatasets(started, read);
    dataset = datasets.find(row => row.id === started.datasetId);
    if (!dataset) fail('workspace_meta_dataset_not_available');
  } catch (failure) { error = checkError(failure); }
  return models.sequelize.transaction(async transaction => {
    await permitted();
    const context = await metaSignalPreparationContext({ models, scope, accountId: input.account_id, now: now(), transaction });
    const pending = context.setting.signal_preparation?.meta_ads?.[context.accountId];
    if (context.fingerprint !== started.fingerprint || pending?.run_id !== runId || pending?.status !== 'checking'
      || automatic && await recommendFor(context, transaction) !== started.datasetId) fail('workspace_meta_check_conflict');
    const checkedAt = now();
    return saveProof({ models, context, scope, actorId, transaction, now, automatic, eventType: 'meta_signal_check_completed', record: {
      status: 'checked', fingerprint: context.fingerprint, run_id: runId, dataset_id: started.datasetId,
      dataset_name: dataset?.name || null, state: error ? 'failed' : 'access_verified', error,
      checked_at: checkedAt.toISOString(), expires_at: new Date(+checkedAt + TTL_MS).toISOString() } });
  });
}

module.exports = { TTL_MS, CHECK_LEASE_MS, checkInput, metaSignalPreparationContext, publicProof,
  listAccountDatasets, loadMetaSignalPreparation, checkMetaSignalPreparation };
