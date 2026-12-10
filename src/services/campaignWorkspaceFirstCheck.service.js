'use strict';

const { createHash } = require('node:crypto');
const { EVENTS } = require('./campaignWorkspacePreferences.service');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { CHECK_LEASE_MS: GOOGLE_CHECK_LEASE_MS, checkGooglePreparation } = require('./campaignWorkspaceGooglePreparation.service');
const { checkMetaSignalPreparation } = require('./campaignWorkspaceMetaSignalPreparation.service');
const { CHECK_LEASE_MS: META_CHECK_LEASE_MS, enabled: metaCheckEnabled } = require('./campaignWorkspaceCapiPreparation.service');
const { workspaceActivationAvailable, workspaceSignalAvailable } = require('../lib/campaignWorkspaceRollout');
const { createBrokerCooldownWait } = require('../lib/metaLeadBrokerCooldown');
const { canInspectUnassignedGoogleCampaign } = require('./campaignWorkspaceGoogleDestination.service');

const JOB_TYPES = { google_ads: 'campaign_workspace_google_first_check', meta_ads: 'campaign_workspace_meta_first_check' };
const MAX_AGE_MS = 86400000;
const COOLDOWN_MS = 15 * 60000;
const GOOGLE_RENEWAL_WINDOW_MS = 60 * 60000;
const safeId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const activeCampaign = row => /^(ACTIVE|ENABLED)$/i.test(row.status || '');
const completed = reason => ({ status: 'completed', checked: false, reason });
const googlePublicationWait = retryAt => ({
  status: 'waiting', nextAllowedAt: new Date(retryAt), reason: 'google_action_publication_pending',
});
const googleProofCurrent = (proof, now) => proof?.status === 'checked' && Date.parse(proof.expires_at) > +now;
// Before the transport exposed a missing destination, the saved result was generic.
const legacyDestinationRejection = (proof, now) => googleProofCurrent(proof, now)
  && proof.publication_detection_version === undefined
  && Array.isArray(proof.events) && proof.events.some(row => row?.state === 'failed' && safeId(row.action_id)
    && row.error === 'data_manager_validation_rejected');

function firstCheckRevision(setting, provider, accountId, env) {
  const signals = setting?.preferences?.signals;
  if (setting?.preferences?.mode !== 'measurement' || signals?.enabled !== true || !Array.isArray(signals.events)
    || !signals.events.length || new Set(signals.events).size !== signals.events.length || !signals.events.every(event => EVENTS.includes(event))
    || (provider === 'meta_ads' ? !metaCheckEnabled(env) : workspaceActivationAvailable(setting, env)
      && !workspaceSignalAvailable(setting, provider, accountId, env))) return null;
  const accounts = setting.accounts?.filter(row => row.provider === provider && row.account_id === accountId);
  if (accounts?.length !== 1) return null;
  const account = accounts[0];
  return createHash('sha256').update(JSON.stringify([setting.id, setting.scope_type, Number(setting.scope_id),
    ...(provider === 'meta_ads' ? [provider] : []), accountId, account.include_future,
    [...(account.campaign_ids || [])].sort(), [...signals.events].sort()])).digest('hex');
}

function supportsCheck(campaign, provider, canInspectShared) {
  return activeCampaign(campaign) && (campaign.assigned || canInspectShared(campaign))
    && (provider === 'google_ads' || ['web', 'native', 'mixed'].includes(campaign.destination));
}

