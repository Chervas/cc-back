'use strict';

const { randomUUID } = require('node:crypto');
const { graphId, revision } = require('./campaignWorkspaceMetaDestination.service');

const TTL_MS = 86400000;
const CHECK_LEASE_MS = 120000;
const CREDENTIAL_RECHECK_MS = 2 * 60 * 60 * 1000;
const CHECK_ISSUES = new Set(['pixel_required', 'access_required', 'rate_limited', 'check_unavailable']);
const PENDING_CREDENTIAL_ISSUES = new Set(['credential_pending', 'pixel_required', 'access_required']);
const fail = code => { throw Object.assign(Error(code), { code, status: 409 }); };
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const enabled = (env = process.env) => env.CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED === 'true';
const brokerEventName = { lead: 'Lead', contact: 'Contact', qualified_lead: 'QualifiedLead', schedule: 'Schedule' };
const capiEventOrigin = event => Object.hasOwn(brokerEventName, event)
  ? ['lead', 'contact'].includes(event) ? 'web' : 'native' : null;
const campaignSupportsCapiEvent = (campaign, event) => {
  const origin = capiEventOrigin(event);
  return !!origin && (campaign.destination === origin || campaign.destination === 'mixed');
};
const { deliveryEnabled, validEvents, validWebOrigins, cooldownDelay, credentialCurrent } = require('./metaWorkspaceCapiBroker.service');
const targetReference = row => ({ clinicId: row?.clinicId, datasetId: row?.datasetId,
  ...(row?.sourceKey ? { sourceKey: row.sourceKey } : {}),
});
const fields = targets => targets.map(targetReference);
const sameTarget = (left, right) => left?.clinicId === right.clinicId && left?.datasetId === right.datasetId && left?.sourceKey === right.sourceKey;
const checkedFor = (row, now) => row?.checked?.datasetReadVerified === true && row.checked.clinicId === row.clinicId
  && graphId(row.checked.datasetId) && (row.datasetId === null || row.checked.datasetId === row.datasetId)
  && timestamp(row.checked_at) <= +now && timestamp(row.checked_at) + TTL_MS > +now && credentialCurrent(row.checked, +now);
const hasEligibility = checked => validEvents(checked.eligibleEvents) && validWebOrigins(checked.eligibleWebOrigins);
const reusable = (row, now) => checkedFor(row, now) && (!deliveryEnabled() || hasEligibility(row.checked));
function retryAt(row, now) {
  if (row?.check_issue !== 'rate_limited' || row.checked) return null;
  const until = timestamp(row.retry_at);
  return until > +now && until - +now <= TTL_MS ? until : null;
}

function credentialRecheckAt(row, now, checkedAt) {
  if (!PENDING_CREDENTIAL_ISSUES.has(row?.check_issue) && !deliverySetupPending(row, now)) return null;
  // Rows written before the retry was recorded use their original check time.
  const until = row.retry_at ? timestamp(row.retry_at) : timestamp(row.checked_at || checkedAt) + CREDENTIAL_RECHECK_MS;
  return until > +now && until - +now <= CREDENTIAL_RECHECK_MS ? until : null;
}

function currentProof(context, targets, now) {
  const record = context.setting.signal_preparation?.meta_capi?.[context.accountId];
  if (!record || record.schema_version !== 1 || record.fingerprint !== revision([context.capiFingerprint, fields(targets)])) return null;
  const started = timestamp(record.started_at);
  if (record.status === 'checking') return started <= +now && started + CHECK_LEASE_MS > +now ? record : null;
  const checked = timestamp(record.checked_at);
  if (record.status !== 'checked' || !(checked <= +now && checked + TTL_MS > +now)
    || !Array.isArray(record.targets) || JSON.stringify(fields(record.targets)) !== JSON.stringify(fields(targets))) return null;
  return record;
}

function previousProof(context, now) {
  const stored = context.setting.signal_preparation?.meta_capi?.[context.accountId];
  const record = stored?.status === 'checking' ? stored.previous : stored;
  const checkedAt = timestamp(record?.checked_at);
  return record?.schema_version === 1 && record.status === 'checked' && record.context_fingerprint === context.capiFingerprint
    && checkedAt <= +now && checkedAt + TTL_MS > +now && Array.isArray(record.targets) ? record : null;
}

function checkIssue(error, target) {
  if (error.code === 'rate_limited') return 'rate_limited';
  if (['scope_denied', 'asset_not_found'].includes(error.code)) return target.datasetId ? 'access_required' : 'pixel_required';
  if (error.code === 'provider_unauthorized') return 'access_required';
  if (['secret_unavailable', 'secret_version_changed'].includes(error.code)) return 'credential_pending';
  if (['credential_revoked', 'operation_denied',
    'broker_cohort_disabled', 'meta_credential_renewal_required', 'oauth_identity_mismatch'].includes(error.code)) return 'setup_pending';
  return 'check_unavailable';
}

function verifiedDeliveryCheck(row, now) {
  return checkedFor(row, now) && row.checked.credentialVerified === true && row.checked.deliveryVerified === false
    && hasEligibility(row.checked) && /^[a-f0-9]{64}$/.test(row.checked.destinationRevision || '');
}

