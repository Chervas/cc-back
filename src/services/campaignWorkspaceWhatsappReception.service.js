'use strict';

const { canUseMetaCampaignTags, extractMetaWebAttribution } = require('../lib/meta-web-attribution');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');
const { confirmsGroupWebsiteClinic } = require('./campaignWorkspaceGroupWeb.service');
const { resolveWorkspaceWebSignalContext } = require('./campaignWorkspaceWebSignalContext.service');
const { googleClickMeasurementGranted, selectClickId } = require('./googleAdsConversionUpload.service');
const { loadPublicWhatsappAssets, publicWhatsappRoutes } = require('../lib/intakePublicWhatsapp');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { createHmac } = require('node:crypto');
const { Op, json, where } = require('sequelize');
const { normalizePhoneDigits } = require('../lib/phone');
const captureConfig = require('./inboundLeadCaptureConfig.service');
const { hasAttributionValue, isOrganicWebSearch } = require('../lib/web-search-origin');

const RECEIPT = 'whatsapp_web';
const PROOF = 'campaign_web_origin';
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const ref = value => typeof value === 'string' && /^[a-f0-9]{8,64}$/i.test(value);
const signedConfig = new Set(['intake_config_hmac', 'intake_runtime_transition_hmac']);
const date = value => value ? new Date(value).getTime() : NaN;
const PHONE_MATCH_WINDOW_MS = 10 * 60 * 1000;

function webReferences(message) {
  if (message.metadata?.provider_type !== 'text') return [];
  const references = (message.content || '').matchAll(/\[cc_ref:([a-f0-9]{8,64})\]/gi);
  const values = new Set([...references].map(match => match[1].toLowerCase()));
  const saved = message.metadata?.web_origin_ref;
  if (ref(saved)) values.add(saved.toLowerCase());
  return [...values];
}

function senderMatch(value, receivingPhoneId) {
  const secret = process.env.INTAKE_WEB_SECRET;
  if (!secret || !id(receivingPhoneId) || typeof value !== 'string'
    || !/^(?:\+|00)?[\d ()-]{9,30}$/.test(value.trim())) return null;
  const phone = normalizePhoneDigits(value);
  if (!phone) return null;
  return createHmac('sha256', secret).update(`whatsapp-web-sender:${receivingPhoneId}:${phone}`).digest('hex');
}

const hasPaidOrigin = origin => ['gclid', 'gbraid', 'gBraid', 'wbraid', 'wBraid', 'fbclid', 'ttclid', 'msclkid',
  'google_ads_customer_id', 'google_ads_campaign_id', 'cc_gads_customer_id', 'cc_gads_campaign_id',
  'cc_meta_account_id', 'cc_meta_campaign_id'].some(field => hasAttributionValue(origin[field]));

function sameSiteLanding(page, value) {
  const landing = typeof value === 'string' && value.length <= 1024 ? destinationKey(value) : null;
  if (!landing?.startsWith('https://') || !page?.startsWith('https://')) return null;
  const url = new URL(landing);
  if (url.origin !== new URL(page).origin || [...url.searchParams].some(([name, value]) =>
    !['oferta', 'categoria'].includes(name) || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value))) return null;
  return landing;
}

