'use strict';

const { randomUUID } = require('node:crypto');
const { graphId, revision } = require('./campaignWorkspaceMetaDestination.service');

const TTL_MS = 86400000;
const CHECK_LEASE_MS = 120000;
const fail = code => { throw Object.assign(Error(code), { code, status: 409 }); };
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const enabled = () => process.env.CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED === 'true';
const brokerEventName = { lead: 'Lead', contact: 'Contact', qualified_lead: 'QualifiedLead', schedule: 'Schedule' };
const capiEventOrigin = event => Object.hasOwn(brokerEventName, event)
  ? ['lead', 'contact'].includes(event) ? 'web' : 'native' : null;
const { deliveryEnabled, validEvents, validWebOrigins } = require('./metaWorkspaceCapiBroker.service');
const fields = targets => targets.map(row => ({ clinicId: row?.clinicId, datasetId: row?.datasetId }));
const checkedFor = (row, now) => row?.checked?.datasetReadVerified === true && row.checked.clinicId === row.clinicId
  && graphId(row.checked.datasetId) && (row.datasetId === null || row.checked.datasetId === row.datasetId)
  && timestamp(row.checked_at) <= +now && timestamp(row.checked_at) + TTL_MS > +now;
const hasEligibility = checked => validEvents(checked.eligibleEvents) && validWebOrigins(checked.eligibleWebOrigins);
const reusable = (row, now) => checkedFor(row, now) && (!deliveryEnabled() || hasEligibility(row.checked));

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

function projection(record, targets, now) {
  return {
    status: record?.status || 'unchecked',
    targets: targets.map(({ clinicId, datasetId, clinicName }) => {
      const row = record?.status === 'checked' && record.targets.find(item => item?.clinicId === clinicId);
      const verified = reusable(row, now);
      return { clinic_id: clinicId, dataset_id: verified ? row.checked.datasetId : datasetId, verified,
        ...(clinicName ? { clinic_name: clinicName } : {}) };
    }),
  };
}

function deliveryProof(context, targets, events, now) {
  const proof = currentProof(context, targets, now);
  const destinations = [];
  if (proof?.status === 'checked' && /^[a-f0-9-]{36}$/.test(proof.run_id || '')) {
    for (const target of targets) {
      const row = proof.targets.find(item => item.clinicId === target.clinicId);
      if (!checkedFor(row, now) || row.checked.credentialVerified !== true || row.checked.deliveryVerified !== false
        || !hasEligibility(row.checked) || !/^[a-f0-9]{64}$/.test(row.checked.destinationRevision || '')) continue;
      const webAllowed = target.webOrigins?.length > 0 && target.webOrigins.every(origin => row.checked.eligibleWebOrigins.includes(origin));
      const allowedEvents = events.filter(event => row.checked.eligibleEvents.includes(brokerEventName[event])
        && (capiEventOrigin(event) === 'web' ? webAllowed : target.hasNative));
      if (allowedEvents.length) destinations.push({ clinic_id: target.clinicId, dataset_id: row.checked.datasetId,
        destination_revision: row.checked.destinationRevision, events: allowedEvents });
    }
  }
  return { proof, destinations };
}

async function checkBrokerPreparation({ models, scope, actorId, input, permitted, loadContext, loadTargets, assureEnabled = enabled,
  broker = require('./metaWorkspaceCapiBroker.service').forModels(models), now }) {
  if (input.automatic !== true || !assureEnabled()) fail('workspace_meta_capi_pending');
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
  const started = await models.sequelize.transaction(async transaction => {
    await permitted();
    const context = await loadContext(transaction);
    if (!context.catalogueOnly || !assureEnabled()) fail('workspace_meta_capi_pending');
    if (Number(context.setting.version) !== input.expected_version) fail('workspace_version_conflict');
    const targets = await loadTargets(context, transaction);
    if (!targets.length || targets.some(row => !scope.clinicIds.includes(row.clinicId)
      || (row.datasetId !== null && !graphId(row.datasetId)))) {
      fail('workspace_meta_automatic_destination_unavailable');
    }
    const prior = currentProof(context, targets, now());
    if (prior?.status === 'checking') fail('workspace_meta_check_busy');
    if (prior?.status === 'checked' && prior.targets.every(row => reusable(row, now()))) return { context, targets, cached: prior };
    const fingerprint = revision([context.capiFingerprint, fields(targets)]);
    await update(context, transaction, { schema_version: 1, status: 'checking', run_id: runId, fingerprint,
      started_at: now().toISOString(), targets: fields(targets) });
    return { context, targets, fingerprint, prior };
  });
  if (started.cached) return { context: started.context, proof: projection(started.cached, started.targets, now()) };
  const checked = [];
  const deadline = +now() + 40000;
  for (const target of started.targets) {
    await permitted();
    const previous = started.prior?.targets.find(row => row.clinicId === target.clinicId);
    if (reusable(previous, now())) {
      checked.push(previous);
      continue;
    }
    const timeoutMs = Math.min(30000, deadline - +now());
    let result = null;
    if (timeoutMs > 0 && assureEnabled()) {
      try { result = await broker.check(started.context.brokerContext, target.clinicId, target.datasetId, { timeoutMs }); }
      catch (error) {
        // CAPI credentials and quotas are independent of Ads import. Leave the pixel pending when the check cannot prove access.
        if (error.code === 'meta_broker_scope_changed' || error.code === 'asset_revoked') fail('workspace_meta_check_conflict');
      }
    }
    checked.push({ clinicId: target.clinicId, datasetId: target.datasetId, checked: result, checked_at: result ? now().toISOString() : null });
  }
  return models.sequelize.transaction(async transaction => {
    await permitted();
    if (!assureEnabled()) fail('workspace_meta_capi_pending');
    const context = await loadContext(transaction);
    const targets = await loadTargets(context, transaction);
    const active = currentProof(context, targets, now());
    if (active?.run_id !== runId || active.status !== 'checking' || active.fingerprint !== started.fingerprint) fail('workspace_meta_check_conflict');
    const record = { schema_version: 1, status: 'checked', run_id: runId, fingerprint: started.fingerprint,
      checked_at: now().toISOString(), targets: checked };
    await update(context, transaction, record);
    return { context, proof: projection(record, targets, now()) };
  });
}

module.exports = { checkBrokerPreparation, currentProof, projection, enabled, deliveryProof, capiEventOrigin };
