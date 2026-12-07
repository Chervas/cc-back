'use strict';

const { schema } = require('./contracts');
const { fail } = require('./errors');
const base = require('./google-goal-policy-contract');
const { actionTagTarget, isTagTarget } = require('./google-web-tag-target');

const sections = ['tracking', 'actions', 'campaign_configs', 'campaign_goals', 'customer_goals', 'custom_goals'];
const identifier = { type: 'string', pattern: '^[1-9][0-9]{0,19}$' };
const identifiers = maxItems => ({ type: 'array', minItems: 1, maxItems, uniqueItems: true, items: identifier });
const fields = { pageToken: { type: ['string', 'null'], maxLength: 4096 }, campaignIds: identifiers(100) };
const check = schema({ ...fields, section: { enum: sections.filter(section => section !== 'custom_goals') } });
const checkCustom = schema({ ...fields, section: { const: 'custom_goals' }, customGoalIds: identifiers(100) });
const MAX_TAG_ACTIONS = 30;
const checkTags = schema({ ...fields, section: { const: 'web_tags' }, actionIds: identifiers(MAX_TAG_ACTIONS) });

function validate(payload) {
  if (payload?.section === 'custom_goals') checkCustom(payload);
  else if (payload?.section === 'web_tags') checkTags(payload);
  else check(payload);
  return payload;
}

function basePayload(payload) {
  return { section: payload.section, campaignIds: payload.campaignIds, pageToken: payload.pageToken };
}

function limit(payload) {
  if (payload.section === 'web_tags') return payload.actionIds.length;
  if (payload.section === 'campaign_configs') return payload.campaignIds.length;
  if (payload.section === 'custom_goals') return payload.customGoalIds.length;
  return base.limit(payload);
}

function query(payload) {
  validate(payload);
  if (payload.section === 'web_tags') {
    return 'SELECT customer.id, conversion_action.id, conversion_action.resource_name, conversion_action.tag_snippets FROM conversion_action'
      + ` WHERE conversion_action.type = 'WEBPAGE' AND conversion_action.id IN (${payload.actionIds.join(', ')}) LIMIT ${limit(payload) + 1}`;
  }
  const search = base.query(basePayload(payload));
  if (payload.section === 'campaign_configs') {
    return search.replace(/ LIMIT \d+$/, ` AND campaign.id IN (${payload.campaignIds.join(', ')}) LIMIT ${limit(payload) + 1}`);
  }
  if (payload.section === 'custom_goals') {
    return search.replace(/ LIMIT \d+$/, ` WHERE custom_conversion_goal.id IN (${payload.customGoalIds.join(', ')}) LIMIT ${limit(payload) + 1}`);
  }
  return search;
}

function project(row, payload, account, { projected = false } = {}) {
  if (payload.section === 'web_tags') {
    const action = row.conversionAction;
    if (!action || !payload.actionIds.includes(action.id)
      || action.resourceName !== `customers/${account.customerId}/conversionActions/${action.id}`) fail('provider_failed');
    const target = projected ? action.webTagTarget : actionTagTarget(action.tagSnippets);
    if (target !== null && !isTagTarget(target)) fail('provider_failed');
    return { customer: { id: account.customerId }, conversionAction: { id: action.id, resourceName: action.resourceName, webTagTarget: target } };
  }
  const result = base.project(row, basePayload(payload), account);
  if (payload.section === 'campaign_configs' && !payload.campaignIds.includes(result.campaign.id)
    || payload.section === 'custom_goals' && (!payload.customGoalIds.includes(result.customConversionGoal.id)
      || result.customConversionGoal.resourceName !== `customers/${account.customerId}/customConversionGoals/${result.customConversionGoal.id}`)) {
    fail('provider_failed');
  }
  return result;
}

module.exports = { limit, validate, query, project, MAX_TAG_ACTIONS };
