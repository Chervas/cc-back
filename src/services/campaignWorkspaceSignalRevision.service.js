'use strict';

const { isDeepStrictEqual } = require('node:util');

function signalPolicyVersion(setting) {
  if (!Number.isSafeInteger(setting?.version) || setting.version < 1) return null;
  if (setting.activation?.schema_version !== 2 || !Object.hasOwn(setting.activation, 'signal_revision')) return setting.version;
  const revision = setting.activation.signal_revision;
  return Number.isSafeInteger(revision) && revision > 0 && revision <= setting.version ? revision : null;
}

const sameAccount = (a, b) => a.provider === b.provider && a.account_id === b.account_id;

function selectionLosesAuthorizedCampaigns(authorization, previous, current) {
  if (authorization?.status !== 'active' || authorization.signals?.enabled !== true) return false;
  return (authorization.account_authorizations || []).some(allowed => {
    const before = previous?.find(account => sameAccount(account, allowed));
    const after = current?.find(account => sameAccount(account, allowed));
    if (!before || after?.include_future === true) return false;
    if (before.include_future && allowed.include_future) return true;
    const selectedIds = before.include_future ? allowed.campaign_ids : before.campaign_ids;
    return (selectedIds || []).some(id => (allowed.include_future || allowed.campaign_ids?.includes(id))
      && !after?.campaign_ids?.includes(id));
  });
}

function signalMandate(activation) {
  const { schema_version, mode, status, activated_at, activated_by_user_id, account_authorizations, signals } = activation || {};
  return { schema_version, mode, status, activated_at, activated_by_user_id, account_authorizations, signals };
}

// Old queued jobs used the row version. Pin that same value on the first draft
// write, then advance it only on a new mandate or the loss of existing access.
function preserveSignalRevision(setting) {
  const activation = setting.get('activation');
  if (activation?.schema_version !== 2 || !setting.changed('version')) return;
  const previous = setting.previous('activation');
  const revision = signalPolicyVersion({ activation: previous, version: setting.previous('version') });
  const mandateChanged = setting.changed('activation') && (activation.signal_revision === setting.get('version')
    || !isDeepStrictEqual(signalMandate(previous), signalMandate(activation)));
  const selectionNarrowed = setting.changed('accounts')
    && selectionLosesAuthorizedCampaigns(previous, setting.previous('accounts'), setting.get('accounts'));
  const next = mandateChanged || selectionNarrowed ? setting.get('version') : revision;
  if (next !== null && activation.signal_revision !== next) setting.set('activation', { ...activation, signal_revision: next });
}

module.exports = { signalPolicyVersion, preserveSignalRevision };
