'use strict';

const { googlePreparationContext, matchesPreparationFingerprint } = require('./campaignWorkspaceGooglePreparation.service');
const { metaSignalPreparationContext } = require('./campaignWorkspaceMetaSignalPreparation.service');
const { EVENTS, eventsForProvider } = require('./campaignWorkspacePreferences.service');
const { settingScope } = require('./campaignWorkspaceSettings.service');
const { loadRecommendedMetaDestinations, withMetaDatasetChoices } = require('./campaignWorkspaceMetaDataset.service');
const capi = require('./campaignWorkspaceCapiPreparation.service');
const { deliveryEnabled } = require('./metaWorkspaceCapiBroker.service');
const { workspaceSelectionActivationAvailable, workspaceSignalAvailable } = require('../lib/campaignWorkspaceRollout');
const { signalPolicyVersion } = require('./campaignWorkspaceSignalRevision.service');

const TTL_MS = 86400000;
const id = value => typeof value === 'string' && /^[0-9]{1,64}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const eventKey = value => String(value || '').replace(/[_\s-]/g, '').toLowerCase();
const positive = value => Number.isSafeInteger(value) && value > 0;
const uniqueEvents = events => Array.isArray(events) && events.length > 0 && events.length === new Set(events).size
  && events.every(event => EVENTS.includes(event));
const sameEvents = (a, b) => uniqueEvents(a) && uniqueEvents(b) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const fail = code => { throw Object.assign(new Error(code), { code }); };
const CAPI = 'meta_capi_broker';
const safeError = error => /^(workspace_(google|meta)_[a-z_]+|workspace_(scope_changed|account_not_selected|signal_preferences_required))$/.test(error?.code || '')
  ? error.code : 'workspace_signal_check_unavailable';

async function currentGrant({ models, scope, account, events, now, transaction, inspectMeta = false }) {
  const resolve = account.provider === 'google_ads' ? googlePreparationContext : metaSignalPreparationContext;
  if (!['google_ads', 'meta_ads'].includes(account.provider) || !id(account.account_id)) fail('workspace_signal_account_invalid');
  return resolve({ models, scope, accountId: account.account_id, signalEvents: events, now, transaction,
    ...(account.provider === 'meta_ads' ? { catalogueOnly: inspectMeta || deliveryEnabled() } : {}) });
}

function checkedProof(record, context, now) {
  const checkedAt = typeof record?.checked_at === 'string' ? Date.parse(record.checked_at) : NaN;
  const expiresAt = typeof record?.expires_at === 'string' ? Date.parse(record.expires_at) : NaN;
  return record?.schema_version === 1 && record.status === 'checked' && matchesPreparationFingerprint(record, context)
    && typeof record.run_id === 'string' && /^[a-f0-9-]{36}$/.test(record.run_id)
    && Number.isFinite(checkedAt) && checkedAt <= +now && expiresAt > +now && expiresAt - checkedAt === TTL_MS;
}

