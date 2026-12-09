'use strict';

const asyncHandler = require('express-async-handler');
const db = require('../../models');
const { resolveClinicScope } = require('../lib/clinicScope');
const { getAccessibleMarketingClinicIds, hasMarketingClinicScopeAccess } = require('../lib/marketingScopeAccess');
const { loadCampaignWorkspace, loadWorkspaceInventory, loadWebEvidence } = require('../services/campaignWorkspace.service');
const { freshObservation } = require('../services/campaignWorkspaceReport.service');
const { settingScope, publicSettings, saveWorkspaceAccounts } = require('../services/campaignWorkspaceSettings.service');
const { loadWorkspacePreparation } = require('../services/campaignWorkspacePreparation.service');
const { activateWorkspace } = require('../services/campaignWorkspaceActivation.service');
const { assignWorkspaceCampaign } = require('../services/campaignWorkspaceAssignment.service');
const { campaignReference, metaCampaignContext, refreshMetaCampaignDestinations } = require('../services/campaignWorkspaceMetaDestination.service');
const { loadNativeFormEvidence } = require('../services/campaignWorkspaceNativeReception.service');
const { requestPageReception, getPageReceptionJob } = require('../services/campaignWorkspaceMetaPage.service');
const { saveWorkspacePreferences } = require('../services/campaignWorkspacePreferences.service');
const { loadGooglePreparation, checkGooglePreparation } = require('../services/campaignWorkspaceGooglePreparation.service');
const { loadMetaSignalPreparation, checkMetaSignalPreparation } = require('../services/campaignWorkspaceMetaSignalPreparation.service');
const { googleCampaignReference, googleDestinationContext, googleDestinationCheck, refreshGoogleDestinations } = require('../services/campaignWorkspaceGoogleDestination.service');
const { loadGoogleNativeEvidence } = require('../services/campaignWorkspaceGoogleReception.service');
const { automaticDestinationCheck, requestSetupChecks } = require('../services/campaignWorkspaceDestinationRefresh.service');
const { pendingSharedAssignments, loadSharedAccountReview, assignSharedAccountCampaigns, requestSharedAccountRefresh, loadSharedAccountRefresh } = require('../services/campaignWorkspaceSharedAccount.service');
const { loadOptimizationPreparation, checkOptimizationPreparation } = require('../services/campaignWorkspaceOptimizationPreparation.service');
const { pauseWorkspaceOptimization } = require('../services/campaignWorkspaceOptimizationAuthorization.service');
const { loadOptimizationHistory, resolveOptimizationReview } = require('../services/campaignWorkspaceOptimizationHistory.service');
const { loadWorkspaceAdCreative } = require('../services/campaignAdCreative.service');

