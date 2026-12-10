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
const { workspaceSelectionActivationAvailable, workspaceOptimizationEnabled } = require('../lib/campaignWorkspaceRollout');
const { groupWebsiteRoutes, groupWebsiteParts } = require('./campaignWorkspaceGroupWeb.service');
const { loadLandingInstallations } = require('./campaignWorkspaceLandingChecks.service');

const MODE_LABELS = {
  connect_only: 'Medición de interesados (leads)',
  guided_improvement: 'Optimiza',
  managed_service: 'Plan gestionado',
  managed_self: 'Gestión propia',
};

const accountKey = ({ provider, account_id }) => `${provider}:${account_id}`;

function verifiedCampaigns(checks) {
  return checks.filter(({ campaign, ready }) => ready === true && (campaign.assigned || campaign.groupClinicIds?.length) && !campaign.paused
    && typeof campaign.campaign_id === 'string').map(({ campaign }) => campaign);
}

function canPreserveGoogleAuthorization(previous, account, destination) {
  if (account.provider !== 'google_ads' || !destination || previous?.schema_version !== 2
    || previous.mode !== 'measurement' || previous.status !== 'active' || !previous.signals?.enabled) return false;
  const saved = previous.signals.authorization?.destinations?.find(row => accountKey(row) === accountKey(account));
  if (!saved || !/^[a-f0-9]{64}$/.test(saved.grant_fingerprint || '')
    || saved.grant_fingerprint !== destination.grant_fingerprint || saved.connection_id !== destination.connection_id
    || (saved.login_customer_id || null) !== (destination.login_customer_id || null)) return false;
  const actions = rows => (rows || []).map(row => [row.event, row.destination_id]).sort();
  return JSON.stringify(actions(saved.events)) === JSON.stringify(actions(destination.events));
}

function verifiedMeasurementPlan({ accounts, checks, events = [], authorization = null, restrictToVerified = true, previous = null }) {
  const campaigns = [];
  const covered = [];
  const destinations = [];
  const approved = new Map((authorization?.destinations || []).map(row => [accountKey(row), row]));
  const sharedSites = new Map(checks.filter(row => row.sharedSites?.length).map(row => [row.campaign.id, row.sharedSites]));
  const verified = verifiedCampaigns(checks);
  const testedGoogleCampaigns = restrictToVerified && events.includes('lead')
    ? checks.filter(row => row.googleFormTestVerified).map(({ campaign }) => campaign) : [];
  for (const account of accounts || []) {
    const key = accountKey(account);
    const destination = approved.get(key);
    const hasEvent = (campaign, event) => !!signalTarget(destination, campaign.clinicId, event, events, campaign.campaign_id)
      && (destination?.transport !== CAPI || campaignSupportsCapiEvent(campaign, event));
    const tested = testedGoogleCampaigns.filter(campaign => accountKey(campaign) === key && hasEvent(campaign, 'lead'));
    const savedAccount = canPreserveGoogleAuthorization(previous, account, destination)
      ? previous.account_authorizations?.find(row => accountKey(row) === key) : null;
    // Rechecking a landing can temporarily hide its proof. Keep the existing,
    // unchanged Google destination while reviewing an expansion of coverage.
    const retained = savedAccount ? checks.map(row => row.campaign).filter(campaign => campaign.assigned
      && campaign.status === 'ENABLED' && !campaign.paused && accountIncludes(savedAccount, campaign.campaign_id)) : [];
    const included = [...verified, ...tested, ...retained].filter(campaign => accountKey(campaign) === key
      && accountIncludes(account, campaign.campaign_id) && (campaign.assigned || sharedSites.has(campaign.id)));
    const candidates = [...new Map(included.map(row => [row.campaign_id, row])).values()];
    const matched = candidates.filter(campaign => !events.length || events.some(event => hasEvent(campaign, event)));
    if (!matched.length) continue;
    const campaignIds = [...new Set(matched.map(row => row.campaign_id))].sort();
    covered.push(restrictToVerified || matched.length !== candidates.length
      ? { ...account, include_future: false, campaign_ids: campaignIds } : account);
    campaigns.push(...matched);
    if (!destination) continue;
    if (destination.transport !== CAPI) {
      const shared = matched.filter(row => sharedSites.has(row.id)).map(campaign => ({
        campaign_id: campaign.campaign_id, clinics: sharedSites.get(campaign.id),
      }));
      destinations.push(shared.length ? { ...destination, shared_web_campaigns: shared } : destination);
    }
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
  if (campaign.googleDynamicDestinations) {
    const observed = campaign.googleDynamicDestinations === 'observed';
    const details = {
      pending: 'ClinicaClick comprobará qué páginas ha usado Google.',
      no_clicks: 'Google aún no muestra páginas con clics en los últimos 7 días.',
      unresolved: 'Las páginas del informe de Google requieren una revisión adicional.',
      unavailable: 'Aún no hemos podido consultar las páginas utilizadas.',
    };
    return { ...base, title: observed ? 'Destinos de Google Ads' : 'Google puede elegir otras páginas',
      detail: observed ? 'Mostramos las páginas configuradas y las que recibieron clics en los últimos 7 días. Google puede usar otras páginas.'
        : details[campaign.googleDynamicDestinations] };
  }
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
      && evidence.webPages?.length && evidence.webPages.every(page => page.status === 'verified'
        && (page.received || page.formProbe === 'verified' || page.bookingFormReceived === true))
      ? { googleFormTestVerified: true } : {}) };
  return { ...base, ready: true, action: null, reason: null, title: 'Recepción comprobada', detail: evidence.reception.detail };
}

