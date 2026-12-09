'use strict';

const { hash } = require('./googleAdsGoalPolicyJournal.service');
const { googlePreparationContext, publicProof } = require('./campaignWorkspaceGooglePreparation.service');
const { settingScope, campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { workspaceSignalDecision, CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { normalizeConfiguredAccounts } = require('../../services/integrations-broker/src/google-goal-policy-plan');

const CONFIRMATION_MS = 5 * 60 * 1000;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = code => { throw Object.assign(Error(code), { code, httpStatus: 409 }); };

function workspaceGoalConfirmationEnabled(env = process.env) {
  return env.GOOGLE_ADS_WORKSPACE_GOAL_CONFIRMATION_ENABLED === 'true'
    && env.GOOGLE_ADS_GOAL_POLICY_BROKER_ENABLED === 'true'
    && env.GOOGLE_ADS_BROKER_ENABLED === 'true' && String(env.RUNTIME_ROLE || '').trim().toLowerCase() !== 'gateway';
}

function intakeScope(scope) {
  const { scope_type, scope_id } = settingScope(scope);
  return scope_type === 'group' ? { assignment_scope: 'group', group_id: scope_id, clinic_id: null }
    : { assignment_scope: 'clinic', clinic_id: scope_id, group_id: null };
}

function matchesScope(row, keys) {
  return row && Object.entries(keys).every(([key, value]) => row[key] === value);
}

function campaignBindingScopes(scope, account, clinicId) {
  if (!scope.clinicIds.includes(clinicId) || account.campaign_ids.length !== 1
    || account.strategy_ref !== `workspace:clinic:${clinicId}:campaign:${account.campaign_ids[0]}`) {
    fail('GOAL_POLICY_WORKSPACE_SCOPE_CHANGED');
  }
  const clinic = intakeScope({ clinicIds: [clinicId], groupId: null });
  return scope.groupId ? [clinic, intakeScope(scope)] : [clinic];
}

function withoutOwnership(account) {
  const { owned_custom_goal_resource_name, ...rest } = account;
  return rest;
}

function staticAccount(account) {
  const { workspace_primary_action_ids, ...rest } = withoutOwnership(account);
  return rest;
}

function boundAccount(intake, account) {
  const items = intake?.config?.google_ads?.goal_policy?.accounts;
  if (!Array.isArray(items)) fail('GOAL_POLICY_WORKSPACE_BINDING_UNAVAILABLE');
  const matches = items.filter(row => row?.customer_id === account.customer_id && row.strategy_ref === account.strategy_ref);
  if (matches.length !== 1) fail('GOAL_POLICY_WORKSPACE_BINDING_UNAVAILABLE');
  const [selected] = normalizeConfiguredAccounts(matches);
  const allowed = matches[0].workspace_allowed_action_ids;
  if (hash(staticAccount(selected)) !== hash(staticAccount(account)) || account.workspace_primary_action_ids
    ?.some(id => !Array.isArray(allowed) || !allowed.includes(id))) fail('GOAL_POLICY_WORKSPACE_BINDING_CHANGED');
  return selected;
}

async function findWorkspaceGoalBinding({ models, scope, account, clinicId }) {
  const scopes = campaignBindingScopes(scope, account, clinicId);
  const matches = await Promise.all(scopes.map(where => models.IntakeConfig.findAll({
    where, attributes: ['id', 'config'], raw: true, useMaster: true, limit: 2,
  })));
  if (matches.some(rows => rows.length > 1)) fail('GOAL_POLICY_WORKSPACE_BINDING_UNAVAILABLE');
  const candidates = matches.flat().filter(row => {
    const accounts = row.config?.google_ads?.goal_policy?.accounts;
    return Array.isArray(accounts) && accounts.some(item => item?.customer_id === account.customer_id && item.strategy_ref === account.strategy_ref);
  });
  if (candidates.length !== 1) fail('GOAL_POLICY_WORKSPACE_BINDING_UNAVAILABLE');
  return candidates[0];
}

async function workspaceGoalBinding({ models, scope, account, clinicId }) {
  const row = await findWorkspaceGoalBinding({ models, scope, account, clinicId });
  if (boundAccount(row, account).owned_custom_goal_resource_name !== account.owned_custom_goal_resource_name) {
    fail('GOAL_POLICY_WORKSPACE_BINDING_CHANGED');
  }
  return row.id;
}

function hasCampaign(scope, setting, campaign, customerId, campaignId, clinicId) {
  return campaign?.provider === 'google_ads' && campaign.account_id === customerId && campaign.campaign_id === campaignId
    && campaign.clinicId === clinicId && scope.clinicIds.includes(clinicId) && campaign.assigned && !campaign.paused
    && campaign.status === 'ENABLED' && setting.preferences?.mode === 'measurement'
    && setting.activation?.mode !== 'optimize' && campaignIncluded(campaign, setting);
}

function createWorkspaceGoalAuthority({ models, now = Date.now, enabled = workspaceGoalConfirmationEnabled,
  loadContext = googlePreparationContext,
  loadInventory = input => require('./campaignWorkspace.service').loadWorkspaceInventory(input),
  assertOwnership = input => require('./campaignWorkspaceOptimizationAuthorization.service').assertOptimizationExecutionOwnership(input) }) {
  return async (input, { transaction } = {}) => {
    const { workspace, account, scope: providerScope, actorUserId } = input;
    const at = now();
    if (!enabled() || !workspace || input.policyId !== null || !Number.isSafeInteger(actorUserId) || actorUserId < 1
      || !Number.isSafeInteger(workspace.confirmedAt) || workspace.confirmedAt > at
      || !Number.isSafeInteger(workspace.expiresAt) || workspace.expiresAt <= at
      || workspace.expiresAt > workspace.confirmedAt + CONFIRMATION_MS
      || !digest(input.planDigest) || workspace.previewDigest !== input.planDigest || !digest(workspace.actionFingerprint)
      || !Array.isArray(workspace.clinicIds) || !workspace.clinicIds.includes(workspace.clinicId)
      || account.campaign_ids.length !== 1 || account.campaign_ids[0] !== workspace.campaignId
      || account.strategy_ref !== `workspace:clinic:${workspace.clinicId}:campaign:${workspace.campaignId}`
      || !['lead', 'qualified_lead', 'schedule'].includes(account.policy_stage)) fail('GOAL_POLICY_WORKSPACE_CONFIRMATION_INVALID');
    const scope = { clinicIds: workspace.clinicIds, groupId: providerScope.group_id || null };
    const keys = intakeScope(scope);
    if (providerScope.clinic_id !== keys.clinic_id || providerScope.group_id !== keys.group_id) fail('GOAL_POLICY_WORKSPACE_SCOPE_CHANGED');
    const context = await loadContext({ models, scope, accountId: account.customer_id, transaction });
    if (!context.brokerGrant || context.setting.id !== workspace.settingId || context.setting.version !== workspace.settingVersion
      || context.fingerprint !== workspace.fingerprint) fail('GOAL_POLICY_WORKSPACE_PREPARATION_CHANGED');
    const proof = publicProof(context, new Date(at));
    if (proof.status !== 'checked' || !proof.events.some(row => row.event === account.policy_stage
      && row.action_id === account.canonical_action_ids[account.policy_stage] && row.state === 'verified'
      && row.action_fingerprint === workspace.actionFingerprint && row.error === null)) fail('GOAL_POLICY_WORKSPACE_PREPARATION_CHANGED');
    const inventory = await loadInventory({ models, scope, transaction,
      accountReference: { provider: 'google_ads', account_id: account.customer_id } });
    const campaign = inventory.campaigns.find(row => hasCampaign(scope, context.setting, row, account.customer_id, workspace.campaignId, workspace.clinicId));
    if (!campaign) fail('GOAL_POLICY_WORKSPACE_SCOPE_CHANGED');
    if (account.policy_stage === 'lead' && !workspaceSignalDecision({ setting: context.setting, provider: 'google_ads',
      accountId: account.customer_id, campaignId: workspace.campaignId, eventName: 'lead' }).allowed) {
      fail('GOAL_POLICY_WORKSPACE_PREPARATION_CHANGED');
    }
    if (account.workspace_primary_action_ids && (workspace.selectedEvents || []).some(({ event, action_id, action_fingerprint }) =>
      !proof.events.some(row => row.event === event && row.action_id === action_id && row.action_fingerprint === action_fingerprint
        && row.state === 'verified' && row.error === null) || !workspaceSignalDecision({ setting: context.setting, provider: 'google_ads',
        accountId: account.customer_id, campaignId: workspace.campaignId, eventName: event, crmEventSource: CRM_MILESTONE_SOURCE }).allowed)) {
      fail('GOAL_POLICY_WORKSPACE_PREPARATION_CHANGED');
    }
    await assertOwnership({ models, setting: context.setting, scope, campaign, transaction });

    const intake = await models.IntakeConfig.findByPk(input.intakeConfigId, transaction
      ? { transaction, lock: transaction.LOCK.UPDATE } : { useMaster: true });
    const allowedBindings = campaignBindingScopes(scope, account, workspace.clinicId);
    if (!allowedBindings.some(binding => matchesScope(intake, binding))) fail('GOAL_POLICY_WORKSPACE_SCOPE_CHANGED');
    const selected = boundAccount(intake, account);
    return { scopeDigest: hash({ scope: keys, settingId: workspace.settingId, account: withoutOwnership(account), bindingDigest: input.bindingDigest }),
      mandateDigest: hash({ kind: 'workspace_measurement', workspace, actorUserId, requestId: input.leaseToken }),
      policyVersion: workspace.settingVersion, leaseToken: input.leaseToken, ownedGoalResourceName: selected.owned_custom_goal_resource_name };
  };
}

async function confirmWorkspaceGoal({ models, scope, actor, runtime, fresh, requestedDigest, requestId, beforeExecute,
  now = Date.now, enabled = workspaceGoalConfirmationEnabled, loadContext = googlePreparationContext,
  executor = () => require('./googleAdsGoalPolicyManagedExecution.service').forModels(models) }) {
  if (!enabled() || runtime.deliveryMode !== 'broker') fail('GOAL_POLICY_WORKSPACE_UNAVAILABLE');
  if (!fresh || fresh.plan.plan_digest !== requestedDigest || fresh.account.customer_id !== runtime.customerId
    || !scope.clinicIds.includes(fresh.proposal.clinic_id)) fail('GOAL_POLICY_WORKSPACE_PREVIEW_CHANGED');
  const confirmedAt = now();
  const expiresAt = Math.min(confirmedAt + CONFIRMATION_MS, actor.expiresAt);
  if (expiresAt <= confirmedAt || !await beforeExecute()) fail('GOAL_POLICY_WORKSPACE_PERMISSION_REQUIRED');
  const { setting, fingerprint } = await loadContext({ models, scope, accountId: fresh.account.customer_id });
  if (setting.id !== fresh.revision?.settingId || setting.version !== fresh.revision?.settingVersion
    || fingerprint !== fresh.revision?.fingerprint) fail('GOAL_POLICY_WORKSPACE_PREVIEW_CHANGED');
  const intakeConfigId = await workspaceGoalBinding({ models, scope, account: fresh.account, clinicId: fresh.proposal.clinic_id });
  const providerScope = intakeScope(scope);
  return executor().execute({ runtime, scope: providerScope, configuredAccounts: [fresh.account],
    expectedDigest: requestedDigest, confirmExternalMutation: true,
    context: { policyId: null, intakeConfigId, actorUserId: actor.userId, leaseToken: requestId,
      workspace: { settingId: setting.id, settingVersion: setting.version, fingerprint, clinicIds: [...scope.clinicIds].sort((a, b) => a - b),
        clinicId: fresh.proposal.clinic_id, campaignId: fresh.account.campaign_ids[0], actionFingerprint: fresh.actionFingerprint,
        ...(fresh.selectedEvents ? { selectedEvents: fresh.selectedEvents } : {}),
        previewDigest: requestedDigest, confirmedAt, expiresAt } },
    previewGoalPolicy: async () => ({ ready: true, digest: requestedDigest, accounts: [{ plan: fresh.plan }] }),
    beforeExternalMutation: async () => {
      if (!await beforeExecute()) fail('GOAL_POLICY_WORKSPACE_PERMISSION_REQUIRED');
    },
  });
}

module.exports = { createWorkspaceGoalAuthority, confirmWorkspaceGoal, findWorkspaceGoalBinding, workspaceGoalBinding, workspaceGoalConfirmationEnabled };
