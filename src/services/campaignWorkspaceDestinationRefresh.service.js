'use strict';

const { createHash } = require('node:crypto');
const { Op } = require('sequelize');
const { googleSelfServiceRefreshEnabled, scopedDestinationRefreshTargets, scopedDestinationRefreshAllowed } = require('../lib/campaignWorkspaceRollout');
const { reconcileAutomaticSharedAssignments, setupAssignmentCandidates, campaignKey } = require('./campaignWorkspaceSharedAccount.service');
const { campaignIncluded, settingScope } = require('./campaignWorkspaceSettings.service');
const { freshObservation } = require('./campaignWorkspaceReport.service');
const google = require('./campaignWorkspaceGoogleDestination.service');
const meta = require('./campaignWorkspaceMetaDestination.service');
const { CHECK_VERSION, loadLandingInstallations, pendingLandingChecks, refreshLandingChecks } = require('./campaignWorkspaceLandingChecks.service');
const { loadNativePageStates, automaticPageTargets } = require('./campaignWorkspaceNativeReception.service');
const { canAutomaticallyCheckPage, queueAutomaticPageReception } = require('./campaignWorkspaceMetaPage.service');
const { createBrokerCooldownWait } = require('../lib/metaLeadBrokerCooldown');
const { firstCheckRequest } = require('./campaignWorkspaceFirstCheck.service');
const { groupWebsiteRoutes, groupWebsiteParts } = require('./campaignWorkspaceGroupWeb.service');

const DISPATCH_TYPE = 'campaign_workspace_destinations_refresh';
const JOB_TYPE = 'campaign_workspace_destination_check';
const ORIGIN = 'campaign_workspace_destination_cache';
const SETUP_ORIGIN = 'campaign_workspace_reception_setup';
const PAGE_SIZE = 50;
const DAY_MS = 86400000;
const SETUP_COOLDOWN_MS = 15 * 60000;
const ACTIVE_STATUSES = ['pending', 'queued', 'running', 'waiting'];
const SETUP_DEDUPE_STATUSES = [...ACTIVE_STATUSES, 'completed', 'failed', 'cancelled'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const enabled = env => env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED === 'true';
const providerEnabled = (provider, env) => enabled(env) && (provider === 'google_ads'
  || provider === 'meta_ads' && env.CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED === 'true');
const googleRefresh = (provider, env) => provider === 'google_ads' && googleSelfServiceRefreshEnabled(env);
function scheduledProviderEnabled(owner, provider, accountId, env) {
  return providerEnabled(provider, env) || owner.preferences?.mode === 'measurement'
    && (googleRefresh(provider, env) || scopedDestinationRefreshAllowed(owner, provider, accountId, env));
}
function setupProviderEnabled(owner, provider, accountId, env = process.env) {
  return providerEnabled(provider, env) || (owner?.preferences?.mode === 'measurement' && googleRefresh(provider, env))
    || scopedDestinationRefreshAllowed(owner, provider, accountId, env);
}
function initialDiscoveryEnabled(provider, env) {
  return env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED !== 'false'
    && (provider === 'google_ads' || provider === 'meta_ads' && meta.initialAdsDiscoveryEnabled(env));
}
const fail = code => { throw Object.assign(new Error(code), { code }); };
const instant = deps => (deps.now || (() => new Date()))();
const modelsFor = deps => deps.models || require('../../models');
const enqueueFor = deps => deps.enqueue || require('./jobRequests.service').enqueueUniqueJobRequest;
const inventoryFor = deps => deps.loadInventory || require('./campaignWorkspace.service').loadWorkspaceInventory;
const query = transaction => ({ raw: true, transaction });
const signature = setting => JSON.stringify([setting.id, setting.scope_type, setting.scope_id,
  setting.updated_by_user_id, setting.version, setting.accounts]);
const selectionDigest = setting => createHash('sha256').update(JSON.stringify([
  setting.id, setting.scope_type, Number(setting.scope_id),
  (setting.accounts || []).map(account => [
    account.provider, account.account_id, account.include_future, [...(account.campaign_ids || [])].sort(),
  ]).sort(),
])).digest('hex');
const sameScope = (first, second) => first.groupId === (second.groupId || null)
  && JSON.stringify(first.clinicIds) === JSON.stringify([...second.clinicIds].sort((a, b) => a - b));
const scopeErrors = new Set(['marketing_scope_forbidden', 'workspace_account_not_selected', 'workspace_campaign_not_in_scope',
  'workspace_scope_changed', 'workspace_clinic_assignment_required', 'workspace_clinic_inactive', 'scope_not_found',
  'invalid_google_destination', 'invalid_meta_preparation']);
const safeError = error => scopeErrors.has(error?.code) || /^workspace_(meta|google|destination)_[a-z_]{1,70}$/.test(error?.code || '')
  ? error.code : 'workspace_destination_refresh_failed';
const runtimeKeys = ['__runtime_namespace', '__dedupe_scope'];

function cycleTime(value, now) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value
    || +new Date(value) > +now || +now - +new Date(value) >= DAY_MS) fail('workspace_destination_cycle_expired');
  return value;
}

