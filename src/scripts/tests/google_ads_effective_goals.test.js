'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { readGoogleEffectiveGoals } = require('../../services/googleAdsEffectiveGoals.service');
const { conversionFingerprint } = require('../../services/googleAdsConversionPreparation.service');
const { reviewWorkspaceGoal } = require('../../services/googleAdsWorkspaceGoalReview.service');
const { CANONICAL_ACTIONS, normalizeConfiguredAccounts } = require('../../../services/integrations-broker/src/google-goal-policy-plan');
const { preparationRevision } = require('../../lib/intake-campaign-preparation');
const { CHECK_VERSION, landingPages } = require('../../services/campaignWorkspaceLandingChecks.service');

const customer = '1234567890';
const lead = { category: 'SUBMIT_LEAD_FORM', origin: 'WEBSITE', biddable: true };
const purchase = { category: 'PURCHASE', origin: 'WEBSITE', biddable: false };
const ref = id => `customers/${customer}/conversionActions/${id}`;
const action = (id, fields, primaryForGoal, extra) => ({ conversionAction: { ...fields, primaryForGoal, id, resourceName: ref(id),
  ownerCustomer: `customers/${customer}`, name: `Action ${id}`, status: 'ENABLED', type: 'WEBPAGE', ...extra } });
const campaign = (id, clinicId, extra) => ({ provider: 'google_ads', account_id: customer, campaign_id: id,
  name: `Campaign ${id}`, status: 'ENABLED', clinicId, assigned: true, ...extra });