function preparedAccount(context, account, events, now) {
  const proof = context.setting.signal_preparation?.[account.provider]?.[account.account_id];
  const result = { provider: account.provider, account_id: account.account_id, ready: false, status: 'pending',
    checked_at: null, expires_at: null, error: null, events: events.map(event => ({ event, destination_id: null, destination_name: null, ready: false })) };
  if (!proof) return { review: result, destination: null };
  if (!checkedProof(proof, context, now)) {
    const checking = proof.status === 'checking' && matchesPreparationFingerprint(proof, context)
      && typeof proof.started_at === 'string' && +new Date(proof.started_at) <= +now && +new Date(proof.started_at) + 120000 > +now;
    return { review: { ...result, status: checking ? 'checking' : 'stale' }, destination: null };
  }
  result.checked_at = proof.checked_at; result.expires_at = proof.expires_at;
  if (account.provider === 'google_ads' && proof.existing_measurement) result.existing_measurement = proof.existing_measurement;
  const completeEvents = account.provider === 'meta_ads' || Array.isArray(proof.events)
    && sameEvents(proof.events.map(row => row?.event), events);
  result.events = result.events.map(row => {
    if (account.provider === 'meta_ads') return { ...row, destination_id: id(proof.dataset_id) ? proof.dataset_id : null,
      destination_name: typeof proof.dataset_name === 'string' ? proof.dataset_name.slice(0, 255) : null,
      ready: proof.state === 'access_verified' && proof.error === null && id(proof.dataset_id) };
    const record = completeEvents ? proof.events.find(item => item.event === row.event) : null;
    return { ...row, destination_id: id(record?.action_id) ? record.action_id : null,
      ready: !!record && record.state === 'verified' && record.error === null && id(record.action_id) && hash(record.action_fingerprint) };
  });
  result.ready = result.events.every(row => row.ready);
  result.status = result.ready ? 'ready' : 'failed';
  if (!result.ready) {
    const failedGoogleEvents = account.provider === 'google_ads' && completeEvents ? proof.events.filter(row => row.state !== 'verified') : [];
    if (failedGoogleEvents.some(row => row.error === 'workspace_google_catalogue_pending')) result.error = 'workspace_google_catalogue_pending';
    else if (failedGoogleEvents.some(row => row.state === 'review')) result.error = 'workspace_signal_preparation_required';
    else if (failedGoogleEvents.some(row => row.state === 'missing')) result.error = 'workspace_google_actions_missing';
    else if (failedGoogleEvents.some(row => row.error === 'workspace_google_delivery_permission_pending')) result.error = 'workspace_google_delivery_permission_pending';
    else if (failedGoogleEvents.some(row => row.error === 'workspace_google_transport_permission_pending')) result.error = 'workspace_google_transport_permission_pending';
    else result.error = 'workspace_signal_preparation_required';
  }
  return { review: result, destination: result.ready ? {
    provider: account.provider, account_id: account.account_id, grant_fingerprint: context.grantFingerprint,
    connection_id: Number(context.connection.id), login_customer_id: context.loginCustomerId || null,
    proof_run_id: proof.run_id, proof_checked_at: proof.checked_at,
    events: result.events.map(row => ({ event: row.event, destination_id: row.destination_id })),
  } : null };
}

function preparedCapiAccount(context, account, events, now, targets) {
  const { proof, destinations } = capi.deliveryProof(context, targets, events, now);
  const ready = destinations.length > 0;
  const access = capi.projection(proof, targets, now, events);
  const review = { provider: account.provider, account_id: account.account_id, ready,
    status: ready ? 'ready' : proof?.status === 'checking' ? 'checking' : 'pending',
    checked_at: proof?.checked_at || null,
    expires_at: proof?.checked_at ? new Date(Date.parse(proof.checked_at) + TTL_MS).toISOString() : null,
    error: ready ? null : 'workspace_meta_capi_pending',
    ...(access.retry_at ? { retry_at: access.retry_at } : {}),
    ...capiClinicReview(access),
    events: events.map(event => {
      const matching = destinations.filter(row => row.events.includes(event));
      const partialClinics = capi.capiEventOrigin(event) === 'web'
        ? matching.filter(row => row.web_campaign_ids).map(row => row.clinic_id) : [];
      return { event, destination_id: null, destination_name: null, ready: matching.length > 0,
        clinic_ids: matching.map(row => row.clinic_id), ...(partialClinics.length ? { partial_clinic_ids: partialClinics } : {}) };
    }) };
  return { review, destination: ready ? {
    provider: account.provider, account_id: account.account_id, grant_fingerprint: context.grantFingerprint,
    connection_id: Number(context.connection.id), login_customer_id: null,
    proof_run_id: proof.run_id, proof_checked_at: proof.checked_at,
    transport: CAPI, clinic_destinations: destinations,
  } : null };
}

function capiClinicReview(access) {
  if (!access.targets.length) return {};
  return { meta_clinics: access.targets.map(row => ({ clinic_id: row.clinic_id,
    state: row.blocked_reason || (row.delivery_setup_pending ? 'events_pending'
      : row.verified || row.previously_verified ? row.web_pending ? 'website_required' : 'pixel_verified'
        : row.setup_pending ? 'setup_pending' : row.check_issue || 'check_pending'),
  })) };
}

function capiInspectionReview(context, targets, now, events) {
  if (!targets.some(target => !target.blockedReason)) return {};
  const proof = capi.currentProof(context, targets, now);
  const access = capi.projection(proof, targets, now, events);
  const retryAt = access.targets.filter(row => row.retry_at).map(row => row.retry_at).sort()[0];
  return {
    meta_check_available: true,
    meta_check_pending: !proof || access.targets.some(row => row.check_issue === 'rate_limited'),
    ...capiClinicReview(access),
    ...(proof?.status === 'checking' ? { status: 'checking' } : {}),
    ...(retryAt ? { retry_at: retryAt } : {}),
  };
}

