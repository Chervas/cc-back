'use strict';

const crypto = require('node:crypto');
const Ajv = require('ajv');
const { Op } = require('sequelize');
const { loadWorkspaceInventory } = require('./campaignWorkspace.service');
const { accountAliases, freshObservation } = require('./campaignWorkspaceReport.service');
const { settingScope, campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { assignmentClinics, createReviewedAssignment } = require('./campaignWorkspaceAssignment.service');
const { buildClinicMatcher } = require('../lib/clinicAttribution');
const { findManagedCampaignAssociationAccountScope, prepareAssociationTransaction } = require('./managedCampaignAssociationScopes.service');
const { loadMetaFormClinicEvidence } = require('./metaLeadAttributionView.service');

const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const referenceSchema = { provider: { enum: ['google_ads', 'meta_ads'] }, account_id: { type: 'string', pattern: '^[1-9][0-9]{0,63}$' } };
const validateReference = new Ajv().compile({ type: 'object', additionalProperties: false,
  required: ['provider', 'account_id'], properties: referenceSchema });
const validateAssignment = new Ajv().compile({ type: 'object', additionalProperties: false,
  required: ['provider', 'account_id', 'revision', 'campaigns', 'confirmed'], properties: {
    ...referenceSchema, revision: { type: 'string', pattern: '^[a-f0-9]{64}$' }, clinic_id: { type: 'integer', minimum: 1 }, confirmed: { const: true },
    automatic_enabled: { type: 'boolean' },
    campaigns: { type: 'array', minItems: 0, maxItems: 10, items: { type: 'object', additionalProperties: false,
      required: ['campaign_id', 'revision'], properties: { clinic_id: { type: 'integer', minimum: 1 },
        use_automatic: { const: true }, campaign_id: { type: 'string', pattern: '^[1-9][0-9]{0,127}$' }, revision: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } },
  } });
const query = transaction => ({ raw: true, transaction, ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) });
const validId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const active = (row, now) => /^(ACTIVE|ENABLED)$/i.test(row.status) && freshObservation(row.lastSeenAt, now);
const ids = rows => [...new Set(rows.map(row => Number(row.id_clinica)))].sort((a, b) => a - b);
const campaignKey = ({ provider, account_id, campaign_id }) => `${provider}:${account_id}:${campaign_id}`;

async function setupAssignmentCandidates({ models, scope, campaigns, clinics, accounts, now, transaction }) {
  if (!scope.groupId) return new Map();
  const pending = campaigns.filter(row => !row.assigned && active(row, now) && accounts.some(account => account.provider === row.provider
    && account.id === row.account_id && account.shared && !account.sharedOutsideScope));
  if (!pending.length) return new Map();
  const group = await models.GrupoClinica.findByPk(scope.groupId, {
    attributes: ['ads_assignment_mode', 'ads_assignment_delimiter'], raw: true, transaction,
  });
  if (group?.ads_assignment_mode !== 'automatic') return new Map();
  const matcher = buildClinicMatcher(assignmentClinics(clinics), { delimiter: group.ads_assignment_delimiter || '**', requireDelimiter: true });
  const matches = new Map();
  for (const row of pending) {
    const clinicId = matcher.matchFromText(row.name, { level: 'campaign' }).match?.clinic.id;
    if (clinicId) matches.set(campaignKey(row), clinicId);
  }
  return matches;
}

function pendingSharedAssignments(campaigns, setting, now = new Date()) {
  const pending = new Map();
  for (const row of campaigns) {
    if (row.assigned || !active(row, now)) continue;
    const key = `${row.provider}:${row.account_id}`;
    const counts = pending.get(key) || { included: 0, outsideSelection: 0 };
    counts[campaignIncluded(row, setting) ? 'included' : 'outsideSelection'] += 1;
    pending.set(key, counts);
  }
  return pending;
}

function sharedAccountReference(input) {
  if (!validateReference(input)) fail('invalid_shared_account', 400);
  return { provider: input.provider, account_id: input.account_id };
}

async function sharedAccountContext({ models, scope, actorId, reference, hasAccess, transaction = null,
  loadInventory = loadWorkspaceInventory, accountScope = findManagedCampaignAssociationAccountScope, includeInventory = true, now = () => new Date() }) {
  if (!Number.isSafeInteger(actorId) || actorId <= 0) fail('unauthenticated', 401);
  if (scope.isAll) fail('single_workspace_scope_required', 400);
  const owner = settingScope(scope); const options = query(transaction);
  const groupOrClinic = await (scope.groupId ? models.GrupoClinica : models.Clinica).findByPk(owner.scope_id, options);
  if (!groupOrClinic) fail('scope_not_found', 404);
  const clinics = await models.Clinica.findAll({ where: scope.groupId ? { grupoClinicaId: scope.groupId } : { id_clinica: scope.clinicIds[0] },
    attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica', 'estado_clinica'], ...options });
  if (JSON.stringify(ids(clinics)) !== JSON.stringify([...scope.clinicIds].sort((a, b) => a - b))) fail('workspace_assignment_scope_changed');
  const local = includeInventory ? await loadInventory({ models, scope, transaction, accountReference: reference }) : null;
  const account = local?.accounts.find(row => row.provider === reference.provider && row.id === reference.account_id);
  if (includeInventory && !account) fail('workspace_account_not_mapped', 403);
  const google = reference.provider === 'google_ads';
  const model = google ? models.ClinicGoogleAdsAccount : models.ClinicMetaAsset;
  const owners = await model.findAll({ where: { isActive: true,
    ...(google ? { customerId: { [Op.in]: accountAliases(reference.provider, reference.account_id) } }
      : { assetType: 'ad_account', metaAssetId: { [Op.in]: accountAliases(reference.provider, reference.account_id) } }),
  }, attributes: ['id', 'assignmentScope', 'clinicaId', 'grupoClinicaId', google ? 'googleConnectionId' : 'metaConnectionId'], ...options });
  if (!owners.length || owners.some(row => !['clinic', 'group'].includes(row.assignmentScope)
    || !validId(row.assignmentScope === 'group' ? row.grupoClinicaId : row.clinicaId))) fail('workspace_shared_account_owner_unresolved');
  const clinicOwners = [...new Set(owners.filter(row => row.assignmentScope === 'clinic').map(row => Number(row.clinicaId)))];
  const groupOwners = [...new Set(owners.filter(row => row.assignmentScope === 'group').map(row => Number(row.grupoClinicaId)))];
  const members = await models.Clinica.findAll({ where: { [Op.or]: [
    ...(clinicOwners.length ? [{ id_clinica: { [Op.in]: clinicOwners } }] : []),
    ...(groupOwners.length ? [{ grupoClinicaId: { [Op.in]: groupOwners } }] : []),
  ] }, attributes: ['id_clinica', 'grupoClinicaId'], ...options });
  if (clinicOwners.some(id => !members.some(row => Number(row.id_clinica) === id))
    || groupOwners.some(id => !members.some(row => Number(row.grupoClinicaId) === id))) fail('workspace_shared_account_owner_unresolved');
  const allClinicIds = [...new Set([...ids(members), ...scope.clinicIds])].sort((a, b) => a - b);
  const permitted = async () => {
    const membershipModel = models.UsuarioClinica ? { findAll: input => models.UsuarioClinica.findAll({ ...input, transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) }) } : undefined;
    if (!hasAccess || !await hasAccess({ userId: actorId, clinicIds: allClinicIds, access: 'write', membershipModel })) fail('workspace_shared_account_access_required', 403);
  };
  // Widen only this explicit account review, after checking every owner's clinics. Reports stay scoped.
  await permitted();
  const authorization = await accountScope({ models, groupId: scope.groupId || null,
    clinicId: scope.groupId ? null : scope.clinicIds[0], provider: reference.provider, accountId: reference.account_id, transaction, lock: !!transaction });
  if (!authorization) fail('workspace_assignment_account_forbidden', 403);
  if (!includeInventory) return { permitted };
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: owner, ...options });
  const inventory = await loadInventory({ models, scope: { clinicIds: allClinicIds }, transaction, accountReference: reference });
  await permitted();
  const allowedClinics = assignmentClinics(clinics);
  const automatic = scope.groupId && groupOwners.every(id => id === scope.groupId)
    && clinicOwners.every(id => scope.clinicIds.includes(id)) ? {
      enabled: groupOrClinic.ads_assignment_mode === 'automatic',
      delimiter: groupOrClinic.ads_assignment_delimiter || '**',
    } : null;
  const matcher = automatic && buildClinicMatcher(allowedClinics, { delimiter: automatic.delimiter, requireDelimiter: true });
  const campaigns = inventory.campaigns.filter(row => row.provider === reference.provider && row.account_id === reference.account_id
    && (!row.assigned || allowedClinics.some(clinic => clinic.id === row.clinicId)))
    .map(row => {
      const match = !row.assigned && matcher && matcher.matchFromText(row.name, { level: 'campaign' }).match;
      return { ...row, active: active(row, now()), automaticClinicId: match?.clinic?.id || null,
        revision: hash([row.provider, row.account_id, row.campaign_id, row.name, row.clinicId || null]) };
    })
    .sort((a, b) => Number(b.active && !b.assigned) - Number(a.active && !a.assigned)
      || a.name.localeCompare(b.name, 'es') || a.campaign_id.localeCompare(b.campaign_id));
  const revision = hash({ owner, members: allClinicIds,
    mappings: owners.map(row => [row.id, row.assignmentScope, row.clinicaId, row.grupoClinicaId, row.googleConnectionId || row.metaConnectionId]).sort((a, b) => Number(a[0]) - Number(b[0])),
    settingVersion: setting?.version || 0, accounts: setting?.accounts || [], automatic,
  });
  return { account, campaigns, clinics, setting, revision, permitted, automatic };
}

