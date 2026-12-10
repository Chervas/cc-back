'use strict';

const { createHash } = require('node:crypto');
const { Op } = require('sequelize');
const { loadSignalRoutingScope, resolveWorkspaceSignalRoute } = require('./campaignWorkspaceSignalRouting.service');
const { signalTarget } = require('./campaignWorkspaceSignalAuthorization.service');
const { CRM_MILESTONE_SOURCE, workspaceSignalDecision } = require('./campaignWorkspaceSignalPolicy.service');
const { extractGoogleLeadIdentity } = require('../lib/google-lead-routing');
const { metaWebDestinationKey, resolveMetaWebSignalContext } = require('./campaignWorkspaceMetaWeb.service');
const { resolveWorkspaceGoogleWebContext, googleWebAuthorizationKey,
  maybeUploadCampaignGoogleConversion } = require('./campaignWorkspaceGoogleConversion.service');
const { googleClickMeasurementGranted, selectClickId, normalizeGoogleConsent,
  normalizeExplicitAdUserDataConsent, normalizeExplicitAdPersonalizationConsent } = require('./googleAdsConversionUpload.service');
const { resolveMetaWebLeadIdentity } = require('./leadAdvertisingIdentity.service');
const { isPatientCareRequest } = require('../lib/lead-request-purpose');
const { workspaceSignalWorkerEnabled } = require('../lib/campaignWorkspaceRollout');
const { CARE_EVENT_FIELDS, googleAppointmentId, matchesGoogleCareEvent,
  googleArrivalDeliverySchedule } = require('../lib/google-appointment-milestone');
const { confirmedTreatmentValue, waitForTreatmentPayment, TREATMENT_MAX_ATTEMPTS,
  PAYMENT_PENDING, PAYMENT_CHANGED } = require('./googleTreatmentValue.service');

const JOB_TYPE = 'campaign_web_signal';
const ORIGIN = 'campaign_web_intake';
const MAX_AGE_MS = 7 * 86400000;
const EVENTS = ['Lead', 'Contact'];
const GOOGLE_WEB_EVENTS = { callback_requested: 'tel_modal', whatsapp_received: 'whatsapp_dm' };
const PROVIDERS = ['google_ads', 'meta_ads'];
const NATIVE_SOURCES = ['meta_leadgen', 'google_lead_form'];
const QUALIFYING_APPOINTMENTS = ['pendiente', 'info_enviada', 'info_confirmada', 'recordatorio_enviado',
  'recordatorio_confirmado', 'cambio_solicitado', 'reprogramada', 'ha_acudido', 'en_atencion', 'completada'];
const FIELDS = ['id', 'clinica_id', 'grupo_clinica_id', 'channel', 'source', 'source_detail', 'external_source', 'archived_at', 'status_lead', 'consentimiento_canal',
  'created_at', 'event_id', 'email', 'telefono', 'user_agent', 'page_url', 'landing_url', 'gclid', 'gbraid', 'wbraid',
  'ga_client_id', 'google_ads_customer_id', 'google_ads_campaign_id'];
const positive = value => Number.isSafeInteger(value) && value > 0;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const checkedHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = code => { throw Object.assign(Error(code), { code }); };

function googleAttribution(lead) {
  return { customer_id: lead.google_ads_customer_id || null, campaign_id: lead.google_ads_campaign_id || null,
    gclid: lead.gclid || null, gbraid: lead.gbraid || null, wbraid: lead.wbraid || null, client_id: lead.ga_client_id || null };
}

function isGoogleWebLead(lead) {
  if (!lead || NATIVE_SOURCES.includes(lead.external_source)) return false;
  const data = googleAttribution(lead);
  return Boolean(lead.source === 'google_ads' || data.gclid || data.gbraid || data.wbraid || data.customer_id && data.campaign_id);
}

function googleLeadConsentGranted(lead) {
  const consent = lead.consentimiento_canal;
  if (normalizeGoogleConsent(consent) === 'GRANTED') return true;
  const attribution = googleAttribution(lead);
  return googleClickMeasurementGranted(consent) && !!selectClickId(attribution)
    && Boolean(attribution.customer_id && attribution.campaign_id);
}

