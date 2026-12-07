'use strict';

const { Op } = require('sequelize');
const { formatDateLocal } = require('../lib/availability-calendar');
const { freshObservation } = require('./campaignWorkspaceReport.service');
const { campaignIncluded, settingScope } = require('./campaignWorkspaceSettings.service');
const { existingGoogleMeasurement, mapConversionActionRow } = require('./googleAdsConversionPreparation.service');
const { safe } = require('./googleAdsBrokerReader.service');

async function selectedCampaigns({ models, scope, customerId, loadInventory }) {
  const [inventory, setting] = await Promise.all([
    loadInventory({ models, scope, accountReference: { provider: 'google_ads', account_id: customerId } }),
    models.CampaignWorkspaceSetting.findOne({ where: settingScope(scope), attributes: ['accounts'], raw: true }),
  ]);
  if (!setting) return [];
  return inventory.campaigns.filter(row => row.provider === 'google_ads' && row.account_id === customerId
    && row.assigned && scope.clinicIds.includes(row.clinicId) && row.status === 'ENABLED' && !row.paused
    && campaignIncluded(row, setting)).map(row => ({ id: row.campaign_id, name: row.name, clinic: row.clinicId }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

const unavailableCampaign = campaign => ({ campaign_id: campaign.id, name: campaign.name, source: 'unavailable', actions: [] });
const pair = ({ category, origin }) => `${category}:${origin}`;

async function recentConversionGaps(models, account, customerId, campaignIds, now) {
  if (!account?.id || !account.timeZone || !models.GoogleAdsInsightsDaily) return new Map();
  const today = Date.parse(`${formatDateLocal(now, account.timeZone)}T00:00:00Z`);
  // Leave the two most recent closed days out to allow for reporting delays.
  const days = Array.from({ length: 7 }, (_, index) => new Date(today - (9 - index) * 86400000).toISOString().slice(0, 10));
  const start = days[0], end = days.at(-1);
  const rows = await models.GoogleAdsInsightsDaily.findAll({ where: {
    clinicGoogleAdsAccountId: account.id, customerId, campaignId: { [Op.in]: campaignIds }, date: { [Op.between]: [start, end] },
  }, attributes: ['campaignId', 'date', 'clicks', 'conversions', 'updated_at'], raw: true });
  const byCampaign = new Map(campaignIds.map(id => [id, { covered: new Set(), clicks: 0, reviewable: true }]));
  for (const row of rows) {
    const data = byCampaign.get(row.campaignId);
    if (!data || !days.includes(row.date)) continue;
    const clicks = Number(row.clicks);
    if (!freshObservation(row.updated_at, now) || row.clicks == null || !Number.isSafeInteger(clicks) || clicks < 0
      || row.conversions == null || Number(row.conversions) !== 0) data.reviewable = false;
    else {
      data.covered.add(row.date);
      data.clicks += clicks;
    }
  }
  const result = new Map();
  for (const [id, { covered, clicks, reviewable }] of byCampaign) {
    if (reviewable && covered.size === days.length && Number.isSafeInteger(clicks) && clicks > 0) result.set(id, { start, end, clicks });
  }
  return result;
}

function effectiveActions(campaign, { configs, customerGoals, campaignGoals, customGoals, actions, activity, customerId, now }) {
  const configRow = configs.find(row => row.campaign.id === campaign.id);
  const config = configRow?.conversionGoalCampaignConfig;
  if (!config || configRow.campaign.status !== 'ENABLED' || ['SMART', 'MULTI_CHANNEL', 'UNKNOWN', 'UNSPECIFIED'].includes(configRow.campaign.advertisingChannelType)) {
    return unavailableCampaign(campaign);
  }
  const customerLevel = config.goalConfigLevel === 'CUSTOMER';
  if (!customerLevel && config.goalConfigLevel !== 'CAMPAIGN') return unavailableCampaign(campaign);
  const goals = customerLevel ? customerGoals.map(row => row.customerConversionGoal)
    : campaignGoals.filter(row => row.campaign.id === campaign.id).map(row => row.campaignConversionGoal);
  if (!goals.length && actions.length) return unavailableCampaign(campaign);
  const targetPairs = new Set(goals.filter(goal => goal.biddable).map(pair));
  const active = actions.filter(row => row.conversionAction.status === 'ENABLED').map(row => row.conversionAction);
  const chosen = new Map(active.filter(action => action.primaryForGoal === true && targetPairs.has(pair(action)))
    .map(action => [action.resourceName, action]));
  if (!customerLevel && config.customConversionGoal) {
    const goal = customGoals.find(row => row.customConversionGoal.resourceName === config.customConversionGoal)?.customConversionGoal;
    if (goal?.status !== 'ENABLED') return unavailableCampaign(campaign);
    for (const actionRef of goal.conversionActions) {
      const current = actions.find(row => row.conversionAction.resourceName === actionRef)?.conversionAction;
      if (!current) return unavailableCampaign(campaign);
      if (current.status === 'ENABLED') chosen.set(actionRef, current);
    }
  }
  const list = [...chosen.values()].map(conversionAction => mapConversionActionRow({ conversionAction }));
  const signals = existingGoogleMeasurement(list.map(action => ({ ...action, primary_for_goal: true })), activity, customerId, now);
  return { campaign_id: campaign.id, name: campaign.name, source: customerLevel ? 'account' : 'campaign',
    actions: list.map(action => signals.actions.find(signal => signal.id === action.id)
      || { id: action.id, name: action.name || action.id, status: 'unverified', last_tag_date: null, last_conversion_date: null }) };
}

async function readGoogleEffectiveGoals({ models, scope, runtime, now = new Date(),
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory }) {
  if (runtime.deliveryMode !== 'broker') return { status: 'unavailable' };
  const customerId = runtime.customerId;
  const scopeQuery = { models, scope, loadInventory, customerId };
  const deadline = Date.now() + 26000;
  try {
    const campaigns = await selectedCampaigns(scopeQuery);
    if (!campaigns.length) return { status: 'no_campaigns' };
    if (campaigns.length > 100) return { status: 'unavailable' };
    const campaignIds = campaigns.map(campaign => campaign.id);
    const read = (section, ids = campaignIds, extra = {}) => {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs < 1000) throw Object.assign(new Error('broker_timeout'), { code: 'broker_timeout' });
      return runtime.broker.read(runtime.account, runtime.brokerContext, 'effective_goals', { section, campaignIds: ids, ...extra }, { timeoutMs });
    };
    const [tracking, configs] = await Promise.all([read('tracking'), read('campaign_configs')]);
    if (tracking.length !== 1) return { status: 'unavailable' };
    const owner = tracking[0].customer?.conversionTrackingSetting?.googleAdsConversionCustomer;
    if (!owner) return { status: 'unavailable' };
    if (owner !== `customers/${customerId}`) return { status: 'shared' };
    const accountLevel = configs.some(row => row.conversionGoalCampaignConfig.goalConfigLevel === 'CUSTOMER');
    const campaignLevel = configs.filter(row => row.conversionGoalCampaignConfig.goalConfigLevel === 'CAMPAIGN');
    const customGoalRefs = [...new Set(campaignLevel.map(row => row.conversionGoalCampaignConfig.customConversionGoal).filter(Boolean))];
    if (customGoalRefs.some(ref => !ref.startsWith(`customers/${customerId}/customConversionGoals/`))) return { status: 'shared' };
    const [actions, customerGoals, campaignGoals, customGoals, activity, gaps] = await Promise.all([
      read('actions'),
      accountLevel ? read('customer_goals') : [],
      campaignLevel.length ? read('campaign_goals', campaignLevel.map(row => row.campaign.id)) : [],
      customGoalRefs.length ? read('custom_goals', campaignIds, { customGoalIds: customGoalRefs.map(ref => ref.split('/').at(-1)) }) : [],
      runtime.broker.read(runtime.account, runtime.brokerContext, 'conversion_actions', { includeActivity: true },
        { timeoutMs: Math.max(1000, Math.min(8000, deadline - Date.now())) }).catch(() => null),
      recentConversionGaps(models, runtime.account, customerId, campaignIds, now).catch(() => new Map()),
    ]);
    if (actions.some(row => row.conversionAction.ownerCustomer !== owner)) return { status: 'shared' };
    if (JSON.stringify(campaigns) !== JSON.stringify(await selectedCampaigns(scopeQuery))) return { status: 'unavailable' };
    const evidence = { configs, customerGoals, campaignGoals, customGoals, actions, activity, customerId, now };
    return { status: 'checked', campaigns: campaigns.map(campaign => {
      const goal = effectiveActions(campaign, evidence);
      const gap = gaps.get(campaign.id);
      return goal.source !== 'unavailable' && gap ? { ...goal, no_conversions: gap } : goal;
    }) };
  } catch (error) {
    return { status: 'unavailable', reason: safe(error) };
  }
}

module.exports = { readGoogleEffectiveGoals };