async function loadSharedAccountReview(options) {
  const reference = sharedAccountReference(options.input);
  const page = Number(options.page || 1); const search = String(options.search || '').trim();
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || search.length > 100) fail('invalid_shared_account_page', 400);
  const now = options.now?.() || new Date();
  const result = await sharedAccountContext({ ...options, reference, now: () => now });
  const full = options.view === 'assignments';
  const filtered = result.campaigns.filter(row => (full || !row.assigned) && `${row.name} ${row.campaign_id}`.toLocaleLowerCase('es').includes(search.toLocaleLowerCase('es')));
  const counts = full && pendingSharedAssignments(result.campaigns, result.setting, now).get(`${reference.provider}:${reference.account_id}`);
  const clinics = assignmentClinics(result.clinics);
  const visible = filtered.slice((page - 1) * 10, page * 10);
  let formEvidence = new Map();
  if (full && result.automatic && reference.provider === 'meta_ads') {
    formEvidence = await loadMetaFormClinicEvidence({
      models: options.models, clinicIds: clinics.map(clinic => clinic.id), account: reference.account_id, now,
      campaignIds: visible.filter(row => row.active && !row.assigned && !row.automaticClinicId).map(row => row.campaign_id),
    });
    if (formEvidence.size) await result.permitted();
  }
  return { success: true, account: result.account, revision: result.revision, clinics,
    page, pageSize: 10, total: filtered.length,
    ...(full ? { automatic: result.automatic, pending: counts?.included || 0, pendingOutsideSelection: counts?.outsideSelection || 0 } : {}),
    campaigns: visible.map(row => ({ campaign_id: row.campaign_id, name: row.name,
      status: row.status || 'UNKNOWN', revision: row.revision, included: campaignIncluded(row, result.setting),
      ...(full ? { clinicId: row.clinicId || null, automaticClinicId: row.automaticClinicId, active: row.active, lastSeenAt: row.lastSeenAt || null,
        ...(formEvidence.has(row.campaign_id) ? { formClinicId: formEvidence.get(row.campaign_id) } : {}) } : {}) })),
  };
}

