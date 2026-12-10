'use strict';

const crypto = require('node:crypto');
const { CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { nativeLifecycleContext, maybeUploadNativeGoogleLifecycleConversion } = require('./campaignWorkspaceGoogleNative.service');
const { normalizeGoogleConsent } = require('./googleAdsConversionUpload.service');
const { workspaceSignalWorkerEnabled } = require('../lib/campaignWorkspaceRollout');
const { APPOINTMENT_EVENTS, GOOGLE_CRM_MILESTONE_MAX_AGE_MS: MAX_AGE_MS, googleAppointmentId,
  googleArrivalDeliverySchedule } = require('../lib/google-appointment-milestone');
const { waitForTreatmentPayment, TREATMENT_MAX_ATTEMPTS, PAYMENT_PENDING, PAYMENT_CHANGED } = require('./googleTreatmentValue.service');

const JOB_TYPE = 'campaign_google_crm_signal';
const ORIGIN = 'campaign_crm_milestone';
const enabled = dependencies => workspaceSignalWorkerEnabled('google_ads', dependencies.env);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const safeReason = error => /^(workspace_|google_lead_|google_crm_)[a-z0-9_]{1,90}$/.test(error?.code || '')
  ? error.code : 'google_crm_unavailable';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const DELIVERY_REASONS = new Set(['no_permitted_identifiers', 'consent_not_granted', 'google_ads_disabled',
  'no_configured_destination', 'unsupported_conversion_event', 'duplicate_upload_in_progress', 'scoped_connection_unavailable']);
const positiveId = value => ['string', 'number'].includes(typeof value) && /^[1-9][0-9]*$/.test(String(value))
  && Number.isSafeInteger(Number(value));

function milestone(input, now) {
  const time = +new Date(input.occurredAt);
  if (!positiveId(input.leadId) || !positiveId(input.clinicId) || !Number.isFinite(time)
    || time > +now + 300000 || time < +now - MAX_AGE_MS) fail('google_crm_milestone_invalid');
  if (input.eventName === 'qualified_lead') {
    if (input.eventId !== `lead-${input.leadId}-qualified`) fail('google_crm_milestone_invalid');
  } else if (Object.hasOwn(APPOINTMENT_EVENTS, input.eventName)) {
    if (!googleAppointmentId(input)) fail('google_crm_milestone_invalid');
  } else fail('google_crm_event_not_supported');
  return { leadId: Number(input.leadId), clinicId: Number(input.clinicId), eventName: input.eventName,
    eventId: input.eventId, occurredAt: new Date(Math.floor(time / 1000) * 1000).toISOString() };
}

async function enqueueGoogleLeadLifecycleSignal(input, dependencies = {}) {
  if (!enabled(dependencies)) return { queued: false, reason: 'workspace_activation_disabled' };
  if (input.crmEventSource !== CRM_MILESTONE_SOURCE) return { queued: false, reason: 'workspace_crm_milestone_required' };
  try {
    const event = milestone(input, (dependencies.now || (() => new Date()))());
    const context = await (dependencies.resolve || nativeLifecycleContext)(event, { ...dependencies, readTreatmentValue: false });
    if (normalizeGoogleConsent(context.consent) !== 'GRANTED') return { queued: false, reason: 'google_crm_consent_required' };
    const enqueue = dependencies.enqueue || require('./jobRequests.service').enqueueUniqueJobRequest;
    const treatment = event.eventName === 'treatment_completed';
    const attendance = event.eventName === 'appointment_attended';
    const key = [event.clinicId, event.leadId, event.eventId, ...(attendance ? [event.occurredAt] : [])];
    const result = await enqueue({ type: JOB_TYPE, origin: ORIGIN, priority: 'normal',
      maxAttempts: treatment ? TREATMENT_MAX_ATTEMPTS : 8,
      ...googleArrivalDeliverySchedule(event.eventName, input.deliverAfter),
      payload: { schema_version: treatment ? 2 : 1, ...event, source_fingerprint: context.sourceFingerprint },
      dedupeScope: `google_crm:${hash(key)}` }, {
      ...(dependencies.transaction ? { transaction: dependencies.transaction } : {}),
      ...(attendance || treatment ? { activeStatuses: ['pending', 'queued', 'waiting', 'running', 'completed', 'failed', 'cancelled'] } : {}),
    });
    return { queued: true, created: result.created, jobId: result.job.id };
  } catch (error) {
    if (dependencies.transaction && safeReason(error) === 'google_crm_unavailable') fail('google_crm_outbox_persistence_failed');
    return { queued: false, reason: safeReason(error) };
  }
}

async function runGoogleLeadLifecycleSignalJob(payload, job, dependencies = {}) {
  const failed = (code, retryable = false) => ({ status: 'failed', retryable, error_message: code });
  if (!enabled(dependencies)) return failed('workspace_activation_disabled');
  if (job?.type !== JOB_TYPE || job?.origin !== ORIGIN || job?.requested_by != null) return failed('google_crm_internal_job_required');
  try {
    const treatment = payload?.eventName === 'treatment_completed';
    const legacy = payload?.schema_version === 1;
    if (!(legacy || treatment && payload.schema_version === 2)
      || !/^[a-f0-9]{64}$/.test(payload.source_fingerprint || '')) fail('google_crm_job_invalid');
    const now = (dependencies.now || (() => new Date()))();
    const input = milestone(payload, now);
    if (input.occurredAt !== payload.occurredAt) fail('google_crm_job_invalid');
    const context = await (dependencies.resolve || nativeLifecycleContext)(input, { ...dependencies, readLegacyPaymentFingerprint: legacy && treatment });
    const fingerprints = legacy && treatment ? context.legacyTreatmentFingerprints : [context.sourceFingerprint];
    if (!fingerprints.includes(payload.source_fingerprint)) fail('google_crm_source_changed');
    if (normalizeGoogleConsent(context.consent) !== 'GRANTED') fail('google_crm_consent_required');
    if (treatment && !context.treatmentValue) return waitForTreatmentPayment(input.occurredAt, now);
    const delivery = await (dependencies.send || maybeUploadNativeGoogleLifecycleConversion)({ ...input,
      expectedSourceFingerprint: context.sourceFingerprint, crmEventSource: CRM_MILESTONE_SOURCE }, dependencies);
    // Acceptance hands over to the existing Data Manager diagnostics job, not a new upload.
    if ((delivery.accepted && delivery.audit_id) || ['duplicate_already_succeeded', 'duplicate_already_accepted'].includes(delivery.reason)) {
      return { status: 'completed', audit_id: delivery.audit_id, delivery_status: delivery.reason };
    }
    if (treatment && [PAYMENT_PENDING, PAYMENT_CHANGED].includes(delivery.reason)) return waitForTreatmentPayment(input.occurredAt, now);
    const retryable = ['duplicate_upload_in_progress', 'scoped_connection_unavailable'].includes(delivery.reason);
    const code = DELIVERY_REASONS.has(delivery.reason) || safeReason({ code: delivery.reason }) !== 'google_crm_unavailable'
      ? delivery.reason : 'google_crm_delivery_not_sent';
    return failed(code, retryable);
  } catch (error) {
    const code = safeReason(error);
    const status = Number(error.response?.status || error.status);
    const providerFailure = error.isGoogleAdsProviderError === true;
    const retryable = code === 'google_crm_unavailable'
      && (!providerFailure || !status || status === 408 || status === 429 || status >= 500);
    return failed(providerFailure ? 'google_crm_provider_error' : code, retryable);
  }
}

module.exports = { JOB_TYPE, ORIGIN, MAX_AGE_MS, milestone, enqueueGoogleLeadLifecycleSignal, runGoogleLeadLifecycleSignalJob };