function createWorkspaceHandler({ models = db, resolveScope = resolveClinicScope,
  accessibleClinics = getAccessibleMarketingClinicIds, hasAccess = hasMarketingClinicScopeAccess,
  load = loadCampaignWorkspace, history = false, adCreative = false } = {}) {
  return async (req, res) => {
    const userId = Number(req.userData?.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(401).json({ success: false, error: 'unauthenticated' });
    const raw = String(req.query.scope || '').trim();
    if (!/^(all|group:[1-9]\d*|[1-9]\d*(,[1-9]\d*)*)$/.test(raw)) return res.status(400).json({ success: false, error: 'invalid_scope' });
    const days = Number(req.query.days ?? 30);
    if (![7, 30].includes(days)) return res.status(400).json({ success: false, error: 'invalid_period' });
    const scope = await resolveScope(raw, { allowAll: true });
    if (scope.notFound) return res.status(404).json({ success: false, error: 'scope_not_found' });
    if (!scope.isValid) return res.status(400).json({ success: false, error: 'invalid_scope' });
    if (scope.isAll) scope.clinicIds = await accessibleClinics({ userId, clinicIds: scope.clinicIds, access: 'read' });
    if (!scope.clinicIds.length || !await hasAccess({ userId, clinicIds: scope.clinicIds, access: 'read' })) {
      return res.status(403).json({ success: false, error: 'marketing_scope_forbidden' });
    }
    res.set('Cache-Control', 'private, no-store');
    if (adCreative) {
      try {
        const result = await load({ models, scope, input: Object.fromEntries(['provider', 'account_id', 'campaign_id', 'ad_id', 'group_id'].map(key => [key, req.query[key]])) });
        if (!await hasAccess({ userId, clinicIds: scope.clinicIds, access: 'read' })) return res.status(403).json({ success: false, error: 'marketing_scope_forbidden' });
        return res.json(result);
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    }
    if (history) {
      try { return res.json(await load({ models, scope, actorId: userId, hasAccess, input: { page: req.query.page, campaignId: req.query.campaign_id } })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    }
    return res.json(await load({ models, scope, days }));
  };
}

exports.getWorkspace = asyncHandler(createWorkspaceHandler());
exports.getOptimizationHistory = asyncHandler(createWorkspaceHandler({ load: loadOptimizationHistory, history: true }));
exports.getAdCreative = asyncHandler(createWorkspaceHandler({ load: loadWorkspaceAdCreative, adCreative: true }));
exports.createWorkspaceHandler = createWorkspaceHandler;

function createWorkspaceConfigurationHandlers({ models = db, resolveScope = resolveClinicScope,
  hasAccess = hasMarketingClinicScopeAccess, loadInventory = loadWorkspaceInventory, save = saveWorkspaceAccounts,
  prepare = loadWorkspacePreparation, activate = activateWorkspace, assign = assignWorkspaceCampaign,
  metaContext = metaCampaignContext, refreshMeta = refreshMetaCampaignDestinations, nativeEvidence = loadNativeFormEvidence,
  webEvidence = loadWebEvidence,
  requestMetaPage = requestPageReception, metaPageJob = getPageReceptionJob, savePreferences = saveWorkspacePreferences,
  googlePreparation = loadGooglePreparation, checkGoogle = checkGooglePreparation,
  googleDestinations = googleDestinationContext, refreshGoogle = refreshGoogleDestinations, googleReception = loadGoogleNativeEvidence,
  sharedAccount = loadSharedAccountReview, assignSharedAccount = assignSharedAccountCampaigns,
  optimization = loadOptimizationPreparation, checkOptimization = checkOptimizationPreparation,
  pauseOptimization = pauseWorkspaceOptimization,
  resolveOptimization = resolveOptimizationReview,
  metaSignals = loadMetaSignalPreparation, checkMetaSignals = checkMetaSignalPreparation,
  requestReception = requestSetupChecks } = {}) {
  async function authorize(req, res, access) {
    const actorId = Number(req.userData?.userId);
    if (!Number.isSafeInteger(actorId) || actorId <= 0) { res.status(401).json({ success: false, error: 'unauthenticated' }); return null; }
    const raw = String(req.query.scope || '').trim();
    if (!/^(group:)?[1-9]\d*$/.test(raw)) { res.status(400).json({ success: false, error: 'single_workspace_scope_required' }); return null; }
    const scope = await resolveScope(raw);
    if (scope.notFound) { res.status(404).json({ success: false, error: 'scope_not_found' }); return null; }
    if (!scope.isValid || !scope.clinicIds.length) { res.status(400).json({ success: false, error: 'invalid_scope' }); return null; }
    if (!await hasAccess({ userId: actorId, clinicIds: scope.clinicIds, access })) {
      res.status(403).json({ success: false, error: 'marketing_scope_forbidden' }); return null;
    }
    res.set('Cache-Control', 'private, no-store');
    return { scope, actorId };
  }
  async function queueReceptionAfterSave(context) {
    try { await requestReception({ models, ...context, input: {}, hasAccess, loadInventory }); }
    catch (error) {
      // The save has committed. Preparation can also be started in the wizard or by its scheduled refresh.
      const code = /^(workspace_[a-z_]{1,65}|marketing_scope_forbidden)$/.test(error?.code || '')
        ? error.code : 'workspace_reception_queue_unavailable';
      console.warn('campaign_workspace_reception_not_scheduled', { code });
    }
  }
  async function sendConfiguration(res, context, result) {
    if (result.changed && result.configuration?.preferences?.mode === 'measurement' && result.configuration.accounts?.length) {
      await queueReceptionAfterSave(context);
    }
    return res.json(result);
  }
  return {
    resolveOptimization: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await resolveOptimization({ models, ...context, hasAccess, loadInventory, runId: req.params.runId, input: req.body })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    pauseOptimization: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await pauseOptimization({ models, ...context, hasAccess, input: req.body })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    optimization: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try { return res.json(await optimization({ models, ...context, hasAccess, loadInventory,
        input: { provider: req.query.provider, account_id: req.query.account_id, campaign_id: req.query.campaign_id } })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    checkOptimization: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await checkOptimization({ models, ...context, hasAccess, loadInventory, input: req.body })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    sharedAccount: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try { return res.json(await sharedAccount({ models, ...context, hasAccess,
        input: { provider: req.query.provider, account_id: req.query.account_id }, page: req.query.page, search: req.query.search, view: req.query.view })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    requestAccountRefresh: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await requestSharedAccountRefresh({ models, ...context, hasAccess, input: req.body })); }
      catch (error) {
        const status = error.status || error.httpStatus;
        if (status >= 400 && status < 500) return res.status(status).json({ success: false, error: error.code });
        throw error;
      }
    },
    accountRefreshStatus: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try { return res.json(await loadSharedAccountRefresh({ models, ...context, hasAccess,
        input: { provider: req.query.provider, account_id: req.query.account_id }, jobId: req.params.jobId })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    assignSharedAccount: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try {
        const result = await assignSharedAccount({ models, ...context, hasAccess, input: req.body });
        if (result.included > 0 || req.body?.automatic_enabled === true) await queueReceptionAfterSave(context);
        return res.json(result);
      }
      catch (error) {
        const status = error.status || error.httpStatus;
        if (status >= 400 && status < 500) return res.status(status).json({ success: false, error: error.code });
        throw error;
      }
    },
    googleDestinations: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try {
        const reference = googleCampaignReference({ account_id: req.query.account_id, campaign_id: req.query.campaign_id });
        const result = await googleDestinations({ models, scope: context.scope, reference, loadInventory });
        const inventory = await loadInventory({ models, scope: context.scope });
        const evidence = await googleReception({ models, campaigns: [result.campaign], selectedClinics: inventory.selectedClinics, scope: context.scope });
        const check = googleDestinationCheck(result.detection);
        return res.json({ success: true, revision: result.revision, campaign: result.campaign,
          canWrite: await hasAccess({ userId: context.actorId, clinicIds: context.scope.clinicIds, access: 'write' }),
          check: result.detection ? { status: check.status || result.detection.status, error: check.error,
            reasons: result.detection.unknown_reasons || [] } : null,
          forms: evidence.get(result.campaign.id)?.forms || [], reception: evidence.get(result.campaign.id)?.reception || null });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    refreshGoogle: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await refreshGoogle({ models, ...context, input: req.body, hasAccess, loadInventory })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    metaSignals: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try { return res.json(await metaSignals({ models, ...context, input: { account_id: req.query.account_id }, hasAccess })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    checkMetaSignals: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await checkMetaSignals({ models, ...context, input: req.body, hasAccess })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    googlePreparation: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try { return res.json(await googlePreparation({ models, ...context, input: { account_id: req.query.account_id } })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    checkGoogle: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try {
        const result = await checkGoogle({ models, ...context, input: req.body, hasAccess });
        if (result.preparation?.retry_at) await queueReceptionAfterSave(context);
        return res.json(result);
      }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    preferences: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return await sendConfiguration(res, context, await savePreferences({ models, ...context, input: req.body, loadInventory })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    requestMetaPage: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.status(202).json(await requestMetaPage({ models, ...context, input: req.body, loadInventory })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    metaPageJob: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try {
        const input = campaignReference({ account_id: req.query.account_id, campaign_id: req.query.campaign_id });
        return res.json(await metaPageJob({ models, ...context, input, jobId: Number(req.params.jobId), loadInventory }));
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    metaPreparation: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      try {
        const reference = campaignReference({ account_id: req.query.account_id, campaign_id: req.query.campaign_id });
        const result = await metaContext({ models, scope: context.scope, reference, loadInventory });
        const inventory = await loadInventory({ models, scope: context.scope, accountReference: reference });
        const hasWeb = ['web', 'mixed'].includes(result.campaign.destination);
        const evidence = (await (hasWeb ? webEvidence : nativeEvidence)({ models, campaigns: [result.campaign],
          selectedClinics: inventory.selectedClinics, groups: inventory.groups, scope: context.scope, now: new Date() })).get(result.campaign.id);
        return res.json({ success: true, revision: result.revision, campaign: result.campaign,
          canWrite: await hasAccess({ userId: context.actorId, clinicIds: context.scope.clinicIds, access: 'write' }),
          forms: evidence?.forms || [],
          reception: evidence?.reception || null,
          webReception: evidence?.webReception || null });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    refreshMeta: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      const authorizeRefresh = async () => {
        if (!await hasAccess({ userId: context.actorId, clinicIds: context.scope.clinicIds, access: 'write' })) {
          throw Object.assign(new Error('marketing_scope_forbidden'), { code: 'marketing_scope_forbidden', status: 403 });
        }
      };
      try { return res.json(await refreshMeta({ models, ...context, input: req.body, loadInventory, authorize: authorizeRefresh })); }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    assign: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try {
        const result = await assign({ models, ...context, input: req.body });
        if (result.assignment) await queueReceptionAfterSave(context);
        return res.json(result);
      }
      catch (error) {
        const status = error.status || error.httpStatus;
        if (status >= 400 && status < 500) return res.status(status).json({ success: false, error: error.code });
        throw error;
      }
    },
    activate: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try {
        const result = await activate({ models, ...context, input: req.body, hasAccess });
        if (result.configuration?.activation?.signals?.enabled
          && result.configuration.accounts?.some(account => account.provider === 'google_ads')) {
          const { enqueueGoogleDataManagerControlPlaneReconciliation } = require('../services/googleDataManagerDiagnosticsEnqueue.service');
          await enqueueGoogleDataManagerControlPlaneReconciliation({
            origin: 'marketing:google_measurement_activated', requestedBy: context.actorId,
          }).catch(() => console.warn('workspace_google_measurement_reconciliation_not_scheduled'));
        }
        return res.json(result);
      }
      catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code });
        throw error;
      }
    },
    preparation: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      const result = await prepare({ models, scope: context.scope, loadInventory });
      const now = new Date();
      const owner = settingScope(context.scope);
      const measurementSelected = result.selectionConfirmed && result.configuration?.preferences?.mode === 'measurement';
      const campaigns = (result.campaigns || []).map(({ webCheckPending, nativePageCheckPending, sharedSites: _sharedSites, ...item }) => ({ ...item,
        ...(nativePageCheckPending ? { automaticMetaPageCheck: true } : {}),
        automaticReceptionCheck:
        nativePageCheckPending === true || item.automaticAssignment === true
          || automaticDestinationCheck(item.campaign, now, process.env, owner, measurementSelected)
          || (webCheckPending === true && /^(ACTIVE|ENABLED)$/i.test(item.campaign.status || '')
            && freshObservation(item.campaign.lastSeenAt, now)) }));
      return res.json({ ...result, campaigns, automaticReceptionCheck: campaigns.some(item => item.automaticReceptionCheck) });
    },
    requestReception: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try { return res.json(await requestReception({ models, ...context, input: req.body, hasAccess, loadInventory })); }
      catch (error) {
        const status = error.status || { marketing_scope_forbidden: 403, workspace_scope_changed: 409,
          workspace_destination_scope_inactive: 409 }[error.code];
        if (status >= 400 && status < 500) return res.status(status).json({ success: false, error: error.code });
        throw error;
      }
    },
    get: async (req, res) => {
      const context = await authorize(req, res, 'read');
      if (!context) return;
      const row = await models.CampaignWorkspaceSetting.findOne({ where: settingScope(context.scope), raw: true });
      const inventory = await loadInventory({ models, scope: context.scope });
      const pending = pendingSharedAssignments(inventory.campaigns, row);
      return res.json({ success: true, configuration: publicSettings(row, context.scope),
        canWrite: await hasAccess({ userId: context.actorId, clinicIds: context.scope.clinicIds, access: 'write' }),
        scope: { clinicIds: context.scope.clinicIds, groupId: context.scope.groupId || null },
        accounts: inventory.accounts.map(account => {
          const counts = pending.get(`${account.provider}:${account.id}`);
          return { ...account, pendingAssignmentCount: counts?.included || 0, pendingAssignmentCountOutsideSelection: counts?.outsideSelection || 0 };
        }),
        campaigns: inventory.campaigns });
    },
    put: async (req, res) => {
      const context = await authorize(req, res, 'write');
      if (!context) return;
      try {
        return await sendConfiguration(res, context, await save({ models, ...context, input: req.body, loadInventory }));
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ success: false, error: error.code || error.message });
        throw error;
      }
    },
  };
}

const configurationHandlers = createWorkspaceConfigurationHandlers();
exports.getConfiguration = asyncHandler(configurationHandlers.get);
exports.saveAccounts = asyncHandler(configurationHandlers.put);
exports.getPreparation = asyncHandler(configurationHandlers.preparation);
exports.requestReceptionChecks = asyncHandler(configurationHandlers.requestReception);
exports.activateMeasurement = asyncHandler(configurationHandlers.activate);
exports.assignCampaign = asyncHandler(configurationHandlers.assign);
exports.getMetaPreparation = asyncHandler(configurationHandlers.metaPreparation);
exports.refreshMetaPreparation = asyncHandler(configurationHandlers.refreshMeta);
exports.requestMetaPageReception = asyncHandler(configurationHandlers.requestMetaPage);
exports.getMetaPageReceptionJob = asyncHandler(configurationHandlers.metaPageJob);
exports.savePreferences = asyncHandler(configurationHandlers.preferences);
exports.getGooglePreparation = asyncHandler(configurationHandlers.googlePreparation);
exports.getGoogleDestinations = asyncHandler(configurationHandlers.googleDestinations);
exports.getSharedAccountReview = asyncHandler(configurationHandlers.sharedAccount);
exports.getOptimizationPreparation = asyncHandler(configurationHandlers.optimization);
exports.resolveOptimizationReview = asyncHandler(configurationHandlers.resolveOptimization);
exports.checkOptimizationPreparation = asyncHandler(configurationHandlers.checkOptimization);
exports.pauseOptimization = asyncHandler(configurationHandlers.pauseOptimization);
exports.assignSharedAccountCampaigns = asyncHandler(configurationHandlers.assignSharedAccount);
exports.refreshGoogleDestinations = asyncHandler(configurationHandlers.refreshGoogle);
exports.checkGooglePreparation = asyncHandler(configurationHandlers.checkGoogle);
exports.getMetaSignalPreparation = asyncHandler(configurationHandlers.metaSignals);
exports.checkMetaSignalPreparation = asyncHandler(configurationHandlers.checkMetaSignals);
exports.createWorkspaceConfigurationHandlers = createWorkspaceConfigurationHandlers;

exports.requestAccountRefresh = asyncHandler(configurationHandlers.requestAccountRefresh);
exports.getAccountRefreshStatus = asyncHandler(configurationHandlers.accountRefreshStatus);