async function assignSharedAccountCampaigns(options) {
  const { models, scope, actorId, input } = options;
  if (!validateAssignment(input) || new Set(input.campaigns.map(row => row.campaign_id)).size !== input.campaigns.length
    || (!input.campaigns.length && input.automatic_enabled === undefined)) fail('invalid_shared_account_assignment', 400);
  const reference = sharedAccountReference({ provider: input.provider, account_id: input.account_id });
  const lockAuthority = await prepareAssociationTransaction({ models, provider: reference.provider, accountId: reference.account_id });
  return models.sequelize.transaction(async transaction => {
    if (lockAuthority) await lockAuthority(transaction);
    const context = await sharedAccountContext({ ...options, reference, transaction });
    if (context.revision !== input.revision) fail('workspace_shared_account_changed');
    if (input.automatic_enabled !== undefined && !context.automatic) fail('workspace_assignment_group_required', 403);
    const useRule = input.automatic_enabled ?? context.automatic?.enabled;
    const allowed = new Set(assignmentClinics(context.clinics).map(row => row.id));
    const decisions = input.campaigns.map(item => {
      const campaign = context.campaigns.find(row => row.campaign_id === item.campaign_id && row.revision === item.revision);
      if (!campaign) fail('workspace_shared_account_changed');
      const clinicId = item.use_automatic ? campaign.automaticClinicId : item.clinic_id ?? input.clinic_id;
      if (!allowed.has(clinicId) || item.use_automatic && (!useRule || campaign.assigned || item.clinic_id !== undefined)) fail('workspace_assignment_clinic_forbidden', 403);
      // The legacy API may only add decisions. Moving a routing decision requires a specific row and its reviewed revision.
      if (campaign.assigned && (item.clinic_id === undefined || !scope.groupId)) fail('workspace_assignment_already_reviewed');
      return { campaign, clinicId, automatic: !!item.use_automatic };
    }).filter(row => row.campaign.clinicId !== row.clinicId);
    await context.permitted();
    if (input.automatic_enabled !== undefined && input.automatic_enabled !== context.automatic.enabled) {
      await models.GrupoClinica.update({ ads_assignment_mode: input.automatic_enabled ? 'automatic' : 'manual' },
        { where: { id_grupo: scope.groupId }, transaction });
    }
    for (const { campaign, clinicId, automatic } of decisions) {
      const clinic = context.clinics.find(row => Number(row.id_clinica) === clinicId);
      await createReviewedAssignment({ models, actorId, campaign, clinicId, previousClinicId: campaign.clinicId || null,
        groupId: scope.groupId || clinic.grupoClinicaId || null, groupClinicIds: new Set(scope.clinicIds), transaction, now: options.now, automatic });
    }
    return { success: true, assigned: decisions.length, included: decisions.filter(({ campaign }) => campaignIncluded(campaign, context.setting)).length };
  });
}

