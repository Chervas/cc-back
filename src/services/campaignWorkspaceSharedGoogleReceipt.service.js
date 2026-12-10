'use strict';

const { destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');
const { extractGoogleLeadIdentity } = require('../lib/google-lead-routing');
const { groupWebsiteIncludesClinic } = require('./campaignMeasurementReadiness.service');

const RECEIPT = 'group_google_web_receipt';
const signedConfig = new Set(['intake_config_hmac', 'intake_runtime_transition_hmac']);

function sharedGoogleWebReceipt(lead, recordId) {
  const clinicId = Number(lead.clinica_id);
  const groupId = Number(lead.grupo_clinica_id);
  const { customerId, campaignId } = extractGoogleLeadIdentity(lead);
  const landing = destinationKey(lead.landing_url || lead.page_url);
  const page = destinationKey(lead.page_url);
  if (lead.channel !== 'paid' || ![clinicId, groupId, recordId].every(id => Number.isSafeInteger(id) && id > 0)
    || !/^[0-9]{10}$/.test(customerId || '') || !/^[1-9][0-9]{0,31}$/.test(campaignId || '')
    || !landing?.startsWith('https://') || !page?.startsWith('https://')
    || new URL(landing).origin !== new URL(page).origin) return null;
  const { googleClickMeasurementGranted, selectClickId, normalizeGoogleConsent,
    normalizeExplicitAdUserDataConsent, normalizeExplicitAdPersonalizationConsent } = require('./googleAdsConversionUpload.service');
  const consent = lead.consentimiento_canal;
  const advertising = normalizeGoogleConsent(consent);
  const click = selectClickId(lead);
  const clickMeasurement = googleClickMeasurementGranted(consent);
  if (advertising !== 'GRANTED' && !(click && clickMeasurement)) return null;
  const signature = destinationIdentifier(JSON.stringify([1, clinicId, groupId, recordId, customerId, campaignId, landing, page,
    lead.source || null, lead.external_source || null, lead.source_detail || null, lead.event_id || null,
    advertising, click, clickMeasurement, normalizeExplicitAdUserDataConsent(consent), normalizeExplicitAdPersonalizationConsent(consent),
    lead.email || null, lead.telefono || null]));
  return { signature, landing };
}

function signedIntakeGoogleReceipt({ lead, config, authentication, domain, form, phone }) {
  if (!signedConfig.has(authentication) || !lead.event_id || !(form || phone)) return {};
  const clinicId = Number(lead.clinica_id);
  const matchesInstall = config?.assignment_scope === 'clinic' && Number(config.clinic_id) === clinicId
    || Number(config?.group_id) === Number(lead.grupo_clinica_id) && groupWebsiteIncludesClinic(config, clinicId);
  if (!matchesInstall) return {};
  const submittedPage = destinationKey(form?.page_url || lead.page_url);
  const leadPage = destinationKey(lead.page_url);
  if (!submittedPage || !leadPage || new URL(submittedPage).origin !== new URL(leadPage).origin
    || new URL(leadPage).hostname !== String(domain || '').toLowerCase().replace(/^www\./, '')) return {};
  const receipt = sharedGoogleWebReceipt(lead, Number(config.id));
  return receipt ? { [RECEIPT]: receipt.signature } : {};
}

function receivedWhatsappGoogleReceipt(lead, receipt) {
  if (receipt?.campaign?.provider !== 'google_ads') return {};
  const binding = sharedGoogleWebReceipt(lead, receipt.recordId);
  if (!binding || binding.landing !== (receipt.landing || receipt.page)) return {};
  return { [RECEIPT]: binding.signature };
}

async function loadSharedGoogleReceipt({ models, lead, recordId }) {
  const binding = sharedGoogleWebReceipt(lead, recordId);
  if (!binding || !lead.id) return null;
  const row = await models.LeadAttributionAudit.findOne({ where: {
    lead_intake_id: lead.id, [`attribution_steps.${RECEIPT}`]: binding.signature,
  }, attributes: ['id'], raw: true });
  return row ? binding : null;
}

module.exports = { signedIntakeGoogleReceipt, receivedWhatsappGoogleReceipt, loadSharedGoogleReceipt };
