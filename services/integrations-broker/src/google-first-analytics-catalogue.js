'use strict';

const { fail } = require('./errors');
const { property } = require('./google-analytics-contract');

// Google returns account pages, each with its own property summaries. Only the
// native property identifier and human-readable label belong in the picker.
async function listCandidateAnalyticsProperties({ http, token, signal }) {
  const properties = new Map();
  const tokens = new Set();
  let next = '';
  do {
    const path = '/v1beta/accountSummaries?pageSize=200' + (next ? '&pageToken=' + encodeURIComponent(next) : '');
    const page = await http({ hostname: 'analyticsadmin.googleapis.com', path, token, signal });
    if (!page || typeof page !== 'object' || Array.isArray(page)
      || (Object.hasOwn(page, 'accountSummaries') && !Array.isArray(page.accountSummaries))) fail('provider_failed');
    for (const account of page.accountSummaries || []) {
      if (!account || typeof account !== 'object' || Array.isArray(account)
        || (Object.hasOwn(account, 'propertySummaries') && !Array.isArray(account.propertySummaries))) fail('provider_failed');
      for (const summary of account.propertySummaries || []) {
        if (!summary || typeof summary.property !== 'string' || !/^properties\/[1-9]\d{0,19}$/.test(summary.property)
          || typeof summary.displayName !== 'string' || summary.displayName.length > 100) fail('provider_failed');
        const { assetRef, propertyName } = property(summary.property);
        const displayName = summary.displayName.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim() || propertyName;
        const previous = properties.get(assetRef);
        if (previous && previous.displayName !== displayName) fail('provider_failed');
        properties.set(assetRef, { assetRef, propertyName, displayName });
      }
    }
    next = page.nextPageToken ?? '';
    if (typeof next !== 'string' || next && (!/^[A-Za-z0-9._~=+/-]{1,2048}$/.test(next) || tokens.has(next))) fail('provider_failed');
    if (next) tokens.add(next);
    if (properties.size > 1000 || tokens.size > 100) fail('provider_failed');
  } while (next);
  return [...properties.values()];
}

module.exports = { listCandidateAnalyticsProperties };
