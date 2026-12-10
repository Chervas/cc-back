'use strict';

const crypto = require('node:crypto');
const Ajv = require('ajv');
const { Op } = require('sequelize');
const { settingScope, publicSettings, validateAccountSelection } = require('./campaignWorkspaceSettings.service');
const { loadWorkspaceInventory } = require('./campaignWorkspace.service');
const { loadWorkspacePreparation, verifiedCampaigns, verifiedMeasurementPlan, losesActiveCampaignCoverage } = require('./campaignWorkspacePreparation.service');
const { buildCampaignModeContract, CAMPAIGN_MODES, resolveActiveModeForScope } = require('./campaignMode.service');
const { CAPI, signalTarget, currentGrant, loadSignalAuthorizationReview, verifySignalDestination } = require('./campaignWorkspaceSignalAuthorization.service');
const { assertGoogleAdsGrantTransport } = require('./googleAdsGrantTransport.service');
const { resolveWorkspaceSignalRoute, loadSignalRoutingScope } = require('./campaignWorkspaceSignalRouting.service');
const { accountIncludes, CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { loadOptimizationAuthorizationReview, assertNoOptimizationOverlap, createOptimizationMandate } = require('./campaignWorkspaceOptimizationAuthorization.service');
const { googleSelfServiceEnabled, workspaceActivationAvailable, workspaceSelectionActivationAvailable,
  workspaceSignalAvailable, workspaceOptimizationEnabled } = require('../lib/campaignWorkspaceRollout');
const { campaignSupportsCapiEvent } = require('./campaignWorkspaceCapiPreparation.service');

const validate = new Ajv({ allErrors: true }).compile({
  type: 'object', additionalProperties: false,
  required: ['expected_version', 'preparation_revision', 'mode', 'signals', 'confirmed'],
  properties: {
    expected_version: { type: 'integer', minimum: 1 },
    preparation_revision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    mode: { enum: ['measurement', 'optimize'] }, confirmed: { const: true },
    signals: { type: 'object', additionalProperties: false, required: ['enabled'], properties: {
      enabled: { type: 'boolean' }, accounts: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: {
        type: 'object', additionalProperties: false, required: ['provider', 'account_id'], properties: {
          provider: { enum: ['google_ads', 'meta_ads'] }, account_id: { type: 'string', pattern: '^[0-9]{1,64}$' },
        },
      } },
    } },
  },
});
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const accountKey = ({ provider, account_id }) => `${provider}:${account_id}`;

function selectActivationSignals({ requested, preparation, signalReview, accounts, previous }) {
  if (!requested) {
    if (!preparation.signals?.ready || !signalReview?.review.ready || !signalReview.authorization) fail('workspace_signal_preparation_required');
    return { authorization: signalReview.authorization, accounts };
  }
  const selected = new Set(requested.map(accountKey));
  const allowed = new Set(accounts.map(accountKey));
  const reviewed = new Set((preparation.signals?.accounts || []).filter(account => account.ready === true).map(accountKey));
  const readyAuthorization = signalReview?.readyAuthorization || signalReview?.authorization;
  const destinations = readyAuthorization?.destinations?.filter(destination => selected.has(accountKey(destination))) || [];
  if (selected.size !== requested.length || requested.some(account => !allowed.has(accountKey(account)) || !reviewed.has(accountKey(account)))
      || destinations.length !== selected.size || new Set(destinations.map(accountKey)).size !== selected.size) fail('workspace_signal_preparation_required');
  const prior = previous?.signals?.authorization?.destinations;
  const priorDestinations = previous?.status === 'active' && previous.signals?.enabled
    ? (Array.isArray(prior) ? prior : previous.account_authorizations || []) : [];
  if (priorDestinations.some(account => allowed.has(accountKey(account)) && !selected.has(accountKey(account)))) {
    fail('workspace_signal_existing_accounts_required');
  }
  return { authorization: { ...readyAuthorization, destinations },
    accounts: accounts.filter(account => selected.has(accountKey(account))) };
}