function webOrigin(lead) {
  try {
    const url = new URL(lead.page_url || lead.landing_url);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

function sourceKey(lead, provider) {
  // Keep the accepted form identity stable across delayed processing without copying its contents to JobRequests.
  const consent = lead.consentimiento_canal;
  return hash([lead.event_id ? String(lead.event_id) : null, Math.floor(+new Date(lead.created_at) / 1000),
    lead.source || null, lead.external_source || null, lead.email || null, lead.telefono || null,
    normalizeGoogleConsent(consent), normalizeExplicitAdUserDataConsent(consent), normalizeExplicitAdPersonalizationConsent(consent),
    provider === 'meta_ads' ? [webOrigin(lead), lead.user_agent || null] : googleAttribution(lead),
    ...(provider === 'google_ads' && googleClickMeasurementGranted(consent) ? ['google-click-measurement'] : [])]);
}

function metaAuthorizationKey(route, identity) {
  return hash([metaWebDestinationKey(route, identity), route.authorization.policyRefs]);
}

function capturedAuthorization(scope, provider, clinicId, eventName, { accountId, campaignId }, crmEventSource = null) {
  const mandates = scope.settings.filter(row => row.activation && row.activation.schema_version !== 1);
  if (!mandates.length || scope.settings.some(row => row.activation?.schema_version === 1)) return null;
  const accounts = accountId ? [accountId] : [...new Set(mandates.flatMap(row => row.accounts || [])
    .filter(row => row.provider === provider).map(row => row.account_id))];
  const matches = [];
  for (const id of accounts) {
    const bindings = [];
    for (const setting of mandates) {
      const { activation } = setting;
      const policy = workspaceSignalDecision({ setting, provider, accountId: id, campaignId, clinicId, eventName, crmEventSource });
      if (!policy.allowed || activation.schema_version !== 2 || typeof setting.id !== 'string' || !positive(setting.version)) break;
      const authorization = activation.signals.authorization;
      if (!Array.isArray(authorization?.destinations) || !Array.isArray(authorization.clinic_ids)
        || !authorization.clinic_ids.includes(clinicId)) break;
      const destinations = authorization.destinations.filter(item => item?.provider === provider && item.account_id === id);
      if (destinations.length !== 1) break;
      const target = signalTarget(destinations[0], clinicId, eventName, activation.signals.events, campaignId);
      if (!target || !positive(destinations[0].connection_id) || !checkedHash(destinations[0].grant_fingerprint)) break;
      bindings.push([setting.id, setting.version, setting.scope_type, setting.scope_id, target.destinationId,
        target.capiRevision || null, destinations[0].connection_id, destinations[0].grant_fingerprint,
        destinations[0].login_customer_id || null]);
    }
    if (bindings.length === mandates.length) {
      matches.push(hash([provider, clinicId, id, campaignId, eventName, bindings.sort((a, b) => a[0].localeCompare(b[0]))]));
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function expectedDenial(error) {
  return /^(?:(?:workspace_|meta_broker_)[a-z0-9_]{1,70}|meta_ads_sync_disabled|broker_cohort_disabled|scope_denied|asset_revoked|meta_credential_renewal_required)$/.test(error?.code || '');
}

async function prepareWebSignals({ models, lead, recordId, metaIdentity, eventName, googleContactEvent, transaction = null,
  loadScope = loadSignalRoutingScope }) {
  const clinicId = Number(lead.clinica_id);
  if (!positive(clinicId)) return null;
  let scope;
  try { scope = await loadScope({ models, clinicId, transaction }); }
  catch { return { requests: [], reviewFailed: true }; }
  if (!scope.settings.some(row => row.activation && row.activation.schema_version !== 1)) return null;
  const plan = { requests: [], reviewFailed: false };
  if (!EVENTS.includes(eventName) || !positive(Number(recordId)) || NATIVE_SOURCES.includes(lead.external_source)) return plan;
  // The receiving process reads the saved mandate. Provider credentials and live grant checks belong to the worker.
  const bind = (provider, identity, event = eventName) => {
    const key = capturedAuthorization(scope, provider, clinicId, event, identity);
    if (!key) return false;
    plan.requests.push({ provider, eventName: event, clinicId, recordId: Number(recordId), authorizationKey: key });
    return true;
  };
  if (metaIdentity && webOrigin(lead) && normalizeGoogleConsent(lead.consentimiento_canal) === 'GRANTED') {
    bind('meta_ads', { accountId: metaIdentity.account_id, campaignId: metaIdentity.campaign_id });
  }
  if (isGoogleWebLead(lead) && googleLeadConsentGranted(lead)) {
    const identity = extractGoogleLeadIdentity(googleAttribution(lead));
    const account = { accountId: identity.customerId, campaignId: identity.campaignId };
    const dedicated = eventName === 'Contact' && Object.hasOwn(GOOGLE_WEB_EVENTS, googleContactEvent)
      && lead.source_detail === GOOGLE_WEB_EVENTS[googleContactEvent];
    if (!dedicated || !bind('google_ads', account, googleContactEvent)) bind('google_ads', account);
  }
  return plan;
}

async function enqueueGoogleWebMilestone({ lead, eventName, eventId, occurredAt, crmEventSource, deliverAfter }, dependencies = {}) {
  if (!isGoogleWebLead(lead) || !workspaceSignalWorkerEnabled('google_ads', dependencies.env)) return null;
  const models = dependencies.models || require('../../models');
  const { transaction = null } = dependencies;
  try {
    const clinicId = Number(lead.clinica_id);
    if (crmEventSource !== CRM_MILESTONE_SOURCE) fail('workspace_crm_milestone_required');
    const date = (dependencies.now || (() => new Date()))();
    const milestone = require('./googleLeadLifecycleJob.service').milestone({
      leadId: Number(lead.id), clinicId, eventName, eventId, occurredAt,
    }, date);
    const scope = await (dependencies.loadScope || loadSignalRoutingScope)({ models, clinicId, transaction });
    if (!scope.settings.some(row => row.activation && row.activation.schema_version !== 1)) return null;
    if (!googleLeadConsentGranted(lead)) fail('workspace_google_crm_consent_required');
    const identity = extractGoogleLeadIdentity(googleAttribution(lead));
    const authorizationKey = capturedAuthorization(scope, 'google_ads', clinicId, eventName,
      { accountId: identity.customerId, campaignId: identity.campaignId }, crmEventSource);
    if (!authorizationKey) fail('workspace_google_crm_authorization_required');
    const { config } = await require('./googleLeadLifecycleConversion.service').resolveLeadIntakeConfig({
      lead: { clinica_id: clinicId, grupo_clinica_id: scope.clinic.grupoClinicaId }, clinicId,
      dependencies: { IntakeConfig: models.IntakeConfig, Clinica: models.Clinica, transaction },
    });
    const recordId = Number(config?.id);
    if (!positive(recordId)) fail('workspace_google_crm_installation_required');
    const enqueue = dependencies.enqueueWebJob || require('./jobRequests.service').enqueueUniqueJobRequest;
    const { created, job } = await enqueue(webSignalRequest(lead, {
      provider: 'google_ads', eventName, clinicId, recordId, authorizationKey, milestone, deliverAfter,
    }), { ...transaction && { transaction }, activeStatuses: WEB_JOB_DEDUPE_STATUSES });
    return { queued: true, created, jobId: job.id };
  } catch (error) {
    if (expectedDenial(error) || /^google_crm_/.test(error?.code || '')) return { queued: false, reason: error.code };
    if (transaction) fail('workspace_google_crm_outbox_persistence_failed');
    return { queued: false, reason: 'workspace_google_crm_unavailable' };
  }
}

const WEB_JOB_DEDUPE_STATUSES = ['pending', 'queued', 'waiting', 'running', 'completed', 'failed', 'cancelled'];

function webSignalRequest(lead, { provider, eventName, clinicId, recordId, authorizationKey, milestone = null, deliverAfter }) {
  const leadId = Number(lead.id);
  const attendance = eventName === 'appointment_attended' && milestone;
  const key = [leadId, provider, eventName, ...(milestone ? [milestone.eventId] : []), ...(attendance ? [milestone.occurredAt] : [])];
  return { type: JOB_TYPE, origin: ORIGIN, priority: 'normal',
    maxAttempts: milestone && eventName === 'treatment_completed' ? TREATMENT_MAX_ATTEMPTS : 8,
    ...googleArrivalDeliverySchedule(eventName, deliverAfter),
    dedupeScope: `web_signal:${hash(key)}`,
    payload: { schema_version: milestone ? 2 : 1, provider, event_name: eventName, lead_id: leadId, clinic_id: clinicId, record_id: recordId,
      source_key: sourceKey(lead, provider), authorization_key: authorizationKey,
      ...(milestone ? { event_id: milestone.eventId, occurred_at: milestone.occurredAt } : {}) } };
}

async function persistWebSignalJobs(lead, plan, { transaction, enqueue = require('./jobRequests.service').enqueueUniqueJobRequest }) {
  if (!plan?.requests.length) return;
  const leadId = Number(lead.id);
  if (!transaction || !positive(leadId)) fail('workspace_web_signal_persistence_required');
  for (const request of plan.requests) {
    if (Number(lead.clinica_id) !== request.clinicId) fail('workspace_web_signal_source_changed');
    await enqueue(webSignalRequest(lead, request), { transaction, activeStatuses: WEB_JOB_DEDUPE_STATUSES });
  }
}

async function persistLeadAndWebSignals({ createLead, rawPayload, attributionSteps, plan, models = require('../../models'), enqueue }) {
  return models.sequelize.transaction(async transaction => {
    const lead = await createLead(transaction);
    await models.LeadAttributionAudit.create({ lead_intake_id: lead.id, raw_payload: rawPayload,
      attribution_steps: attributionSteps }, { transaction });
    await persistWebSignalJobs(lead, plan, { transaction, enqueue });
    return lead;
  });
}

async function assertCurrentCrmMilestone(models, lead, milestone) {
  if (milestone.eventName === 'qualified_lead' && lead.status_lead === 'cualificado') return;
  const appointmentId = googleAppointmentId(milestone);
  const requireCare = appointmentId && milestone.eventName !== 'schedule';
  const appointments = await models.CitaPaciente.findAll({ where: { lead_intake_id: milestone.leadId, clinica_id: milestone.clinicId,
    ...(appointmentId ? { id_cita: appointmentId } : {}),
    [Op.or]: [{ es_provisional: false }, { es_provisional: null }], estado: { [Op.in]: QUALIFYING_APPOINTMENTS },
  }, attributes: requireCare ? ['id_cita', 'clinica_id', ...CARE_EVENT_FIELDS] : ['id_cita'], limit: 1, raw: true });
  if (!appointments.length || requireCare && !matchesGoogleCareEvent(appointments[0], milestone)) fail('workspace_google_crm_milestone_not_current');
  return appointments[0];
}

async function runWebSignalJob(payload, job, dependencies = {}) {
  const stopped = (error_message, retryable = false) => ({ status: 'failed', error_message, retryable });
  if (!workspaceSignalWorkerEnabled(payload?.provider, dependencies.env)) return stopped('workspace_activation_disabled');
  if (job?.type !== JOB_TYPE || job.origin !== ORIGIN || job.requested_by != null) return stopped('workspace_web_signal_internal_only');
  const crm = payload?.schema_version === 2 && payload.provider === 'google_ads';
  const dedicatedWebEvent = payload?.provider === 'google_ads' && Object.hasOwn(GOOGLE_WEB_EVENTS, payload.event_name);
  if (!(crm || payload?.schema_version === 1 && (EVENTS.includes(payload.event_name) || dedicatedWebEvent)) || !PROVIDERS.includes(payload.provider)
    || ![payload.lead_id, payload.clinic_id, payload.record_id].every(positive)
    || !checkedHash(payload.source_key) || !checkedHash(payload.authorization_key)) return stopped('workspace_web_signal_job_invalid');
  const models = dependencies.models || require('../../models');
  const now = dependencies.now || (() => new Date());
  const treatment = crm && payload.event_name === 'treatment_completed';
  let milestone = null;
  if (crm) {
    try {
      milestone = require('./googleLeadLifecycleJob.service').milestone({ leadId: payload.lead_id, clinicId: payload.clinic_id,
        eventName: payload.event_name, eventId: payload.event_id, occurredAt: payload.occurred_at }, now());
      if (milestone.occurredAt !== payload.occurred_at) return stopped('workspace_web_signal_job_invalid');
    } catch { return stopped('workspace_web_signal_job_invalid'); }
  }
  const validateSource = async () => {
    const lead = await models.LeadIntake.findByPk(payload.lead_id, { attributes: FIELDS, raw: true });
    if (!lead || Number(lead.id) !== payload.lead_id || Number(lead.clinica_id) !== payload.clinic_id
      || lead.archived_at || lead.status_lead === 'descartado' || NATIVE_SOURCES.includes(lead.external_source)
      || dedicatedWebEvent && lead.source_detail !== GOOGLE_WEB_EVENTS[payload.event_name]
      || (payload.provider === 'google_ads' ? !googleLeadConsentGranted(lead) : normalizeGoogleConsent(lead.consentimiento_canal) !== 'GRANTED')
      || await isPatientCareRequest(lead, { models })) fail('workspace_web_signal_source_changed');
    const occurred = +new Date(lead.created_at);
    if (!Number.isFinite(occurred) || occurred > +now() || !crm && occurred < +now() - MAX_AGE_MS) fail('workspace_web_signal_expired');
    if (sourceKey(lead, payload.provider) !== payload.source_key) fail('workspace_web_signal_source_changed');
    return { lead, appointment: crm ? await assertCurrentCrmMilestone(models, lead, milestone) : null };
  };
  try {
    const { lead, appointment } = await validateSource();
    const eventId = milestone?.eventId || (lead.event_id ? String(lead.event_id) : `lead-${lead.id}`);
    const eventName = payload.event_name;
    const clinicId = payload.clinic_id;
    const crmEventSource = crm ? CRM_MILESTONE_SOURCE : null;
    let delivery;
    let brokerMeta = false;
    const scope = await (dependencies.loadScope || loadSignalRoutingScope)({ models, clinicId });
    const requireCapturedAuthorization = identity => {
      if (capturedAuthorization(scope, payload.provider, clinicId, eventName, identity, crmEventSource) !== payload.authorization_key) {
        fail('workspace_web_signal_authorization_changed');
      }
    };
    if (payload.provider === 'google_ads') {
      const attribution = googleAttribution(lead);
      const identity = extractGoogleLeadIdentity(attribution);
      requireCapturedAuthorization({ accountId: identity.customerId, campaignId: identity.campaignId });
      const context = await (dependencies.resolveGoogle || resolveWorkspaceGoogleWebContext)({
        models, clinicId, recordId: payload.record_id, customData: attribution, eventName, crmEventSource, now: now(), routingScope: scope,
        originalLead: lead,
      });
      if (!context) return stopped('workspace_web_signal_authorization_changed');
      const readValue = async currentAppointment => treatment
        ? confirmedTreatmentValue(currentAppointment, { models, valuationAt: now() }) : null;
      const treatmentValue = await readValue(appointment);
      if (treatment && !treatmentValue) return waitForTreatmentPayment(milestone.occurredAt, now());
      const validateGoogleSource = async () => {
        const current = await validateSource();
        if (treatment && hash(await readValue(current.appointment)) !== hash(treatmentValue)) fail(PAYMENT_CHANGED);
        return current.lead;
      };
      delivery = await (dependencies.sendGoogle || maybeUploadCampaignGoogleConversion)({ cfgRecord: { id: payload.record_id },
        clinicId, eventName, eventId, crmEventSource, consent: lead.consentimiento_canal, consentModeEnabled: true,
        customData: { ...attribution, ...treatmentValue,
          conversion_time: new Date(milestone?.occurredAt || Math.floor(+new Date(lead.created_at) / 1000) * 1000) },
        userData: { email: lead.email, phone: lead.telefono }, dependencies: { models, now, originalLead: lead, validateSource: validateGoogleSource,
          expectedAuthorizationKey: googleWebAuthorizationKey(context) } });
      if ((delivery.accepted && delivery.audit_id) || ['duplicate_already_succeeded', 'duplicate_already_accepted'].includes(delivery.reason)) {
        return { status: 'completed', delivery_id: delivery.audit_id || null };
      }
      if (treatment && [PAYMENT_PENDING, PAYMENT_CHANGED].includes(delivery.reason)) return waitForTreatmentPayment(milestone.occurredAt, now());
    } else {
      const identity = await resolveMetaWebLeadIdentity({ models, lead });
      if (!identity || identity.intake_config_id !== payload.record_id) return stopped('workspace_meta_web_identity_required');
      requireCapturedAuthorization({ accountId: identity.account_id, campaignId: identity.campaign_id });
      const route = await (dependencies.resolveMeta || resolveWorkspaceSignalRoute)({ models, provider: 'meta_ads', clinicId,
        accountId: identity.account_id, campaignId: identity.campaign_id, eventName, now: now(), loadScope: async () => scope });
      if (!route) return stopped('workspace_web_signal_authorization_changed');
      const liveAuthorization = metaAuthorizationKey(route, identity);
      brokerMeta = Boolean(route.metaCapi);
      const origin = webOrigin(lead);
      if (!origin) return stopped('workspace_meta_web_origin_required');
      const input = { clinicId, webIdentity: identity, requirePersistedIdentity: true, leadId: payload.lead_id,
        adAccountId: identity.account_id, campaignId: identity.campaign_id, pixelId: route.destinationId, eventName, eventId,
        eventTime: Math.floor(+new Date(lead.created_at) / 1000), eventSourceUrl: origin + '/', advertisingConsent: true,
        userData: require('./metaCapi.service').buildUserData({ email: lead.email, phone: lead.telefono, ua: lead.user_agent }) };
      delivery = await (dependencies.sendMeta || require('./metaWorkspaceSignalDelivery.service').sendWorkspaceMetaSignal)(input, {
        models, now, validateSource: async () => {
          const { lead: currentLead } = await validateSource();
          const current = await resolveMetaWebLeadIdentity({ models, lead: currentLead });
          if (JSON.stringify(identity) !== JSON.stringify(current)) fail('workspace_meta_web_source_changed');
        },
        context: async options => {
          const context = await (dependencies.metaContext || resolveMetaWebSignalContext)(options);
          if (hash([context.destinationKey, context.workspaceAuthorization.policyRefs]) !== liveAuthorization) {
            fail('workspace_web_signal_authorization_changed');
          }
          return context;
        },
      });
      if (delivery.sent || delivery.reason === 'meta_event_already_received') {
        return { status: 'completed', delivery_id: delivery.deliveryId || null };
      }
    }
    const retryable = ['duplicate_upload_in_progress', 'meta_event_in_progress', 'meta_rate_limited',
      'destination_processing_error', 'scoped_connection_unavailable'].includes(delivery.reason)
      || brokerMeta && ['meta_response_unconfirmed', 'meta_delivery_result_conflict'].includes(delivery.reason);
    const code = typeof delivery.reason === 'string' && /^[a-z0-9_]{1,90}$/.test(delivery.reason)
      ? delivery.reason : 'workspace_web_signal_not_confirmed';
    return stopped(code, retryable);
  } catch (error) {
    if (error?.conversionAccepted === true) return stopped('workspace_web_signal_receipt_pending');
    if (treatment && milestone && error.code === PAYMENT_CHANGED) return waitForTreatmentPayment(milestone.occurredAt, now());
    if (error?.isGoogleAdsProviderError) {
      const status = Number(error.response?.status || error.status);
      return stopped('workspace_web_signal_provider_error', status === 408 || status === 429 || status >= 500);
    }
    return expectedDenial(error) ? stopped(error.code) : stopped('workspace_web_signal_unavailable', true);
  }
}

module.exports = { JOB_TYPE, ORIGIN, prepareWebSignals, persistLeadAndWebSignals, persistWebSignalJobs, runWebSignalJob,
  isGoogleWebLead, enqueueGoogleWebMilestone };
