'use strict';

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const { loadWorkspaceInventory, loadWebEvidence } = require('./campaignWorkspace.service');
const { settingScope, campaignIncluded, publicSettings } = require('./campaignWorkspaceSettings.service');
const { resolveModeStateForScope } = require('./campaignMode.service');
const { assignmentClinics } = require('./campaignWorkspaceAssignment.service');
const { setupAssignmentCandidates, campaignKey } = require('./campaignWorkspaceSharedAccount.service');
const { CAPI, signalTarget, loadSignalAuthorizationReview } = require('./campaignWorkspaceSignalAuthorization.service');
const { campaignSupportsCapiEvent } = require('./campaignWorkspaceCapiPreparation.service');
const { accountIncludes } = require('./campaignWorkspaceSignalPolicy.service');
const { loadOptimizationAuthorizationReview } = require('./campaignWorkspaceOptimizationAuthorization.service');
const { workspaceActivationAvailable, workspaceOptimizationEnabled } = require('../lib/campaignWorkspaceRollout');

const MODE_LABELS = {
  connect_only: 'Medición de interesados (leads)',
  guided_improvement: 'Optimiza',
  managed_service: 'Plan gestionado',
  managed_self: 'Gestión propia',
};

const accountKey = ({ provider, account_id }) => `${provider}:${account_id}`;

function verifiedCampaigns(checks) {
  return checks.filter(({ campaign, ready }) => ready === true && campaign.assigned && !campaign.paused
    && typeof campaign.campaign_id === 'string').map(({ campaign }) => campaign);
}

function verifiedMeasurementPlan({ accounts, checks, events = [], authorization = null, restrictToVerified = true }) {
  const campaigns = [];
  const covered = [];
  const destinations = [];
  const approved = new Map((authorization?.destinations || []).map(row => [accountKey(row), row]));
  const verified = verifiedCampaigns(checks);
  const testedGoogleCampaigns = restrictToVerified && events.includes('lead')
    ? checks.filter(row => row.googleFormTestVerified).map(({ campaign }) => campaign) : [];
  for (const account of accounts || []) {
    const key = accountKey(account);
    const destination = approved.get(key);
    const hasEvent = (campaign, event) => !!signalTarget(destination, campaign.clinicId, event, events, campaign.campaign_id)
      && (destination?.transport !== CAPI || campaignSupportsCapiEvent(campaign, event));
    const tested = testedGoogleCampaigns.filter(campaign => accountKey(campaign) === key && hasEvent(campaign, 'lead'));
    const candidates = [...verified, ...tested].filter(campaign => accountKey(campaign) === key && accountIncludes(account, campaign.campaign_id));
    const matched = candidates.filter(campaign => !events.length || events.some(event => hasEvent(campaign, event)));
    if (!matched.length) continue;
    const campaignIds = [...new Set(matched.map(row => row.campaign_id))].sort();
    covered.push(restrictToVerified || matched.length !== candidates.length
      ? { ...account, include_future: false, campaign_ids: campaignIds } : account);
    campaigns.push(...matched);
    if (!destination) continue;
    if (destination.transport !== CAPI) destinations.push(destination);
    else {
      const clinicDestinations = destination.clinic_destinations.map(target => ({ ...target,
        events: target.events.filter(event => matched.some(campaign => campaign.clinicId === target.clinic_id && hasEvent(campaign, event))),
      })).filter(target => target.events.length);
      destinations.push({ ...destination, clinic_destinations: clinicDestinations });
    }
  }
  return { accounts: covered, campaigns, authorization: destinations.length ? { ...authorization, destinations } : null };
}

function losesActiveCampaignCoverage(previous, selected, next) {
  if (previous?.status !== 'active' || !previous.signals?.enabled) return false;
  const selection = new Map(selected.map(account => [accountKey(account), account]));
  const planned = new Map(next.map(account => [accountKey(account), account]));
  return (previous.account_authorizations || []).some(account => {
    const current = selection.get(accountKey(account));
    if (!current) return false;
    const candidate = planned.get(accountKey(account));
    if (account.include_future && current.include_future) return candidate?.include_future !== true;
    const previousIds = account.include_future ? current.campaign_ids : account.campaign_ids || [];
    return previousIds.some(id => accountIncludes(current, id) && !accountIncludes(candidate, id));
  });
}