function workspaceWhatsappOriginMetadata({ body, config, authentication, pageUrl, receivingPhoneId }) {
  const value = body.metadata;
  const metadata = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  delete metadata[PROOF];
  if (Number(config?.id) > 0 && signedConfig.has(authentication)) {
    metadata[PROOF] = { version: 1, record_id: Number(config.id),
      meta: extractMetaWebAttribution({ cc_meta_account_id: body.cc_meta_account_id,
        cc_meta_campaign_id: body.cc_meta_campaign_id, page_url: pageUrl,
        utm_source: body.utm_source, utm_medium: body.utm_medium, utm_campaign: body.utm_campaign,
        utm_source_platform: body.utm_source_platform, utm_id: body.utm_id, campaign_id: body.campaign_id,
      }, { allowCampaignTags: canUseMetaCampaignTags(body.consent, [selectClickId(body), body.google_ads_campaign_id, body.cc_gads_campaign_id]) }) };
    if (receivingPhoneId) metadata[PROOF].receiving_phone_id = receivingPhoneId;
    const analyticsGranted = body.consent?.analytics === true && body.consent.analytics_storage !== 'denied';
    const marketingGranted = body.consent?.marketing === true && body.consent.ad_storage !== 'denied';
    if (marketingGranted) {
      const match = senderMatch(body.sender_phone, receivingPhoneId);
      if (match) metadata[PROOF].sender_match = match;
    }
    if (analyticsGranted || marketingGranted) {
      const page = destinationKey(pageUrl);
      const landing = sameSiteLanding(page, body.landing_url || body.landingUrl);
      if (landing && landing !== page) metadata[PROOF].landing = landing;
    }
    if (analyticsGranted && !hasPaidOrigin(body) && isOrganicWebSearch(body)) {
      // The signed receipt stores the acquisition category, never the search query or browser identity.
      metadata[PROOF].organic_search = true;
    }
    const features = config.config?.features;
    const consent = body.consent;
    const allowsGoogleClick = googleClickMeasurementGranted(consent) || consent?.version === 'consent_mode_v2'
      && consent.consent_provider === 'clinicaclick' && consent.marketing === true && consent.ad_storage === 'granted'
      && consent.ad_user_data === 'granted' && consent.google_ads_user_data === 'granted';
    if (features?.consent_mode_enabled === true && (features.consent_provider || 'clinicaclick') === 'clinicaclick'
      && selectClickId(body) && allowsGoogleClick) {
      // The reference can cross devices. Only preserve consent to measure the original click.
      metadata[PROOF].google_click_consent = { version: 'consent_mode_v2', consent_provider: 'clinicaclick',
        marketing: true, ad_storage: 'granted', google_ads_click_measurement: 'granted', google_ads_user_data: 'denied',
        ad_user_data: 'denied', ad_personalization: 'denied' };
    }
  }
  return Object.keys(metadata).length ? metadata : null;
}

async function findWebOrigin({ model, message, clinicId, occurredAt, senderPhone, receivedOn, transaction }) {
  const options = { ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}), transaction, raw: true };
  const references = webReferences(message);
  if (references.length > 1) return null;
  if (references.length === 1) return model.findOne({ where: { ref: references[0], clinic_id: clinicId }, ...options });
  const key = senderMatch(senderPhone, receivedOn);
  if (!key || !Number.isFinite(occurredAt)) return null;
  // The provider timestamp has second precision. Include opens in the same second.
  const candidates = await model.findAll({
    where: { clinic_id: clinicId, phone_number_id: receivedOn,
      createdAt: { [Op.gte]: new Date(occurredAt - PHONE_MATCH_WINDOW_MS), [Op.lt]: new Date(occurredAt + 1000) },
      expires_at: { [Op.gt]: new Date(occurredAt) },
      [Op.and]: [where(json(`metadata.${PROOF}.sender_match`), key)] },
    limit: 2, ...options,
  });
  return candidates.length === 1 && candidates[0].metadata?.[PROOF]?.receiving_phone_id === receivedOn
    ? candidates[0] : null;
}