async function loadSignalAuthorizationReview({ models, scope, setting, now = new Date(), transaction = null,
  resolveGrant = currentGrant, loadMetaTargets = loadRecommendedMetaDestinations, capiInspectionEnabled = capi.enabled }) {
  const signals = setting?.preferences?.signals;
  if (!signals?.enabled) return { review: { enabled: false, ready: false, accounts: [] }, authorization: null };
  if (!uniqueEvents(signals.events) || !Array.isArray(setting.accounts) || !setting.accounts.length
    || new Set(setting.accounts.map(row => `${row.provider}:${row.account_id}`)).size !== setting.accounts.length) {
    return { review: { enabled: true, ready: false, accounts: [], error: 'workspace_signal_preferences_required' }, authorization: null };
  }
  const accounts = []; const destinations = [];
  const owner = settingScope(scope);
  const activationAvailable = workspaceSelectionActivationAvailable(owner, setting.accounts);
  for (const account of setting.accounts) {
    const events = eventsForProvider(signals.events, account.provider);
    if (!events.length) continue;
    if (activationAvailable && !workspaceSignalAvailable(owner, account.provider, account.account_id)) {
      const review = { provider: account.provider, account_id: account.account_id, ready: false, status: 'pending',
        checked_at: null, expires_at: null, error: 'workspace_signal_rollout_pending', events: [] };
      if (!transaction && account.provider === 'meta_ads' && capiInspectionEnabled()) {
        try {
          const context = await resolveGrant({ models, scope, account, events, now, transaction, inspectMeta: true });
          if (context.catalogueOnly && context.setting.id === setting.id && context.setting.version === setting.version) {
            const targets = withMetaDatasetChoices(await loadMetaTargets({ models, scope, setting, accountId: account.account_id,
              connectionId: context.connectionId, now, transaction, includeSources: true }), context);
            Object.assign(review, capiInspectionReview(context, targets, now, events));
          }
        } catch { /* The pixel detail keeps the actual connection error available. */ }
      }
      accounts.push(review);
      continue;
    }
    try {
      const context = await resolveGrant({ models, scope, account, events, now, transaction });
      // A review may span several accounts. Reject a configuration changed during the read.
      if (context.setting.id !== setting.id || context.setting.version !== setting.version) fail('workspace_scope_changed');
      const result = context.catalogueOnly
        ? preparedCapiAccount(context, account, events, now, setting.signal_preparation?.meta_capi?.[account.account_id]
          ? withMetaDatasetChoices(await loadMetaTargets({ models, scope, setting, accountId: account.account_id,
            connectionId: context.connectionId, now, transaction, includeSources: true }), context) : [])
        : preparedAccount(context, account, events, now);
      accounts.push(result.review); if (result.destination) destinations.push(result.destination);
    } catch (error) {
      accounts.push({ provider: account.provider, account_id: account.account_id, ready: false, status: 'failed',
        checked_at: null, expires_at: null, events: [], error: safeError(error) });
    }
  }
  const ready = accounts.length > 0 && accounts.every(row => row.ready);
  const readyAuthorization = destinations.length ? {
    schema_version: 1, clinic_ids: [...scope.clinicIds].sort((a, b) => a - b), destinations,
  } : null;
  return { review: { enabled: true, ready, accounts }, authorization: ready ? readyAuthorization : null, readyAuthorization };
}

function signalTarget(account, clinicId, eventName, events, campaignId) {
  if (account?.transport === CAPI) {
    if (account.provider !== 'meta_ads' || !Array.isArray(account.clinic_destinations)) return null;
    const matches = account.clinic_destinations.filter(row => row?.clinic_id === clinicId);
    const target = matches.length === 1 ? matches[0] : null;
    if (!id(target?.dataset_id) || !hash(target.destination_revision) || !uniqueEvents(target.events)
      || target.events.some(event => !events?.includes(event))) return null;
    const event = target.events.find(event => eventKey(event) === eventKey(eventName));
    if (!event) return null;
    const webCampaigns = target.web_campaign_ids;
    if (capi.capiEventOrigin(event) === 'web' && webCampaigns !== undefined
      && (!Array.isArray(webCampaigns) || !webCampaigns.every(id) || !webCampaigns.includes(campaignId))) return null;
    return { destinationId: target.dataset_id, capiRevision: target.destination_revision };
  }
  if (account?.transport !== undefined || !Array.isArray(account?.events)) return null;
  const event = account.events.find(row => eventKey(row?.event) === eventKey(eventName));
  return id(event?.destination_id) ? { destinationId: event.destination_id } : null;
}