function assessCampaignPreparation(campaign, evidence = {}) {
  const base = { campaign, ready: false, action: 'review', reason: 'destination_unverified',
    title: 'Comprobar el destino', detail: 'Todavía no hemos confirmado dónde llegan los interesados de esta campaña.' };
  if (!campaign.assigned) return { ...base, action: 'assign', reason: 'clinic_required', title: 'Confirmar la clínica',
    detail: 'La cuenta es compartida. Confirma qué clínica debe recibir sus interesados.' };
  const nativeDestination = ['native', 'mixed'].includes(campaign.destination);
  if (campaign.destinationCheckedAt && (campaign.destinationComplete === false
    || !nativeDestination && evidence.reception?.state === 'unverified')) return { ...base,
    detail: 'La última comprobación no cubre todos los destinos de esta campaña. Revisa los destinos y formularios detectados.' };
  if (campaign.destination === 'native') return evidence.reception?.checked && evidence.reception.ready
    ? { ...base, ready: true, action: null, reason: null, title: 'Recepción comprobada', detail: evidence.reception.detail }
    : { ...base, action: 'native', reason: 'native_reception_unverified',
      title: evidence.reception?.state === 'pending_confirmation' ? 'Esperando un contacto' : 'Comprobar el formulario del anuncio',
      detail: evidence.reception?.detail || 'Conectar la cuenta publicitaria no confirma el acceso a sus formularios ni la llegada de interesados.' };
  if (!['web', 'mixed'].includes(campaign.destination)) return base;
  if (evidence.privacy?.checked !== true || evidence.privacy.ready !== true) {
    const pages = evidence.webPages || [];
    const detail = evidence.privacy?.detail || 'Comprueba la instalación y el consentimiento de las páginas de tus anuncios.';
    if (!pages.length || pages.some(page => ['installation_missing', 'capture_missing'].includes(page.status))) {
      return { ...base, action: 'web', reason: 'web_preparation_required', title: 'Preparar la web', detail };
    }
    const pending = pages.every(page => ['pending', 'verified'].includes(page.status));
    const privacy = pages.some(page => ['consent_unverified', 'legal_unverified'].includes(page.status));
    return { ...base, action: 'check_web', reason: 'web_landing_check_required',
      title: pending ? 'Páginas por comprobar' : privacy ? 'Revisar el aviso de privacidad' : 'Revisar las páginas del anuncio', detail };
  }
  if (evidence.webReception?.whatsappCaptureRequired) return { ...base, action: 'whatsapp',
    reason: 'web_whatsapp_capture_required', title: 'Activar captación por WhatsApp', detail: evidence.webReception.detail };
  if (evidence.webReception?.state === 'action_required') return { ...base, action: 'web',
    reason: 'web_capture_required', title: 'Activar la recepción web', detail: evidence.webReception.detail };
  if (campaign.destination === 'mixed' && evidence.nativeReception?.ready !== true) return { ...base, action: 'native',
    reason: 'native_reception_unverified',
    title: evidence.nativeReception?.state === 'pending_confirmation' ? 'Esperando un contacto' : 'Comprobar el formulario del anuncio',
    detail: evidence.nativeReception?.detail || 'La campaña también utiliza formularios nativos. Falta comprobar su recepción.' };
  if (evidence.reception?.checked !== true || evidence.reception.ready !== true) return { ...base, action: 'web',
    reason: 'web_reception_unverified', title: 'Comprobar si llegan contactos',
    detail: evidence.reception?.detail || 'Falta comprobar que los contactos de cada página de los anuncios aparecen en Interesados.',
    ...(campaign.provider === 'google_ads' && campaign.destination === 'web' && campaign.status === 'ENABLED'
      && !campaign.paused && campaign.destinationComplete === true && evidence.webReception?.configured === true
      && evidence.webPages?.length && evidence.webPages.every(page => page.status === 'verified' && (page.received || page.formProbe === 'verified'))
      ? { googleFormTestVerified: true } : {}) };
  return { ...base, ready: true, action: null, reason: null, title: 'Recepción comprobada', detail: evidence.reception.detail };
}