async function resolveWebWhatsappReception({ models, message, clinicId, occurredAt, senderPhone, transaction,
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory,
  resolveWeb = resolveWorkspaceWebSignalContext,
  resolveMeta = require('./campaignWorkspaceMetaWeb.service').resolveMetaWebAdvertisingIdentity }) {
  if (message.direction !== 'inbound' || message.metadata?.provider_type !== 'text'
    || !Number.isSafeInteger(clinicId) || !models.WhatsAppWebOrigin) return null;
  const receivedOn = require('./whatsappServiceWindow.service').extractWhatsappPhoneNumberId(message.metadata);
  const origin = await findWebOrigin({ model: models.WhatsAppWebOrigin, message, clinicId, occurredAt, senderPhone,
    receivedOn, transaction });
  const proof = origin?.metadata?.[PROOF];
  const phoneId = proof?.receiving_phone_id;
  if (!origin || proof?.version !== 1 || !Number.isSafeInteger(proof.record_id) || proof.record_id < 1
    || (phoneId && phoneId !== receivedOn)
    || !(Math.floor(date(origin.createdAt) / 1000) * 1000 <= occurredAt && occurredAt < date(origin.expires_at))
    || (origin.used_at && !origin.used_message_id)
    || (origin.used_message_id && Number(origin.used_message_id) !== Number(message.id))) return null;
  const google = id(origin.google_ads_customer_id) && id(origin.google_ads_campaign_id)
    ? { account_id: origin.google_ads_customer_id, campaign_id: origin.google_ads_campaign_id } : null;
  if (google && proof.meta) return null;
  const page = destinationKey(origin.page_url);
  if (!page || !page.startsWith('https://')) return null;
  const landing = sameSiteLanding(page, proof.landing) || page;
  const landingFields = landing === page ? {} : { landing_url: landing };
  const clinic = await models.Clinica.findByPk(clinicId, { raw: true, transaction });
  if (!clinic || origin.group_id && Number(origin.group_id) !== Number(clinic.grupoClinicaId)) return null;
  let web, identity;
  try {
    web = await resolveWeb({ models, clinic, recordId: proof.record_id, transaction });
    if (proof.meta) identity = await resolveMeta({ models, clinicId, clinic, recordId: proof.record_id,
      attribution: proof.meta, eventSourceUrl: landing, webRecords: web.records, transaction });
  } catch (error) {
    if (/^workspace_(?:signal_|meta_web_)/.test(error.code || '')) return null;
    throw error;
  }
  if ((proof.meta && !identity) || !canonicalizeIntakeDomains(web.record.domains).includes(canonicalizeIntakeDomain(new URL(page).hostname))) return null;
  if (!google && !proof.meta) {
    const fields = proof.organic_search === true && !hasPaidOrigin(origin)
      ? { source: 'seo', channel: 'organic', page_url: page, ...landingFields } : {};
    return { originId: origin.id, page, fields };
  }
  const exact = identity || { ...google, provider: 'google_ads' };
  const inventory = await loadInventory({ models, scope: { clinicIds: [clinicId], groupId: null },
    accountReference: exact, transaction });
  const campaign = inventory.campaigns.find(row => row.provider === exact.provider && row.account_id === exact.account_id
    && row.campaign_id === exact.campaign_id && row.clinicId === clinicId && row.assigned && !row.paused);
  const clinicDestination = campaign?.destinationComplete && campaign.urls.some(url => destinationKey(url) === landing);
  if (!clinicDestination) {
    const sharedReceiver = web.record.assignment_scope === 'group' ? !!phoneId && origin.group_id != null
      : web.record.assignment_scope === 'clinic' && (origin.group_id != null || !!phoneId);
    if (!google || !sharedReceiver
      || !await confirmsGroupWebsiteClinic({ models, identity: exact, clinic, page: landing, recordId: proof.record_id,
        now: new Date(occurredAt), transaction, loadInventory })) return null;
  }
  const consent = google && selectClickId(origin) && googleClickMeasurementGranted(proof.google_click_consent)
    ? proof.google_click_consent : null;
  return { originId: origin.id, recordId: proof.record_id, identity, page, landing, phoneId, sharedWebsite: !clinicDestination,
    campaign: { provider: exact.provider, account_id: exact.account_id, campaign_id: exact.campaign_id },
    fields: { source: exact.provider, channel: 'paid', page_url: page, ...landingFields,
      ...(google ? { google_ads_customer_id: google.account_id, google_ads_campaign_id: google.campaign_id,
        gclid: origin.gclid, gbraid: origin.gbraid, wbraid: origin.wbraid,
        ...(consent ? { consentimiento_canal: consent } : {}) } : { fbclid: origin.fbclid }) } };
}

