'use strict';

function actionsEnabled(customerId, env = process.env) {
  if (env.GOOGLE_ADS_BROKER_ENABLED !== 'true' || env.GOOGLE_ADS_CONVERSIONS_BROKER_ENABLED !== 'true'
    || env.GOOGLE_ADS_ACTION_MANAGEMENT_BROKER_ENABLED !== 'true'
    || String(env.RUNTIME_ROLE || '').trim().toLowerCase() === 'gateway') return false;
  const configured = env.GOOGLE_ADS_ACTION_MANAGEMENT_CUSTOMER_IDS;
  if (configured === undefined) return true;
  const ids = configured.split(',').map(id => id.trim());
  return ids.every(id => /^[0-9]{10}$/.test(id) && id !== '0000000000') && ids.includes(customerId);
}

function destinationsEnabled(customerId, env = process.env) {
  return env.GOOGLE_ADS_DESTINATIONS_BROKER_ENABLED === 'true' && actionsEnabled(customerId, env);
}

module.exports = { actionsEnabled, destinationsEnabled };
