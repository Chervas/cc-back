'use strict';

const { createHash } = require('node:crypto');
const { Op, json } = require('sequelize');
const { isTrackingParameter } = require('../../services/integrations-broker/src/meta-marketing-ad-destinations');
const { metaWebAdvertisingIdentity } = require('../lib/meta-web-attribution');
const { webAdAdvertisingIdentity } = require('../lib/web-ad-attribution');
const { attachLeadAdvertisingIdentities } = require('./leadAdvertisingIdentity.service');
const RECEIPT_WINDOW_MS = 7 * 24 * 3600000;
const LEAD_EVIDENCE_ATTRIBUTES = ['id', 'clinica_id', 'source', 'external_source', 'event_id', 'landing_url',
  'google_ads_customer_id', 'google_ads_campaign_id'];

function webMeasurementUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (isTrackingParameter(key)) url.searchParams.delete(key);
    }
    return url;
  } catch { return null; }
}

function destinationKey(value) {
  const url = webMeasurementUrl(value);
  if (!url) return null;
  url.searchParams.sort();
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}

function destinationIdentifier(key) {
  return createHash('sha256').update(key).digest('hex');
}

async function recordRepeatedPhoneReceipt({ models, leadId, clinicId, eventId, receipt }) {
  if (!receipt?.web_phone_event) return;
  await models.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
    const lead = await models.LeadIntake.findByPk(leadId, { attributes: ['id', 'clinica_id', 'event_id', 'archived_at'],
      transaction, lock: transaction.LOCK.UPDATE });
    if (!lead || Number(lead.clinica_id) !== clinicId || lead.archived_at || lead.event_id === eventId) return;
    const previous = await models.LeadAttributionAudit.findOne({
      where: { lead_intake_id: leadId, 'attribution_steps.web_phone_event': receipt.web_phone_event },
      attributes: ['id'], transaction,
    });
    if (!previous) await models.LeadAttributionAudit.create({ lead_intake_id: leadId, attribution_steps: receipt }, { transaction });
  });
}