function assessSharedGoogleCampaign(campaign, parts, installations, evidence) {
  const sites = parts.map(part => ({ part, observation: evidence.get(part.id), check: assessCampaignPreparation(part, evidence.get(part.id)),
    record: installations.get(part.clinicId)?.record }));
  const pages = new Map();
  for (const { part, observation, record } of sites) {
    const groupWebsite = record?.assignment_scope === 'group';
    for (const page of observation?.webPages || []) {
      const key = `${groupWebsite ? `group:${record.id}` : `clinic:${part.clinicId}`}:${page.url}`;
      const previous = pages.get(key);
      if (!previous || !previous.attributed && (page.attributed || !previous.received && page.received)) {
        pages.set(key, { ...page, clinicId: part.clinicId, ...(groupWebsite ? { groupWebsite: true } : {}) });
      }
    }
  }
  const webPages = [...pages.values()];
  const configured = sites.length > 1 && sites.every(({ record, observation }) =>
    record?.config?.features?.consent_mode_enabled === true && observation?.webReception?.configured === true
    && observation?.webPages?.length > 0 && observation.webPages.every(page => page.status === 'verified'));
  const ready = configured && sites.every(({ check }) => check.ready);
  const googleFormTestVerified = configured && !ready && sites.every(({ check, observation }) =>
    check.ready || check.googleFormTestVerified || observation.webPages.some(page => page.formProbe === 'verified' || page.received));
  const sharedSites = ready || googleFormTestVerified ? sites.map(({ part, record }) => ({
    clinic_id: part.clinicId, record_id: Number(record.id),
  })) : [];
  return { campaign, ready, action: ready ? null : 'check_web', reason: ready ? null : 'shared_web_reception_pending',
    title: ready ? 'Recepción comprobada' : googleFormTestVerified ? 'Formularios comprobados' : 'Comprobar las webs de las clínicas',
    detail: webPages.some(page => page.groupWebsite) ? 'Cada contacto llega a la clínica que lo atiende.' : 'Cada web envía los interesados a su clínica.',
    configurationScope: null, webPages, sharedSites,
    webCheckPending: sites.some(({ observation }) => observation?.webCheckPending === true),
    ...(googleFormTestVerified ? { googleFormTestVerified: true } : {}) };
}

