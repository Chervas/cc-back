'use strict';

const { createHash } = require('node:crypto');

const EVENTS = Object.freeze(['lead', 'contact', 'qualified_lead', 'schedule']);
const MODE = 'verified_google_account_and_advertiser_authorization';
const CONNECTED_ACCOUNT_AUTHORITY = Object.freeze({
  googleEvidenceRef: 'google-ads-case-4-1893000040437',
  googleGuidanceAt: '2026-03-23T00:00:00.000Z',
  advertiserAuthorizationRef: 'clinicaclick-connected-accounts-attestation-20261209',
  advertiserAuthorizedAt: '2026-12-09T08:37:00.000Z',
  expiresAt: '2099-12-31T23:59:59.999Z',
});
const opaque = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{5,190}$' };
const timestamp = { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$' };
const properties = {
  loginCustomerId: { type: 'string', pattern: '^[0-9]{10}$' },
  googleEvidenceRef: opaque,
  advertiserAuthorizationRef: opaque,
  googleGuidanceAt: timestamp,
  advertiserAuthorizedAt: timestamp,
  expiresAt: timestamp,
};
const authoritySchema = { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) };
const stamp = value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function datesValid(authority) {
  return ['googleGuidanceAt', 'advertiserAuthorizedAt', 'expiresAt'].every(key => stamp(authority[key]))
    && authority.expiresAt > authority.googleGuidanceAt && authority.expiresAt > authority.advertiserAuthorizedAt;
}

function forAccount(binding, assetRef, loginCustomerId) {
  const account = binding.googleDataManagerEnrollment?.accounts.find(row => row.assetRef === assetRef);
  const fixedDestinations = binding.googleDataManager?.destinations.filter(row => row.assetRef === assetRef) || [];
  const authorized = [...(account?.allowClickDelivery === true ? account.events : []), ...fixedDestinations.flatMap(row => row.events)];
  const events = EVENTS.filter(event => authorized.includes(event));
  if (!events.length) return null;
  const existing = binding.googleDataManagerEnrollment?.enhancedDefaults?.find(row => row.loginCustomerId === loginCustomerId);
  return { ...(existing || CONNECTED_ACCOUNT_AUTHORITY), loginCustomerId: loginCustomerId || null, events };
}

function accountAuthorization(authority, customerId, eventName) {
  return {
    policyMode: MODE,
    customerId,
    eventName,
    googleEvidenceRef: authority.googleEvidenceRef,
    advertiserAuthorizationRef: authority.advertiserAuthorizationRef,
    googleGuidanceAt: authority.googleGuidanceAt,
    advertiserAuthorizedAt: authority.advertiserAuthorizedAt,
    expiresAt: authority.expiresAt || null,
    permittedIdentifiers: ['email', 'phone'],
    policyAmbiguityAcknowledged: true,
    formalPolicyExceptionClaimed: false,
    measurementOnly: true,
    customerMatchEnabled: false,
    conversionBasedCustomerListsEnabled: false,
    remarketingEnabled: false,
    adPersonalizationSource: 'visitor_consent',
  };
}

function forDestination(authority, customerId, eventName) {
  if (!authority?.events.includes(eventName)) return null;
  const authorization = accountAuthorization(authority, customerId, eventName);
  return {
    digest: createHash('sha256').update(JSON.stringify(authorization)).digest('hex'),
    notBefore: [authority.googleGuidanceAt, authority.advertiserAuthorizedAt].sort().at(-1),
    expiresAt: authority.expiresAt,
    permittedIdentifiers: authorization.permittedIdentifiers,
  };
}

module.exports = { EVENTS, MODE, CONNECTED_ACCOUNT_AUTHORITY, authoritySchema, datesValid, forAccount, accountAuthorization, forDestination };
