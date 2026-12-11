'use strict';

const { CHECKBOX_KEY_PATTERN } = require('../../services/integrations-broker/src/meta-marketing-lead-consent');
const { normalizeGoogleConsent } = require('../services/googleAdsConversionUpload.service');
const checkboxKey = new RegExp(CHECKBOX_KEY_PATTERN);

function configuredConsentCheckbox({ event, accountId, clinicId, env = process.env }) {
  const raw = env.META_MARKETING_LEAD_FORM_MEASUREMENT_CONSENT;
  if (!raw || raw.length > 16384 || !Number.isSafeInteger(clinicId) || clinicId < 1) return null;
  let policies;
  try { policies = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(policies) || policies.length > 100) return null;
  const matches = policies.filter(row => row?.account_id === accountId && row.page_id === event.page_id
    && row.form_id === event.form_id && row.clinic_id === clinicId);
  if (matches.length !== 1 || typeof matches[0].checkbox_key !== 'string'
    || !checkboxKey.test(matches[0].checkbox_key)) return null;
  return matches[0].checkbox_key;
}

function metaMeasurementGranted(lead) {
  const consent = lead?.consentimiento_canal;
  if (!consent || typeof consent !== 'object' || Array.isArray(consent)) return false;
  if (lead.external_source !== 'meta_leadgen' || !Object.hasOwn(consent, 'meta_ads_measurement')) {
    return normalizeGoogleConsent(consent) === 'GRANTED';
  }
  return consent.meta_ads_measurement === 'granted'
    && normalizeGoogleConsent({ marketing: consent.marketing }) !== 'DENIED';
}

module.exports = { configuredConsentCheckbox, metaMeasurementGranted };
