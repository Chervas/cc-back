'use strict';

const { createHash } = require('node:crypto');
const { accountAuthorization, CONNECTED_ACCOUNT_AUTHORITY, EVENTS } = require('../../services/integrations-broker/src/google-enhanced-default');
const {
  GOOGLE_ENHANCED_CONVERSION_ACCOUNT_POLICY_MODE,
  GOOGLE_ENHANCED_CONVERSION_PROPDENTAL_EVENTS,
  validateEnhancedConversionAuthorization,
} = require('./googleDataManagerConversion.service');

const isCustomer = value => typeof value === 'string' && /^[0-9]{10}$/.test(value);
const isScopeId = value => Number.isSafeInteger(value) && value > 0;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function readAccountRolloutRecords(value = process.env.GOOGLE_ENHANCED_CONVERSION_ACCOUNT_AUTHORIZATIONS) {
  if (!value) return [];
  let records;
  try { records = JSON.parse(value); } catch { throw Object.assign(Error('Invalid enhanced account authorizations'), { code: 'ENHANCED_ACCOUNT_AUTHORIZATIONS_INVALID' }); }
  if (!Array.isArray(records) || records.some(record => !record || !isCustomer(record.customerId)
    || !isScopeId(record.scopeId) || !['group', 'clinic'].includes(record.scopeType)
    || !Array.isArray(record.events) || !record.events.length || new Set(record.events).size !== record.events.length
    || record.events.some(event => !GOOGLE_ENHANCED_CONVERSION_PROPDENTAL_EVENTS.includes(event)))) {
    throw Object.assign(Error('Invalid enhanced account authorizations'), { code: 'ENHANCED_ACCOUNT_AUTHORIZATIONS_INVALID' });
  }
  const keys = records.map(record => `${record.scopeType}:${record.scopeId}:${record.customerId}`);
  if (new Set(keys).size !== keys.length) {
    throw Object.assign(Error('Duplicate enhanced account authorization'), { code: 'ENHANCED_ACCOUNT_AUTHORIZATIONS_DUPLICATE' });
  }
  return records;
}

function accountScopeInput(record) {
  return record.scopeType === 'group'
    ? { assignmentScopeRaw: 'group', groupIdRaw: record.scopeId, clinicIdRaw: null }
    : { assignmentScopeRaw: 'clinic', groupIdRaw: null, clinicIdRaw: record.scopeId };
}

function supportsEnhancedConsent(features) {
  return features?.consent_mode_enabled === true && (features.consent_provider === 'clinicaclick'
    || features.consent_provider === 'external_cmp' && features.external_cmp_provider === 'cookieyes');
}

