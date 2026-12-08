'use strict';

const { Op } = require('sequelize');
const { extractMetaWebAttribution } = require('../lib/meta-web-attribution');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');
const { resolveWorkspaceWebSignalContext } = require('./campaignWorkspaceWebSignalContext.service');
const { googleClickMeasurementGranted, selectClickId } = require('./googleAdsConversionUpload.service');
const { normalizePhoneDigits } = require('../lib/phone');
const { resolvePublicWhatsapp } = require('../lib/intakePublicWhatsapp');
const captureConfig = require('./inboundLeadCaptureConfig.service');

const RECEIPT = 'whatsapp_web';
const PROOF = 'campaign_web_origin';
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const ref = value => typeof value === 'string' && /^[a-f0-9]{8,64}$/i.test(value);
const signedConfig = new Set(['intake_config_hmac', 'intake_runtime_transition_hmac']);
const date = value => value ? new Date(value).getTime() : NaN;

function webReference(message) {
  if (message.metadata?.provider_type !== 'text') return null;
  const references = (message.content || '').matchAll(/\[cc_ref:([a-f0-9]{8,64})\]/gi);
  const values = new Set([...references].map(match => match[1].toLowerCase()));
  const saved = message.metadata?.web_origin_ref;
  if (ref(saved)) values.add(saved.toLowerCase());
  return values.size === 1 ? [...values][0] : null;
}

function workspaceWhatsappOriginMetadata({ body, config, authentication, pageUrl }) {
  const value = body.metadata;
  const metadata = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  delete metadata[PROOF];
  if (Number(config?.id) > 0 && signedConfig.has(authentication)) {
    metadata[PROOF] = { version: 1, record_id: Number(config.id),
      meta: extractMetaWebAttribution({ cc_meta_account_id: body.cc_meta_account_id,
        cc_meta_campaign_id: body.cc_meta_campaign_id, page_url: pageUrl }) };
    const features = config.config?.features;
    if (features?.consent_mode_enabled === true && (features.consent_provider || 'clinicaclick') === 'clinicaclick'
      && selectClickId(body) && googleClickMeasurementGranted(body.consent)) {
      // The reference can cross devices. Only preserve consent to measure the original click.
      metadata[PROOF].google_click_consent = { version: 'consent_mode_v2', consent_provider: 'clinicaclick',
        marketing: true, ad_storage: 'granted', google_ads_click_measurement: 'granted', google_ads_user_data: 'denied',
        ad_user_data: 'denied', ad_personalization: 'denied' };
    }
  }
  return Object.keys(metadata).length ? metadata : null;
}

async function resolveWebWhatsappReception({ models, message, clinicId, occurredAt, transaction,
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory,
  resolveWeb = resolveWorkspaceWebSignalContext,
  resolveMeta = require('./campaignWorkspaceMetaWeb.service').resolveMetaWebAdvertisingIdentity }) {
  const reference = webReference(message);
  if (!reference || message.direction !== 'inbound' || !Number.isSafeInteger(clinicId) || !models.WhatsAppWebOrigin) return null;
  const origin = await models.WhatsAppWebOrigin.findOne({ where: { ref: reference, clinic_id: clinicId },
    lock: transaction.LOCK.UPDATE, transaction, raw: true });
  const proof = origin?.metadata?.[PROOF];
  if (!origin || proof?.version !== 1 || !Number.isSafeInteger(proof.record_id) || proof.record_id < 1
    || !(Math.floor(date(origin.createdAt) / 1000) * 1000 <= occurredAt && occurredAt < date(origin.expires_at))
    || (origin.used_at && !origin.used_message_id)
    || (origin.used_message_id && Number(origin.used_message_id) !== Number(message.id))) return null;
  const google = id(origin.google_ads_customer_id) && id(origin.google_ads_campaign_id)
    ? { account_id: origin.google_ads_customer_id, campaign_id: origin.google_ads_campaign_id } : null;
  if (google && proof.meta) return null;
  const page = destinationKey(origin.page_url);
  if (!page || !page.startsWith('https://')) return null;
  const clinic = await models.Clinica.findByPk(clinicId, { raw: true, transaction });
  if (!clinic || origin.group_id && Number(origin.group_id) !== Number(clinic.grupoClinicaId)) return null;
  let web, identity;
  try {
    web = await resolveWeb({ models, clinic, recordId: proof.record_id, transaction });
    if (proof.meta) identity = await resolveMeta({ models, clinicId, clinic, recordId: proof.record_id,
      attribution: proof.meta, eventSourceUrl: page, webRecords: web.records, transaction });
  } catch (error) {
    if (/^workspace_(?:signal_|meta_web_)/.test(error.code || '')) return null;
    throw error;
  }
  if ((proof.meta && !identity) || !canonicalizeIntakeDomains(web.record.domains).includes(canonicalizeIntakeDomain(new URL(page).hostname))) return null;
  // A signed reference can prove the page received a message without identifying an ad.
  if (!google && !proof.meta) return { originId: origin.id, page, fields: {} };
  const exact = identity || { ...google, provider: 'google_ads' };
  const inventory = await loadInventory({ models, scope: { clinicIds: [clinicId], groupId: null },
    accountReference: exact, transaction });
  const campaign = inventory.campaigns.find(row => row.provider === exact.provider && row.account_id === exact.account_id
    && row.campaign_id === exact.campaign_id && row.clinicId === clinicId && row.assigned && !row.paused);
  if (!campaign?.destinationComplete || !campaign.urls.some(url => destinationKey(url) === page)) return null;
  const consent = google && selectClickId(origin) && googleClickMeasurementGranted(proof.google_click_consent)
    ? proof.google_click_consent : null;
  return { originId: origin.id, recordId: proof.record_id, identity, page,
    campaign: { provider: exact.provider, account_id: exact.account_id, campaign_id: exact.campaign_id },
    fields: { source: exact.provider, channel: 'paid', page_url: page,
      ...(google ? { google_ads_customer_id: google.account_id, google_ads_campaign_id: google.campaign_id,
        gclid: origin.gclid, gbraid: origin.gbraid, wbraid: origin.wbraid,
        ...(consent ? { consentimiento_canal: consent } : {}) } : { fbclid: origin.fbclid }) } };
}