// Called by the existing destination refresh lane after a provider inventory sync.
async function reconcileAutomaticSharedAssignments(options) {
  const { models, scope, reference, actorId } = options;
  if (!scope.groupId) return 0;
  const lockAuthority = await prepareAssociationTransaction({ models, provider: reference.provider, accountId: reference.account_id });
  return models.sequelize.transaction(async transaction => {
    if (lockAuthority) await lockAuthority(transaction);
    const context = await sharedAccountContext({ ...options, transaction });
    if (!context.automatic?.enabled || !context.setting?.accounts?.length) return 0;
    if (options.matchesSelection && !options.matchesSelection(context.setting)) fail('workspace_destination_scope_changed');
    const matches = context.campaigns.filter(row => row.automaticClinicId && row.active && !row.assigned
      && campaignIncluded(row, context.setting)).slice(0, 10);
    for (const campaign of matches) await createReviewedAssignment({ models, actorId, campaign, clinicId: campaign.automaticClinicId,
      groupId: scope.groupId, groupClinicIds: new Set(scope.clinicIds), transaction, now: options.now, automatic: true });
    return matches.length;
  });
}

const SYNC_ORIGIN = 'campaign_workspace_account_refresh';
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const syncType = provider => provider === 'google_ads' ? 'google_ads_recent' : 'meta_ads_recent';
const refreshPayload = (scope, reference) => ({
  ...(reference.provider === 'google_ads' ? { customerIds: [reference.account_id] } : { accountIds: [reference.account_id] }),
  ...(scope.groupId ? { groupIds: [scope.groupId] } : { clinicIds: scope.clinicIds }),
  windowDays: 1,
});
const jobState = job => ({ success: true, jobId: job.id, state: job.status === 'completed'
  ? (job.result_summary?.processed > 0 ? 'updated' : 'unavailable')
  : ['failed', 'cancelled'].includes(job.status) ? 'unavailable' : 'pending' });

