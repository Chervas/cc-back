'use strict';

const { schema } = require('./contracts');
const { fail } = require('./errors');

const MAX_CAMPAIGNS = 200;
const MAX_ACTIONS = 5;
const dayMs = 86400000;
const id = { type: 'string', pattern: '^[1-9][0-9]{0,19}$' };
const ids = maxItems => ({ type: 'array', minItems: 1, maxItems, uniqueItems: true, items: id });
const check = schema({
  pageToken: { type: ['string', 'null'], maxLength: 4096 },
  campaignIds: ids(MAX_CAMPAIGNS),
  actionIds: ids(MAX_ACTIONS),
  startDate: { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' },
  endDate: { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' },
});
const validDate = date => Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
const actionResource = (customerId, actionId) => `customers/${customerId}/conversionActions/${actionId}`;
const limit = payload => payload.campaignIds.length * payload.actionIds.length;

function validate(payload) {
  check(payload);
  if (!validDate(payload.startDate) || !validDate(payload.endDate) || payload.startDate > payload.endDate
    || Date.parse(payload.endDate) - Date.parse(payload.startDate) >= 31 * dayMs) fail('invalid_request');
  return payload;
}

function query(payload, account) {
  validate(payload);
  if (!/^[0-9]{10}$/.test(account?.customerId || '') || account.customerId === '0000000000') fail('scope_denied');
  const actions = payload.actionIds.map(value => `'${actionResource(account.customerId, value)}'`);
  // Use the conversion date for comparison with the CRM event dates.
  return 'SELECT customer.id, campaign.id, segments.conversion_action, metrics.all_conversions_by_conversion_date'
    + ` FROM campaign WHERE campaign.id IN (${payload.campaignIds.join(', ')})`
    + ` AND segments.conversion_action IN (${actions.join(', ')})`
    + ` AND segments.date BETWEEN '${payload.startDate}' AND '${payload.endDate}' LIMIT ${limit(payload) + 1}`;
}

function project(row, payload, account) {
  const campaignId = row?.campaign?.id;
  const ref = row?.segments?.conversionAction;
  const rawCount = row?.metrics?.allConversionsByConversionDate;
  const count = Number(rawCount);
  if (row?.customer?.id !== account.customerId || !payload.campaignIds.includes(campaignId)
    || !payload.actionIds.some(actionId => ref === actionResource(account.customerId, actionId))
    || (typeof rawCount !== 'number' && (typeof rawCount !== 'string' || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawCount)))
    || !Number.isFinite(count) || Math.abs(count) > Number.MAX_SAFE_INTEGER) fail('provider_failed');
  return {
    customer: { id: account.customerId },
    campaign: { id: campaignId },
    segments: { conversionAction: ref },
    metrics: { allConversionsByConversionDate: count },
  };
}

module.exports = { limit, validate, query, project };