function buildAccountRolloutPlan({ scope, intakeRecord, authorities, accounts, readiness, now }) {
  const config = plain(intakeRecord?.config);
  const google = plain(config.google_ads);
  const current = plain(google.enhanced_conversions);
  const scopeType = scope.assignment_scope;
  const scopeId = scopeType === 'group' ? scope.group_id : scope.clinic_id;
  if (!intakeRecord || intakeRecord.assignment_scope !== scopeType
    || Number(intakeRecord[scopeType === 'group' ? 'group_id' : 'clinic_id']) !== Number(scopeId)) {
    return { status: 'blocked', reason: 'intake_config_scope_mismatch' };
  }
  const features = plain(config.features);
  const canActivate = supportsEnhancedConsent(features) && (readiness.ready || readiness.runtime_configuration_ready);
  const accountById = new Map(accounts.map(account => [account.customer_id, account]));
  const explicit = authorities.filter(record => record.scopeType === scopeType && record.scopeId === Number(scopeId));
  const explicitCustomers = new Set(explicit.map(record => record.customerId));
  const defaults = accounts.filter(account => !explicitCustomers.has(account.customer_id)).flatMap(account => {
    const authority = account.delivery_mode === 'broker' ? account.enhanced_default
      : account.delivery_mode === 'legacy' && account.data_manager_quota_project_configured === true
        ? { ...CONNECTED_ACCOUNT_AUTHORITY, events: EVENTS } : null;
    return authority ? [{ ...authority, customerId: account.customer_id }] : [];
  });
  const pending = [];
  const eligible = (canActivate ? [...explicit, ...defaults] : [])
    .sort((a, b) => a.customerId.localeCompare(b.customerId))
    .flatMap(record => {
      const account = accountById.get(record.customerId);
      if (!account?.mapped_to_scope || !account.google_connection_healthy
        || !account.google_ads_scope_granted || !account.data_manager_scope_granted
        || !account.conversion_tracking_settings_available || !account.accepted_customer_data_terms
        || !account.enhanced_conversions_for_leads_enabled
        || (account.delivery_mode === 'broker' && (!account.data_manager_quota_project_configured || !account.data_manager_delivery_enabled))) {
        pending.push(record.customerId);
        return [];
      }
      return [...record.events].sort().flatMap(eventName => {
        const authorization = accountAuthorization(record, record.customerId, eventName);
        const checked = validateEnhancedConversionAuthorization({
          authorization, customerId: record.customerId, eventName,
          consentStatus: 'GRANTED', adPersonalizationStatus: 'DENIED', now,
        });
        if (!checked.valid) {
          if (!pending.includes(record.customerId)) pending.push(record.customerId);
          return [];
        }
        return [{
          enabled: true, customer_id: record.customerId, event_name: eventName,
          authorization: {
            google_evidence_ref: authorization.googleEvidenceRef,
            advertiser_authorization_ref: authorization.advertiserAuthorizationRef,
            google_guidance_at: authorization.googleGuidanceAt,
            advertiser_authorized_at: authorization.advertiserAuthorizedAt,
            expires_at: authorization.expiresAt,
            permitted_identifiers: authorization.permittedIdentifiers,
            policy_ambiguity_acknowledged: true,
            formal_policy_exception_claimed: false,
            measurement_only: true,
            customer_match_enabled: false,
            conversion_based_customer_lists_enabled: false,
            remarketing_enabled: false,
            ad_personalization_source: 'visitor_consent',
          },
        }];
      });
    });
  if (current.enabled === true && current.policy_mode !== GOOGLE_ENHANCED_CONVERSION_ACCOUNT_POLICY_MODE) {
    return { status: 'legacy', pending };
  }
  // An expired observation can preserve previously approved pairs. It cannot
  // authorize a new pair or prevent removal of a withdrawn one.
  const previous = new Set((Array.isArray(current.allowlist) ? current.allowlist : []).map(entry => JSON.stringify(entry)));
  const allowlist = readiness.ready ? eligible : eligible.filter(entry => previous.has(JSON.stringify(entry)));
  const key = createHash('sha256').update(JSON.stringify([scopeType, scopeId, allowlist])).digest('hex');
  if (allowlist.length && current.enabled === true && current.activation_audit?.reconciliation_key === key
    && google.user_data_enabled === true && features.google_ads_user_data_runtime_enabled === true) {
    return { status: 'already_active', pending };
  }
  if (!allowlist.length && current.enabled !== true) {
    return { status: 'blocked', reason: canActivate ? 'eligible_accounts_pending' : 'consent_readiness_pending', pending };
  }
  const enabled = allowlist.length > 0;
  return {
    status: enabled ? 'activate' : 'deactivate', pending,
    config: {
      ...config,
      features: {
        ...features,
        google_ads_user_data_enabled: enabled,
        google_ads_user_data_disclosure_confirmed: enabled,
        google_ads_user_data_runtime_enabled: enabled,
      },
      google_ads: {
        ...google,
        user_data_enabled: enabled,
        enhanced_conversions: {
          ...current,
          enabled, policy_mode: GOOGLE_ENHANCED_CONVERSION_ACCOUNT_POLICY_MODE, allowlist,
          activation_audit: { reconciliation_key: key, scope_type: scopeType, scope_id: scopeId, checked_at: now.toISOString() },
        },
      },
    },
  };
}

module.exports = { readAccountRolloutRecords, accountScopeInput, buildAccountRolloutPlan, supportsEnhancedConsent };
