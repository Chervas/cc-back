'use strict';

const { createHash } = require('node:crypto');
const { EVENTS } = require('./campaignWorkspacePreferences.service');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { CHECK_LEASE_MS, checkGooglePreparation } = require('./campaignWorkspaceGooglePreparation.service');
const { workspaceActivationAvailable, workspaceSignalAvailable } = require('../lib/campaignWorkspaceRollout');

const JOB_TYPE = 'campaign_workspace_google_first_check';
const MAX_AGE_MS = 86400000;
const COOLDOWN_MS = 15 * 60000;
const safeId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const activeCampaign = row => row.assigned && /^(ACTIVE|ENABLED)$/i.test(row.status || '');
const completed = reason => ({ status: 'completed', checked: false, reason });

function firstCheckRevision(setting, accountId, env) {
  const signals = setting?.preferences?.signals;
  if (setting?.preferences?.mode !== 'measurement' || signals?.enabled !== true || !Array.isArray(signals.events)
    || !signals.events.length || new Set(signals.events).size !== signals.events.length || !signals.events.every(event => EVENTS.includes(event))
    || workspaceActivationAvailable(setting, env) && !workspaceSignalAvailable(setting, 'google_ads', accountId, env)) return null;
  const accounts = setting.accounts?.filter(row => row.provider === 'google_ads' && row.account_id === accountId);
  if (accounts?.length !== 1) return null;
  const account = accounts[0];
  return createHash('sha256').update(JSON.stringify([setting.id, setting.scope_type, Number(setting.scope_id),
    accountId, account.include_future, [...(account.campaign_ids || [])].sort(), [...signals.events].sort()])).digest('hex');
}

function googleFirstCheckRequest({ setting, accountId, campaigns, clinicIds, actorId, now, env, origin }) {
  const proof = setting.signal_preparation?.google_ads?.[accountId];
  if (!safeId(accountId) || !campaigns.some(activeCampaign) || proof?.status === 'checked') return null;
  const revision = firstCheckRevision(setting, accountId, env);
  if (!revision) return null;
  return { type: JOB_TYPE, origin, requestedBy: actorId, priority: 'normal', maxAttempts: 2,
    payload: { setting_id: setting.id, account_id: accountId, clinic_ids: [...clinicIds].sort((a, b) => a - b),
      selection_revision: revision, requested_at: now.toISOString() },
    dedupeScope: `${JOB_TYPE}:${setting.id}:${accountId}:${revision}:${Math.floor(+now / COOLDOWN_MS)}` };
}

async function runGoogleFirstCheck(payload, job, deps = {}) {
  const now = deps.now || (() => new Date());
  const env = deps.env || process.env;
  const { SETUP_ORIGIN, refreshScope } = require('./campaignWorkspaceDestinationRefresh.service');
  const keys = ['setting_id', 'account_id', 'clinic_ids', 'selection_revision', 'requested_at', '__runtime_namespace', '__dedupe_scope'];
  const requestedAt = Date.parse(payload?.requested_at);
  const actorId = Number(job?.requested_by);
  if (job?.type !== JOB_TYPE || job?.origin !== SETUP_ORIGIN || !Number.isSafeInteger(actorId) || actorId <= 0
    || !payload || Array.isArray(payload) || Object.keys(payload).some(key => !keys.includes(key))
    || !uuid(payload.setting_id) || !safeId(payload.account_id) || !/^[a-f0-9]{64}$/.test(payload.selection_revision || '')
    || !Array.isArray(payload.clinic_ids) || !payload.clinic_ids.length
    || payload.clinic_ids.some((id, index) => !Number.isSafeInteger(id) || id <= 0 || index && payload.clinic_ids[index - 1] >= id)
    || !Number.isFinite(requestedAt) || requestedAt > +now() || +now() - requestedAt >= MAX_AGE_MS) {
    return { status: 'failed', retryable: false, error_message: 'workspace_google_first_check_invalid' };
  }
  const models = deps.models || require('../../models');
  const hasAccess = deps.hasAccess || require('../lib/marketingScopeAccess').hasMarketingClinicScopeAccess;
  const loadInventory = deps.loadInventory || require('./campaignWorkspace.service').loadWorkspaceInventory;
  const check = deps.checkGoogle || checkGooglePreparation;
  const settingFor = () => models.CampaignWorkspaceSetting.findByPk(payload.setting_id, { raw: true });
  const matches = setting => firstCheckRevision(setting, payload.account_id, env) === payload.selection_revision;
  try {
    const setting = await settingFor();
    if (!matches(setting)) return completed('selection_changed');
    const { scope } = await refreshScope({ models, setting, actorId, hasAccess });
    if (JSON.stringify(scope.clinicIds) !== JSON.stringify(payload.clinic_ids)) return completed('clinic_scope_changed');
    const proof = setting.signal_preparation?.google_ads?.[payload.account_id];
    if (proof?.status === 'checked') return completed('already_checked');
    const leaseEnd = Date.parse(proof?.started_at) + CHECK_LEASE_MS;
    if (proof?.status === 'checking' && leaseEnd > +now() && leaseEnd - +now() <= CHECK_LEASE_MS) {
      return { status: 'waiting', nextAllowedAt: new Date(leaseEnd), reason: 'google_check_in_progress' };
    }
    const accountReference = { provider: 'google_ads', account_id: payload.account_id };
    const { campaigns } = await loadInventory({ models, scope, accountReference });
    if (!campaigns.some(row => row.provider === 'google_ads' && row.account_id === payload.account_id
      && scope.clinicIds.includes(row.clinicId) && activeCampaign(row) && campaignIncluded(row, setting))) return completed('no_active_campaign');
    const result = await check({ models, scope, actorId, input: { account_id: payload.account_id, expected_version: Number(setting.version) },
      now, hasAccess: async options => await hasAccess(options) && matches(await settingFor()) });
    return { status: 'completed', checked: result?.success === true };
  } catch (error) {
    if (['marketing_scope_forbidden', 'workspace_destination_scope_inactive', 'workspace_google_permissions_required',
      'workspace_google_connection_ambiguous', 'workspace_account_not_selected', 'workspace_signal_preferences_required',
      'workspace_google_check_busy', 'workspace_scope_changed', 'scope_not_found'].includes(error?.code)) {
      return completed(error.code);
    }
    return { status: 'failed', retryable: true, error_message: 'workspace_google_first_check_failed' };
  }
}

module.exports = { JOB_TYPE, googleFirstCheckRequest, runGoogleFirstCheck };