// The cron only fans out IDs. Provider work belongs to the serialized integration lane.
async function enqueueDestinationRefreshes(payload = {}, deps = {}) {
  const env = deps.env || process.env;
  const globalRefresh = enabled(env) || googleSelfServiceRefreshEnabled(env);
  const scopedTargets = scopedDestinationRefreshTargets(env);
  if (!globalRefresh && !scopedTargets.length) return { status: 'completed', disabled: true, queued: 0 };
  try {
    if (!payload || Array.isArray(payload) || Object.keys(payload).some(key => ![...runtimeKeys, 'cycle_at', 'after_setting_id'].includes(key))
      || payload.after_setting_id != null && !uuid(payload.after_setting_id)) fail('workspace_destination_job_invalid');
    const models = modelsFor(deps); const enqueue = enqueueFor(deps);
    const now = instant(deps);
    // Root retries retain their original cycle, even after partially enqueuing the first page.
    const root = !payload.cycle_at && deps.jobRequestId
      ? await models.JobRequest.findByPk(deps.jobRequestId, { attributes: ['created_at'], raw: true }) : null;
    if (deps.jobRequestId && !payload.cycle_at && !root) fail('workspace_destination_job_invalid');
    const cycleAt = cycleTime(payload.cycle_at || new Date(root?.created_at || now).toISOString(), now);
    const settings = await models.CampaignWorkspaceSetting.findAll({ attributes: ['id', 'scope_type', 'scope_id', 'accounts', 'preferences'],
      where: { ...(payload.after_setting_id ? { id: { [Op.gt]: payload.after_setting_id } } : {}),
        ...(globalRefresh ? {} : { [Op.or]: scopedTargets.map(({ scope_type, scope_id }) => ({ scope_type, scope_id })) }) },
      order: [['id', 'ASC']], limit: PAGE_SIZE + 1, raw: true });
    let queued = 0; let duplicates = 0;
    for (const setting of settings.slice(0, PAGE_SIZE)) {
      if (!uuid(setting.id)) fail('workspace_destination_setting_invalid');
      const seen = new Set();
      for (const account of Array.isArray(setting.accounts) ? setting.accounts : []) {
        if (!id(account.account_id) || !scheduledProviderEnabled(setting, account.provider, account.account_id, env)) continue;
        const key = `${account.provider}:${account.account_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const result = await enqueue({ type: JOB_TYPE, origin: ORIGIN, priority: 'low', maxAttempts: 3,
          payload: { schema_version: 1, setting_id: setting.id, provider: account.provider, account_id: account.account_id, cycle_at: cycleAt },
          dedupeScope: `${JOB_TYPE}:${setting.id}:${key}:${cycleAt}:start` });
        if (result.created) queued++; else duplicates++;
      }
    }
    const more = settings.length > PAGE_SIZE;
    if (more) await enqueue({ type: DISPATCH_TYPE, origin: ORIGIN, priority: 'low', maxAttempts: 3,
      payload: { cycle_at: cycleAt, after_setting_id: settings[PAGE_SIZE - 1].id },
      dedupeScope: `${DISPATCH_TYPE}:${cycleAt}:${settings[PAGE_SIZE - 1].id}` });
    return { status: 'completed', queued, duplicates, settings: Math.min(settings.length, PAGE_SIZE), continued: more };
  } catch (error) {
    const code = safeError(error);
    return { status: 'failed', retryable: code === 'workspace_destination_refresh_failed', error_message: code };
  }
}

async function refreshScope({ models, setting, actorId = Number(setting?.updated_by_user_id), hasAccess, transaction = null }) {
  if (!setting || !['clinic', 'group'].includes(setting.scope_type) || !Number.isSafeInteger(Number(setting.scope_id))
    || Number(setting.scope_id) <= 0) fail('workspace_destination_setting_invalid');
  const user = Number.isSafeInteger(actorId) && actorId > 0
    ? await models.Usuario.findByPk(actorId, { attributes: ['id_usuario', 'estado_cuenta'], ...query(transaction) }) : null;
  if (user?.estado_cuenta !== 'activo') fail('marketing_scope_forbidden');
  const members = setting.scope_type === 'group'
    ? await models.Clinica.findAll({ where: { grupoClinicaId: setting.scope_id },
      attributes: ['id_clinica', 'estado_clinica'], ...query(transaction) })
    : [await models.Clinica.findByPk(setting.scope_id, { attributes: ['id_clinica', 'estado_clinica'], ...query(transaction) })].filter(Boolean);
  if (!members.length || members.some(row => ![true, 1, '1'].includes(row.estado_clinica))) fail('workspace_destination_scope_inactive');
  const clinicIds = [...new Set(members.map(row => Number(row.id_clinica)))].sort((a, b) => a - b);
  if (clinicIds.some(id => !Number.isSafeInteger(id) || id <= 0)) fail('workspace_destination_scope_inactive');
  if (!await hasAccess({ userId: actorId, clinicIds, access: 'write' })) fail('marketing_scope_forbidden');
  return { actorId, scope: { groupId: setting.scope_type === 'group' ? Number(setting.scope_id) : null, clinicIds } };
}

function needsAdsDestinationRead(campaign, env, owner) {
  return campaign.provider === 'meta_ads' && meta.adsDestinationReaderEnabled(env, owner, campaign.account_id)
    && campaign.destinationReadMethod !== 'ads';
}

function needsSetupCheck(campaign, now, env = process.env, owner = null, inspectUnassigned = false) {
  if ((!campaign.assigned && !inspectUnassigned) || !/^(ACTIVE|ENABLED)$/i.test(campaign.status || '') || campaign.destinationCheck?.status === 'checking') return false;
  if (!freshObservation(campaign.lastSeenAt, now)) return false;
  const retryAt = campaign.provider === 'meta_ads' ? Date.parse(campaign.destinationCheck?.retryAt) : NaN;
  if (Number.isFinite(retryAt)) return retryAt <= +now;
  if (needsAdsDestinationRead(campaign, env, owner)) return true;
  if (campaign.destinationCheck?.status) return false;
  const checkedAt = new Date(campaign.destinationCheckedAt || '').getTime();
  return !Number.isFinite(checkedAt) || checkedAt > +now || +now - checkedAt >= DAY_MS;
}

function needsInitialDiscovery(campaign, now, env, includeWaiting = false, inspectUnassigned = false) {
  if (!initialDiscoveryEnabled(campaign.provider, env) || (!campaign.assigned && !inspectUnassigned) || !/^(ACTIVE|ENABLED)$/i.test(campaign.status || '')
    || !freshObservation(campaign.lastSeenAt, now) || campaign.destinationCheck?.status === 'checking') return false;
  if (campaign.provider === 'meta_ads') {
    const retryAt = Date.parse(campaign.destinationCheck?.retryAt);
    if (Number.isFinite(retryAt)) return includeWaiting || retryAt <= +now;
    if (campaign.destinationReadMethod === 'lead_forms' && campaign.destinationComplete !== true) return true;
  }
  return !campaign.destinationCheckedAt && !campaign.destinationCheck?.status;
}

function googleCheckFailedInCycle(campaign, cycleAt, now) {
  const checkedAt = Date.parse(campaign.destinationCheckedAt);
  return campaign.provider === 'google_ads' && campaign.destinationCheck?.status === 'failed'
    && google.retryableDestinationErrors.has(campaign.destinationCheck.error) && /^(ACTIVE|ENABLED)$/i.test(campaign.status || '')
    && freshObservation(campaign.lastSeenAt, now) && checkedAt >= Date.parse(cycleAt) && checkedAt <= +now;
}

function automaticDestinationCheck(campaign, now, env, owner, measurementSelected) {
  return (measurementSelected && needsInitialDiscovery(campaign, now, env))
    || (setupProviderEnabled(owner, campaign.provider, campaign.account_id, env) && needsSetupCheck(campaign, now, env, owner));
}

function webCampaigns(campaigns, now) {
  return campaigns.filter(campaign => campaign.assigned && /^(ACTIVE|ENABLED)$/i.test(campaign.status || '')
    && campaign.urls?.length && freshObservation(campaign.lastSeenAt, now));
}

async function queueKnownMetaPages({ models, scope, actorId, inventory, campaigns, now, env, reader, enqueue, transaction }) {
  const nativeCampaigns = campaigns.filter(campaign => canAutomaticallyCheckPage(campaign, now, env));
  if (!nativeCampaigns.length) return [];
  // Read committed grants here. The Page worker reacquires them before I/O.
  const states = await loadNativePageStates({ models, scope, campaigns: nativeCampaigns,
    selectedClinics: inventory.selectedClinics || [], now, reader });
  const checkedPairs = new Set();
  const results = [];
  for (const campaign of nativeCampaigns) {
    for (const target of automaticPageTargets(campaign, states.get(campaign.id), now, env)) {
      if (checkedPairs.has(target.fingerprint)) continue;
      try {
        const result = target.job ? { job: target.job, created: false } : await queueAutomaticPageReception({
          models, scope, actorId, campaign, target, loadInventory: async () => inventory, enqueue, transaction, now, env, reader,
        });
        if (!result) continue;
        checkedPairs.add(target.fingerprint);
        results.push(result);
      } catch (error) {
        if (!(scopeErrors.has(error?.code) || /^workspace_meta_/.test(error?.code || ''))) throw error;
      }
    }
  }
  return results;
}

function loadWebInstallations({ models, inventory, campaigns, scope, now, transaction }) {
  const clinics = new Set(webCampaigns(campaigns, now).map(campaign => campaign.clinicId));
  if (scope.groupId && campaigns.some(campaign => campaign.destinationComplete && campaign.destination === 'web'
    && google.canInspectUnassignedGoogleCampaign({ scope, campaign, inventory }))) {
    scope.clinicIds.forEach(clinicId => clinics.add(clinicId));
  }
  return loadLandingInstallations({ models, selectedClinics: (inventory.selectedClinics || [])
    .filter(clinic => clinics.has(Number(clinic.id_clinica))), groups: inventory.groups || [], transaction });
}

function pendingSetupAssignments({ models, scope, inventory, setting, now, transaction }) {
  return setupAssignmentCandidates({ models, scope, campaigns: inventory.campaigns.filter(row => campaignIncluded(row, setting)),
    clinics: inventory.selectedClinics || [], accounts: inventory.accounts || [], now, transaction });
}

async function requestSetupChecks({ models, scope, actorId, input, hasAccess, loadInventory = inventoryFor({}),
  enqueue = enqueueFor({}), schedule = id => require('./jobScheduler.service').triggerImmediate(id),
  env = process.env, now = new Date(), metaReader }) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length) {
    throw Object.assign(new Error('workspace_reception_check_invalid'), { code: 'workspace_reception_check_invalid', status: 400 });
  }
  const where = settingScope(scope);
  const queue = await models.sequelize.transaction(async transaction => {
    const setting = await models.CampaignWorkspaceSetting.findOne({ where, raw: true, transaction, lock: transaction.LOCK.UPDATE });
    if (!setting?.accounts?.length || setting.preferences?.mode !== 'measurement') return [];
    const current = await refreshScope({ models, setting, actorId, hasAccess, transaction });
    if (!sameScope(current.scope, scope)) fail('workspace_scope_changed');
    const inventory = await loadInventory({ models, scope, transaction, includeReportInventory: !!scope.groupId });
    const assignments = await pendingSetupAssignments({ models, scope, inventory, setting, now, transaction });
    const inspectUnassigned = campaign => google.canInspectUnassignedGoogleCampaign({ scope, campaign, inventory });
    const selectedAccounts = new Set(setting.accounts.map(account => `${account.provider}:${account.account_id}`));
    const activeByAccount = new Map();
    for (const campaign of inventory.campaigns) {
      const key = `${campaign.provider}:${campaign.account_id}`;
      const selected = campaignIncluded(campaign, setting);
      if (!/^(ACTIVE|ENABLED)$/i.test(campaign.status || '') || !(selectedAccounts.has(key) && inspectUnassigned(campaign)
        || selected && (campaign.assigned || assignments.has(campaignKey(campaign))))) continue;
      if (!activeByAccount.has(key)) activeByAccount.set(key, []);
      activeByAccount.get(key).push(campaign);
    }
    const active = [...activeByAccount.values()].flat();
    const installations = await loadWebInstallations({ models, inventory, campaigns: active, scope, now, transaction });
    const shared = groupWebsiteRoutes({ scope, inventory, installations, settings: [setting], now, requireCurrent: true });
    const selection = selectionDigest(setting);
    const cycleAt = now.toISOString();
    const results = [];
    for (const account of setting.accounts) {
      const key = `${account.provider}:${account.account_id}`;
      const campaigns = activeByAccount.get(key);
      if (!campaigns?.length || !id(account.account_id)) continue;
      const conversionCheck = firstCheckRequest({ setting, provider: account.provider, accountId: account.account_id,
        campaigns, clinicIds: scope.clinicIds, actorId, now, env, origin: SETUP_ORIGIN,
        canInspectShared: row => campaignIncluded(row, setting) && inspectUnassigned(row) });
      if (conversionCheck) {
        const result = await enqueue(conversionCheck, { transaction, sequelizeInstance: models.sequelize,
          JobRequestModel: models.JobRequest, activeStatuses: SETUP_DEDUPE_STATUSES });
        results.push({ ...result, conversionCheck: true });
      }
      const assignmentCheck = campaigns.some(row => assignments.has(campaignKey(row)));
      const providerCheck = setupProviderEnabled(where, account.provider, account.account_id, env)
        && (assignmentCheck || campaigns.some(row => needsSetupCheck(row, now, env, where, inspectUnassigned(row))));
      const initialDiscovery = !providerCheck && campaigns.some(row => needsInitialDiscovery(
        row, now, env, false, assignments.has(campaignKey(row)) || inspectUnassigned(row)));
      const websiteParts = campaigns.flatMap(row => row.assigned ? [row] : groupWebsiteParts(row, shared.get(row.id)));
      const landingCheck = webCampaigns(websiteParts, now).some(row => pendingLandingChecks(row, installations.get(row.clinicId), now));
      if (!providerCheck && !initialDiscovery && !landingCheck && !assignmentCheck) continue;
      activeByAccount.delete(key);
      const initialFlag = account.provider === 'google_ads' ? 'initial_google' : 'initial_meta';
      const mode = providerCheck ? 'destinations' : initialDiscovery ? initialFlag.replace('_', '-') : `pages-v${CHECK_VERSION}`;
      const modePayload = initialDiscovery ? { [initialFlag]: true } : providerCheck ? {} : { landing_only: true };
      // Completed checks keep this key. A change in the active assignments can need new work within the cooldown.
      const activeRows = campaigns.map(row => {
        const clinic = assignments.get(campaignKey(row));
        const sharedRevisions = groupWebsiteParts(row, shared.get(row.id))
          .map(part => [part.clinicId, installations.get(part.clinicId)?.revision, part.urls]);
        const revision = [row.campaign_id, row.clinicId, installations.get(row.clinicId)?.revision, ...sharedRevisions];
        return clinic ? [...revision, clinic] : revision;
      });
      const activeRevision = createHash('sha256').update(JSON.stringify(activeRows.sort())).digest('hex');
      results.push(await enqueue({ type: JOB_TYPE, origin: SETUP_ORIGIN, requestedBy: actorId, priority: 'normal', maxAttempts: 2,
        payload: { schema_version: 1, setting_id: setting.id, provider: account.provider,
          account_id: account.account_id, cycle_at: cycleAt, selection_revision: selection,
          ...modePayload },
        dedupeScope: `${SETUP_ORIGIN}:${setting.id}:${key}:${selection}:${activeRevision}:${mode}:${Math.floor(+now / SETUP_COOLDOWN_MS)}` },
      { transaction, sequelizeInstance: models.sequelize, JobRequestModel: models.JobRequest,
        activeStatuses: SETUP_DEDUPE_STATUSES }));
    }
    results.push(...await queueKnownMetaPages({ models, scope, actorId, inventory, campaigns: active,
      now, env, reader: metaReader, enqueue, transaction }));
    return results;
  });
  for (const result of queue) {
    if (result.created) void Promise.resolve().then(() => schedule(result.job.id)).catch(() => { /* The regular worker can pick this up. */ });
  }
  return { success: true, pending: queue.filter(({ job, conversionCheck }) => !conversionCheck && ACTIVE_STATUSES.includes(job.status)).length };
}

function cacheOutcome(context, provider) {
  const detection = provider === 'google_ads' ? context.detection : context.cached?.destination_detection;
  return { detection, error: provider === 'google_ads' ? detection?.error : meta.destinationCheck(detection).error,
    status: provider === 'google_ads' ? detection?.status : meta.destinationCheck(detection).status || 'checked' };
}

// One campaign per durable task keeps a large account from monopolizing the provider lease.
async function runDestinationRefresh(payload, job, deps = {}) {
  const env = deps.env || process.env;
  const setup = job?.origin === SETUP_ORIGIN;
  const landingOnly = setup && payload?.landing_only === true;
  const initialGoogle = setup && payload?.provider === 'google_ads' && payload?.initial_google === true && !landingOnly;
  const initialMeta = setup && payload?.provider === 'meta_ads' && payload?.initial_meta === true && !landingOnly;
  const initialDiscovery = initialGoogle || initialMeta;
  const scopedRefresh = scopedDestinationRefreshTargets(env).some(target => target.provider === payload?.provider);
  const googleRefreshEnabled = googleRefresh(payload?.provider, env);
  if (!landingOnly && !initialDiscovery && !enabled(env) && !scopedRefresh && !googleRefreshEnabled) return { status: 'completed', disabled: true };
  const providerAllowed = owner => initialDiscovery
    ? initialDiscoveryEnabled(payload.provider, env) && owner.preferences?.mode === 'measurement'
    : scheduledProviderEnabled(owner, payload.provider, payload.account_id, env);
  try {
    if (job?.type !== JOB_TYPE || (!setup && job.origin !== ORIGIN)
      || (setup ? !Number.isSafeInteger(Number(job.requested_by)) || Number(job.requested_by) <= 0 : job.requested_by != null)
      || !payload || Array.isArray(payload) || payload.schema_version !== 1
      || Object.keys(payload).some(key => ![...runtimeKeys, 'schema_version', 'setting_id', 'provider', 'account_id', 'cycle_at', 'after_campaign_id',
        ...(setup ? ['selection_revision', 'landing_only', 'initial_google', 'initial_meta'] : [])].includes(key))
      || payload.landing_only !== undefined && !landingOnly
      || payload.initial_google !== undefined && !initialGoogle
      || payload.initial_meta !== undefined && !initialMeta
      || setup && (typeof payload.selection_revision !== 'string' || !/^[a-f0-9]{64}$/.test(payload.selection_revision))
      || !uuid(payload.setting_id) || !['google_ads', 'meta_ads'].includes(payload.provider)
      || !id(payload.account_id) || payload.after_campaign_id != null && !id(payload.after_campaign_id)) fail('workspace_destination_job_invalid');
    if (!landingOnly && !initialDiscovery && !providerEnabled(payload.provider, env) && !scopedRefresh && !googleRefreshEnabled) return { status: 'completed', disabled: true };
    cycleTime(payload.cycle_at, instant(deps));
    const models = modelsFor(deps); const loadInventory = inventoryFor(deps);
    const hasAccess = deps.hasAccess || require('../lib/marketingScopeAccess').hasMarketingClinicScopeAccess;
    const setting = await models.CampaignWorkspaceSetting.findByPk(payload.setting_id, { raw: true });
    if (!landingOnly && setting && !providerAllowed(setting)) return { status: 'completed', disabled: true };
    const { scope, actorId } = await refreshScope({ models, setting, ...(setup ? { actorId: Number(job.requested_by) } : {}), hasAccess });
    const settingsSignature = setup ? selectionDigest : signature;
    const initialSetting = settingsSignature(setting);
    if (setup && (initialSetting !== payload.selection_revision || setting.preferences?.mode !== 'measurement')) fail('workspace_destination_scope_changed');
    const selected = setting.accounts?.filter(row => row.provider === payload.provider && row.account_id === payload.account_id);
    if (selected?.length !== 1) fail('workspace_destination_account_not_selected');
    const accountReference = { provider: payload.provider, account_id: payload.account_id };
    let inventory = await loadInventory({ models, scope, accountReference });
    let assigned = 0;
    if ((setup || !scopedRefresh) && scope.groupId && inventory.campaigns.some(row => !row.assigned && campaignIncluded(row, setting))) {
      const automatic = setup ? !payload.after_campaign_id
        && (await pendingSetupAssignments({ models, scope, inventory, setting, now: instant(deps) })).size > 0
        : (await models.GrupoClinica.findByPk(scope.groupId, { attributes: ['ads_assignment_mode'], raw: true }))?.ads_assignment_mode === 'automatic';
      if (automatic) {
        try {
          const reconcile = deps.reconcileAssignments || reconcileAutomaticSharedAssignments;
          assigned = await reconcile({ models, scope, reference: accountReference, actorId, hasAccess,
            loadInventory, now: () => instant(deps), ...(setup ? { matchesSelection: current => current.preferences?.mode === 'measurement'
              && selectionDigest(current) === initialSetting } : {}) });
          if (assigned) inventory = await loadInventory({ models, scope, accountReference });
        } catch (error) {
          // No authority to assign across owners. Keep checking the campaigns already attributed to this scope.
          if (!['workspace_shared_account_access_required', 'workspace_assignment_account_forbidden',
            'workspace_account_not_mapped', 'workspace_assignment_already_reviewed'].includes(error?.code)) throw error;
        }
      }
    }
    const assignmentResult = assigned ? { automatically_assigned: assigned } : {};
    const queueConversionCheck = async current => {
      const request = firstCheckRequest({ setting, provider: payload.provider, accountId: payload.account_id,
        campaigns: current.campaigns.filter(row => campaignIncluded(row, setting)), clinicIds: scope.clinicIds,
        actorId, now: instant(deps), env, origin: SETUP_ORIGIN,
        canInspectShared: campaign => google.canInspectUnassignedGoogleCampaign({ scope, campaign, inventory: current }) });
      if (request) await enqueueFor(deps)(request, { activeStatuses: SETUP_DEDUPE_STATUSES });
    };
    // A scheduled Meta refresh starts one account check, including when
    // campaign discovery is cached. The conversion worker reuses valid proof
    // and follows each clinic's credential and rate-limit retry time.
    if (setup || payload.provider === 'meta_ads' && !payload.after_campaign_id) await queueConversionCheck(inventory);
    const setupMode = initialGoogle ? { initial_google: true } : initialMeta ? { initial_meta: true } : landingOnly ? { landing_only: true } : {};
    if (setup && assigned) {
      const remaining = await pendingSetupAssignments({ models, scope, inventory, setting, now: instant(deps) });
      if (remaining.size) {
        const remainingHash = createHash('sha256').update(JSON.stringify([...remaining].sort())).digest('hex');
        await enqueueFor(deps)({ type: JOB_TYPE, origin: SETUP_ORIGIN, requestedBy: actorId, priority: 'normal', maxAttempts: 2,
          payload: { schema_version: 1, setting_id: setting.id, provider: payload.provider, account_id: payload.account_id,
            cycle_at: payload.cycle_at, selection_revision: payload.selection_revision, ...setupMode },
          dedupeScope: `${JOB_TYPE}:${setting.id}:${payload.provider}:${payload.account_id}:${payload.cycle_at}:assign:${remainingHash}` });
        return { status: 'completed', checked: 0, continued: true, ...assignmentResult };
      }
    }
    const clinicSettings = scope.groupId ? await models.CampaignWorkspaceSetting.findAll({
      where: { scope_type: 'clinic', scope_id: { [Op.in]: scope.clinicIds } }, attributes: ['scope_id', 'accounts'], raw: true,
    }) : [];
    const inspectUnassigned = row => google.canInspectUnassignedGoogleCampaign({ scope, campaign: row, inventory });
    const campaigns = inventory.campaigns.filter(row => row.provider === payload.provider && row.account_id === payload.account_id
      && (!landingOnly && inspectUnassigned(row) || campaignIncluded(row, setting)
        && campaignIncluded(row, clinicSettings.find(local => Number(local.scope_id) === row.clinicId)))
      && !/REMOVED|DELETED|ARCHIVED/i.test(row.status || ''));
    const pendingAssignment = campaigns.filter(row => !row.assigned).length;
    const checkTime = instant(deps);
    const installations = setup || scopedRefresh || scope.groupId
      ? await loadWebInstallations({ models, inventory, campaigns, scope, now: checkTime }) : new Map();
    const shared = groupWebsiteRoutes({ scope, inventory, installations, settings: [setting], now: checkTime, requireCurrent: true });
    const websiteParts = campaigns.flatMap(row => row.assigned ? [row] : groupWebsiteParts(row, shared.get(row.id)));
    const landingPending = new Set(webCampaigns(websiteParts, checkTime)
      .filter(row => pendingLandingChecks(row, installations.get(row.clinicId), checkTime)).map(row => row.campaign_id));
    const providerPending = row => !landingOnly && (googleCheckFailedInCycle(row, payload.cycle_at, checkTime)
      || (initialDiscovery ? needsInitialDiscovery(row, checkTime, env, true, inspectUnassigned(row))
        : (!setup && !scopedRefresh && row.assigned) || needsSetupCheck(row, checkTime, env, setting, inspectUnassigned(row)) || landingPending.has(row.campaign_id)));
    const candidates = campaigns.filter(row => (row.assigned || inspectUnassigned(row)) && (providerPending(row) || landingPending.has(row.campaign_id))
      && (!payload.after_campaign_id || row.campaign_id > payload.after_campaign_id))
      .sort((a, b) => a.campaign_id < b.campaign_id ? -1 : a.campaign_id > b.campaign_id ? 1 : 0);
    if (!candidates.length) return { status: 'completed', checked: 0, pending_assignment: pendingAssignment, ...assignmentResult };
    const campaign = candidates[0];
    const reference = { account_id: payload.account_id, campaign_id: campaign.campaign_id };
    const identity = { provider: payload.provider, ...reference };
    const enqueueNext = () => enqueueFor(deps)({ type: JOB_TYPE, origin: job.origin, priority: 'low', maxAttempts: setup ? 2 : 3,
      ...(setup ? { requestedBy: actorId } : {}),
      payload: { schema_version: 1, setting_id: setting.id, provider: payload.provider, account_id: payload.account_id,
        cycle_at: payload.cycle_at, after_campaign_id: campaign.campaign_id,
        ...(setup ? { selection_revision: payload.selection_revision } : {}),
        ...setupMode },
      dedupeScope: `${JOB_TYPE}:${setting.id}:${payload.provider}:${payload.account_id}:${payload.cycle_at}:${campaign.campaign_id}` });
    const authorize = async ({ transaction = null } = {}) => {
      cycleTime(payload.cycle_at, instant(deps));
      const latest = await models.CampaignWorkspaceSetting.findByPk(setting.id, query(transaction));
      if (!latest || settingsSignature(latest) !== initialSetting || setup && latest.preferences?.mode !== 'measurement') fail('workspace_destination_scope_changed');
      if (!landingOnly && !providerAllowed(latest)) fail('workspace_destination_refresh_disabled');
      const current = await refreshScope({ models, setting: latest, ...(setup ? { actorId } : {}), hasAccess, transaction });
      if (JSON.stringify(current.scope) !== JSON.stringify(scope)) fail('workspace_destination_scope_changed');
      if (scope.groupId && campaign.assigned) {
        const local = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'clinic', scope_id: campaign.clinicId },
          attributes: ['accounts'], ...query(transaction) });
        if (!campaignIncluded(campaign, local)) fail('workspace_destination_account_not_selected');
      }
      return true;
    };
    let fresh = !providerPending(campaign);
    if (!fresh) {
      const contextFor = payload.provider === 'google_ads' ? deps.googleContext || google.googleDestinationContext : deps.metaContext || meta.metaCampaignContext;
      const context = await contextFor({ models, scope, reference: identity, loadInventory, now: instant(deps) });
      const before = cacheOutcome(context, payload.provider);
      if (payload.provider === 'meta_ads') {
        const retryAt = Date.parse(meta.destinationCheck(before.detection).retryAt);
        const now = +instant(deps);
        if (retryAt > now) {
          if (retryAt < +new Date(payload.cycle_at) + DAY_MS) {
            return createBrokerCooldownWait(JOB_TYPE, retryAt - now, now);
          }
          fail('workspace_destination_cycle_expired');
        }
      }
      // A known permission rejection needs an explicit connection check, not unattended token retries.
      const readerChanged = needsAdsDestinationRead(campaign, env, setting) || initialMeta && before.detection?.read_method === 'lead_forms';
      if (!readerChanged && /permissions_required$/.test(before.error || '')) fail(before.error);
      const checkedAt = +new Date(before.detection?.checked_at);
      const expectedSource = payload.provider === 'google_ads' ? google.SOURCE : 'workspace_meta_graph';
      const providerFreshAfter = (setup || scopedRefresh) && landingPending.has(campaign.campaign_id) ? +checkTime - DAY_MS : +new Date(payload.cycle_at);
      const initialProof = initialGoogle && before.status === 'checked' || initialMeta && before.detection?.source === expectedSource
        && before.detection.read_method === 'ads' && !before.detection.check_retry_at;
      fresh = initialProof
        || (!readerChanged && before.detection?.source === expectedSource && before.status === 'checked' && Number.isFinite(checkedAt)
          && checkedAt >= providerFreshAfter && checkedAt <= +instant(deps)
          && (payload.provider !== 'google_ads' || before.detection.access_fingerprint === context.account.fingerprint));
      if (!fresh) {
        const refresh = payload.provider === 'google_ads' ? deps.refreshGoogle || google.refreshGoogleDestinations
          : deps.refreshMeta || meta.refreshMetaCampaignDestinations;
        await authorize();
        await refresh({ models, scope, actorId, input: { ...reference, revision: context.revision }, loadInventory,
          now: () => instant(deps), hasAccess: authorize, authorize, env, ...(initialMeta ? { initialAdsDiscovery: true } : {}) });
        const outcome = cacheOutcome(await contextFor({ models, scope, reference: identity, loadInventory, now: instant(deps) }), payload.provider);
        if (outcome.error) {
          if (payload.provider === 'google_ads' && google.retryableDestinationErrors.has(outcome.error)
            && job.attempts >= job.max_attempts && candidates.length > 1) {
            await authorize();
            await enqueueNext();
          }
          fail(outcome.error);
        }
        if (outcome.status !== 'checked') fail('workspace_destination_check_pending');
      }
    }
    let checkedPages = 0;
    let queuedMetaPages = 0;
    if (/^(ACTIVE|ENABLED)$/i.test(campaign.status || '')) {
      const currentInventory = fresh ? inventory : await loadInventory({ models, scope, accountReference });
      const current = currentInventory.campaigns.find(row =>
        row.provider === payload.provider && row.account_id === payload.account_id
        && row.campaign_id === campaign.campaign_id && row.clinicId === campaign.clinicId);
      if (current && (webCampaigns([current], instant(deps)).length || inspectUnassigned(current))) {
        const latestInstallations = await loadWebInstallations({
          models, inventory: currentInventory, campaigns: [current], scope, now: instant(deps),
        });
        const routes = groupWebsiteRoutes({ scope, inventory: currentInventory, installations: latestInstallations,
          settings: [setting], now: instant(deps), requireCurrent: true });
        const parts = current.assigned ? [current] : groupWebsiteParts(current, routes.get(current.id));
        const checkLandings = deps.refreshLandings || refreshLandingChecks;
        const checkedInstallations = new Set();
        for (const part of parts) {
          const installation = latestInstallations.get(part.clinicId);
          const recordId = installation?.record?.id;
          if (recordId && checkedInstallations.has(recordId)) continue;
          checkedPages += await checkLandings({ models, campaign: part, installation,
            authorize, now: () => instant(deps) });
          if (recordId) checkedInstallations.add(recordId);
        }
      }
      if (current?.provider === 'meta_ads' && setting.preferences?.mode === 'measurement') {
        await authorize();
        const pageChecks = await queueKnownMetaPages({ models, scope, actorId, inventory: currentInventory, campaigns: [current],
          now: instant(deps), env, reader: deps.metaReader, enqueue: enqueueFor(deps) });
        queuedMetaPages = pageChecks.filter(result => result.created).length;
        if (setup && !fresh) await queueConversionCheck(currentInventory);
      }
    }
    await authorize();
    if (candidates.length > 1) await enqueueNext();
    return { status: 'completed', checked: fresh ? 0 : 1, cached: fresh ? 1 : 0,
      pending_assignment: pendingAssignment, continued: candidates.length > 1, campaign_id: campaign.campaign_id,
      ...(checkedPages ? { checked_pages: checkedPages } : {}),
      ...(queuedMetaPages ? { queued_meta_page_checks: queuedMetaPages } : {}), ...assignmentResult };
  } catch (error) {
    const retryAt = payload?.provider === 'meta_ads' && meta.destinationRetryAt(error);
    if (retryAt) {
      if (+retryAt >= +new Date(payload.cycle_at) + DAY_MS) {
        return { status: 'failed', retryable: false, error_message: 'workspace_destination_cycle_expired' };
      }
      const now = +instant(deps);
      if (+retryAt > now) return createBrokerCooldownWait(JOB_TYPE, +retryAt - now, now);
    }
    const code = safeError(error);
    const retryable = /_(rate_limited|unavailable|check_timeout|check_busy|check_conflict)$/.test(code)
      || code === 'workspace_destination_refresh_failed' || payload?.provider === 'google_ads' && google.retryableDestinationErrors.has(code);
    return { status: 'failed', retryable, error_message: code };
  }
}

module.exports = { DISPATCH_TYPE, JOB_TYPE, ORIGIN, SETUP_ORIGIN, PAGE_SIZE, enabled, setupProviderEnabled,
  enqueueDestinationRefreshes, refreshScope, needsSetupCheck, automaticDestinationCheck, requestSetupChecks, runDestinationRefresh };