function deliverySetupPending(row, now) {
  return verifiedDeliveryCheck(row, now) && row.checked.eligibleEvents.length === 0;
}

function compatibleEvents(target, checked, events) {
  const webCampaigns = target.webCampaigns.filter(campaign =>
    campaign.origins.length && campaign.origins.every(origin => checked.eligibleWebOrigins.includes(origin)));
  const allowedEvents = events.filter(event => checked.eligibleEvents.includes(brokerEventName[event])
    && (capiEventOrigin(event) === 'web' ? webCampaigns.length > 0 : target.hasNative));
  return { allowedEvents, webCampaigns };
}

function projection(record, targets, now, events) {
  const checking = record?.status === 'checking';
  const observed = checking ? record.previous : record;
  const clinics = targets.map(target => {
    const { clinicId, datasetId, clinicName, blockedReason, webPending } = target;
    const row = observed?.status === 'checked' && observed.targets.find(item => sameTarget(item, target));
    const observedAccess = !blockedReason && reusable(row, now);
    const verified = !checking && observedAccess;
    const resume = !checking && !verified && !blockedReason && retryAt(row, now);
    const issue = row?.checked && !credentialCurrent(row.checked, +now) ? 'setup_pending' : row?.check_issue;
    const pendingIssue = ['setup_pending', 'credential_pending'].includes(issue) ? { check_issue: 'check_unavailable', setup_pending: true }
      : CHECK_ISSUES.has(issue) ? { check_issue: issue } : {};
    const eligibility = events?.length && verified && verifiedDeliveryCheck(row, now) && Array.isArray(target.webCampaigns)
      ? { eligible_events: compatibleEvents(target, row.checked, events).allowedEvents } : {};
    return { clinic_id: clinicId, dataset_id: observedAccess ? row.checked.datasetId : datasetId, verified,
      ...(checking && observedAccess ? { previously_verified: true } : {}),
      ...eligibility,
      ...(eligibility.eligible_events && deliverySetupPending(row, now) ? { delivery_setup_pending: true } : {}),
      ...(blockedReason ? { blocked_reason: blockedReason } : webPending ? { web_pending: true } : {}),
      ...(!checking && !verified && !blockedReason ? pendingIssue : {}),
      ...(resume ? { retry_at: new Date(resume).toISOString() } : {}),
      ...(clinicName ? { clinic_name: clinicName } : {}) };
  });
  const pending = clinics.filter(row => !row.verified && !row.blocked_reason);
  const retry_at = pending.length && pending.every(row => row.retry_at) ? pending.map(row => row.retry_at).sort()[0] : null;
  return { status: record?.status || 'unchecked', targets: clinics, ...(retry_at ? { retry_at } : {}) };
}

function deliveryProof(context, targets, events, now) {
  const proof = currentProof(context, targets, now);
  const destinations = [];
  if (proof?.status === 'checked' && /^[a-f0-9-]{36}$/.test(proof.run_id || '')) {
    for (const target of targets) {
      if (target.blockedReason) continue;
      const row = proof.targets.find(item => item.clinicId === target.clinicId);
      if (!verifiedDeliveryCheck(row, now)) continue;
      const { allowedEvents, webCampaigns } = compatibleEvents(target, row.checked, events);
      const restrictedWeb = allowedEvents.some(event => capiEventOrigin(event) === 'web')
        && (target.webPending || webCampaigns.length < target.webCampaigns.length);
      if (allowedEvents.length) destinations.push({ clinic_id: target.clinicId, dataset_id: row.checked.datasetId,
        destination_revision: row.checked.destinationRevision, events: allowedEvents,
        ...(restrictedWeb ? { web_campaign_ids: webCampaigns.map(campaign => campaign.id) } : {}) });
    }
  }
  return { proof, destinations };
}

