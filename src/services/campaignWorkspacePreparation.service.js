'use strict';

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const { loadWorkspaceInventory, loadWebEvidence } = require('./campaignWorkspace.service');
const { settingScope, campaignIncluded, publicSettings } = require('./campaignWorkspaceSettings.service');
const { resolveModeStateForScope } = require('./campaignMode.service');
const { assignmentClinics } = require('./campaignWorkspaceAssignment.service');
const { loadSignalAuthorizationReview } = require('./campaignWorkspaceSignalAuthorization.service');
const { loadOptimizationAuthorizationReview } = require('./campaignWorkspaceOptimizationAuthorization.service');

const MODE_LABELS = {
  connect_only: 'Medición de interesados (leads)',
  guided_improvement: 'Optimiza',
  managed_service: 'Plan gestionado',
  managed_self: 'Gestión propia',
};

function assessCampaignPreparation(campaign, evidence = {}) {
  const base = { campaign, ready: false, action: 'review', reason: 'destination_unverified',
    title: 'Comprobar el destino', detail: 'Todavía no hemos confirmado dónde llegan los interesados de esta campaña.' };
  if (!campaign.assigned) return { ...base, action: 'assign', reason: 'clinic_required', title: 'Confirmar la clínica',
    detail: 'La cuenta es compartida. Confirma qué clínica debe recibir sus interesados.' };
  if (campaign.destinationCheckedAt && (campaign.destinationComplete === false || evidence.reception?.state === 'unverified')) return { ...base,
    detail: 'La última comprobación no cubre todos los destinos de esta campaña. Revisa los destinos y formularios detectados.' };
  if (campaign.destination === 'native') return evidence.reception?.checked && evidence.reception.ready
    ? { ...base, ready: true, action: null, reason: null, title: 'Recepción comprobada', detail: evidence.reception.detail }
    : { ...base, action: 'native', reason: 'native_reception_unverified', title: 'Comprobar el formulario de la plataforma',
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
  if (evidence.webReception?.state === 'action_required') return { ...base, action: 'web',
    reason: 'web_capture_required', title: 'Activar la recepción web', detail: evidence.webReception.detail };
  if (campaign.destination === 'mixed' && evidence.nativeReception?.ready !== true) return { ...base, action: 'native',
    reason: 'native_reception_unverified', title: 'Comprobar el formulario de la plataforma',
    detail: evidence.nativeReception?.detail || 'La campaña también utiliza formularios nativos. Falta comprobar su recepción.' };
  if (evidence.reception?.checked !== true || evidence.reception.ready !== true) return { ...base, action: 'web',
    reason: 'web_reception_unverified', title: 'Comprobar si llegan contactos',
    detail: evidence.reception?.detail || 'Falta comprobar que los contactos de cada página de los anuncios aparecen en Interesados.' };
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
      ...(observation?.webPages?.length ? { webPages: observation.webPages, webCheckPending: observation.webCheckPending } : {}) };
  });
  const assigned = checks.filter(row => row.campaign.assigned);
  const ready = assigned.filter(row => row.ready);
  const signalReview = await loadSignalReview({ models, scope, setting, now, transaction });
  const optimizationReview = await loadOptimizationReview({ models, scope, setting, campaigns, now, transaction, loadInventory: async () => inventory });
  const body = {
    configuration: publicSettings(setting, scope),
    existing: currentMode ? { mode: currentMode, label: MODE_LABELS[currentMode] } : null,
    selectionConfirmed: !!setting?.accounts?.length,
    activationAvailable: process.env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED === 'true',
    optimizationAvailable: process.env.CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED === 'true',
    optimization: optimizationReview.review,
    signals: signalReview.review,
    assignmentClinics: scope.groupId ? assignmentClinics(inventory.selectedClinics) : [],
    campaigns: checks,
    counts: { total: checks.length, assigned: assigned.length, ready: ready.length, unassigned: checks.length - assigned.length },
    receptionReady: assigned.length > 0 && assigned.every(row => row.ready),
  };
  // Bind review screens to the settings and evidence they actually displayed, not browser flags.
  const installations = campaigns.map(campaign => evidence.get(campaign.id)?.installationRevision || null);
  const { campaign_landing_checks: _landingChecks, ...intakeConfig } = intakeRecord?.config || {};
  const installation = intakeRecord ? { ...intakeRecord, config: intakeConfig } : null;
  const revision = crypto.createHash('sha256').update(JSON.stringify([body, installation, installations,
    signalReview.readyAuthorization || signalReview.authorization || null, optimizationReview.authorization || null])).digest('hex');
  return { success: true, revision, checkedAt: now.toISOString(), ...body,
    counts: inactive ? { ...body.counts, inactive } : body.counts };
}

module.exports = { assessCampaignPreparation, loadWorkspacePreparation };
