'use strict';

const { CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { isGoogleWebLead, enqueueGoogleWebMilestone } = require('./campaignWorkspaceWebSignalJob.service');
const COMMITTED_META_SIGNALS = Symbol('committed_meta_signals');
const COMMITTED_GOOGLE_SIGNALS = Symbol('committed_google_signals');

function rememberCommittedGoogleSignals(lead, results) {
  if (!lead || !results.length) return;
  const remembered = lead[COMMITTED_GOOGLE_SIGNALS] || new Map();
  for (const { eventId, result } of results) remembered.set(eventId, result);
  lead[COMMITTED_GOOGLE_SIGNALS] = remembered;
}

function rememberCommittedMetaSignals(lead, results) {
  if (!lead || !results.length) return;
  const remembered = lead[COMMITTED_META_SIGNALS] || new Map();
  for (const { eventId, result } of results) remembered.set(eventId, result);
  lead[COMMITTED_META_SIGNALS] = remembered;
}

async function maybeUploadLeadLifecycleConversion(input = {}) {
  const dependencies = input.dependencies || {};
  const google = dependencies.google || (options => require('./googleLeadLifecycleConversion.service').maybeUploadLeadLifecycleConversion({
    ...options, dependencies: { ...dependencies, workspaceLegacyFallback: true },
  }));
  const enqueueMeta = dependencies.enqueueMeta || require('./metaLeadLifecycleJob.service').enqueueMetaLeadLifecycleSignal;
  const lead = input.lead?.get ? input.lead.get({ plain: true }) : input.lead;
  const logger = dependencies.logger || console;
  if (lead?.source === 'google_ads' && lead.external_source === 'google_lead_form') {
    const committed = input.lead?.[COMMITTED_GOOGLE_SIGNALS];
    if (committed?.has(input.eventId)) {
      const result = committed.get(input.eventId);
      committed.delete(input.eventId);
      return { sent: false, ...result };
    }
    try {
      const enqueueGoogle = dependencies.enqueueGoogle || require('./googleLeadLifecycleJob.service').enqueueGoogleLeadLifecycleSignal;
      return { sent: false, ...await enqueueGoogle({ leadId: lead.id, clinicId: input.clinicId ?? lead.clinica_id,
        eventName: input.eventName, eventId: input.eventId, occurredAt: input.occurredAt,
        crmEventSource: CRM_MILESTONE_SOURCE }) };
    } catch {
      logger.warn?.('CRM signal queue unavailable: google_crm_unavailable');
      return { sent: false, queued: false, reason: 'google_crm_unavailable' };
    }
  }
  let meta;
  // Keep the Meta job independent of Google measurement and older synchronous uploads.
  try {
    const committed = input.lead?.[COMMITTED_META_SIGNALS];
    if (committed?.has(input.eventId)) {
      meta = committed.get(input.eventId);
      committed.delete(input.eventId);
    } else {
      meta = await enqueueMeta({ leadId: lead?.id, clinicId: input.clinicId ?? lead?.clinica_id,
        eventName: input.eventName, eventId: input.eventId, occurredAt: input.occurredAt,
        crmEventSource: CRM_MILESTONE_SOURCE });
    }
  } catch { meta = { queued: false, reason: 'meta_crm_unavailable' }; }
  if (meta.reason === 'meta_crm_unavailable') logger.warn?.('CRM signal queue unavailable: meta_crm_unavailable');
  // The provider receipt identifies the form. A Google account configured for
  // the clinic is not a Google origin for a lead from a native Meta form.
  if (lead?.external_source === 'meta_leadgen') {
    return { sent: false, reason: 'google_not_applicable_meta_form', meta };
  }
  try {
    if (isGoogleWebLead(lead)) {
      const committed = input.lead?.[COMMITTED_GOOGLE_SIGNALS];
      let result;
      if (committed?.has(input.eventId)) {
        result = committed.get(input.eventId);
        committed.delete(input.eventId);
      } else {
        result = await (dependencies.enqueueGoogleWeb || enqueueGoogleWebMilestone)({ lead, eventName: input.eventName,
          eventId: input.eventId, occurredAt: input.occurredAt, crmEventSource: CRM_MILESTONE_SOURCE }, dependencies);
      }
      if (result) return { sent: false, ...result, meta };
    }
    return { ...await google(input), meta };
  }
  catch {
    logger.warn?.('CRM Google conversion failed: conversion_upload_failed');
    return { sent: false, reason: 'conversion_upload_failed', meta };
  }
}

module.exports = { maybeUploadLeadLifecycleConversion, rememberCommittedMetaSignals, rememberCommittedGoogleSignals };