async function checkBrokerPreparation({ models, scope, actorId, input, permitted, loadContext, loadTargets, assureEnabled = enabled,
  broker = require('./metaWorkspaceCapiBroker.service').forModels(models), now, background = false }) {
  if (input.automatic !== true || !assureEnabled()) fail('workspace_meta_capi_pending');
  const resolved = (row, time, checkedAt) => reusable(row, time) && !deliverySetupPending(row, time) || retryAt(row, time)
    || background && (row?.check_issue === 'setup_pending' || credentialRecheckAt(row, time, checkedAt));
  const resultFor = (context, record, targets) => {
    const time = now();
    const resuming = background ? targets.filter(target => !target.blockedReason)
      .map(target => credentialRecheckAt(record.targets.find(row => sameTarget(row, target)), time, record.checked_at)).filter(Boolean) : [];
    return { context, proof: projection(record, targets, time, context.events),
      ...(resuming.length ? { credentialRecheck: new Date(Math.min(...resuming)).toISOString() } : {}) };
  };
  const runId = randomUUID();
  const update = async (context, transaction, record) => {
    const config = context.setting.signal_preparation;
    const version = Number(context.setting.version) + 1;
    await context.setting.update({ signal_preparation: { ...config, meta_capi: { ...config?.meta_capi, [context.accountId]: record } },
      version, updated_by_user_id: actorId }, { transaction });
    await models.CampaignWorkspaceEvent.create({ id: randomUUID(), setting_id: context.setting.id, version, actor_user_id: actorId,
      event_type: record.status === 'checking' ? 'meta_capi_check_started' : 'meta_capi_check_completed', created_at: now(), changes: {
        account_id: context.accountId, clinic_ids: record.targets.map(row => row.clinicId),
        verified_count: record.targets.filter(row => checkedFor(row, now())).length,
        run_id: runId, provider_mutation: false,
      } }, { transaction });
  };
  const started = await models.sequelize.transaction({ isolationLevel: 'REPEATABLE READ' }, async transaction => {
    await permitted();
    const context = await loadContext(transaction);
    if (!context.catalogueOnly || !assureEnabled()) fail('workspace_meta_capi_pending');
    if (Number(context.setting.version) !== input.expected_version) fail('workspace_version_conflict');
    const targets = await loadTargets(context, transaction);
    if (!targets.some(row => !row.blockedReason) || targets.some(row => !scope.clinicIds.includes(row.clinicId)
      || (row.datasetId !== null && !graphId(row.datasetId)))) {
      fail('workspace_meta_automatic_destination_unavailable');
    }
    const time = now();
    const current = currentProof(context, targets, time);
    if (current?.status === 'checking') fail('workspace_meta_check_busy');
    if (current?.status === 'checked' && targets.every(target => {
      const row = current.targets.find(item => sameTarget(item, target));
      return target.blockedReason || resolved(row, time, current.checked_at);
    })) return { context, targets, cached: current };
    const prior = current || previousProof(context, time);
    const fingerprint = revision([context.capiFingerprint, fields(targets)]);
    // Keep the last completed checks for unchanged targets if the new run is interrupted.
    await update(context, transaction, { schema_version: 1, status: 'checking', run_id: runId, fingerprint,
      started_at: now().toISOString(), targets: fields(targets), ...(prior ? { previous: prior } : {}) });
    return { context, targets, fingerprint, prior };
  });
  if (started.cached) return resultFor(started.context, started.cached, started.targets);
  const checked = [];
  const deadline = +now() + 40000;
  let pauseUntil = null;
  for (const target of started.targets) {
    await permitted();
    if (target.blockedReason) {
      checked.push({ ...targetReference(target), checked: null, checked_at: null });
      continue;
    }
    const previous = started.prior?.targets.find(row => sameTarget(row, target));
    const time = now();
    if (resolved(previous, time, started.prior?.checked_at)) {
      const resume = credentialRecheckAt(previous, time, started.prior?.checked_at);
      checked.push(resume && !previous.retry_at ? { ...previous, retry_at: new Date(resume).toISOString() } : previous);
      continue;
    }
    const timeoutMs = Math.min(30000, deadline - +now());
    let result = null;
    let issue = 'check_unavailable';
    if (pauseUntil && pauseUntil > +now()) issue = 'rate_limited';
    else if (timeoutMs > 0 && assureEnabled()) {
      try { result = await broker.check(started.context.brokerContext, target.clinicId, target.datasetId, { timeoutMs }); }
      catch (error) {
        // CAPI credentials and quotas are independent of Ads import. Leave the pixel pending when the check cannot prove access.
        if (error.code === 'meta_broker_scope_changed' || error.code === 'asset_revoked') fail('workspace_meta_check_conflict');
        issue = checkIssue(error, target);
        const delay = cooldownDelay(error);
        if (issue === 'rate_limited' && delay) pauseUntil = +now() + delay;
      }
    }
    const finishedAt = now();
    const row = { ...targetReference(target), checked: result, checked_at: result ? finishedAt.toISOString() : null,
      ...(!result ? { check_issue: issue } : {}) };
    const resumeAt = PENDING_CREDENTIAL_ISSUES.has(issue) || deliverySetupPending(row, finishedAt)
      ? +finishedAt + CREDENTIAL_RECHECK_MS : issue === 'rate_limited' ? pauseUntil : null;
    checked.push({ ...row, ...(resumeAt > +finishedAt ? { retry_at: new Date(resumeAt).toISOString() } : {}) });
  }
  return models.sequelize.transaction({ isolationLevel: 'REPEATABLE READ' }, async transaction => {
    await permitted();
    if (!assureEnabled()) fail('workspace_meta_capi_pending');
    const context = await loadContext(transaction);
    const targets = await loadTargets(context, transaction);
    const active = currentProof(context, targets, now());
    if (active?.run_id !== runId || active.status !== 'checking' || active.fingerprint !== started.fingerprint) fail('workspace_meta_check_conflict');
    const record = { schema_version: 1, status: 'checked', run_id: runId, fingerprint: started.fingerprint, context_fingerprint: context.capiFingerprint,
      checked_at: now().toISOString(), targets: checked };
    await update(context, transaction, record);
    return resultFor(context, record, targets);
  });
}

module.exports = { CHECK_LEASE_MS, checkBrokerPreparation, currentProof, projection, enabled, deliveryProof, capiEventOrigin, campaignSupportsCapiEvent };