function selectedCampaignWebWhatsapp(settings, clinicId, groupId, campaign, sharedWebsite) {
  const local = settings.find(row => row.scope_type === 'clinic' && Number(row.scope_id) === clinicId);
  const group = settings.find(row => row.scope_type === 'group' && Number(row.scope_id) === groupId);
  if (local && !campaignIncluded(campaign, local)) return null;
  const setting = sharedWebsite ? group : local || group;
  const actorId = Number(setting?.updated_by_user_id);
  return setting?.preferences?.mode === 'measurement' && campaignIncluded(campaign, setting)
    && Number.isSafeInteger(actorId) && actorId > 0 ? setting : null;
}

function readWhatsappCampaignSettings(models, clinicId, groupId, transaction) {
  return models.CampaignWorkspaceSetting.findAll({ where: { [Op.or]: [
    { scope_type: 'clinic', scope_id: clinicId }, ...(groupId > 0 ? [{ scope_type: 'group', scope_id: groupId }] : []),
  ] }, attributes: ['scope_type', 'scope_id', 'accounts', 'preferences', 'updated_by_user_id'], raw: true, transaction });
}

async function campaignWebWhatsappSelection({ models, thread, receipt, transaction }) {
  if (!receipt?.campaign || !/^[1-9][0-9]{0,29}$/.test(receipt.phoneId || '')) return null;
  const clinicId = Number(thread.clinic_id);
  const clinic = await models.Clinica.findByPk(clinicId, { attributes: ['id_clinica', 'grupoClinicaId', 'estado_clinica'],
    raw: true, transaction });
  if (!clinic || ![true, 1, '1'].includes(clinic.estado_clinica)) return null;
  const groupId = Number(clinic.grupoClinicaId) || null;
  const routes = publicWhatsappRoutes({ clinic, ...await loadPublicWhatsappAssets({ models, clinicIds: [clinicId], groupId, transaction }) });
  if (![...routes.values()].some(asset => asset.phoneNumberId === receipt.phoneId)) return null;
  const settings = await readWhatsappCampaignSettings(models, clinicId, groupId, transaction);
  const selected = selectedCampaignWebWhatsapp(settings, clinicId, groupId, receipt.campaign, receipt.sharedWebsite);
  return selected ? { actorId: Number(selected.updated_by_user_id), groupId } : null;
}

function receiptAttribution(receipt) {
  return {
    web_contact_receipt: RECEIPT,
    ...(receipt.campaign ? { web_whatsapp_campaign: receipt.campaign } : { web_whatsapp_origin_kind: 'page' }),
    web_whatsapp_destination: destinationIdentifier(receipt.landing || receipt.page),
  };
}

async function loadWhatsappLandingSetup({ models, clinic, now, transaction }) {
  const clinicId = Number(clinic.id_clinica);
  const groupId = Number(clinic.grupoClinicaId);
  const { assets, bindings } = await loadPublicWhatsappAssets({ models, clinicIds: [clinicId], groupId, transaction });
  const routes = publicWhatsappRoutes({ clinic, assets, bindings });
  const keys = new Set([...routes.keys()].map(destinationIdentifier));
  if (!keys.size) return null;
  const flow = await captureConfig.current(models, clinicId, 'whatsapp', transaction);
  const campaignKeys = new Set([...routes].filter(([, asset]) => /^[1-9][0-9]{0,29}$/.test(asset.phoneNumberId || ''))
    .map(([number]) => destinationIdentifier(number)));
  const settings = campaignKeys.size ? await readWhatsappCampaignSettings(models, clinicId, groupId, transaction) : [];
  return { keys, campaignKeys, settings, active: !!flow?.trigger_config && captureConfig.effective(flow, +now) };
}

module.exports = { RECEIPT, workspaceWhatsappOriginMetadata, resolveWebWhatsappReception, receiptAttribution,
  loadWhatsappLandingSetup, selectedCampaignWebWhatsapp, campaignWebWhatsappSelection };