async function activateWorkspace({ models, scope, actorId, input, now = () => new Date(),
  loadPreparation = loadWorkspacePreparation, loadInventory = loadWorkspaceInventory,
  loadSignalReview = loadSignalAuthorizationReview, resolveRoute = resolveWorkspaceSignalRoute, hasAccess,
  resolveMemberMode = resolveActiveModeForScope,
  loadOptimizationReview = loadOptimizationAuthorizationReview, checkOptimizationOverlap = assertNoOptimizationOverlap,
  optimizationDeploymentReady = workspaceOptimizationEnabled(),
  deploymentReady }) {
  if (!Number.isSafeInteger(actorId) || actorId <= 0) fail('unauthenticated', 401);
  if (!validate(input) || input.signals.accounts && (input.mode !== 'measurement' || !input.signals.enabled)) fail('invalid_workspace_activation', 400);
  const where = settingScope(scope);
  if (!(deploymentReady ?? (workspaceActivationAvailable(where) || googleSelfServiceEnabled()))) fail('workspace_activation_deployment_pending');
  if (input.mode === 'optimize' && !optimizationDeploymentReady) fail('workspace_optimization_deployment_pending');
  const permitted = async () => {
    if (!hasAccess || !await hasAccess({ userId: actorId, clinicIds: scope.clinicIds, access: 'write' })) fail('marketing_scope_forbidden', 403);
  };
  return models.sequelize.transaction(async transaction => {
    await permitted();
    const ownerModel = where.scope_type === 'group' ? models.GrupoClinica : models.Clinica;
    const owner = await ownerModel.findByPk(where.scope_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!owner) fail('scope_not_found', 404);
    const members = where.scope_type === 'group' ? await models.Clinica.findAll({ where: { grupoClinicaId: where.scope_id },
      attributes: ['id_clinica', 'grupoClinicaId', 'estado_clinica'], transaction, lock: transaction.LOCK.UPDATE }) : [owner];
    if (JSON.stringify(members.map(row => Number(row.id_clinica)).sort((a, b) => a - b))
      !== JSON.stringify([...scope.clinicIds].sort((a, b) => a - b)) || members.some(row => ![true, 1, '1'].includes(row.estado_clinica))) fail('workspace_scope_changed');
    const setting = await models.CampaignWorkspaceSetting.findOne({ where, transaction, lock: transaction.LOCK.UPDATE });
    if (!setting || Number(setting.version) !== input.expected_version) fail('workspace_version_conflict');
    if (!(deploymentReady ?? workspaceSelectionActivationAvailable(where, setting.accounts))) fail('workspace_activation_deployment_pending');
    if (!setting.preferences || setting.preferences.mode !== input.mode
      || setting.preferences.signals?.enabled !== input.signals.enabled
      || (input.mode === 'optimize' ? !setting.preferences.optimization : setting.preferences.optimization)) fail('workspace_preferences_mismatch');
    const intakeWhere = where.scope_type === 'group'
      ? { assignment_scope: 'group', group_id: where.scope_id }
      : { assignment_scope: 'clinic', clinic_id: where.scope_id };
    const record = await models.IntakeConfig.findOne({ where: intakeWhere, transaction, lock: transaction.LOCK.UPDATE });
    const groupMeasurement = where.scope_type === 'group' && input.mode === 'measurement';
    const memberScope = { scope_type: 'clinic', scope_id: { [Op.in]: scope.clinicIds } };
    if (groupMeasurement) await models.IntakeConfig.findAll({ where: { assignment_scope: 'clinic', clinic_id: memberScope.scope_id },
      attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
    const preparation = await loadPreparation({ models, scope, transaction, now: now() });
    if (preparation.revision !== input.preparation_revision) fail('workspace_preparation_changed');
    const partialReception = input.mode === 'measurement' && !preparation.receptionReady;
    if (!preparation.selectionConfirmed || !preparation.receptionReady && (!partialReception
      || !verifiedCampaigns(preparation.campaigns).length && !(input.signals.enabled && preparation.partialReception?.googleTested))) {
      fail('workspace_reception_pending');
    }
    const previousWorkspaceOptimization = setting.activation?.schema_version === 2 && setting.activation.mode === 'optimize'
      && setting.activation.status === 'active' && (!record || record.config?.campaigns?.workspace_policy?.setting_id === setting.id
        && record.config.campaigns.active_mode === CAMPAIGN_MODES.MEASURE);
    if (preparation.existing && preparation.existing.mode !== CAMPAIGN_MODES.MEASURE
      && !(previousWorkspaceOptimization && preparation.existing.mode === CAMPAIGN_MODES.IMPROVE)) fail('workspace_mode_transition_required');
    const separateSites = new Set();
    for (const { campaign, configurationScope: site, sharedSites = [] } of preparation.campaigns) {
      if (groupMeasurement) sharedSites.forEach(value => separateSites.add(value.clinic_id));
      if (!campaign.assigned || !site || (site.scope_type === where.scope_type && Number(site.scope_id) === where.scope_id)) continue;
      if (!groupMeasurement || site.scope_type !== 'clinic' || Number(site.scope_id) !== campaign.clinicId
        || !scope.clinicIds.includes(campaign.clinicId)) fail('workspace_shared_web_scope_required');
      separateSites.add(campaign.clinicId);
    }
    if (separateSites.size) {
      // The routed mandate applies throughout the group. Preserve an existing clinic mandate.
      const clinicSettings = await models.CampaignWorkspaceSetting.findAll({ where: memberScope,
        attributes: ['activation'], transaction, lock: transaction.LOCK.UPDATE });
      if (clinicSettings.some(row => row.activation)) fail('workspace_group_clinic_measurement_exists');
      for (const clinicId of separateSites) {
        const mode = await resolveMemberMode({ assignment_scope: 'clinic', clinic_id: clinicId }, {
          IntakeConfig: models.IntakeConfig, CampaignRequest: models.CampaignRequest, Clinica: models.Clinica, transaction,
        });
        if (mode && mode !== CAMPAIGN_MODES.MEASURE) fail('workspace_mode_transition_required');
      }
    }
    const inventory = await loadInventory({ models, scope, transaction });
    const policyScopes = [{ scopeType: where.scope_type, scopeId: where.scope_id },
      { scopeType: 'clinic', scopeId: { [Op.in]: scope.clinicIds } }];
    if (inventory.groups?.length) policyScopes.push({ scopeType: 'group', scopeId: { [Op.in]: inventory.groups } });
    const policies = await models.CampaignOptimizationPolicy.findAll({ where: { [Op.or]: policyScopes,
      status: { [Op.in]: ['active', 'paused'] } }, attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
    if (policies.length) fail('workspace_active_optimization_policy');
    const accounts = validateAccountSelection({ expected_version: input.expected_version, accounts: setting.accounts },
      inventory, setting);
    const signalReview = input.signals.enabled ? await loadSignalReview({ models, scope, setting, transaction, now: now() }) : null;
    const previous = setting.activation || null;
    const scopedConversions = input.mode === 'measurement' && input.signals.enabled
      && (preparation.partialSignalCoverage || preparation.campaigns.some(row => row.sharedSites?.length));
    const plan = partialReception || scopedConversions ? verifiedMeasurementPlan({ accounts, checks: preparation.campaigns,
      events: input.signals.enabled ? setting.preferences.signals.events : [],
      authorization: signalReview?.readyAuthorization || signalReview?.authorization, restrictToVerified: partialReception, previous }) : null;
    if (plan && input.signals.enabled && !input.signals.accounts && (partialReception || preparation.partialSignalCoverage)) {
      fail('workspace_signal_preparation_required');
    }
    const displayedCoverage = preparation.partialReception?.signals ?? preparation.partialSignalCoverage;
    if (displayedCoverage && JSON.stringify([...displayedCoverage.campaignRefs].sort())
      !== JSON.stringify(plan?.campaigns.map(campaign => campaign.id).sort())) fail('workspace_preparation_changed');
    const signals = input.signals.enabled
      ? selectActivationSignals({ requested: input.signals.accounts, preparation,
        signalReview: plan ? { ...signalReview, readyAuthorization: plan.authorization, authorization: plan.authorization } : signalReview,
        accounts: plan?.accounts || accounts, previous }) : null;
    if (signals?.accounts.some(account => !workspaceSignalAvailable(where, account.provider, account.account_id))) {
      fail('workspace_signal_rollout_pending');
    }
    if (plan && !plan.accounts.length) fail('workspace_reception_pending');
    if (plan && signals && losesActiveCampaignCoverage(previous, accounts, signals.accounts)) fail('workspace_existing_campaigns_required');
    const optimizationReview = input.mode === 'optimize' ? await loadOptimizationReview({ models, scope, setting, transaction, now: now(),
      campaigns: preparation.campaigns.map(row => row.campaign), loadInventory: async () => inventory }) : null;
    if (input.mode === 'optimize') {
      if (!preparation.optimization?.ready || !optimizationReview?.review.ready || !optimizationReview.authorization
        || JSON.stringify(preparation.optimization) !== JSON.stringify(optimizationReview.review)) fail('workspace_optimization_preparation_required');
      await checkOptimizationOverlap({ models, setting, authorization: optimizationReview.authorization, transaction });
    }
    await permitted();
    const activatedAt = now().toISOString();
    const version = Number(setting.version) + 1;
    const activation = { schema_version: 2, signal_revision: version, mode: input.mode, status: 'active', activated_at: activatedAt,
      activated_by_user_id: actorId, account_authorizations: signals?.accounts || plan?.accounts || accounts,
      ...(partialReception ? { partial_reception: true } : {}),
      signals: { enabled: input.signals.enabled, events: input.signals.enabled ? [...setting.preferences.signals.events] : [],
        ...(signals ? { authorization: structuredClone(signals.authorization) } : {}) },
      ...(optimizationReview ? { optimization: createOptimizationMandate({ authorization: optimizationReview.authorization, actorId, now: now() }) } : {}),
      preparation_revision: input.preparation_revision };
    const config = record?.config || {};
    const nextConfig = { ...config,
      campaigns: { ...config.campaigns, active_mode: CAMPAIGN_MODES.MEASURE,
        mode_contract: { ...buildCampaignModeContract(CAMPAIGN_MODES.MEASURE), consented_conversion_uploads: input.signals.enabled },
        workspace_policy: { schema_version: 1, setting_id: setting.id, ...where } },
    };
    if (record) await record.update({ config: nextConfig }, { transaction });
    // Native-only workspaces do not need an empty website installation to remember their mode.
    await setting.update({ activation, version, updated_by_user_id: actorId }, { transaction });
    if (input.signals.enabled) {
      const scopes = new Map(); const verifiedDestinations = new Map();
      const googleGrants = new Map(); const googleTransports = new Map();
      const loadScope = args => {
        if (!scopes.has(args.clinicId)) scopes.set(args.clinicId, loadSignalRoutingScope(args));
        return scopes.get(args.clinicId);
      };
      // Reuse locked grants within the activation. Each event still checks its own destination.
      const resolveGrant = args => {
        if (args.account.provider !== 'google_ads') return currentGrant(args);
        const key = JSON.stringify([args.scope, args.account.account_id, args.events]);
        if (!googleGrants.has(key)) googleGrants.set(key, currentGrant(args));
        return googleGrants.get(key);
      };
      const assertTransport = (grant, options) => {
        if (!googleTransports.has(grant)) googleTransports.set(grant, new Map());
        const verifiedClinics = googleTransports.get(grant);
        if (!verifiedClinics.has(options.clinicId)) verifiedClinics.set(options.clinicId, assertGoogleAdsGrantTransport(grant, options));
        return verifiedClinics.get(options.clinicId);
      };
      const verify = args => {
        const key = JSON.stringify([args.clinicId, args.provider, args.accountId, args.setting.id, args.setting.version,
          args.eventName, args.destinationId, args.provider === 'meta_ads' ? args.campaignId : null]);
        if (!verifiedDestinations.has(key)) verifiedDestinations.set(key, verifySignalDestination({ ...args, resolveGrant }));
        return verifiedDestinations.get(key);
      };
      // Validate the effective clinic/group intersection before committing the mandate.
      const covered = new Map(signals.accounts.map(account => [accountKey(account), account]));
      const verifiedCapi = new Set();
      const coveredCampaigns = preparation.campaigns.flatMap(({ campaign, sharedSites = [] }) => campaign.assigned ? [campaign]
        : sharedSites.map(site => ({ ...campaign, clinicId: site.clinic_id })));
      for (const campaign of coveredCampaigns.filter(row => accountIncludes(covered.get(accountKey(row)), row.campaign_id))) {
        const account = signals.authorization.destinations.find(row => accountKey(row) === accountKey(campaign));
        for (const eventName of activation.signals.events) {
          if (account?.transport === CAPI && (!campaignSupportsCapiEvent(campaign, eventName)
            || !signalTarget(account, campaign.clinicId, eventName, activation.signals.events, campaign.campaign_id))) continue;
          try {
            const route = await resolveRoute({ models, clinicId: campaign.clinicId, provider: campaign.provider,
              accountId: campaign.account_id, campaignId: campaign.campaign_id, eventName,
              crmEventSource: CRM_MILESTONE_SOURCE, now: now(), transaction, loadScope, verify, assertTransport });
            if (!route) fail('workspace_signal_authorization_required');
            if (account?.transport === CAPI) verifiedCapi.add(JSON.stringify([accountKey(account), campaign.clinicId, eventName]));
          } catch (error) {
            if (/^workspace_/.test(error.code || '')) fail(error.code);
            throw error;
          }
        }
      }
      if (signals.authorization.destinations.some(row => row.transport === CAPI && row.clinic_destinations.some(target =>
        target.events.some(event => !verifiedCapi.has(JSON.stringify([accountKey(row), target.clinic_id, event])))))) {
        fail('workspace_signal_preparation_required');
      }
    }
    await permitted();
    await models.CampaignWorkspaceEvent.create({ id: crypto.randomUUID(), setting_id: setting.id, version,
      event_type: input.mode === 'optimize' ? 'optimization_activated' : 'measurement_activated', actor_user_id: actorId, created_at: now(),
      changes: { activation: { before: previous, after: activation } } }, { transaction });
    return { success: true, configuration: publicSettings(setting, scope) };
  });
}

module.exports = { activateWorkspace };
