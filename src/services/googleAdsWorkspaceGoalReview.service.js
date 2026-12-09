'use strict';

const {
  ALL_CANONICAL_KEYS, CANONICAL_ACTIONS, normalizeConfiguredAccounts, buildClinicaclickGoalPolicyPlan,
  assertSafePlanOperations, actionResourceName,
} = require('../../services/integrations-broker/src/google-goal-policy-plan');
const { conversionFingerprint } = require('./googleAdsConversionPreparation.service');

async function reviewWorkspaceGoal({ runtime, campaignId, proposal, expectedActionId, expectedAction, previousConfig,
  previousActionIds, capturePlan,
  fetchSnapshot = input => require('./googleAdsClinicaclickGoalPolicy.service').fetchGoalPolicySnapshot(input) }) {
  if (!proposal || proposal.action_id !== expectedActionId || !expectedAction
    || !['lead', 'qualified_lead', 'schedule'].includes(proposal.event)) return { status: 'changed' };

  const customerId = runtime.customerId;
  try {
    const snapshot = await fetchSnapshot({ runtime, account: { customer_id: customerId, campaign_ids: [campaignId] }, brokerTimeoutMs: 12000 });
    if (snapshot.conversion_tracking?.customer_id !== customerId
      || snapshot.conversion_tracking?.conversion_customer_id !== customerId) return { status: 'unavailable' };

    const configs = snapshot.campaign_configs.filter(config => config.campaign_id === campaignId);
    if (configs.length !== 1 || configs[0].campaign_status !== 'ENABLED'
      || configs[0].goal_config_level !== previousConfig?.goalConfigLevel
      || (configs[0].custom_conversion_goal || null) !== (previousConfig?.customConversionGoal || null)) return { status: 'changed' };

    const currentAction = snapshot.conversion_actions.find(action => action.id === expectedActionId);
    if (!currentAction || conversionFingerprint(currentAction) !== conversionFingerprint(expectedAction)) return { status: 'changed' };
    if (configs[0].custom_conversion_goal) return { status: 'custom_goal' };

    const goals = configs[0].goal_config_level === 'CUSTOMER' ? snapshot.customer_conversion_goals
      : snapshot.campaign_conversion_goals.filter(goal => goal.campaign_id === campaignId);
    const biddable = new Set(goals.filter(goal => goal.biddable).map(goal => `${goal.category}:${goal.origin}`));
    const currentIds = snapshot.conversion_actions.filter(action => action.status === 'ENABLED'
      && action.primary_for_goal && biddable.has(`${action.category}:${action.origin}`)).map(action => action.id).sort();
    if (JSON.stringify(currentIds) !== JSON.stringify([...previousActionIds].sort())) return { status: 'changed' };

    const actions = proposal.event === 'lead' ? { lead: expectedActionId } : Object.fromEntries(ALL_CANONICAL_KEYS.map(key => {
      const candidates = snapshot.conversion_actions.filter(action => action.name === CANONICAL_ACTIONS[key].name);
      return [key, candidates.length === 1 ? candidates[0].id : null];
    }));
    if (actions[proposal.event] !== expectedActionId) return { status: 'changed' };

    const [account] = normalizeConfiguredAccounts([{ customer_id: customerId,
      strategy_ref: `workspace:clinic:${proposal.clinic_id}:campaign:${campaignId}`,
      campaign_ids: [campaignId], canonical_action_ids: actions, bidding_action_key: proposal.event }]);
    const plan = buildClinicaclickGoalPolicyPlan({ account, snapshot });
    if (!plan.ready) {
      return { status: plan.blockers.every(blocker => blocker.code.startsWith('CANONICAL_ACTION_')) ? 'conversion_setup' : 'unavailable' };
    }
    assertSafePlanOperations(account, plan);
    const [target] = plan.desired_custom_goal.conversion_actions;
    if (target !== actionResourceName(customerId, expectedActionId)) return { status: 'changed' };
    capturePlan?.({ account, plan, actionFingerprint: conversionFingerprint(currentAction) });
    return { status: 'compatible', digest: plan.plan_digest };
  } catch {
    return { status: 'unavailable' };
  }
}

module.exports = { reviewWorkspaceGoal };