function receiptAttribution(receipt) {
  return {
    web_contact_receipt: RECEIPT,
    ...(receipt.campaign ? { web_whatsapp_campaign: receipt.campaign } : { web_whatsapp_origin_kind: 'page' }),
    web_whatsapp_destination: destinationIdentifier(receipt.page),
  };
}

async function loadWhatsappLandingSetup({ models, clinic, now, transaction }) {
  const clinicId = Number(clinic.id_clinica);
  const groupId = Number(clinic.grupoClinicaId);
  const assets = await models.ClinicMetaAsset.findAll({
    where: { assetType: 'whatsapp_phone_number', isActive: true, [Op.or]: [
      { assignmentScope: 'clinic', clinicaId: clinicId },
      ...(groupId > 0 ? [{ assignmentScope: 'group', grupoClinicaId: groupId }] : []),
    ] }, attributes: ['id', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'assetType', 'isActive', 'metaAssetName', 'additionalData'],
    raw: true, transaction,
  });
  if (!assets.length) return null;
  const bindings = await models.WhatsappChannelBinding.findAll({
    where: { asset_id: { [Op.in]: assets.map(asset => asset.id) }, is_active: true },
    attributes: ['clinic_id', 'asset_id', 'role', 'is_active'], raw: true, transaction,
  });
  const { whatsapp_capture_aliases: aliases } = resolvePublicWhatsapp({ clinic, assets, bindings });
  const destinations = new Map();
  for (const asset of assets) {
    const number = normalizePhoneDigits(asset.additionalData?.displayPhoneNumber
      || asset.additionalData?.display_phone_number || asset.metaAssetName);
    if (!number || !aliases.includes(number)) continue;
    const owners = new Set(bindings.filter(binding => Number(binding.asset_id) === Number(asset.id)).map(binding => Number(binding.clinic_id)));
    const routed = asset.assignmentScope === 'clinic' ? !owners.size || (owners.size === 1 && owners.has(clinicId))
      : owners.size === 1 && owners.has(clinicId);
    const matches = destinations.get(number) || [];
    matches.push(routed);
    destinations.set(number, matches);
  }
  const keys = new Set([...destinations].filter(([, matches]) => matches.length === 1 && matches[0])
    .map(([number]) => destinationIdentifier(number)));
  if (!keys.size) return null;
  const flow = await captureConfig.current(models, clinicId, 'whatsapp', transaction);
  return { keys, active: !!flow?.trigger_config && captureConfig.effective(flow, +now) };
}

module.exports = { RECEIPT, webReference, workspaceWhatsappOriginMetadata, resolveWebWhatsappReception, receiptAttribution,
  loadWhatsappLandingSetup };