function fixture() {
  const campaigns = [campaign('3', 12), campaign('4', 15), campaign('5', 17), campaign('6', 12), campaign('7', 12, { paused: true })];
  const configs = [{ campaign: { id: '3', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
    conversionGoalCampaignConfig: { goalConfigLevel: 'CUSTOMER' } },
  { campaign: { id: '4', status: 'ENABLED', advertisingChannelType: 'SEARCH' },
    conversionGoalCampaignConfig: { goalConfigLevel: 'CAMPAIGN', customConversionGoal: `customers/${customer}/customConversionGoals/61` } }];
  const selection = ['3', '4', '5', '7'];
  const data = {
    tracking: [{ customer: { conversionTrackingSetting: { googleAdsConversionCustomer: `customers/${customer}` } } }],
    campaign_configs: configs,
    actions: [action('9', lead, true), action('10', lead, false), action('11', purchase, true), action('12', lead, true, { status: 'HIDDEN' })],
    customer_goals: [lead, purchase].map(customerConversionGoal => ({ customerConversionGoal })),
    campaign_goals: [{ campaign: { id: '4' }, campaignConversionGoal: { ...lead, biddable: false } }],
    custom_goals: [{ customConversionGoal: { resourceName: configs[1].conversionGoalCampaignConfig.customConversionGoal,
      status: 'ENABLED', conversionActions: [ref('10')] } }],
    activity: [{ conversionAction: { resourceName: ref('9') }, metrics: { conversionLastReceivedRequestDateTime: '2026-11-06' } }],
  };
  const calls = [];
  const input = {
    scope: { clinicIds: [12, 15], groupId: 10 },
    models: { CampaignWorkspaceSetting: { async findOne() { return { accounts: [{ provider: 'google_ads', account_id: customer, campaign_ids: selection }] }; } } },
    runtime: { deliveryMode: 'broker', customerId: customer, account: 'fixture', brokerContext: {},
      broker: { async read(account, context, family, payload) {
        assert.equal(account, input.runtime.account);
        calls.push({ family, payload }); return data[payload.section || 'activity'];
      } } },
    now: new Date('2026-12-07T07:15:00Z'),
    async loadInventory() { return { campaigns }; },
  };
  return { input, data, selection, calls, campaigns };
}

test('distinguishes inherited and campaign-specific actions, including a secondary action in a custom goal', async () => {
  const { input, calls } = fixture();
  const result = await readGoogleEffectiveGoals(input);
  assert.equal(result.status, 'checked');
  assert.deepEqual(result.campaigns.map(c => [c.campaign_id, c.source, c.actions.map(a => [a.id, a.status])]),
    [['3', 'account', [['9', 'stale_tag']]], ['4', 'campaign', [['10', 'unverified']]]]);
  assert.deepEqual(calls[0].payload.campaignIds, ['3', '4']);
  assert.deepEqual(calls.find(call => call.payload.section === 'campaign_goals').payload.campaignIds, ['4']);
  assert.deepEqual(calls.find(call => call.payload.section === 'custom_goals').payload.customGoalIds, ['61']);
});

test('a clinic can review the group selection for its own campaigns while changes require a clinic setting', async () => {
  const { input, data, selection, campaigns, calls } = fixture();
  input.scope = { clinicIds: [12], groupId: null };
  input.loadInventory = async () => ({ campaigns, selectedClinics: [{ id_clinica: 12, grupoClinicaId: 10 }] });
  data.campaign_configs = data.campaign_configs.filter(row => row.campaign.id === '3');
  let clinicSetting = null;
  input.models.CampaignWorkspaceSetting.findOne = async ({ where }) => {
    if (where.scope_type === 'clinic' && where.scope_id === 12) return clinicSetting;
    assert.deepEqual(where, { scope_type: 'group', scope_id: 10 });
    return { accounts: [{ provider: 'google_ads', account_id: customer, campaign_ids: selection }] };
  };
  const result = await readGoogleEffectiveGoals(input);
  assert.equal(result.status, 'checked');
  assert.deepEqual(result.campaigns.map(row => row.campaign_id), ['3']);
  assert.deepEqual(calls[0].payload.campaignIds, ['3']);
  assert.deepEqual(await readGoogleEffectiveGoals({ ...input, goalReview: { campaignId: '3', actionId: '9' } }),
    { status: 'no_campaigns' });
  clinicSetting = { accounts: [] };
  assert.deepEqual(await readGoogleEffectiveGoals(input), { status: 'no_campaigns' });
});

function proposalFixture() {
  const { input, data, campaigns, calls } = fixture();
  const target = campaigns[0];
  target.id = `google_ads:${customer}:3`;
  target.destination = 'native';
  const schedule = { id: '18', resource_name: ref('18'), name: 'Schedule - ClinicaClick', type: 'UPLOAD_CLICKS',
    category: 'BOOK_APPOINTMENT', status: 'ENABLED', counting_type: 'MANY_PER_CLICK', primary_for_goal: false };
  const providerAction = action(schedule.id, { category: schedule.category, origin: 'WEBSITE' }, false,
    { name: schedule.name, type: schedule.type, countingType: schedule.counting_type });
  data.actions.push(providerAction);
  const period = { start: '2026-11-07', end: '2026-12-06' };
  const attribution = { campaign_id: '3', clinic_id: 12, action_id: '18', event: 'schedule', count: 3 };
  const proof = { schema_version: 1, status: 'checked', fingerprint: 'fixture-grant', checked_at: input.now.toISOString(),
    expires_at: new Date(+input.now + 86400000).toISOString(),
    events: [{ event: 'schedule', action_id: schedule.id, action_fingerprint: conversionFingerprint(schedule), state: 'verified', error: null }] };
  const state = { ready: true, version: 1, fingerprint: proof.fingerprint, brokerGrant: {} };
  input.listed = { clinicaclick_mapping: { schedule: schedule.id }, actions: [schedule] };
  input.attribution = Promise.resolve({ status: 'checked', period, conversions: [attribution] });
  input.loadContext = async () => {
    return { events: ['schedule'], accountId: customer, fingerprint: state.fingerprint, brokerGrant: state.brokerGrant,
      setting: { id: 'fixture-setting', version: state.version, signal_preparation: { google_ads: { [customer]: proof } } } };
  };
  input.loadEvidence = async ({ campaigns: selected }) => {
    assert.deepEqual(selected.map(row => row.id), [target.id]);
    if (state.changeVersion) state.version++;
    if (state.moveClinic) target.clinicId = 15;
    return new Map([[target.id, { reception: { checked: true, ready: state.ready } }]]);
  };
  return { input, state, schedule, providerAction, proof, target, attribution, data, calls, period };
}

test('builds a proposal from current reception, the technical proof and the attributable canonical action', async () => {
  const { input, calls, period } = proposalFixture();
  const got = await readGoogleEffectiveGoals(input);
  assert.deepEqual(got.campaigns[0].proposal, { event: 'schedule', clinic_id: 12, action_id: '18', count: 3, period });
  assert.equal(got.campaigns[1].proposal, undefined);
  assert(calls.every(call => ['effective_goals', 'conversion_actions'].includes(call.family)));
});

test('only shows zero bookings after checking the exact campaign, clinic and action', async () => {
  const { input, target, attribution, period } = proposalFixture();
  target.googleMaximizesClicks = true;
  const read = async () => (await readGoogleEffectiveGoals({ ...input, campaignId: '3' })).campaigns[0].bidding_progress;
  assert.deepEqual(await read(), { event: 'schedule', clinic_id: 12, status: 'attribution_unavailable' });
  const report = await input.attribution;
  report.coverage = { campaigns: new Map([['3', 12]]), actions: new Map([['18', 'schedule']]) };
  assert.deepEqual(await read(), { event: 'schedule', clinic_id: 12, status: 'measured', count: 3, minimum: 15, period });
  report.conversions = [{ ...attribution, campaign_id: '9', count: 50 }];
  assert.deepEqual(await read(), { event: 'schedule', clinic_id: 12, status: 'measured', count: 0, minimum: 15, period });
  report.coverage.campaigns.set('3', 15);
  assert.equal((await read()).status, 'attribution_unavailable');
  delete input.listed.clinicaclick_mapping.schedule;
  assert.equal((await read()).status, 'needs_setup');
});

test('advises each search campaign known to maximize clicks using enough exact verified conversions', async t => {
  for (const [label, change, expected, proposed] of [
    ['healthy objective unrelated to the attributed conversions', ({ data, attribution }) => {
      data.activity[0].metrics.conversionLastReceivedRequestDateTime = '2026-12-06';
      attribution.count = 15;
    }, 'keep_clicks'],
    ['enough conversions for the action already used in the campaign objective', ({ data, attribution }) => {
      const { customConversionGoal } = data.custom_goals[0];
      data.campaign_configs[0].conversionGoalCampaignConfig = { goalConfigLevel: 'CAMPAIGN', customConversionGoal: customConversionGoal.resourceName };
      data.campaign_goals.push({ campaign: { id: '3' }, campaignConversionGoal: { ...lead, biddable: false } });
      customConversionGoal.conversionActions = [ref('18')];
      attribution.count = 15;
    }, 'consider_conversions'],
    ['enough conversions for the replacement objective', ({ attribution }) => {
      attribution.count = 15;
    }, 'consider_conversions', true],
    ['enough conversions but for another clinic', ({ attribution }) => { attribution.count = 50; attribution.clinic_id = 15; }, 'keep_clicks'],
    ['technical proof without enough attributed conversions', ({ attribution }) => { attribution.count = 14; }, 'keep_clicks'],
    ['enough conversions but outdated technical proof', ({ attribution, proof }) => {
      attribution.count = 23; proof.expires_at = '2026-12-06T00:00:00Z';
    }, 'keep_clicks'],
    ['enough conversions but reception needs review', ({ attribution, state }) => { attribution.count = 23; state.ready = false; }, 'keep_clicks'],
    ['no current strategy observation', ({ target }) => { delete target.googleMaximizesClicks; }, undefined],
    ['another campaign type', ({ data }) => { data.campaign_configs[0].campaign.advertisingChannelType = 'DISPLAY'; }, undefined],
  ]) await t.test(label, async () => {
    const example = proposalFixture();
    example.target.googleMaximizesClicks = true;
    change(example);
    const result = await readGoogleEffectiveGoals(example.input);
    const [target, other] = result.campaigns;
    assert.equal(target.bidding?.state, expected);
    assert.equal(other.bidding, undefined);
    if (expected === 'consider_conversions') {
      assert.deepEqual(target.bidding, { state: expected, event: 'schedule', clinic_id: 12, count: 15, period: example.period,
        ...(proposed ? { requires_goal: true } : {}) });
      assert.equal(target.proposal?.action_id, proposed ? '18' : undefined);
    }
  });
});

test('only recommends value-based bidding with enough attributed treatments and varied payment evidence', async () => {
  const { input, state, data, target, attribution, proof, schedule } = proposalFixture();
  target.googleBidsForConversions = true;
  target.channelType = 'SEARCH';
  const attended = { ...schedule, id: '60', resource_name: ref('60'), name: 'Appointment Attended - ClinicaClick', category: 'CONVERTED_LEAD' };
  const treatment = { ...attended, id: '61', resource_name: ref('61'), name: 'Treatment Completed - ClinicaClick' };
  for (const [event, item] of [['appointment_attended', attended], ['treatment_completed', treatment]]) {
    data.actions.push(action(item.id, { category: item.category, origin: 'WEBSITE' }, false,
      { name: item.name, type: item.type, countingType: item.counting_type }));
    input.listed.actions.push(item);
    input.listed.clinicaclick_mapping[event] = item.id;
    proof.events.push({ event, action_id: item.id, action_fingerprint: conversionFingerprint(item), state: 'verified', error: null });
  }
  const originalContext = input.loadContext;
  input.loadContext = async () => ({ ...await originalContext(), events: ['schedule', 'appointment_attended', 'treatment_completed'] });
  const goal = data.custom_goals[0].customConversionGoal;
  data.campaign_configs[0].conversionGoalCampaignConfig = { goalConfigLevel: 'CAMPAIGN', customConversionGoal: goal.resourceName };
  data.campaign_goals.push({ campaign: { id: '3' }, campaignConversionGoal: { ...lead, biddable: false } });
  goal.conversionActions = [attended.resource_name, treatment.resource_name];
  const result = await input.attribution;
  input.runtime.account = { timeZone: 'Europe/Madrid' };
  result.period = { start: '2026-10-25', end: '2026-11-23' };
  result.conversions = [{ ...attribution, event: 'treatment_completed', action_id: treatment.id, count: 15 }];
  const attempts = Array.from({ length: 15 }, (_, index) => ({ eventId: `appointment-${index + 1}-treatment-completed`,
    requestMetadata: { conversion_occurred_at: '2026-11-20T13:00:00Z', currency: 'EUR', value_provenance: 'payment',
      value_is_fallback: false, value_amount: index < 14 ? 250 : 400 } }));
  input.models.GoogleAdsConversionUploadAttempt = { findAll: async ({ where }) => {
    assert.deepEqual(where.requestMetadata, { campaign_id: '3' });
    assert.equal(where.conversionAction, treatment.resource_name);
    assert.equal(where.attemptedAt[Op.gte].toISOString(), '2026-10-24T00:00:00.000Z');
    return attempts;
  } };
  const review = async () => (await readGoogleEffectiveGoals(input)).campaigns[0].bidding;
  assert.deepEqual(await review(), { state: 'consider_value', clinic_id: 12, event: 'treatment_completed',
    count: 15, paid: 15, period: result.period, requires_goal: true });
  const distinct = attempts[14].requestMetadata;
  // The account changes from summer time to standard time on the first day.
  for (const time of ['2026-10-24T22:00:00Z', '2026-11-23T22:59:59Z']) {
    distinct.conversion_occurred_at = time;
    assert.equal((await review()).paid, 15);
  }
  for (const time of ['2026-10-24T21:59:59Z', '2026-11-23T23:00:00Z']) {
    distinct.conversion_occurred_at = time;
    assert.equal(await review(), undefined);
  }
  distinct.conversion_occurred_at = '2026-11-20T13:00:00Z';
  attempts[14].requestMetadata.value_amount = 250;
  assert.equal(await review(), undefined);
  attempts[14].requestMetadata.value_amount = 400;
  attempts[14].requestMetadata.value_is_fallback = true;
  assert.equal(await review(), undefined);
  attempts[14].requestMetadata.value_is_fallback = false;
  input.runtime.account.timeZone = null;
  assert.equal(await review(), undefined);
  input.runtime.account.timeZone = 'Europe/Madrid';
  state.ready = false;
  assert.equal(await review(), undefined);
});

test('a managed campaign recommends the next authorized stage without replacing the lead plan binding', async () => {
  const { input, data, target, attribution, proof, schedule } = proposalFixture();
  target.destination = 'web';
  input.assess = () => ({ ready: true });
  target.googleBidsForConversions = true;
  target.channelType = 'SEARCH';
  const ownerGoal = data.custom_goals[0].customConversionGoal;
  data.campaign_configs[0].conversionGoalCampaignConfig = { goalConfigLevel: 'CAMPAIGN', customConversionGoal: ownerGoal.resourceName };
  data.campaign_goals.push({ campaign: { id: '3' }, campaignConversionGoal: { ...lead, biddable: false } });
  const enrolled = [schedule.id];
  input.models.IntakeConfig = { findAll: async ({ where }) => where.assignment_scope === 'clinic' ? [{
    config: { google_ads: { goal_policy: { accounts: [{ customer_id: customer,
      strategy_ref: 'workspace:clinic:12:campaign:3', owned_custom_goal_resource_name: ownerGoal.resourceName,
      workspace_allowed_action_ids: enrolled }] } } },
  }] : [] };
  const form = { ...schedule, id: '59', resource_name: ref('59'), name: CANONICAL_ACTIONS.lead.name, category: 'SUBMIT_LEAD_FORM' };
  const attended = { ...schedule, id: '60', resource_name: ref('60'), name: 'Appointment Attended - ClinicaClick', category: 'CONVERTED_LEAD' };
  for (const [event, item] of [['lead', form], ['appointment_attended', attended]]) {
    data.actions.push(action(item.id, { category: item.category, origin: 'WEBSITE' }, false,
      { name: item.name, type: item.type, countingType: item.counting_type }));
    input.listed.actions.push(item);
    input.listed.clinicaclick_mapping[event] = item.id;
    proof.events.push({ event, action_id: item.id, action_fingerprint: conversionFingerprint(item), state: 'verified', error: null });
  }
  enrolled.push(form.id, attended.id);
  const originalContext = input.loadContext;
  const account = { provider: 'google_ads', account_id: customer, campaign_ids: ['3'] };
  const events = ['lead', 'schedule', 'appointment_attended'];
  input.loadContext = async () => {
    const context = await originalContext();
    return { ...context, events, setting: { ...context.setting, accounts: [account], activation: {
      schema_version: 2, status: 'active', mode: 'measurement', signals: { enabled: true, events }, account_authorizations: [account],
    } } };
  };
  const evidence = await input.attribution;
  attribution.count = 15;
  const attendance = { ...attribution, event: 'appointment_attended', action_id: attended.id, count: 40 };
  evidence.conversions.push(attendance);
  evidence.coverage = { campaigns: new Map([['3', 12]]), actions: new Map([[schedule.id, 'schedule'], [attended.id, 'appointment_attended']]) };
  const read = async () => (await readGoogleEffectiveGoals({ ...input, campaignId: '3' })).campaigns[0];
  ownerGoal.conversionActions = [form.resource_name];
  let review = await read();
  assert.equal(review.proposal?.event, 'lead');
  assert.equal(review.bidding?.event, 'schedule');
  assert.equal(review.bidding?.requires_goal, true);

  ownerGoal.conversionActions = [schedule.resource_name];
  target.googleMaximizesClicks = true;
  assert.equal((await read()).bidding?.event, 'schedule');
  target.googleMaximizesClicks = false;
  attendance.count = 4;
  assert.deepEqual((await read()).bidding_progress,
    { event: 'appointment_attended', clinic_id: 12, status: 'measured', count: 4, minimum: 15, period: evidence.period });
  attendance.count = 40;
  review = await read();
  assert.equal(review.bidding?.event, 'appointment_attended');
  enrolled.pop();
  assert.equal((await read()).bidding, undefined);
  enrolled.push(attended.id);

  ownerGoal.conversionActions = [attended.resource_name];
  review = await read();
  assert.equal(review.bidding, undefined);
  assert.deepEqual(review.bidding_progress, { event: 'treatment_completed', clinic_id: 12, status: 'needs_setup' });
});

function reviewFixture() {
  const { input, schedule } = proposalFixture();
  const accountRef = `customers/${customer}`;
  const campaignRef = id => `${accountRef}/campaigns/${id}`;
  const config = id => ({ campaign_id: id, campaign_status: 'ENABLED', advertising_channel_type: 'SEARCH',
    campaign_resource_name: campaignRef(id), resource_name: `${accountRef}/conversionGoalCampaignConfigs/${id}`,
    goal_config_level: 'CUSTOMER', custom_conversion_goal: null });
  const oldAction = { id: '9', status: 'ENABLED', name: 'Old form', primary_for_goal: true, category: lead.category, origin: lead.origin };
  const canonical = Object.entries(CANONICAL_ACTIONS).map(([event, definition], i) => {
    const id = String(20 + i);
    return { ...schedule, name: definition.name, id, resource_name: ref(id), owner_customer: accountRef, origin: 'WEBSITE',
      ...(event === 'schedule' ? schedule : {}) };
  });
  const snapshot = {
    conversion_tracking: { customer_id: customer, conversion_customer_id: customer },
    conversion_actions: [...canonical, oldAction],
    custom_goals: [], campaign_configs: [config('3'), config('4')],
    customer_conversion_goals: [lead],
    campaign_conversion_goals: ['3', '4'].map(id => ({ campaign_id: id, ...lead,
      resource_name: `${accountRef}/campaignConversionGoals/${id}~${lead.category}~${lead.origin}` })),
  };
  const calls = [];
  const options = { runtime: input.runtime, campaignId: '3', expectedActionId: schedule.id, expectedAction: schedule,
    proposal: { action_id: schedule.id, event: 'schedule', clinic_id: 12 }, previousActionIds: ['9'],
    previousConfig: { goalConfigLevel: 'CUSTOMER' }, async fetchSnapshot(params) { calls.push(params); return snapshot; } };
  return { input, snapshot, options, calls };
}

test('checking the proposal builds a single-campaign plan with the real policy planner, by reads only', async () => {
  const { input, options, calls } = reviewFixture();
  let candidate;
  input.goalReview = { campaignId: options.campaignId, actionId: options.expectedActionId, capturePlan: value => { candidate = value; } };
  input.reviewGoal = request => reviewWorkspaceGoal({ ...request, fetchSnapshot: options.fetchSnapshot });
  const result = await readGoogleEffectiveGoals(input);
  assert.equal(result.goal_change_review.status, 'compatible');
  assert.match(result.goal_change_review.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(candidate.revision, { settingId: 'fixture-setting', settingVersion: 1, fingerprint: 'fixture-grant' });
  assert.deepEqual(Object.keys(result.goal_change_review), ['status', 'digest']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].account, { customer_id: customer, campaign_ids: ['3'] });
  assert.equal(calls[0].runtime, input.runtime);
  assert.deepEqual(result.campaigns.map(campaign => campaign.campaign_id), ['3']);
});

test('focuses a single campaign and distinguishes ClinicaClick actions by account, type and category', async () => {
  const { input, data, calls } = fixture();
  Object.assign(data.actions[1].conversionAction, { name: 'Lead - ClinicaClick', type: 'UPLOAD_CLICKS' });
  const result = await readGoogleEffectiveGoals({ ...input, campaignId: '4' });
  assert.deepEqual(result.campaigns.map(row => row.campaign_id), ['4']);
  assert.equal(result.campaigns[0].actions[0].clinicaclick_event, 'lead');
  assert.deepEqual(calls[0].payload.campaignIds, ['4']);
  assert.deepEqual(await readGoogleEffectiveGoals({ ...input, campaignId: '5' }), { status: 'no_campaigns' });
});

test('suggests the initial form goal with a current test and an authorized campaign even before a real conversion', async t => {
  const { input, data, target, proof } = proposalFixture();
  const priorRollout = process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES;
  t.after(() => {
    if (priorRollout === undefined) delete process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES;
    else process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = priorRollout;
  });
  process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = `group:10:google_ads:${customer}`;
  const canonical = { id: '60', resource_name: ref('60'), name: CANONICAL_ACTIONS.lead.name, type: 'UPLOAD_CLICKS',
    category: lead.category, status: 'ENABLED', counting_type: 'MANY_PER_CLICK', primary_for_goal: false };
  data.actions.push(action(canonical.id, lead, false, { name: canonical.name, type: canonical.type, countingType: canonical.counting_type }));
  target.destination = 'web';
  input.listed = { clinicaclick_mapping: { lead: canonical.id }, actions: [canonical] };
  input.attribution = Promise.resolve({ status: 'unavailable' });
  input.campaignId = '3';
  proof.events = [{ event: 'lead', action_id: canonical.id, action_fingerprint: conversionFingerprint(canonical), state: 'verified', error: null }];
  const account = { provider: 'google_ads', account_id: customer, campaign_ids: ['3'] };
  const loadContext = input.loadContext;
  const activation = { schema_version: 2, status: 'active', mode: 'measurement', signals: { enabled: true, events: ['lead'] }, account_authorizations: [account] };
  input.loadContext = async () => {
    const context = await loadContext();
    return { ...context, events: ['lead'], setting: { ...context.setting, scope_type: 'group', scope_id: 10, accounts: [account], activation } };
  };
  let tested = true;
  input.assess = () => ({ ready: false, googleFormTestVerified: tested });
  const result = await readGoogleEffectiveGoals(input);
  assert.deepEqual(result.campaigns[0].proposal, { event: 'lead', clinic_id: 12, action_id: '60', count: null, period: null });
  tested = false;
  assert.equal((await readGoogleEffectiveGoals(input)).campaigns[0].proposal, undefined);
  tested = true;
  activation.account_authorizations = [{ ...account, campaign_ids: ['4'] }];
  assert.equal((await readGoogleEffectiveGoals(input)).campaigns[0].proposal, undefined);
});

test('prepares only the verified Lead action for the workspace campaign without editing unrelated settings', async () => {
  const { snapshot, options } = reviewFixture();
  const canonical = snapshot.conversion_actions.find(action => action.name === CANONICAL_ACTIONS.lead.name);
  canonical.category = lead.category;
  snapshot.conversion_actions = [canonical, snapshot.conversion_actions.at(-1)];
  options.proposal = { event: 'lead', action_id: canonical.id, clinic_id: 12 };
  options.expectedAction = canonical;
  options.expectedActionId = canonical.id;
  let candidate;
  options.capturePlan = result => { candidate = result; };
  assert.equal((await reviewWorkspaceGoal(options)).status, 'compatible');
  assert.deepEqual(candidate.plan.desired_custom_goal.conversion_actions, [ref(canonical.id)]);
  assert.deepEqual(candidate.plan.configured_campaign_ids, ['3']);
  assert.deepEqual(candidate.plan.operations.conversion_actions, []);
  assert.deepEqual(candidate.plan.operations.customer_conversion_goals, []);
  assert(candidate.plan.operations.campaign_goal_configs.every(operation => operation.update.resourceName.endsWith('/3')));
});

test('the goal writer can promote a verified attendance action within an existing campaign selection', async () => {
  const { snapshot, options } = reviewFixture();
  const form = snapshot.conversion_actions.find(action => action.name === CANONICAL_ACTIONS.lead.name);
  form.category = lead.category;
  const owned = `customers/${customer}/customConversionGoals/61`;
  const booked = options.expectedAction;
  const attended = { ...booked, id: '60', resource_name: ref('60'), owner_customer: `customers/${customer}`,
    name: 'Appointment Attended - ClinicaClick', category: 'CONVERTED_LEAD' };
  const call = { ...booked, id: '61', resource_name: ref('61'), owner_customer: `customers/${customer}`,
    name: 'Calls from ads', type: 'AD_CALL', category: 'PHONE_CALL_LEAD' };
  snapshot.conversion_actions.push(attended, call);
  const [binding] = normalizeConfiguredAccounts([{ customer_id: customer, strategy_ref: 'workspace:clinic:12:campaign:3',
    campaign_ids: ['3'], canonical_action_ids: { lead: form.id }, bidding_action_key: 'lead' }]);
  snapshot.custom_goals = [{ resource_name: owned, status: 'ENABLED', name: binding.custom_goal_name,
    conversion_actions: [booked.resource_name, call.resource_name] }];
  Object.assign(snapshot.campaign_configs[0], { goal_config_level: 'CAMPAIGN', custom_conversion_goal: owned });
  snapshot.campaign_conversion_goals.forEach(goal => { goal.biddable = false; });
  Object.assign(options, {
    proposal: { action_id: form.id, event: 'lead', clinic_id: 12 }, expectedActionId: form.id, expectedAction: form,
    previousConfig: { goalConfigLevel: 'CAMPAIGN', customConversionGoal: owned }, previousActionIds: [booked.id, call.id],
    membership: { allowedIds: [form.id, booked.id, attended.id, call.id], ownedGoal: owned,
      verifiedEvents: [{ event: 'appointment_attended', action_id: attended.id, action_fingerprint: conversionFingerprint(attended) }] },
    requestedPrimaryIds: [attended.id, call.id],
  });
  let candidate;
  options.capturePlan = result => { candidate = result; };
  assert.equal((await reviewWorkspaceGoal(options)).status, 'compatible');
  assert.deepEqual(candidate.plan.desired_custom_goal.conversion_actions, [attended.resource_name, call.resource_name]);
  assert.deepEqual(candidate.plan.configured_campaign_ids, ['3']);
  assert.deepEqual(candidate.plan.operations.conversion_actions, []);
  options.membership.verifiedEvents = [];
  assert.equal((await reviewWorkspaceGoal(options)).status, 'selection_invalid');
});

test('goal review stops on changed evidence, an existing custom goal or an incomplete catalogue', async t => {
  for (const [label, expected, mutate] of [
    ['expected action changed', 'changed', ({ options }) => { options.expectedActionId = '19'; }],
    ['earlier conversion became secondary', 'changed', ({ snapshot }) => { snapshot.conversion_actions.at(-1).primary_for_goal = false; }],
    ['campaign paused', 'changed', ({ snapshot }) => { snapshot.campaign_configs[0].campaign_status = 'PAUSED'; }],
    ['another conversion owner', 'unavailable', ({ snapshot }) => { snapshot.conversion_tracking.conversion_customer_id = '9999999999'; }],
    ['missing purchase action', 'conversion_setup', ({ snapshot }) => { snapshot.conversion_actions.splice(4, 1); }],
    ['existing custom goal', 'custom_goal', ({ snapshot, options }) => {
      const resource = `customers/${customer}/customConversionGoals/61`;
      Object.assign(options.previousConfig, { goalConfigLevel: 'CAMPAIGN', customConversionGoal: resource });
      Object.assign(snapshot.campaign_configs[0], { goal_config_level: 'CAMPAIGN', custom_conversion_goal: resource });
    }],
    ['smart campaign', 'unavailable', ({ snapshot }) => { snapshot.campaign_configs[0].advertising_channel_type = 'SMART'; }],
    ['provider denied read', 'unavailable', ({ options }) => { options.fetchSnapshot = async () => { throw Error('scope_denied'); }; }],
  ]) await t.test(label, async () => {
    const sample = reviewFixture();
    mutate(sample);
    assert.deepEqual(await reviewWorkspaceGoal(sample.options), { status: expected });
  });
});

test('suppresses proposals on stale proof, an incompatible provider mapping or a moved campaign', async t => {
  for (const [label, change] of [
    ['another action was measured', ({ attribution }) => { attribution.action_id = '17'; }],
    ['another clinic was measured', ({ attribution }) => { attribution.clinic_id = 15; }],
    ['the action changed since validation', ({ schedule }) => { schedule.name = 'Replaced action'; }],
    ['Google returned a different action in the effective goals read', ({ providerAction }) => { providerAction.conversionAction.status = 'HIDDEN'; }],
    ['the proof has expired', ({ proof }) => { proof.expires_at = '2026-12-06T00:00:00Z'; }],
    ['the checked runtime lost the broker grant', ({ state }) => { state.brokerGrant = null; }],
    ['the reception is pending', ({ state }) => { state.ready = false; }],
    ['the selection changed during the check', ({ state }) => { state.changeVersion = true; }],
    ['the campaign moved during the check', ({ state }) => { state.moveClinic = true; }],
    ['a current action still receives data', ({ data }) => {
      data.actions.push(action('16', lead, true));
      data.activity.push({ conversionAction: { resourceName: ref('16') },
        metrics: { conversionLastReceivedRequestDateTime: '2026-12-06', conversionLastConversionDate: '2026-12-06' } });
    }],
  ]) await t.test(label, async () => {
    const example = proposalFixture();
    change(example);
    const result = await readGoogleEffectiveGoals(example.input);
    assert(result.campaigns?.every(goal => !goal.proposal) ?? result.status === 'unavailable');
  });
});

test('only the exact effective website action is compared with fresh landing observations of its own clinic', async () => {
  const { input, data, calls, campaigns } = fixture();
  const target = 'a'.repeat(64), anotherTag = 'b'.repeat(64);
  const urls = ['https://example.test/ads/first/', 'https://example.test/ads/second/', 'https://example.test/ads/third/'];
  const landing = { destination: 'web', destinationCheckedAt: input.now.toISOString(), destinationComplete: true, urls };
  Object.assign(campaigns[0], landing);
  Object.assign(campaigns[1], landing);
  data.activity.push({ conversionAction: { resourceName: ref('10') }, metrics: { conversionLastReceivedRequestDateTime: '2026-11-06' } });
  data.web_tags = [
    { conversionAction: { id: '9', webTagTarget: target } },
    { conversionAction: { id: '10', webTagTarget: anotherTag } },
  ];
  const selectedClinics = [{ id_clinica: 12 }, { id_clinica: 15 }];
  input.loadInventory = async () => ({ campaigns, selectedClinics, groups: [] });
  const records = selectedClinics.map((clinic, index) => {
    const record = { assignment_scope: 'clinic', clinic_id: clinic.id_clinica, domains: ['example.test'], config: {} };
    const ids = landingPages(landing, { domains: record.domains, observations: {} }, input.now).map(page => page.id);
    const checked_at = input.now.toISOString();
    const observed = { status: 'verified', checked_at, version: CHECK_VERSION };
    const booking = { page_id: 'c'.repeat(64), google_web_tags: [target] };
    record.config.campaign_landing_checks = { revision: preparationRevision(record), observations: index
      ? { [ids[0]]: { ...observed, google_web_tags: [target] } }
      : { [ids[0]]: { ...observed, google_web_tags: [target, anotherTag], google_tag_manager_declared: true, google_booking_tags: [booking] },
        [ids[1]]: { ...observed, google_web_tags: [], google_tag_manager_declared: true,
          google_booking_tags: [booking, { page_id: 'd'.repeat(64), google_web_tags: [], google_tag_manager_declared: true }] },
        [ids[2]]: { ...observed, checked_at: '2026-12-05T00:00:00Z', google_web_tags: [target], google_tag_manager_declared: true,
          google_booking_tags: [{ page_id: 'e'.repeat(64), google_web_tags: [target] }] } } };
    return record;
  });
  input.models.IntakeConfig = { async findAll() { return records; } };
  const result = await readGoogleEffectiveGoals(input);
  assert.deepEqual(result.campaigns.map(goal => goal.actions[0].web_tag), [
    { expected_pages: 3, checked_pages: 2, matching_pages: 1, tag_manager_unverified_pages: 1,
      booking_forms: { checked_pages: 2, matching_pages: 1, tag_manager_unverified_pages: 1 } },
    { expected_pages: 3, checked_pages: 1, matching_pages: 0 },
  ]);
  assert.deepEqual(calls.find(call => call.payload.section === 'web_tags').payload.actionIds, ['9', '10']);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${target}|${anotherTag}|example.test`));
  delete data.web_tags;
  const legacy = await readGoogleEffectiveGoals(input);
  assert.equal(legacy.status, 'checked');
  assert(legacy.campaigns.every(goal => !goal.actions.some(action => action.web_tag)));
});

test('a shared conversion owner, incomplete provider result or moving scope cannot appear as confirmed', async () => {
  const shared = fixture();
  shared.data.tracking[0].customer.conversionTrackingSetting.googleAdsConversionCustomer = 'customers/2222222222';
  assert.deepEqual(await readGoogleEffectiveGoals(shared.input), { status: 'shared' });
  const incomplete = fixture();
  incomplete.data.custom_goals = [];
  assert.equal((await readGoogleEffectiveGoals(incomplete.input)).campaigns[1].source, 'unavailable');
  const revoked = fixture();
  const original = revoked.input.runtime.broker.read;
  revoked.input.runtime.broker.read = (...args) => { revoked.selection.splice(1, 1); return original(...args); };
  assert.deepEqual(await readGoogleEffectiveGoals(revoked.input), { status: 'unavailable' });
});

test('a week of traffic without conversions is shown only with current and complete scoped Google metrics', async t => {
  const start = '2026-11-28', end = '2026-12-04';
  const now = new Date('2026-12-06T23:15:00Z'); // Already December 7 in the advertising account timezone.
  const rowsFor = campaignId => Array.from({ length: 7 }, (_, index) => ({ campaignId,
    date: new Date(Date.UTC(2026, 10, 28 + index)).toISOString().slice(0, 10),
    clicks: index ? '0' : '5', conversions: '0.000000', updated_at: now,
  }));
  for (const [label, change, expectGap] of [
    ['complete', rows => rows, true],
    ['coverage gap', rows => rows.slice(0, 6), false],
    ['stale observation', rows => rows.map((row, i) => i ? row : { ...row, updated_at: '2026-12-03' }), false],
    ['no traffic', rows => rows.map(row => ({ ...row, clicks: '0' })), false],
    ['confirmed conversion', rows => rows.map((row, i) => i ? row : { ...row, conversions: '0.250000' }), false],
  ]) await t.test(label, async () => {
    const { input, data } = fixture();
    input.now = now;
    input.runtime.account = { id: 33, timeZone: 'Europe/Madrid' };
    data.campaign_configs.pop();
    input.models.GoogleAdsInsightsDaily = { async findAll({ where }) {
      assert.deepEqual(where, { clinicGoogleAdsAccountId: 33, customerId: customer, campaignId: { [Op.in]: ['3', '4'] },
        date: { [Op.between]: [start, end] } });
      return [...change(rowsFor('3')), ...rowsFor('4')];
    } };
    const { campaigns } = await readGoogleEffectiveGoals(input);
    assert.deepEqual(campaigns[0].no_conversions, expectGap ? { start, end, clicks: 5 } : undefined);
    assert.equal(campaigns[1].source, 'unavailable');
    assert.equal(campaigns[1].no_conversions, undefined);
  });
});