async function loadWorkspacePreparation({ models, scope, now = new Date(), transaction = null,
  loadInventory = loadWorkspaceInventory, loadEvidence = loadWebEvidence, resolveMode = resolveModeStateForScope,
  loadSignalReview = loadSignalAuthorizationReview, loadOptimizationReview = loadOptimizationAuthorizationReview,
  loadInstallations = loadLandingInstallations }) {
  const where = settingScope(scope);
  const setting = await models.CampaignWorkspaceSetting.findOne({ where, raw: true, transaction });
  const intakeRecord = await models.IntakeConfig.findOne({ where: { assignment_scope: where.scope_type,
    [where.scope_type === 'group' ? 'group_id' : 'clinic_id']: where.scope_id }, raw: true, transaction });
  const groupMeasurement = !!scope.groupId && setting?.preferences?.mode === 'measurement';
  const inventory = await loadInventory({ models, scope, transaction, includeReportInventory: groupMeasurement });
  const selected = inventory.campaigns.filter(campaign => campaignIncluded(campaign, setting));
  // Paused and archived campaigns remain selected for reports. Their historical destinations do not block measurement setup.
  const campaigns = (setting?.preferences?.mode === 'measurement' ? selected.filter(campaign => !campaign.paused) : selected)
    .sort((a, b) => a.id.localeCompare(b.id));
  const inactive = selected.length - campaigns.length;
  const installations = groupMeasurement && inventory.inventory?.length
    ? await loadInstallations({ models, selectedClinics: inventory.selectedClinics, groups: inventory.groups, transaction }) : null;
  const shared = installations ? groupWebsiteRoutes({ scope, inventory, installations, settings: [setting], now }) : new Map();
  const sharedParts = new Map(campaigns.filter(row => shared.has(row.id)).map(campaign => [
    campaign.id, groupWebsiteParts(campaign, shared.get(campaign.id)),
  ]));
  const evidence = await loadEvidence({ models, campaigns: [...campaigns, ...[...sharedParts.values()].flat()],
    selectedClinics: inventory.selectedClinics, groups: inventory.groups, scope, now, transaction, installations });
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
    if (shared.has(campaign.id)) {
      return assessSharedGoogleCampaign({ ...campaign, groupClinicIds: shared.get(campaign.id).clinicIds },
        sharedParts.get(campaign.id), installations, evidence);
    }
    const observation = evidence.get(campaign.id);
    return { ...assessCampaignPreparation(campaign, observation), configurationScope: observation?.configurationScope || null,
      ...(observation?.nativePageCheckPending ? { nativePageCheckPending: true } : {}),
      ...(observation?.metaFormReception ? { metaFormReception: observation.metaFormReception } : {}),
      ...(observation?.webPages?.length ? { webPages: observation.webPages, webCheckPending: observation.webCheckPending } : {}) };
  });
  const assigned = checks.filter(row => row.campaign.assigned || row.campaign.groupClinicIds?.length);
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
      authorization, restrictToVerified: !receptionReady, previous: setting.activation });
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
    activationAvailable: workspaceSelectionActivationAvailable(where, setting?.accounts),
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
  const installationRevisions = campaigns.flatMap(campaign => (sharedParts.get(campaign.id) || [campaign])
    .map(part => evidence.get(part.id)?.installationRevision || null));
  const { campaign_landing_checks: _landingChecks, ...intakeConfig } = intakeRecord?.config || {};
  const installation = intakeRecord ? { ...intakeRecord, config: intakeConfig } : null;
  // Availability of the optional Meta access check can differ inside the activation transaction.
  const approvalSignals = { ...body.signals, accounts: (body.signals.accounts || []).map(({ meta_clinics: _clinics, ...account }) => {
    if (account.error !== 'workspace_signal_rollout_pending') return account;
    const { meta_check_available: _available, meta_check_pending: _pending, retry_at: _retry, ...review } = account;
    return { ...review, status: 'pending' };
  }) };
  const approvalBody = { ...body, signals: approvalSignals,
    campaigns: checks.map(({ webPages, nativePageCheckPending: _nativePageCheck, metaFormReception: _metaFormReception, ...check }) => ({ ...check,
    ...(webPages ? { webPages: webPages.map(({ contactActions: _inventory, attributed: _attribution,
      formCaptureDisabled: _captureDiagnostic, ...page }) => page) } : {}),
  })) };
  const revision = crypto.createHash('sha256').update(JSON.stringify([approvalBody, installation, installationRevisions,
    signalReview.readyAuthorization || signalReview.authorization || null, optimizationReview.authorization || null])).digest('hex');
  const assignments = preferences?.mode === 'measurement' && setting.accounts?.length
    ? await setupAssignmentCandidates({ models, scope, campaigns, clinics: inventory.selectedClinics, accounts: inventory.accounts || [], now, transaction }) : new Map();
  return { success: true, revision, checkedAt: now.toISOString(), ...body,
    ...(assignments.size ? { campaigns: checks.map(item => ({ ...item, automaticAssignment: assignments.has(campaignKey(item.campaign)) })) } : {}),
    counts: inactive ? { ...body.counts, inactive } : body.counts };
}

module.exports = { assessCampaignPreparation, loadWorkspacePreparation, verifiedCampaigns, verifiedMeasurementPlan, losesActiveCampaignCoverage };