async function loadWorkspacePreparation({ models, scope, now = new Date(), transaction = null,
  loadInventory = loadWorkspaceInventory, loadEvidence = loadWebEvidence, resolveMode = resolveModeStateForScope,
  loadSignalReview = loadSignalAuthorizationReview, loadOptimizationReview = loadOptimizationAuthorizationReview }) {
  const where = settingScope(scope);
  const setting = await models.CampaignWorkspaceSetting.findOne({ where, raw: true, transaction });
  const intakeRecord = await models.IntakeConfig.findOne({ where: { assignment_scope: where.scope_type,
    [where.scope_type === 'group' ? 'group_id' : 'clinic_id']: where.scope_id }, raw: true, transaction });
  const inventory = await loadInventory({ models, scope, transaction });
  const selected = inventory.campaigns.filter(campaign => campaignIncluded(campaign, setting));
  // Paused and archived campaigns remain selected for reports. Their historical destinations do not block measurement setup.
  const campaigns = (setting?.preferences?.mode === 'measurement' ? selected.filter(campaign => !campaign.paused) : selected)
    .sort((a, b) => a.id.localeCompare(b.id));
  const inactive = selected.length - campaigns.length;
  const evidence = await loadEvidence({ models, campaigns, selectedClinics: inventory.selectedClinics, groups: inventory.groups, scope, now, transaction });
  const legacyScope = { assignment_scope: where.scope_type, clinic_id: where.scope_type === 'clinic' ? where.scope_id : null,
    group_id: scope.groupId || inventory.selectedClinics[0]?.grupoClinicaId || null, clinic_ids: scope.clinicIds };
  const existingMode = await resolveMode(legacyScope, {
    IntakeConfig: models.IntakeConfig, CampaignRequest: models.CampaignRequest, Clinica: models.Clinica, operators: Op, transaction,
  });
  const workspaceMode = setting?.activation?.schema_version === 2 && setting.activation.status === 'active'
    ? { measurement: 'connect_only', optimize: 'guided_improvement' }[setting.activation.mode] : null;
  const ownsIntakeMode = intakeRecord?.config?.campaigns?.workspace_policy?.setting_id === setting?.id
    && intakeRecord?.config?.campaigns?.active_mode === 'connect_only';
  const currentMode = workspaceMode && ownsIntakeMode ? workspaceMode : existingMode?.mode || workspaceMode;
  const checks = campaigns.map(campaign => {
    const observation = evidence.get(campaign.id);
    return { ...assessCampaignPreparation(campaign, observation), configurationScope: observation?.configurationScope || null,
      ...(observation?.nativePageCheckPending ? { nativePageCheckPending: true } : {}),
      ...(observation?.metaFormReception ? { metaFormReception: observation.metaFormReception } : {}),
      ...(observation?.webPages?.length ? { webPages: observation.webPages, webCheckPending: observation.webCheckPending } : {}) };
  });
  const assigned = checks.filter(row => row.campaign.assigned);
  const ready = assigned.filter(row => row.ready);
  const signalReview = await loadSignalReview({ models, scope, setting, now, transaction });
  const optimizationReview = await loadOptimizationReview({ models, scope, setting, campaigns, now, transaction, loadInventory: async () => inventory });
  const receptionReady = ready.length > 0 && ready.length === checks.length;
  let signalCoverage = null;
  let googleTested = 0;
  const preferences = setting?.preferences;
  const events = preferences?.mode === 'measurement' && preferences.signals?.enabled ? preferences.signals.events : [];
  if (events.length) {
    const authorization = signalReview.readyAuthorization || signalReview.authorization;
    const plan = verifiedMeasurementPlan({ accounts: setting.accounts, checks, events,
      authorization, restrictToVerified: !receptionReady });
    const matched = new Set(plan.campaigns.map(campaign => campaign.id));
    googleTested = checks.filter(row => row.googleFormTestVerified && matched.has(row.campaign.id)).length;
    if (!receptionReady || authorization?.destinations?.length && (plan.campaigns.length !== ready.length
      || plan.accounts.length !== authorization.destinations.length)) {
      signalCoverage = { campaignRefs: plan.campaigns.map(campaign => campaign.id),
        accounts: plan.accounts.map(({ provider, account_id }) => ({ provider, account_id })),
        wouldRemoveActiveCampaigns: losesActiveCampaignCoverage(setting.activation, setting.accounts, plan.accounts) };
    }
  }
  const partialReception = preferences?.mode === 'measurement' && !receptionReady && (ready.length || googleTested)
    ? { ready: ready.length, pending: checks.length - ready.length, signals: signalCoverage,
      ...(googleTested ? { googleTested } : {}) } : null;
  const body = {
    configuration: publicSettings(setting, scope),
    existing: currentMode ? { mode: currentMode, label: MODE_LABELS[currentMode] } : null,
    selectionConfirmed: !!setting?.accounts?.length,
    activationAvailable: workspaceActivationAvailable(where),
    optimizationAvailable: workspaceOptimizationEnabled(),
    optimization: optimizationReview.review,
    signals: signalReview.review,
    assignmentClinics: scope.groupId ? assignmentClinics(inventory.selectedClinics) : [],
    campaigns: checks,
    counts: { total: checks.length, assigned: assigned.length, ready: ready.length, unassigned: checks.length - assigned.length },
    receptionReady,
    ...(partialReception ? { partialReception } : {}),
    ...(receptionReady && signalCoverage ? { partialSignalCoverage: signalCoverage } : {}),
  };
  // Bind review screens to the settings and evidence they actually displayed, not browser flags.
  const installations = campaigns.map(campaign => evidence.get(campaign.id)?.installationRevision || null);
  const { campaign_landing_checks: _landingChecks, ...intakeConfig } = intakeRecord?.config || {};
  const installation = intakeRecord ? { ...intakeRecord, config: intakeConfig } : null;
  // Availability of the optional Meta access check can differ inside the activation transaction.
  const approvalSignals = { ...body.signals, accounts: (body.signals.accounts || []).map(account => {
    if (account.error !== 'workspace_signal_rollout_pending') return account;
    const { meta_check_available: _available, meta_check_pending: _pending, retry_at: _retry, ...review } = account;
    return { ...review, status: 'pending' };
  }) };
  const approvalBody = { ...body, signals: approvalSignals,
    campaigns: checks.map(({ webPages, nativePageCheckPending: _nativePageCheck, metaFormReception: _metaFormReception, ...check }) => ({ ...check,
    ...(webPages ? { webPages: webPages.map(({ contactActions: _inventory, attributed: _attribution,
      formCaptureDisabled: _captureDiagnostic, ...page }) => page) } : {}),
  })) };
  const revision = crypto.createHash('sha256').update(JSON.stringify([approvalBody, installation, installations,
    signalReview.readyAuthorization || signalReview.authorization || null, optimizationReview.authorization || null])).digest('hex');
  const assignments = preferences?.mode === 'measurement' && setting.accounts?.length
    ? await setupAssignmentCandidates({ models, scope, campaigns, clinics: inventory.selectedClinics, accounts: inventory.accounts || [], now, transaction }) : new Map();
  return { success: true, revision, checkedAt: now.toISOString(), ...body,
    ...(assignments.size ? { campaigns: checks.map(item => ({ ...item, automaticAssignment: assignments.has(campaignKey(item.campaign)) })) } : {}),
    counts: inactive ? { ...body.counts, inactive } : body.counts };
}

module.exports = { assessCampaignPreparation, loadWorkspacePreparation, verifiedCampaigns, verifiedMeasurementPlan, losesActiveCampaignCoverage };