function findReusableRefresh({ models, type, payload, namespace, transaction, now }) {
  const { sequelize, JobRequest } = models;
  const matches = (field, value) => sequelize.where(sequelize.literal(`JSON_EXTRACT(payload, '$.${field}')`),
    sequelize.cast(JSON.stringify(value), 'JSON'));
  return JobRequest.findOne({
    where: { type, origin: SYNC_ORIGIN,
      [Op.and]: Object.entries({ ...payload, __runtime_namespace: namespace }).map(([field, value]) => matches(field, value)),
      [Op.or]: [
        { status: { [Op.in]: ['pending', 'queued', 'running', 'waiting'] } },
        { status: { [Op.in]: ['completed', 'failed', 'cancelled'] }, updated_at: { [Op.gt]: new Date(now - REFRESH_COOLDOWN_MS) } },
      ],
    },
    order: [[sequelize.literal("CASE WHEN status IN ('completed','failed','cancelled') THEN 1 ELSE 0 END"), 'ASC'], ['id', 'DESC']],
    ...query(transaction),
  });
}

async function requestSharedAccountRefresh({ input, enqueue = require('./jobRequests.service').enqueueUniqueJobRequest,
  schedule = require('./jobScheduler.service').triggerImmediate,
  namespace = require('./jobRequests.service').getCurrentRuntimeNamespace(), ...options }) {
  const { models, scope, actorId } = options;
  const reference = sharedAccountReference(input);
  const lockOwner = await prepareAssociationTransaction({ models, provider: reference.provider, accountId: reference.account_id });
  const result = await models.sequelize.transaction(async transaction => {
    if (lockOwner) await lockOwner(transaction);
    const context = await sharedAccountContext({ ...options, reference, transaction, includeInventory: false });
    await context.permitted();
    const type = syncType(reference.provider);
    const payload = refreshPayload(scope, reference);
    // The clinic/group lock also serializes refreshes opened from different tabs.
    // Match old jobs by their actual scope so a pending job survives rollout.
    const existing = await findReusableRefresh({ models, type, payload, namespace, transaction, now: +(options.now?.() || new Date()) });
    if (existing) return { job: existing, created: false };
    return enqueue({ type, payload, origin: SYNC_ORIGIN, requestedBy: actorId, priority: 'normal', maxAttempts: 2,
      dedupeScope: `${SYNC_ORIGIN}:${reference.account_id}:${settingScope(scope).scope_type}:${settingScope(scope).scope_id}` },
    { transaction });
  });
  if (result.created) void Promise.resolve(schedule(result.job.id)).catch(() => { /* The regular worker can pick up the committed request. */ });
  return jobState(result.job);
}

async function loadSharedAccountRefresh({ input, jobId,
  namespace = require('./jobRequests.service').getCurrentRuntimeNamespace(), ...options }) {
  const reference = sharedAccountReference(input);
  if (!validId(jobId)) fail('invalid_shared_account', 400);
  const context = await sharedAccountContext({ ...options, reference, includeInventory: false });
  const job = await options.models.JobRequest.findByPk(Number(jobId), { raw: true });
  const payload = { ...refreshPayload(options.scope, reference), __runtime_namespace: namespace };
  if (!job || job.type !== syncType(reference.provider) || job.origin !== SYNC_ORIGIN
    || !Object.entries(payload).every(([key, value]) => JSON.stringify(job.payload?.[key]) === JSON.stringify(value))) {
    fail('workspace_account_refresh_not_found', 404);
  }
  await context.permitted();
  return jobState(job);
}

module.exports = { sharedAccountReference, sharedAccountContext, pendingSharedAssignments, setupAssignmentCandidates, campaignKey,
  loadSharedAccountReview, assignSharedAccountCampaigns, reconcileAutomaticSharedAssignments, requestSharedAccountRefresh, loadSharedAccountRefresh };
