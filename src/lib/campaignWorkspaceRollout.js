'use strict';

const ENTRY = /^(clinic|group):([1-9]\d{0,9}):(google_ads|meta_ads):([1-9]\d{0,63})$/;

function rolloutEntries(env) {
  const raw = env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES;
  if (raw === undefined) return null;
  if (typeof raw !== 'string') return [];
  const entries = raw.split(',').map(entry => entry.trim());
  return entries.every(entry => {
    const match = ENTRY.exec(entry);
    return match && Number(match[2]) <= 2147483647;
  }) ? entries : [];
}

function workspaceSignalWorkerEnabled(provider, env = process.env) {
  const entries = rolloutEntries(env);
  return entries === null ? env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED === 'true'
    : entries.some(entry => entry.split(':')[2] === provider);
}

function workspaceActivationAvailable({ scope_type, scope_id }, env = process.env, provider = null) {
  const entries = rolloutEntries(env);
  const prefix = `${scope_type}:${scope_id}:${provider ? provider + ':' : ''}`;
  return entries === null ? env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED === 'true'
    : entries.some(entry => entry.startsWith(prefix));
}

function workspaceSignalAvailable({ scope_type, scope_id }, provider, accountId, env = process.env) {
  const entries = rolloutEntries(env);
  return entries === null || entries.includes(`${scope_type}:${scope_id}:${provider}:${accountId}`);
}

function scopedGoogleDestinationRefreshTargets(env = process.env) {
  if (env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED !== undefined) return [];
  return (rolloutEntries(env) || []).map(entry => entry.split(':'))
    .filter(([, , provider]) => provider === 'google_ads')
    .map(([scope_type, scopeId, provider, account_id]) => ({ scope_type, scope_id: Number(scopeId), provider, account_id }));
}

function workspaceOptimizationEnabled(env = process.env) {
  return env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES === undefined
    && env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED === 'true'
    && env.CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED === 'true';
}

module.exports = { workspaceSignalWorkerEnabled, workspaceActivationAvailable,
  workspaceSignalAvailable, workspaceOptimizationEnabled, scopedGoogleDestinationRefreshTargets };
