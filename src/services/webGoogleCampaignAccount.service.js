'use strict';

const { normalizeGoogleCampaignId } = require('../lib/google-lead-routing');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { normalizeGoogleConsent } = require('./googleAdsConversionUpload.service');

const SIGNED_SITE = new Set(['intake_config_hmac', 'intake_runtime_transition_hmac']);
const CLICK_ID = /^[a-zA-Z0-9._~-]{1,255}$/;
const CUSTOMER_ID = /^[1-9][0-9]{9}$/;

function canRecoverAccount({ clinicId, campaignId, click, consent }) {
  const adStorage = normalizeGoogleConsent(consent?.ad_storage);
  const marketing = normalizeGoogleConsent(consent?.marketing) === 'GRANTED';
  return Number.isSafeInteger(clinicId) && clinicId > 0 && !!normalizeGoogleCampaignId(campaignId)
    && [click?.gclid, click?.gbraid, click?.wbraid].some(value => typeof value === 'string' && CLICK_ID.test(value))
    && adStorage !== 'DENIED' && (normalizeGoogleConsent(consent) === 'GRANTED' || marketing && adStorage === 'GRANTED');
}

async function findGoogleCampaignAccount({ models, groupId, ...attribution }) {
  if (!canRecoverAccount(attribution)) return null;
  const { clinicId, campaignId } = attribution;

  const rows = await models.ExternalCampaignAssignment.findAll({
    where: { provider: 'google_ads', campaign_id: campaignId, clinica_id: clinicId, status: 'active' },
    attributes: ['customer_id', 'grupo_clinica_id'], raw: true, limit: 2,
  });
  if (rows.length !== 1) return null;
  const assignment = rows[0];
  if (!CUSTOMER_ID.test(assignment.customer_id || '')
    || (assignment.grupo_clinica_id != null && Number(assignment.grupo_clinica_id) !== groupId)) return null;

  const accounts = await models.ClinicGoogleAdsAccount.findAll({
    where: { customerId: assignment.customer_id, isActive: true },
    attributes: ['assignmentScope', 'clinicaId', 'grupoClinicaId'], raw: true,
  });
  const authorized = accounts.some(account => account.assignmentScope === 'clinic' && Number(account.clinicaId) === clinicId
    || account.assignmentScope === 'group' && groupId > 0 && Number(account.grupoClinicaId) === groupId
      && Number(assignment.grupo_clinica_id) === groupId);
  return authorized ? assignment.customer_id : null;
}

async function recoverSignedWebGoogleAccount({ models, authentication, config, pageUrl, ...attribution }) {
  if (!SIGNED_SITE.has(authentication) || !canRecoverAccount(attribution)) return null;
  const { clinicId } = attribution;
  const groupScoped = config?.assignment_scope === 'group';
  if (groupScoped ? !Number(config.group_id) : Number(config?.clinic_id) !== clinicId) return null;
  let page;
  try { page = new URL(pageUrl); } catch { return null; }
  if (page.protocol !== 'https:' || page.username || page.password
    || !canonicalizeIntakeDomains(config.domains).includes(canonicalizeIntakeDomain(page.hostname))) return null;

  try {
    const clinic = await models.Clinica.findByPk(clinicId, { attributes: ['grupoClinicaId'], raw: true });
    if (!clinic) return null;
    const groupId = Number(clinic.grupoClinicaId) || null;
    if (groupScoped && Number(config.group_id) !== groupId) return null;
    return await findGoogleCampaignAccount({ models, groupId, ...attribution });
  } catch {
    // Account attribution is optional. Database errors cannot reject a real contact.
    console.warn('intake_google_campaign_account_unavailable');
    return null;
  }
}

module.exports = { findGoogleCampaignAccount, recoverSignedWebGoogleAccount };