async function verifySignalDestination({ models, setting, provider, accountId, clinicId, eventName, destinationId, campaignId,
  connectionId, loginCustomerId, now = new Date(), transaction = null, resolveGrant = currentGrant, includeGrant = false }) {
  if (!['google_ads', 'meta_ads'].includes(provider) || !id(accountId)) fail('workspace_signal_account_invalid');
  const authorization = setting.activation?.signals?.authorization;
  if (!authorization || authorization.schema_version !== 1 || !Array.isArray(authorization.clinic_ids)
    || !authorization.clinic_ids.length || authorization.clinic_ids.some(value => !positive(value))
    || new Set(authorization.clinic_ids).size !== authorization.clinic_ids.length
    || !positive(clinicId) || !authorization.clinic_ids.includes(clinicId)
    || !Array.isArray(authorization.destinations)) fail('workspace_signal_authorization_required');
  if (!uniqueEvents(setting.activation.signals.events)) fail('workspace_signal_authorization_invalid');
  const events = eventsForProvider(setting.activation.signals.events, provider);
  if (!events.length) fail('workspace_signal_authorization_invalid');
  const matches = authorization.destinations.filter(row => row?.provider === provider && row.account_id === accountId);
  const destination = matches.length === 1 ? matches[0] : null;
  if (!destination || !hash(destination.grant_fingerprint) || !positive(destination.connection_id)
    || destination.transport !== CAPI && (!Array.isArray(destination.events)
      || !sameEvents(destination.events.map(row => row?.event), events))) fail('workspace_signal_authorization_invalid');
  const selected = signalTarget(destination, clinicId, eventName, events, campaignId);
  const target = provider === 'google_ads'
    ? new RegExp(`^customers/${accountId}/conversionActions/([0-9]{1,64})$`).exec(destinationId || '')?.[1] : destinationId;
  if (!selected || target !== selected.destinationId) fail('workspace_signal_destination_not_authorized');
  const scope = { clinicIds: authorization.clinic_ids, groupId: setting.scope_type === 'group' ? setting.scope_id : null };
  const owner = settingScope(scope);
  if (owner.scope_type !== setting.scope_type || owner.scope_id !== setting.scope_id) fail('workspace_signal_authorization_invalid');
  const clinic = await models.Clinica.findByPk(clinicId, { attributes: ['id_clinica', 'estado_clinica', 'grupoClinicaId'], raw: true, transaction });
  if (Number(clinic?.id_clinica) !== clinicId || ![true, 1, '1'].includes(clinic.estado_clinica)
    || scope.groupId && Number(clinic.grupoClinicaId) !== scope.groupId) fail('workspace_signal_clinic_inactive');
  const current = await resolveGrant({ models, scope, account: { provider, account_id: accountId }, events, now, transaction });
  const policyVersion = signalPolicyVersion(setting);
  if (!policyVersion || current.setting.id !== setting.id || signalPolicyVersion(current.setting) !== policyVersion
    || current.grantFingerprint !== destination.grant_fingerprint || Number(current.connection.id) !== destination.connection_id
    || Boolean(current.catalogueOnly) !== Boolean(selected.capiRevision)
    || (current.loginCustomerId || null) !== (destination.login_customer_id || null)
    || connectionId !== undefined && (Number(connectionId) !== destination.connection_id
      || provider === 'google_ads' && (loginCustomerId || null) !== (destination.login_customer_id || null))) fail('workspace_signal_connection_changed');
  return { ...selected, connectionId: destination.connection_id, ...(includeGrant ? { grant: current } : {}) };
}

module.exports = { CAPI, currentGrant, checkedProof, preparedAccount, preparedCapiAccount,
  loadSignalAuthorizationReview, signalTarget, verifySignalDestination };
