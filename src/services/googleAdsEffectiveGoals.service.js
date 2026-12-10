'use strict';

const { Op } = require('sequelize');
const { formatDateLocal, isValidTimeZone } = require('../lib/availability-calendar');
const { freshObservation } = require('./campaignWorkspaceReport.service');
const { campaignIncluded, settingScope } = require('./campaignWorkspaceSettings.service');
const { googlePreparationContext, publicProof } = require('./campaignWorkspaceGooglePreparation.service');
const { EVENT_CATALOG, existingGoogleMeasurement, mapConversionActionRow, inspectCanonicalConversion, conversionFingerprint } = require('./googleAdsConversionPreparation.service');
const { safe } = require('./googleAdsBrokerReader.service');
const { reviewWorkspaceGoal } = require('./googleAdsWorkspaceGoalReview.service');
const { workspaceSignalDecision, CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { MAX_TAG_ACTIONS } = require('../../services/integrations-broker/src/google-effective-goals-contract');
const { isTagTarget } = require('../../services/integrations-broker/src/google-web-tag-target');
const { areDestinationsCurrent, landingPages, loadLandingInstallations } = require('./campaignWorkspaceLandingChecks.service');

const MIN_ATTRIBUTED_CONVERSIONS_FOR_BIDDING = 15;
const MIN_PAID_TREATMENTS = 15;
const BIDDING_STAGES = ['schedule', 'appointment_attended', 'treatment_completed'];

function addBiddingProgress({ goal, campaign, searchCampaign, listed, attribution }) {
  const usingClicks = goal.bidding_strategy === 'maximize_clicks';
  if (!campaign || !searchCampaign || goal.source === 'unavailable'
    || !usingClicks && campaign.googleBidsForConversions !== true || goal.bidding?.event) return;
  const activeStage = Math.max(-1, ...goal.actions.map(action => BIDDING_STAGES.indexOf(action.clinicaclick_event)));
  const nextStage = usingClicks ? Math.max(0, activeStage) : Math.min(activeStage + 1, BIDDING_STAGES.length - 1);
  const event = BIDDING_STAGES[nextStage];
  const actionId = listed.clinicaclick_mapping?.[event];
  const progress = { event, clinic_id: campaign.clinicId };
  if (inspectCanonicalConversion({ listed, customerId: campaign.account_id, conversionActionId: actionId, event })) {
    goal.bidding_progress = { ...progress, status: 'needs_setup' };
    return;
  }
  const coverage = attribution?.coverage;
  if (attribution?.status !== 'checked' || coverage?.campaigns.get(goal.campaign_id) !== campaign.clinicId
    || coverage?.actions.get(actionId) !== event) {
    goal.bidding_progress = { ...progress, status: 'attribution_unavailable' };
    return;
  }
  const count = attribution.conversions.find(row => row.event === event && row.action_id === actionId
    && row.campaign_id === goal.campaign_id && row.clinic_id === campaign.clinicId)?.count ?? 0;
  goal.bidding_progress = { ...progress, status: 'measured', count,
    minimum: MIN_ATTRIBUTED_CONVERSIONS_FOR_BIDDING, period: attribution.period };
}

async function selectedCampaigns({ models, scope, customerId, loadInventory, campaignId, inheritGroupSelection = false }) {
  const [inventory, directSetting] = await Promise.all([
    loadInventory({ models, scope, accountReference: { provider: 'google_ads', account_id: customerId } }),
    models.CampaignWorkspaceSetting.findOne({ where: settingScope(scope), attributes: ['id', 'version', 'accounts'], raw: true }),
  ]);
  let setting = directSetting;
  if (!setting && inheritGroupSelection && !scope.groupId && scope.clinicIds.length === 1) {
    const groupId = inventory.selectedClinics.find(clinic => Number(clinic.id_clinica) === scope.clinicIds[0])?.grupoClinicaId;
    if (groupId) setting = await models.CampaignWorkspaceSetting.findOne({
      where: settingScope({ groupId }), attributes: ['id', 'version', 'accounts'], raw: true,
    });
  }
  if (!setting) return { campaigns: [] };
  const targets = inventory.campaigns.filter(row => row.provider === 'google_ads' && row.account_id === customerId
    && row.assigned && scope.clinicIds.includes(row.clinicId) && row.status === 'ENABLED' && !row.paused
    && (!campaignId || row.campaign_id === campaignId) && campaignIncluded(row, setting));
  const campaigns = targets.map(({ campaign_id, name, clinicId, provider, destination, urls,
      destinationCheckedAt, destinationComplete, destinationCheck, googleMaximizesClicks, googleBidsForConversions }) => ({ id: campaign_id, name, clinicId,
      provider, destination, urls, destinationCheckedAt, destinationComplete, destinationCheck, googleMaximizesClicks, googleBidsForConversions }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { campaigns, targets, selectedClinics: inventory.selectedClinics, groups: inventory.groups,
    settingId: setting.id, settingVersion: setting.version };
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
  const catalogEvent = action => Object.keys(EVENT_CATALOG).find(key => action.name === EVENT_CATALOG[key].name
    && action.category === EVENT_CATALOG[key].category && action.type === 'UPLOAD_CLICKS'
    && action.resource_name === `customers/${customerId}/conversionActions/${action.id}`);
  const secondary = active.filter(action => !chosen.has(action.resourceName)).flatMap(action => {
    const event = catalogEvent(mapConversionActionRow({ conversionAction: action }));
    return event || targetPairs.has(pair(action)) && action.primaryForGoal === false
      ? [{ id: action.id, name: action.name, ...(event ? { clinicaclick_event: event } : {}) }] : [];
  });
  return { campaign_id: campaign.id, name: campaign.name, source: customerLevel ? 'account' : 'campaign',
    ...(campaign.googleMaximizesClicks ? { bidding_strategy: 'maximize_clicks' } : {}),
    secondary_actions: secondary,
    actions: list.map(action => {
      const event = catalogEvent(action);
      const signal = signals.actions.find(signal => signal.id === action.id)
        || { id: action.id, name: action.name || action.id, status: 'unverified', last_tag_date: null, last_conversion_date: null };
      return { ...signal, ...(event ? { clinicaclick_event: event } : {}) };
    }) };
}

async function addWebTagChecks(report, { campaigns, selectedClinics, groups }, { models, actions, read, now }) {
  if (!models.IntakeConfig || !selectedClinics?.length) return;
  const landingCampaigns = new Map(campaigns.filter(campaign => ['web', 'mixed'].includes(campaign.destination)
    && campaign.urls?.length && areDestinationsCurrent(campaign, now)).map(campaign => [campaign.id, campaign]));
  const webpageActions = new Set(actions.filter(row => row.conversionAction.type === 'WEBPAGE').map(row => row.conversionAction.id));
  const review = report.filter(goal => landingCampaigns.has(goal.campaign_id));
  const needsCheck = (action, goal) => webpageActions.has(action.id) && (action.status === 'stale_tag' || !!goal.no_conversions);
  const actionIds = [...new Set(review.flatMap(goal => goal.actions.filter(action => needsCheck(action, goal)).map(action => action.id)))];
  if (!actionIds.length || actionIds.length > MAX_TAG_ACTIONS) return;
  const clinicIds = new Set(review.map(goal => landingCampaigns.get(goal.campaign_id).clinicId));
  const clinics = selectedClinics.filter(clinic => clinicIds.has(Number(clinic.id_clinica)));
  const installations = await loadLandingInstallations({ models, selectedClinics: clinics, groups });
  const campaignPages = new Map(review.map(goal => {
    const campaign = landingCampaigns.get(goal.campaign_id);
    return [goal.campaign_id, landingPages(campaign, installations.get(campaign.clinicId), now)];
  }));
  if (![...campaignPages.values()].some(pages => pages.some(page => page.googleWebTags || page.googleBookingTags?.length))) return;
  const tags = await read('web_tags', campaigns.map(campaign => campaign.id), { actionIds });
  const targetById = new Map(tags.map(({ conversionAction }) => [conversionAction.id, conversionAction.webTagTarget]));
  for (const goal of review) {
    const pages = campaignPages.get(goal.campaign_id);
    const observed = pages.filter(page => page.googleWebTags);
    const bookingById = new Map();
    for (const page of pages) {
      for (const booking of page.googleBookingTags || []) {
        const previous = bookingById.get(booking.id);
        if (!previous || booking.checkedAt > previous.checkedAt) bookingById.set(booking.id, booking);
      }
    }
    const bookingPages = [...bookingById.values()];
    if (!observed.length && !bookingPages.length) continue;
    for (const action of goal.actions.filter(item => needsCheck(item, goal))) {
      const target = targetById.get(action.id);
      if (!isTagTarget(target)) continue;
      const matched = observed.filter(page => page.googleWebTags.includes(target));
      const tagManagerUnverified = observed.filter(page =>
        page.googleTagManagerDeclared && !page.googleWebTags.includes(target)).length;
      const bookingMatches = bookingPages.filter(page => page.tags.includes(target)).length;
      const bookingTagManagerUnverified = bookingPages.filter(page => page.tagManager && !page.tags.includes(target)).length;
      action.web_tag = { expected_pages: pages.length, checked_pages: observed.length,
        matching_pages: matched.length,
        ...(tagManagerUnverified ? { tag_manager_unverified_pages: tagManagerUnverified } : {}),
        ...(bookingPages.length ? { booking_forms: { checked_pages: bookingPages.length, matching_pages: bookingMatches,
          ...(bookingTagManagerUnverified ? { tag_manager_unverified_pages: bookingTagManagerUnverified } : {}) } } : {}) };
    }
  }
}

async function paidTreatmentCoverage(models, customerId, result, timeZone) {
  if (!models.GoogleAdsConversionUploadAttempt || !isValidTimeZone(timeZone)) return null;
  const { start, end } = result.period;
  // An extra day in the upload query covers all offsets. The account's local
  // conversion date below supplies the exact boundary, including DST changes.
  const earliestUpload = new Date(Date.parse(`${start}T00:00:00Z`) - 86400000);
  if (!Number.isFinite(+earliestUpload)) return null;
  const rows = await models.GoogleAdsConversionUploadAttempt.findAll({ where: {
    customerId, clinicaId: result.clinic_id, eventName: 'treatment_completed', status: 'succeeded',
    conversionAction: `customers/${customerId}/conversionActions/${result.action_id}`,
    attemptedAt: { [Op.gte]: earliestUpload }, requestMetadata: { campaign_id: result.campaign_id },
  }, attributes: ['eventId', 'requestMetadata'], raw: true, limit: 5001 });
  if (rows.length >= 5001) return null;
  const events = new Map(rows.filter(({ requestMetadata }) => {
    const time = Date.parse(requestMetadata?.conversion_occurred_at);
    if (!Number.isFinite(time)) return false;
    const day = formatDateLocal(new Date(time), timeZone);
    return day >= start && day <= end;
  }).map(({ eventId, requestMetadata }) => [eventId, requestMetadata]));
  const amounts = [...events.values()].flatMap(meta => meta.value_provenance === 'payment' && meta.value_is_fallback === false
    && meta.currency === 'EUR' && Number(meta.value_amount) > 0 ? [Number(meta.value_amount)] : []);
  return amounts.length >= MIN_PAID_TREATMENTS && amounts.length >= result.count && amounts.length === events.size
    && new Set(amounts).size >= 2 ? amounts.length : null;
}

async function addVerifiedCampaignSignals(report, selection, { models, scope, customerId, timeZone, listed, attribution, actions, now,
  loadContext, loadEvidence, assess, proposalCampaignId, allowInitialLead, editableCampaignId, editableActionIds = [] }) {
  const byCampaign = new Map(selection.targets.map(campaign => [campaign.campaign_id, campaign]));
  const catalogue = new Map(listed.actions.map(action => [action.id, action]));
  const confirmed = new Map(actions.map(row => {
    const action = mapConversionActionRow(row);
    return [action.id, conversionFingerprint(action)];
  }));
  const candidates = report.flatMap(goal => {
    if (proposalCampaignId && goal.campaign_id !== proposalCampaignId) return [];
    const campaign = byCampaign.get(goal.campaign_id);
    if (!campaign || goal.source === 'unavailable') return [];
    const editable = goal.campaign_id === editableCampaignId;
    const allInactive = goal.actions.length > 0 && goal.actions.every(action => action.status === 'stale_tag');
    const reviewGoal = editable || !!goal.no_conversions || allInactive;
    const usesConversionBidding = campaign.googleBidsForConversions === true && campaign.channelType === 'SEARCH';
    if (!reviewGoal && (!goal.bidding && !usesConversionBidding || proposalCampaignId)) return [];
    const activeStage = Math.max(-1, ...goal.actions.map(action => BIDDING_STAGES.indexOf(action.clinicaclick_event)));
    const signals = [...BIDDING_STAGES].reverse().flatMap(event => {
      const actionId = listed.clinicaclick_mapping?.[event];
      if (inspectCanonicalConversion({ listed, customerId, conversionActionId: actionId, event })) return [];
      const fingerprint = conversionFingerprint(catalogue.get(actionId));
      if (confirmed.get(actionId) !== fingerprint) return [];
      const result = (attribution?.status === 'checked' ? attribution.conversions : []).find(row => row.event === event && row.action_id === actionId
        && row.campaign_id === campaign.campaign_id && row.clinic_id === campaign.clinicId && Number.isFinite(row.count) && row.count > 0);
      if (!result) return [];
      const currentGoal = goal.actions.some(action => action.id === actionId);
      const nextStage = BIDDING_STAGES.indexOf(event) === activeStage + 1;
      const nextStageCanBeSelected = editable && nextStage && !campaign.googleMaximizesClicks && editableActionIds.includes(actionId)
        && goal.secondary_actions?.some(action => action.id === actionId);
      const replaceCurrentGoal = reviewGoal && activeStage < 0 && !currentGoal && event === 'schedule';
      const supportsBidding = !proposalCampaignId && (goal.bidding || usesConversionBidding)
        && (goal.bidding && (currentGoal || replaceCurrentGoal) || nextStageCanBeSelected || event === 'treatment_completed' && currentGoal)
        && result.count >= MIN_ATTRIBUTED_CONVERSIONS_FOR_BIDDING;
      return replaceCurrentGoal || supportsBidding ? [{ result: { ...result, period: attribution.period },
        fingerprint, replaceCurrentGoal, supportsBidding, currentGoal }] : [];
    });
    const leadId = listed.clinicaclick_mapping?.lead;
    if (allowInitialLead && reviewGoal && campaign.destination === 'web' && (editable || !goal.actions.some(action => action.clinicaclick_event || action.id === leadId))
      && !inspectCanonicalConversion({ listed, customerId, conversionActionId: leadId, event: 'lead' })) {
      const fingerprint = conversionFingerprint(catalogue.get(leadId));
      if (confirmed.get(leadId) === fingerprint) {
        const leadSignal = { result: { event: 'lead', clinic_id: campaign.clinicId,
          action_id: leadId, count: null, period: goal.no_conversions || null }, fingerprint, replaceCurrentGoal: true, supportsBidding: false };
        // The signed workspace selection is keyed to the existing lead binding.
        // The recommended bidding event is calculated independently of that key.
        const hasBookingEvidence = signals.some(signal => signal.replaceCurrentGoal && signal.result.count >= MIN_ATTRIBUTED_CONVERSIONS_FOR_BIDDING);
        if (editableActionIds.includes(leadId) || !hasBookingEvidence) signals.unshift(leadSignal);
        else signals.push(leadSignal);
      }
    }
    return signals.length ? [{ goal, campaign, signals }] : [];
  });
  if (!candidates.length) return;
  const contextInput = { models, scope, accountId: customerId };
  const context = await loadContext(contextInput);
  if (!context.brokerGrant) return;
  const proof = publicProof(context, now);
  if (proof.status !== 'checked') return;
  const usable = candidates.flatMap(candidate => {
    const signals = candidate.signals.filter(({ result, fingerprint }) => proof.events.some(row => row.event === result.event
      && row.action_id === result.action_id && row.action_fingerprint === fingerprint && row.state === 'verified' && row.error === null));
    return signals.length ? [{ ...candidate, signals }] : [];
  });
  if (!usable.length) return;
  const evidence = await loadEvidence({ models, campaigns: usable.map(row => row.campaign),
    selectedClinics: selection.selectedClinics, groups: selection.groups, scope, now });
  const current = await loadContext(contextInput);
  if (!current.brokerGrant || current.setting.id !== context.setting.id || current.setting.version !== context.setting.version
    || current.fingerprint !== context.fingerprint) return;
  for (const { goal, campaign, signals } of usable) {
    const reception = assess(campaign, evidence.get(campaign.id));
    const result = signals.find(({ result, replaceCurrentGoal }) => replaceCurrentGoal &&
      (result.event === 'lead'
        ? (reception.ready || reception.googleFormTestVerified) && workspaceSignalDecision({ setting: current.setting,
          provider: 'google_ads', accountId: customerId, campaignId: campaign.campaign_id, eventName: 'lead' }).allowed
        : reception.ready))?.result;
    if (!reception.ready && !result) continue;
    if (result) goal.proposal = { event: result.event, clinic_id: result.clinic_id, action_id: result.action_id,
      count: result.count, period: result.period, ...(goal.campaign_id === editableCampaignId ? { editable: true } : {}) };
    // The attribution threshold is specific to the conversion and this campaign.
    // Preparing a form action does not substitute for evidence of booked appointments.
    if (!reception.ready) continue;
    for (const signal of signals) {
      if (!signal.supportsBidding || !(signal.currentGoal || signal.result === result || goal.campaign_id === editableCampaignId)) continue;
      const { event, count, period } = signal.result;
      if (event === 'treatment_completed') {
        const paid = await paidTreatmentCoverage(models, customerId, signal.result, timeZone).catch(() => null);
        if (!paid) continue;
        goal.bidding = { state: 'consider_value', clinic_id: campaign.clinicId, event, count, paid, period,
          requires_goal: !signal.currentGoal || goal.actions.length > 1 };
      } else {
        goal.bidding = { state: 'consider_conversions', clinic_id: campaign.clinicId, event, count, period,
          ...(!signal.currentGoal ? { requires_goal: true } : {}) };
      }
      break;
    }
  }
  return { settingId: current.setting.id, settingVersion: current.setting.version, fingerprint: current.fingerprint,
    verifiedEvents: proof.events.filter(row => row.state === 'verified' && row.error === null), setting: current.setting };
}

async function readGoogleEffectiveGoals({ models, scope, runtime, now = new Date(), listed, attribution,
  goalReview, campaignId, reviewGoal = reviewWorkspaceGoal,
  loadContext = googlePreparationContext,
  loadEvidence = require('./campaignWorkspace.service').loadWebEvidence,
  assess = require('./campaignWorkspacePreparation.service').assessCampaignPreparation,
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory }) {
  if (runtime.deliveryMode !== 'broker') return { status: 'unavailable' };
  const customerId = runtime.customerId;
  const scopeQuery = { models, scope, loadInventory, customerId, campaignId: goalReview?.campaignId || campaignId, inheritGroupSelection: !goalReview };
  const deadline = Date.now() + 26000;
  try {
    const selection = await selectedCampaigns(scopeQuery);
    const { campaigns } = selection;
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
    const evidence = { configs, customerGoals, campaignGoals, customGoals, actions, activity, customerId, now };
    const report = campaigns.map(campaign => {
      const goal = effectiveActions(campaign, evidence);
      if (!goalReview && campaign.googleMaximizesClicks && goal.source !== 'unavailable'
        && configs.find(row => row.campaign.id === campaign.id)?.campaign.advertisingChannelType === 'SEARCH') {
        goal.bidding = { state: 'keep_clicks', clinic_id: campaign.clinicId };
      }
      const gap = gaps.get(campaign.id);
      return goal.source !== 'unavailable' && gap ? { ...goal, no_conversions: gap } : goal;
    });
    // Older brokers and incomplete website inspections leave only this evidence pending.
    if (!goalReview && !campaignId) await addWebTagChecks(report, selection, { models, actions, read, now }).catch(() => {});
    const focus = campaigns.find(item => item.id === (goalReview?.campaignId || campaignId));
    let binding;
    if (focus && models.IntakeConfig) {
      const account = { customer_id: customerId, campaign_ids: [focus.id], strategy_ref: `workspace:clinic:${focus.clinicId}:campaign:${focus.id}` };
      const row = await require('./googleAdsWorkspaceGoalConfirmation.service').findWorkspaceGoalBinding({ models, scope, account, clinicId: focus.clinicId })
        .catch(() => null);
      binding = row?.config?.google_ads?.goal_policy?.accounts?.find(record => record.customer_id === customerId && record.strategy_ref === account.strategy_ref);
    }
    const ownedGoal = binding?.owned_custom_goal_resource_name || null;
    const editableCampaignId = ownedGoal && Array.isArray(binding.workspace_allowed_action_ids)
      && configs.some(row => row.campaign.id === focus?.id && row.conversionGoalCampaignConfig.customConversionGoal === ownedGoal) ? focus.id : null;
    if (editableCampaignId) {
      const current = report.find(goal => goal.campaign_id === editableCampaignId);
      if (current?.secondary_actions) {
        const shown = new Set([...current.actions, ...current.secondary_actions].map(action => action.id));
        current.secondary_actions.push(...actions.map(row => row.conversionAction)
          .filter(action => action.status === 'ENABLED' && binding.workspace_allowed_action_ids.includes(action.id) && !shown.has(action.id))
          .map(({ id, name }) => ({ id, name })));
      }
    }
    let revision;
    if (listed) {
      const attributed = await attribution;
      revision = await addVerifiedCampaignSignals(report, selection, { models, scope, customerId, timeZone: runtime.account?.timeZone, listed,
        attribution: attributed, actions, now, loadContext, loadEvidence, assess,
        proposalCampaignId: goalReview?.campaignId, allowInitialLead: !!(goalReview || campaignId), editableCampaignId,
        editableActionIds: binding?.workspace_allowed_action_ids }).catch(() => {});
      if (campaignId && !goalReview) {
        const campaign = selection.targets.find(row => row.campaign_id === campaignId);
        const goal = report.find(row => row.campaign_id === campaignId);
        const searchCampaign = configs.some(row => row.campaign.id === campaignId && row.campaign.advertisingChannelType === 'SEARCH');
        if (goal) addBiddingProgress({ goal, campaign, searchCampaign, listed, attribution: attributed });
      }
    }
    let review, candidate, goal;
    if (goalReview) {
      const { campaignId, actionId } = goalReview;
      goal = report.find(goal => goal.campaign_id === campaignId);
      const membership = goal?.proposal?.event === 'lead' && models.IntakeConfig
        ? Array.isArray(binding?.workspace_allowed_action_ids) && revision ? { allowedIds: binding.workspace_allowed_action_ids, ownedGoal,
            verifiedEvents: revision.verifiedEvents.filter(row => workspaceSignalDecision({ setting: revision.setting, provider: 'google_ads',
              accountId: customerId, campaignId, eventName: row.event, crmEventSource: CRM_MILESTONE_SOURCE }).allowed) } : null
        : undefined;
      review = await reviewGoal({ runtime, campaignId, proposal: goal?.proposal, expectedActionId: actionId,
        membership, requestedPrimaryIds: goalReview.primaryIds,
        previousActionIds: goal?.actions.map(action => action.id),
        expectedAction: listed?.actions.find(action => action.id === actionId),
        previousConfig: configs.find(row => row.campaign.id === campaignId)?.conversionGoalCampaignConfig,
        capturePlan: value => { candidate = value; } });
    }
    if (JSON.stringify(campaigns) !== JSON.stringify((await selectedCampaigns(scopeQuery)).campaigns)) return { status: 'unavailable' };
    if (review?.status === 'compatible' && candidate && revision) goalReview.capturePlan?.({ ...candidate, proposal: goal.proposal,
      revision: { settingId: revision.settingId, settingVersion: revision.settingVersion, fingerprint: revision.fingerprint } });
    return { status: 'checked', campaigns: report, ...(review ? { goal_change_review: review } : {}) };
  } catch (error) {
    return { status: 'unavailable', reason: safe(error) };
  }
}

module.exports = { readGoogleEffectiveGoals, selectedGoogleCampaigns: selectedCampaigns };
