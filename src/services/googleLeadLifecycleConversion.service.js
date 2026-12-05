'use strict';

const db = require('../../models');
const { CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const {
  normalizeGoogleConsent,
} = require('./googleAdsConversionUpload.service');
const { maybeUploadCampaignGoogleConversion: maybeUploadGoogleConversion } = require('./campaignWorkspaceGoogleConversion.service');

function positiveInt(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function clean(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function groupConfigCoversClinic(configRecord, clinicId) {
  const normalizedClinicId = positiveInt(clinicId);
  if (!normalizedClinicId) return false;
  const locations = Array.isArray(configRecord?.config?.locations)
    ? configRecord.config.locations
    : [];
  return locations.some((location) => (
    positiveInt(location?.id ?? location?.clinic_id) === normalizedClinicId
  ));
}

async function resolveLeadIntakeConfig({ lead, clinicId, dependencies = {} }) {
  const IntakeConfig = dependencies.IntakeConfig || db.IntakeConfig;
  const Clinica = dependencies.Clinica || db.Clinica;
  const query = dependencies.transaction ? { transaction: dependencies.transaction } : {};
  const normalizedClinicId = positiveInt(clinicId ?? lead?.clinica_id);
  let groupId = positiveInt(lead?.grupo_clinica_id);

  if (!groupId && normalizedClinicId && Clinica) {
    const clinic = await Clinica.findOne({
      where: { id_clinica: normalizedClinicId },
      attributes: ['grupoClinicaId'],
      raw: true,
      ...query,
    });
    groupId = positiveInt(clinic?.grupoClinicaId);
  }

  let groupConfig = null;
  if (groupId) {
    groupConfig = await IntakeConfig.findOne({
      where: { group_id: groupId, assignment_scope: 'group' },
      raw: true,
      ...query,
    });
  }
  let clinicConfig = null;
  if (normalizedClinicId) {
    clinicConfig = await IntakeConfig.findOne({
      where: { clinic_id: normalizedClinicId, assignment_scope: 'clinic' },
      raw: true,
      ...query,
    });
  }

  // Group web measurement is shared only with the clinics explicitly listed
  // in config.locations. Falling back to the group merely because the clinic
  // belongs to it can route a French/independent clinic's offline milestone to
  // another advertiser account.
  const config = groupConfigCoversClinic(groupConfig, normalizedClinicId)
    ? groupConfig
    : clinicConfig;

  return { config, clinicId: normalizedClinicId, groupId };
}

function buildLifecycleConversionPayload({
  lead,
  eventName,
  eventId,
  value,
  valueProvenance = null,
  valueIsFallback = null,
  currency = 'EUR',
  occurredAt = new Date(),
}) {
  const consent = lead?.consentimiento_canal && typeof lead.consentimiento_canal === 'object'
    ? lead.consentimiento_canal
    : null;
  return {
    eventName,
    eventId,
    customData: {
      gclid: clean(lead?.gclid),
      gbraid: clean(lead?.gbraid),
      wbraid: clean(lead?.wbraid),
      client_id: clean(lead?.ga_client_id),
      customer_id: clean(lead?.google_ads_customer_id),
      campaign_id: clean(lead?.google_ads_campaign_id),
      ...(value !== undefined && value !== null ? { value } : {}),
      ...(valueProvenance ? { value_provenance: clean(valueProvenance) } : {}),
      ...(typeof valueIsFallback === 'boolean' ? { value_is_fallback: valueIsFallback } : {}),
      currency,
      conversion_time: occurredAt,
      consent,
    },
    userData: {
      email: clean(lead?.email),
      phone: clean(lead?.telefono),
      name: clean(lead?.nombre),
    },
    consent,
  };
}

async function maybeUploadLeadLifecycleConversion({
  lead,
  eventName,
  eventId,
  clinicId = null,
  value,
  valueProvenance = null,
  valueIsFallback = null,
  currency = 'EUR',
  occurredAt = new Date(),
  dependencies = {},
} = {}) {
  if (!lead || !eventName || !eventId) {
    return { sent: false, reason: 'lead_event_required' };
  }

  if (await require('../lib/lead-request-purpose').isPatientCareRequest(lead, { models: dependencies.models })) {
    return { sent: false, reason: 'patient_care_request' };
  }

  if (lead.external_source === 'google_lead_form') {
    const native = dependencies.nativeGoogleUpload
      || require('./campaignWorkspaceGoogleNative.service').maybeUploadNativeGoogleLifecycleConversion;
    return native({ leadId: lead.id, clinicId: clinicId ?? lead.clinica_id, eventName, eventId, occurredAt,
      crmEventSource: CRM_MILESTONE_SOURCE }, dependencies);
  }

  const resolved = await resolveLeadIntakeConfig({ lead, clinicId, dependencies });
  const configObject = resolved.config?.config && typeof resolved.config.config === 'object'
    ? resolved.config.config
    : {};
  const googleAdsConfig = configObject.google_ads || null;
  if (!resolved.config) {
    return { sent: false, reason: 'intake_google_config_missing' };
  }

  const payload = buildLifecycleConversionPayload({
    lead,
    eventName,
    eventId,
    value,
    valueProvenance,
    valueIsFallback,
    currency,
    occurredAt,
  });
  const consentModeEnabled = configObject.features?.consent_mode_enabled === true;
  const consentStatus = normalizeGoogleConsent(payload.consent);
  const allowUpload = !consentModeEnabled || consentStatus === 'GRANTED';
  const upload = dependencies.maybeUploadGoogleConversion || maybeUploadGoogleConversion;

  return upload({
    cfgRecord: resolved.config,
    googleAdsConfig,
    ...payload,
    crmEventSource: CRM_MILESTONE_SOURCE,
    clinicId: resolved.clinicId,
    groupId: resolved.groupId,
    assignmentScope: resolved.config.assignment_scope === 'group' ? 'group' : 'clinic',
    allowUpload,
    consentModeEnabled,
    ...(dependencies.workspaceLegacyFallback ? { dependencies: { legacyCapture: true } } : {}),
  });
}

module.exports = {
  buildLifecycleConversionPayload,
  groupConfigCoversClinic,
  maybeUploadLeadLifecycleConversion,
  resolveLeadIntakeConfig,
};
