'use strict';

const { Op } = require('sequelize');
const { normalizeGoogleCampaignId, normalizeGoogleCustomerId } = require('../lib/google-lead-routing');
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

async function findExclusiveGoogleCampaignAccount({ models, clinicId, campaignId }) {
  const { accountAliases } = require('./campaignWorkspaceReport.service');
  const links = await models.ClinicGoogleAdsAccount.findAll({
    where: { assignmentScope: 'clinic', clinicaId: clinicId, isActive: true },
    attributes: ['customerId'], raw: true,
  });
  const customerIds = [...new Set(links.map(link => normalizeGoogleCustomerId(link.customerId))
    .filter(id => CUSTOMER_ID.test(id || '')).flatMap(id => accountAliases('google_ads', id)))];
  if (!customerIds.length) return null;
  const [inventory, otherInventory] = await models.ExternalCampaignInventory.findAll({
    where: { provider: 'google_ads', campaign_id: campaignId, customer_id: { [Op.in]: customerIds } },
    attributes: ['customer_id', 'status'], raw: true, limit: 2,
  });
  if (!inventory || otherInventory || !['ENABLED', 'PAUSED'].includes(inventory.status)) return null;
  const customerId = normalizeGoogleCustomerId(inventory.customer_id);
  const aliases = accountAliases('google_ads', customerId);
  const review = await models.ExternalCampaignAssignment.findOne({
    where: { provider: 'google_ads', customer_id: { [Op.in]: aliases }, campaign_id: campaignId },
    attributes: ['id'], raw: true,
  });
  if (review) return null;

  const owners = await models.ClinicGoogleAdsAccount.findAll({
    where: { customerId: { [Op.in]: aliases }, isActive: true }, attributes: ['assignmentScope', 'clinicaId'], raw: true,
  });
  return owners.length > 0 && owners.every(owner => owner.assignmentScope === 'clinic' && Number(owner.clinicaId) === clinicId)
    ? customerId : null;
}

async function findConfiguredGoogleCampaignAccount({ models, groupId, clinicId, campaignId }) {
  const rows = await models.ExternalCampaignAssignment.findAll({
    where: { provider: 'google_ads', campaign_id: campaignId, clinica_id: clinicId, status: 'active' },
    attributes: ['customer_id', 'grupo_clinica_id'], raw: true, limit: 2,
  });
  if (!rows.length) return findExclusiveGoogleCampaignAccount({ models, clinicId, campaignId });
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

async function findGoogleCampaignAccount(input) {
  if (!canRecoverAccount(input)) return null;
  return findConfiguredGoogleCampaignAccount(input);
}

async function findSignedSiteGoogleAccount({ models, authentication, config, pageUrl, clinicId, campaignId }) {
  if (!SIGNED_SITE.has(authentication) || !Number.isSafeInteger(clinicId) || clinicId <= 0
    || !normalizeGoogleCampaignId(campaignId)) return null;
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
    return await findConfiguredGoogleCampaignAccount({ models, groupId, clinicId, campaignId });
  } catch {
    // Account attribution is optional. Database errors cannot reject a real contact.
    console.warn('intake_google_campaign_account_unavailable');
    return null;
  }
}

async function recoverSignedWebGoogleAccount(input) {
  if (!canRecoverAccount(input)) return null;
  return findSignedSiteGoogleAccount(input);
}

async function recoverSignedWebBookingCampaignAccount(input) {
  if (input.consent?.marketing !== true
    || (input.consent?.analytics !== true && input.consent?.analytics_storage !== 'granted')) return null;
  // Booking clicks keep campaign context for first-party analytics without a click ID.
  return findSignedSiteGoogleAccount(input);
}

module.exports = { findGoogleCampaignAccount, recoverSignedWebGoogleAccount, recoverSignedWebBookingCampaignAccount };