async function loadWebReceiptEvidence({ models, campaigns, captureByClinic, pagesByCampaign = new Map(), now = new Date(), transaction = null }) {
  const eligible = campaigns.filter(campaign => campaign.assigned && ['web', 'mixed'].includes(campaign.destination));
  if (!eligible.length) return new Map();
  const advertisedPages = new Set(eligible.flatMap(campaign => campaign.urls.map(url => `${campaign.clinicId}:${destinationKey(url)}`)));
  const clinicIds = [...new Set(eligible.map(campaign => campaign.clinicId))];
  const phoneClinicIds = clinicIds.filter(id => captureByClinic.get(id)?.phone);
  const withinWindow = { [Op.between]: [new Date(now.getTime() - RECEIPT_WINDOW_MS), now] };
  // Read only delivery evidence written by the signed lead receiver or the verified WhatsApp capture.
  const [forms, phoneContacts, whatsappContacts] = await Promise.all([
    models.FormSubmissionEvent.findAll({
      where: { clinic_id: { [Op.in]: clinicIds }, created_at: withinWindow },
      attributes: ['clinic_id', 'page_url', 'created_at', [json('payload_json.event_id'), 'event_id']],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true,
        attributes: LEAD_EVIDENCE_ATTRIBUTES,
        where: { clinica_id: { [Op.in]: clinicIds }, archived_at: null } }], raw: true, transaction,
    }),
    phoneClinicIds.length ? models.LeadAttributionAudit.findAll({
      where: { 'attribution_steps.web_contact_receipt': 'tel_modal', created_at: withinWindow },
      attributes: ['created_at', [json('attribution_steps.web_phone_destination'), 'destination'],
        [json('attribution_steps.web_phone_event'), 'receipt_event']],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true,
        attributes: [...LEAD_EVIDENCE_ATTRIBUTES, 'page_url', 'source_detail', 'created_at'],
        where: { clinica_id: { [Op.in]: phoneClinicIds }, archived_at: null } }],
      raw: true, transaction,
    }) : [],
    models.LeadAttributionAudit && clinicIds.length ? models.LeadAttributionAudit.findAll({
      where: { 'attribution_steps.web_contact_receipt': 'whatsapp_web', created_at: withinWindow },
      attributes: ['created_at', [json('attribution_steps.web_whatsapp_campaign'), 'campaign'],
        [json('attribution_steps.web_whatsapp_origin_kind'), 'origin_kind'],
        [json('attribution_steps.web_whatsapp_destination'), 'destination']],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id', 'page_url', 'source', 'source_detail'],
        where: { clinica_id: { [Op.in]: clinicIds }, archived_at: null } }],
      raw: true, transaction,
    }) : [],
  ]);
  const receipts = new Map();
  const campaignReceipts = new Map();
  const formReceipts = new Set();
  const attributedReceipts = new Set();
  const campaignCandidates = [];
  const originalLeads = new Map();
  const isRecent = at => Number.isFinite(at) && at <= +now && at >= +now - RECEIPT_WINDOW_MS;
  const recordReceipt = (clinicId, destination, observedAt) => {
    const receivedAt = new Date(observedAt).getTime();
    if (typeof destination !== 'string' || !/^[0-9a-f]{64}$/.test(destination) || !isRecent(receivedAt)) return;
    const key = `${Number(clinicId)}:${destination}`;
    receipts.set(key, Math.max(receipts.get(key) || 0, receivedAt));
  };
  const addCampaignCandidate = (row, submittedPage, original, legacyBooking = false) => {
    const clinicId = Number(row['leadIntake.clinica_id']);
    const initialUrl = destinationKey(row['leadIntake.landing_url'] || (original ? submittedPage : null));
    const at = new Date(row.created_at).getTime();
    const externalSource = row['leadIntake.external_source'];
    if (!initialUrl || !advertisedPages.has(`${clinicId}:${initialUrl}`) || new URL(initialUrl).origin !== new URL(submittedPage).origin
      || !isRecent(at) || ['google_lead_form', 'meta_leadgen'].includes(externalSource)) return;
    const leadId = original ? row['leadIntake.id'] : null;
    const accountId = row['leadIntake.google_ads_customer_id'];
    const campaignId = row['leadIntake.google_ads_campaign_id'];
    if (leadId) originalLeads.set(leadId, { id: leadId, clinica_id: clinicId, source: row['leadIntake.source'],
      external_source: externalSource, google_ads_customer_id: accountId, google_ads_campaign_id: campaignId });
    campaignCandidates.push({ clinicId, leadId, initialUrl, legacyBooking, accountId, campaignId, at });
  };
  const recordCampaignReceipt = (key, at, provenOrigin) => {
    campaignReceipts.set(key, Math.max(campaignReceipts.get(key) || 0, at));
    if (provenOrigin) attributedReceipts.add(key);
  };
  for (const row of forms) {
    if (Number(row.clinic_id) !== Number(row['leadIntake.clinica_id'])) continue;
    const page = destinationKey(row.page_url);
    if (!page) continue;
    const appointment = row['leadIntake.external_source'] === 'wordpress_appointment';
    if (captureByClinic.get(Number(row.clinic_id))?.forms || appointment) {
      const pageId = destinationIdentifier(page);
      recordReceipt(row.clinic_id, pageId, row.created_at);
      if (isRecent(+new Date(row.created_at)) && !['google_lead_form', 'meta_leadgen'].includes(row['leadIntake.external_source'])) {
        formReceipts.add(`${Number(row.clinic_id)}:${pageId}`);
      }
    }
    // A later form can reuse the same lead. Only the original form can prove its landing.
    const original = row.event_id && row.event_id === row['leadIntake.event_id'];
    const legacyBooking = appointment && !!row['leadIntake.landing_url'];
    if (original || legacyBooking && !row.event_id) addCampaignCandidate(row, page, original, legacyBooking);
  }
  for (const row of phoneContacts) {
    let destination = row.destination;
    const page = destinationKey(row['leadIntake.page_url']);
    // Older audits used the original phone lead's page and timestamp.
    if (destination == null && page && row['leadIntake.source'] === 'web' && row['leadIntake.source_detail'] === 'tel_modal'
      && isRecent(new Date(row['leadIntake.created_at']).getTime())) {
      destination = destinationIdentifier(page);
    }
    recordReceipt(row['leadIntake.clinica_id'], destination, row.created_at);
    const eventId = row['leadIntake.event_id'];
    if (page && destination === destinationIdentifier(page) && typeof eventId === 'string' && eventId
      && row.receipt_event === destinationIdentifier(eventId)) addCampaignCandidate(row, page, true);
  }
  if (originalLeads.size && models.LeadAttributionAudit) {
    await attachLeadAdvertisingIdentities({ models, leads: [...originalLeads.values()], transaction });
  }
  for (const { clinicId, leadId, legacyBooking, initialUrl, accountId, campaignId, at } of campaignCandidates) {
    const lead = originalLeads.get(leadId);
    if (lead?.advertising_identity_conflict) continue;
    const identity = webAdAdvertisingIdentity(lead?.advertising_web_ad_identity, clinicId)
      || metaWebAdvertisingIdentity(lead?.advertising_identity, clinicId);
    // Older signed bookings retain reception evidence, but only the audited identity confirms the origin.
    if (!identity && (!legacyBooking || !/^\d{10}$/.test(accountId || '') || !/^[1-9]\d{0,31}$/.test(campaignId || ''))) continue;
    const key = JSON.stringify([clinicId, identity?.provider || 'google_ads', identity?.account_id || accountId,
      identity?.campaign_id || campaignId, destinationIdentifier(initialUrl)]);
    recordCampaignReceipt(key, at, !!identity);
  }
  for (const row of whatsappContacts) {
    let attribution = row.campaign;
    if (typeof attribution === 'string') {
      try { attribution = JSON.parse(attribution); } catch { continue; }
    }
    if (!attribution && row.origin_kind === 'page') {
      recordReceipt(row['leadIntake.clinica_id'], row.destination, row.created_at);
      continue;
    }
    let destination = row.destination;
    if (destination == null && ['google_ads', 'meta_ads'].includes(row['leadIntake.source'])
      && row['leadIntake.source_detail'] === 'whatsapp_dm') {
      const url = destinationKey(row['leadIntake.page_url']);
      if (url) destination = destinationIdentifier(url);
    }
    const at = new Date(row.created_at).getTime();
    if (!attribution || typeof destination !== 'string' || !/^[0-9a-f]{64}$/.test(destination)
      || !isRecent(at)) continue;
    const key = JSON.stringify([Number(row['leadIntake.clinica_id']), attribution.provider, attribution.account_id, attribution.campaign_id, destination]);
    recordCampaignReceipt(key, at, true);
  }
  return new Map(eligible.map(campaign => {
    const destinations = [...new Set(campaign.urls.map(destinationKey))];
    const identifiers = destinations.map(url => url && destinationIdentifier(url));
    const campaignKey = identifier => JSON.stringify([campaign.clinicId, campaign.provider, campaign.account_id, campaign.campaign_id, identifier]);
    const dates = identifiers.map(identifier => identifier ? Math.max(receipts.get(`${campaign.clinicId}:${identifier}`) || 0,
      campaignReceipts.get(campaignKey(identifier)) || 0) : null);
    const complete = dates.length > 0 && dates.every(Boolean);
    const bookingFormReceiptKeys = (pagesByCampaign.get(campaign.id) || [])
      .filter(page => page.bookingFormDestination && formReceipts.has(`${campaign.clinicId}:${page.bookingFormDestination}`))
      .map(page => page.id);
    return [campaign.id, { checked: complete, ready: complete,
      receivedKeys: identifiers.filter((_id, index) => !!dates[index]),
      ...(bookingFormReceiptKeys.length ? { bookingFormReceiptKeys } : {}),
      attributedKeys: identifiers.filter(identifier => identifier && attributedReceipts.has(campaignKey(identifier))),
      checkedAt: complete ? new Date(Math.min(...dates)).toISOString() : null,
      detail: complete ? 'Han llegado contactos a Interesados desde todas las páginas de los anuncios en los últimos siete días.'
        : 'Todavía no hay una recepción reciente confirmada para todos los destinos anunciados.',
    }];
  }));
}

function combineReceptionEvidence(parts) {
  const ready = parts.every(part => part?.checked && part.ready);
  const configured = parts.every(part => part?.configured || part?.ready);
  const failure = parts.find(part => part?.checked && !part.ready && !['pending_confirmation', 'unverified'].includes(part.state));
  return { checked: !!failure || parts.every(part => part?.checked), ready, configured,
    state: ready ? 'verified' : failure ? 'action_required' : configured ? 'pending_confirmation' : 'unverified',
    checkedAt: ready ? parts.map(part => part.checkedAt).filter(Boolean).sort()[0] || null : null,
    detail: ready ? 'Recepción comprobada en la web y en los formularios de la plataforma.'
      : failure?.detail || (configured ? 'Configuración preparada. Falta confirmar la recepción en todos los destinos.' : 'Falta comprobar la recepción en todos los destinos de la campaña.'),
  };
}

module.exports = { webMeasurementUrl, destinationKey, destinationIdentifier, recordRepeatedPhoneReceipt, loadWebReceiptEvidence, combineReceptionEvidence };