function firstCheckRequest({ setting, provider, accountId, campaigns, clinicIds, actorId, now, env, origin,
  canInspectShared = () => false, scheduled = false }) {
  if (!Object.hasOwn(JOB_TYPES, provider) || !safeId(accountId)) return null;
  const meta = provider === 'meta_ads';
  const active = campaigns.filter(row => row.provider === provider && row.account_id === accountId && supportsCheck(row, provider, canInspectShared));
  const proof = meta ? null : setting.signal_preparation?.google_ads?.[accountId];
  const current = googleProofCurrent(proof, now);
  const retryAt = current ? Date.parse(proof.retry_at) : NaN;
  const hasRetry = Number.isFinite(retryAt) && retryAt < +now + MAX_AGE_MS;
  const legacyRecheck = legacyDestinationRejection(proof, now);
  const expiresAt = current ? Date.parse(proof.expires_at) : NaN;
  const renewAtExpiry = scheduled && current && !hasRetry && !legacyRecheck && expiresAt - +now <= GOOGLE_RENEWAL_WINDOW_MS;
  if (!active.length || current && !hasRetry && !legacyRecheck && !renewAtExpiry) return null;
  const revision = firstCheckRevision(setting, provider, accountId, env);
  if (!revision) return null;
  const type = JOB_TYPES[provider];
  const coverage = meta ? createHash('sha256').update(JSON.stringify(active.map(row => [row.campaign_id, row.clinicId, row.destination]).sort())).digest('hex') : null;
  const nextAt = hasRetry ? retryAt : renewAtExpiry ? expiresAt : null;
  return { type, origin, requestedBy: actorId, priority: scheduled ? 'low' : 'normal', maxAttempts: meta ? 4 : 2,
    ...(nextAt > +now ? { status: 'waiting', nextRunAt: new Date(nextAt) } : {}),
    payload: { setting_id: setting.id, account_id: accountId, clinic_ids: [...clinicIds].sort((a, b) => a - b),
      selection_revision: revision, requested_at: now.toISOString() },
    dedupeScope: [type, setting.id, accountId, revision, ...(coverage ? [coverage] : []),
      nextAt !== null ? nextAt : legacyRecheck ? 'publication-adoption' : Math.floor(+now / COOLDOWN_MS)].join(':') };
}

