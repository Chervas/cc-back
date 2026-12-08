'use strict';

const ENTRY = /^(clinic|group):([1-9]\d{0,9}):(google_ads|meta_ads):([1-9]\d{0,63})$/;

function parseScopeEntries(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') return [];
  const entries = raw.split(',').map(entry => entry.trim());
  return entries.every(entry => {
    const match = ENTRY.exec(entry);
    return match && Number(match[2]) <= 2147483647;
  }) ? entries : [];
}

const rolloutEntries = env => parseScopeEntries(env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES);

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

function scopedMetaReceptionRefreshTargets(env = process.env) {
  if (env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED !== undefined
    || env.CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED === 'false'
    || env.CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED === 'false'
    || env.META_MARKETING_ADS_SYNC_ENABLED !== 'true' || env.META_MARKETING_LEADGEN_ENABLED !== 'true') return [];
  const entries = parseScopeEntries(env.CAMPAIGN_WORKSPACE_META_RECEPTION_REFRESH_SCOPES) || [];
  if (entries.some(entry => entry.split(':')[2] !== 'meta_ads')) return [];
  return entries.map(entry => {
    const [scope_type, scopeId, provider, account_id] = entry.split(':');
    return { scope_type, scope_id: Number(scopeId), provider, account_id };
  });
}

function scopedDestinationRefreshTargets(env = process.env) {
  return [...scopedGoogleDestinationRefreshTargets(env), ...scopedMetaReceptionRefreshTargets(env)];
}

function scopedDestinationRefreshAllowed(owner, provider, accountId, env = process.env) {
  return scopedDestinationRefreshTargets(env).some(target => target.scope_type === owner.scope_type
    && target.scope_id === Number(owner.scope_id) && target.provider === provider && target.account_id === accountId);
}

function workspaceOptimizationEnabled(env = process.env) {
  return env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES === undefined
    && env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED === 'true'
    && env.CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED === 'true';
}

module.exports = { workspaceSignalWorkerEnabled, workspaceActivationAvailable,
  workspaceSignalAvailable, workspaceOptimizationEnabled, scopedDestinationRefreshTargets, scopedDestinationRefreshAllowed };
