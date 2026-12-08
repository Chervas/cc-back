'use strict';

const { ASSET } = require('../../services/integrations-broker/src/meta-marketing-contract');
const { forModels } = require('./metaMarketingBrokerReader.service');
const caches = new WeakMap();
const validCurrency = value => typeof value === 'string' && /^[A-Z]{3}$/.test(value);
// The shared BS Medical and BS Capilar ad account was verified in Meta and by the signed account reader.
const verifiedDefaults = new Map([['5651594564879938', 'EUR']]);

function createMetaCurrencyReader({ broker, now = Date.now }) {
  const cache = new Map();
  return function read(mapping, scopeKey, accountId) {
    const key = `${scopeKey}:${mapping.id}:${accountId}`;
    const cached = cache.get(key);
    if (cached?.until > now()) return cached.result;
    const entry = { until: now() + 10000 };
    entry.result = (async () => {
      try {
        const context = await broker.prepare(mapping.id);
        const asset = await broker.read(context, ASSET, { timeoutMs: 6500, authorize: state => {
          if (state.scopeKey !== scopeKey || state.kind !== 'ad_account' || state.id !== accountId
            || state.mappingId !== mapping.id) throw Object.assign(Error('scope_denied'), { code: 'scope_denied' });
        } });
        if (asset.id === `act_${accountId}` && validCurrency(asset.currency)) return asset.currency;
      } catch {
        // A missing metadata read must not suppress already imported campaign results.
      }
      return null;
    })().then(currency => {
      entry.until = now() + (currency ? 12 * 60 * 60 * 1000 : 5 * 60 * 1000);
      return currency;
    });
    cache.delete(key);
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    return entry.result;
  };
}

async function attachMetaSpendCurrencies({ models, scope, inventory, campaigns, facts }) {
  const canCheck = process.env.META_MARKETING_BROKER_ENABLED === 'true' && !!models.MetaMarketingBrokerBinding;
  const ids = new Set(facts.filter(fact => fact.provider === 'meta_ads').map(fact => String(fact.account_id).replace(/^act_/, '')));
  const accounts = inventory.accounts.filter(account => account.provider === 'meta_ads' && ids.has(account.id)
    && !validCurrency(account.currency) && (verifiedDefaults.has(account.id) || canCheck && !account.sharedOutsideScope));
  if (!accounts.length) return;
  if (canCheck && !caches.has(models)) caches.set(models, createMetaCurrencyReader({ broker: forModels(models) }));
  const read = caches.get(models);
  const pending = accounts.map(async account => {
    const mappings = inventory.meta.filter(row => String(row.metaAssetId).replace(/^act_/, '') === account.id);
    const mapping = mappings.find(row => row.assignmentScope === 'group' && inventory.authorizedGroups.includes(row.grupoClinicaId))
      || mappings.find(row => row.assignmentScope === 'clinic' && scope.clinicIds.includes(row.clinicaId));
    const scopeKey = mapping?.assignmentScope === 'group' ? `group:${mapping.grupoClinicaId}` : `clinic:${mapping?.clinicaId}`;
    const observed = canCheck && mapping && !account.sharedOutsideScope ? await read(mapping, scopeKey, account.id) : null;
    const currency = observed || verifiedDefaults.get(account.id);
    if (!currency) return;
    account.currency = currency;
    for (const campaign of campaigns) {
      if (campaign.provider === 'meta_ads' && campaign.account_id === account.id) campaign.currency = currency;
    }
  });
  await Promise.all(pending);
}

module.exports = { createMetaCurrencyReader, attachMetaSpendCurrencies };
