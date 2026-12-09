'use strict';

const {
  ALL_CANONICAL_KEYS, CANONICAL_ACTIONS, normalizeConfiguredAccounts, buildClinicaclickGoalPolicyPlan,
  assertSafePlanOperations, actionResourceName,
} = require('../../services/integrations-broker/src/google-goal-policy-plan');
const { conversionFingerprint } = require('./googleAdsConversionPreparation.service');

async function reviewWorkspaceGoal({ runtime, campaignId, proposal, expectedActionId, expectedAction, previousConfig,
  previousActionIds, capturePlan, membership, requestedPrimaryIds,
  fetchSnapshot = input => require('./googleAdsClinicaclickGoalPolicy.service').fetchGoalPolicySnapshot(input) }) {
  if (!proposal || proposal.action_id !== expectedActionId || !expectedAction
    || !['lead', 'qualified_lead', 'schedule'].includes(proposal.event)) return { status: 'changed' };

  if (proposal.event === 'lead' && membership === null) return { status: 'selection_unavailable' };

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
    const owned = membership?.ownedGoal || null;
    if (configs[0].custom_conversion_goal && configs[0].custom_conversion_goal !== owned) return { status: 'custom_goal' };

    const goals = configs[0].goal_config_level === 'CUSTOMER' ? snapshot.customer_conversion_goals
      : snapshot.campaign_conversion_goals.filter(goal => goal.campaign_id === campaignId);
    const biddable = new Set(goals.filter(goal => goal.biddable).map(goal => `${goal.category}:${goal.origin}`));
    const currentCustom = snapshot.custom_goals.find(goal => goal.resource_name === owned);
    const customMembers = configs[0].custom_conversion_goal && currentCustom?.status === 'ENABLED' ? currentCustom.conversion_actions : [];
    const currentIds = snapshot.conversion_actions.filter(action => action.status === 'ENABLED'
      && (customMembers.includes(action.resource_name) || action.primary_for_goal && biddable.has(`${action.category}:${action.origin}`)))
      .map(action => action.id).sort();
    if (JSON.stringify(currentIds) !== JSON.stringify([...previousActionIds].sort())) return { status: 'changed' };

    const actions = proposal.event === 'lead' ? { lead: expectedActionId } : Object.fromEntries(ALL_CANONICAL_KEYS.map(key => {
      const candidates = snapshot.conversion_actions.filter(action => action.name === CANONICAL_ACTIONS[key].name);
      return [key, candidates.length === 1 ? candidates[0].id : null];
    }));
    if (actions[proposal.event] !== expectedActionId) return { status: 'changed' };

    let options, primaryIds, selectedEvents;
    if (membership) {
      const { allowedIds, verifiedEvents } = membership;
      options = snapshot.conversion_actions.filter(action => allowedIds.includes(action.id) && action.status === 'ENABLED'
        && action.resource_name === actionResourceName(customerId, action.id) && action.owner_customer === `customers/${customerId}`)
        .flatMap(action => {
          const current = currentIds.includes(action.id);
          const event = verifiedEvents.find(item => item.action_id === action.id && item.action_fingerprint === conversionFingerprint(action));
          if (!current && !event && !['AD_CALL', 'WEBSITE_CALL', 'CLICK_TO_CALL'].includes(action.type)) return [];
          return [{ id: action.id, name: action.name, current, ...(event ? { event: event.event } : {}) }];
        });
      if (currentIds.some(id => !options.some(option => option.id === id))) return { status: 'selection_unavailable' };
      primaryIds = requestedPrimaryIds ?? [...new Set([...currentIds, ...(!owned ? [expectedActionId] : [])])];
      if (!primaryIds.length || primaryIds.some(id => !options.some(option => option.id === id))) return { status: 'selection_invalid' };
      selectedEvents = verifiedEvents.filter(event => primaryIds.includes(event.action_id) && options.some(row => row.id === event.action_id && row.event));
    } else if (requestedPrimaryIds) return { status: 'selection_unavailable' };

    const [account] = normalizeConfiguredAccounts([{ customer_id: customerId,
      strategy_ref: `workspace:clinic:${proposal.clinic_id}:campaign:${campaignId}`,
      campaign_ids: [campaignId], canonical_action_ids: actions, bidding_action_key: proposal.event,
      ...(membership ? { workspace_primary_action_ids: primaryIds, owned_custom_goal_resource_name: owned } : {}) }]);
    const plan = buildClinicaclickGoalPolicyPlan({ account, snapshot });
    if (!plan.ready) {
      return { status: plan.blockers.every(blocker => blocker.code.startsWith('CANONICAL_ACTION_')) ? 'conversion_setup' : 'unavailable' };
    }
    assertSafePlanOperations(account, plan);
    const [target] = plan.desired_custom_goal.conversion_actions;
    if (!membership && target !== actionResourceName(customerId, expectedActionId)) return { status: 'changed' };
    capturePlan?.({ account, plan, selectedEvents, actionFingerprint: conversionFingerprint(currentAction) });
    return { status: 'compatible', digest: plan.plan_digest, ...(membership ? { options, primary_action_ids: account.workspace_primary_action_ids,
      already_applied: !!owned, changed: plan.changed } : {}) };
  } catch {
    return { status: 'unavailable' };
  }
}

module.exports = { reviewWorkspaceGoal };