async function runFirstCheck(payload, job, deps = {}) {
  const now = deps.now || (() => new Date());
  const env = deps.env || process.env;
  const { SETUP_ORIGIN, refreshScope } = require('./campaignWorkspaceDestinationRefresh.service');
  const provider = Object.keys(JOB_TYPES).find(key => JOB_TYPES[key] === job?.type);
  const meta = provider === 'meta_ads';
  const providerName = meta ? 'meta' : 'google';
  const keys = ['setting_id', 'account_id', 'clinic_ids', 'selection_revision', 'requested_at', '__runtime_namespace', '__dedupe_scope'];
  const requestedAt = Date.parse(payload?.requested_at);
  const actorId = Number(job?.requested_by);
  if (!provider || job.origin !== SETUP_ORIGIN || !Number.isSafeInteger(actorId) || actorId <= 0
    || !payload || Array.isArray(payload) || Object.keys(payload).some(key => !keys.includes(key))
    || !uuid(payload.setting_id) || !safeId(payload.account_id) || !/^[a-f0-9]{64}$/.test(payload.selection_revision || '')
    || !Array.isArray(payload.clinic_ids) || !payload.clinic_ids.length
    || payload.clinic_ids.some((id, index) => !Number.isSafeInteger(id) || id <= 0 || index && payload.clinic_ids[index - 1] >= id)
    || !Number.isFinite(requestedAt) || requestedAt > +now() || +now() - requestedAt >= MAX_AGE_MS) {
    return { status: 'failed', retryable: false, error_message: `workspace_${providerName}_first_check_invalid` };
  }
  const models = deps.models || require('../../models');
  const hasAccess = deps.hasAccess || require('../lib/marketingScopeAccess').hasMarketingClinicScopeAccess;
  const loadInventory = deps.loadInventory || require('./campaignWorkspace.service').loadWorkspaceInventory;
  const check = meta ? deps.checkMeta || checkMetaSignalPreparation : deps.checkGoogle || checkGooglePreparation;
  const settingFor = () => models.CampaignWorkspaceSetting.findByPk(payload.setting_id, { raw: true });
  const matches = setting => firstCheckRevision(setting, provider, payload.account_id, env) === payload.selection_revision;
  try {
    const setting = await settingFor();
    if (!matches(setting)) return completed('selection_changed');
    const { scope } = await refreshScope({ models, setting, actorId, hasAccess });
    if (JSON.stringify(scope.clinicIds) !== JSON.stringify(payload.clinic_ids)) return completed('clinic_scope_changed');
    const proof = setting.signal_preparation?.[meta ? 'meta_capi' : provider]?.[payload.account_id];
    if (!meta && googleProofCurrent(proof, now()) && !legacyDestinationRejection(proof, now())) {
      const retryAt = Date.parse(proof.retry_at);
      if (!Number.isFinite(retryAt) || retryAt >= requestedAt + MAX_AGE_MS) return completed('already_checked');
      if (retryAt > +now()) return googlePublicationWait(retryAt);
    }
    const leaseLength = meta ? META_CHECK_LEASE_MS : GOOGLE_CHECK_LEASE_MS;
    const leaseEnd = Date.parse(proof?.started_at) + leaseLength;
    if (proof?.status === 'checking' && leaseEnd > +now() && leaseEnd - +now() <= leaseLength) {
      return { status: 'waiting', nextAllowedAt: new Date(leaseEnd), reason: `${providerName}_check_in_progress` };
    }
    const accountReference = { provider, account_id: payload.account_id };
    const inventory = await loadInventory({ models, scope, accountReference });
    const { campaigns } = inventory;
    const canInspectShared = campaign => canInspectUnassignedGoogleCampaign({ scope, campaign, inventory });
    if (!campaigns.some(row => row.provider === provider && row.account_id === payload.account_id
      && (scope.clinicIds.includes(row.clinicId) || canInspectShared(row)) && supportsCheck(row, provider, canInspectShared)
      && campaignIncluded(row, setting))) return completed('no_active_campaign');
    const result = await check({ models, scope, actorId, input: { account_id: payload.account_id, expected_version: Number(setting.version),
      ...(meta ? { automatic: true } : {}) }, now, hasAccess: async options => await hasAccess(options) && matches(await settingFor()),
      ...(meta ? { background: true, capiEnabled: () => metaCheckEnabled(env) } : {}) });
    if (meta) {
      const current = +now();
      const targets = result?.capi_access?.targets || [];
      const retries = targets.map(row => Date.parse(row.retry_at))
        .filter(time => time > current && time < requestedAt + MAX_AGE_MS);
      if (retries.length) return createBrokerCooldownWait(JOB_TYPES.meta_ads, Math.min(...retries) - current, current);
      const credentialRecheck = Date.parse(result?.credential_recheck_at);
      if (credentialRecheck > current && credentialRecheck < requestedAt + MAX_AGE_MS &&
        Number(job.attempts) < Number(job.max_attempts)) {
        return { status: 'waiting', nextAllowedAt: new Date(credentialRecheck), reason: 'workspace_meta_credential_pending' };
      }
      if (targets.some(row => row.check_issue === 'check_unavailable' && !row.setup_pending)) {
        return { status: 'failed', retryable: true, error_message: 'workspace_meta_first_check_failed' };
      }
    } else {
      const next = Date.parse(result?.preparation?.retry_at);
      if (next > +now() && next < requestedAt + MAX_AGE_MS) return googlePublicationWait(next);
    }
    return { status: 'completed', checked: result?.success === true };
  } catch (error) {
    if (['marketing_scope_forbidden', 'workspace_destination_scope_inactive', 'workspace_google_permissions_required',
      'workspace_google_connection_ambiguous', 'workspace_meta_permissions_required', 'workspace_meta_connection_ambiguous',
      'workspace_meta_pixel_group_required', 'workspace_meta_automatic_destination_unavailable', 'workspace_meta_capi_pending',
      'scope_denied', 'asset_revoked', 'credential_revoked', 'meta_credential_renewal_required',
      'workspace_account_not_selected', 'workspace_signal_preferences_required',
      'workspace_google_check_busy', 'workspace_scope_changed', 'scope_not_found'].includes(error?.code)) {
      return completed(error.code);
    }
    return { status: 'failed', retryable: true, error_message: `workspace_${providerName}_first_check_failed` };
  }
}

module.exports = { JOB_TYPES, firstCheckRequest, runFirstCheck };
