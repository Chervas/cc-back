'use strict';

const { createHash } = require('node:crypto');
const { Op, json } = require('sequelize');
const { isTrackingParameter } = require('../../services/integrations-broker/src/meta-marketing-ad-destinations');
const { metaWebAdvertisingIdentity } = require('../lib/meta-web-attribution');
const { webAdAdvertisingIdentity } = require('../lib/web-ad-attribution');
const { attachLeadAdvertisingIdentities } = require('./leadAdvertisingIdentity.service');
const RECEIPT_WINDOW_MS = 7 * 24 * 3600000;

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

async function loadWebReceiptEvidence({ models, campaigns, captureByClinic, now = new Date(), transaction = null }) {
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
        attributes: ['id', 'clinica_id', 'source', 'external_source', 'event_id', 'landing_url', 'google_ads_customer_id', 'google_ads_campaign_id'],
        where: { clinica_id: { [Op.in]: clinicIds }, archived_at: null } }], raw: true, transaction,
    }),
    phoneClinicIds.length ? models.LeadAttributionAudit.findAll({
      where: { 'attribution_steps.web_contact_receipt': 'tel_modal', created_at: withinWindow },
      attributes: ['created_at', [json('attribution_steps.web_phone_destination'), 'destination']],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id', 'page_url', 'source', 'source_detail', 'created_at'],
        where: { clinica_id: { [Op.in]: phoneClinicIds }, archived_at: null } }],
      raw: true, transaction,
    }) : [],
    models.LeadAttributionAudit && clinicIds.length ? models.LeadAttributionAudit.findAll({
      where: { 'attribution_steps.web_contact_receipt': 'whatsapp_web', created_at: withinWindow },
      attributes: ['created_at', [json('attribution_steps.web_whatsapp_campaign'), 'campaign'],
        [json('attribution_steps.web_whatsapp_destination'), 'destination']],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id', 'page_url', 'source', 'source_detail'],
        where: { clinica_id: { [Op.in]: clinicIds }, archived_at: null } }],
      raw: true, transaction,
    }) : [],
  ]);
  const receipts = new Map();
  const formLandingReceipts = new Map();
  const attributedForms = [];
  const originalLeads = new Map();
  const recordReceipt = (clinicId, destination, observedAt) => {
    const receivedAt = new Date(observedAt).getTime();
    if (typeof destination !== 'string' || !/^[0-9a-f]{64}$/.test(destination) || !Number.isFinite(receivedAt)
      || receivedAt > now.getTime() || receivedAt < now.getTime() - RECEIPT_WINDOW_MS) return;
    const key = `${Number(clinicId)}:${destination}`;
    receipts.set(key, Math.max(receipts.get(key) || 0, receivedAt));
  };
  for (const row of forms) {
    if (Number(row.clinic_id) !== Number(row['leadIntake.clinica_id'])) continue;
    const url = destinationKey(row.page_url);
    if (!url) continue;
    const appointment = row['leadIntake.external_source'] === 'wordpress_appointment';
    if (captureByClinic.get(Number(row.clinic_id))?.forms || appointment) {
      recordReceipt(row.clinic_id, destinationIdentifier(url), row.created_at);
    }
    const initialUrl = destinationKey(row['leadIntake.landing_url']);
    const observedAt = new Date(row.created_at).getTime();
    if (!initialUrl || !advertisedPages.has(`${row.clinic_id}:${initialUrl}`) || new URL(initialUrl).origin !== new URL(url).origin
      || !Number.isFinite(observedAt)
      || observedAt > +now || observedAt < +now - RECEIPT_WINDOW_MS) continue;
    // A later form can reuse the same lead. Only the original form can prove its landing.
    const externalSource = row['leadIntake.external_source'];
    const original = row.event_id && row.event_id === row['leadIntake.event_id'];
    if ((!original && !(appointment && !row.event_id))
      || ['google_lead_form', 'meta_leadgen'].includes(externalSource)) continue;
    const leadId = row['leadIntake.id'];
    if (original && leadId) originalLeads.set(leadId, { id: leadId, clinica_id: Number(row.clinic_id),
      source: row['leadIntake.source'], external_source: externalSource,
      google_ads_customer_id: row['leadIntake.google_ads_customer_id'], google_ads_campaign_id: row['leadIntake.google_ads_campaign_id'] });
    attributedForms.push({ row, leadId: original ? leadId : null, appointment, initialUrl, observedAt });
  }
  if (originalLeads.size && models.LeadAttributionAudit) {
    await attachLeadAdvertisingIdentities({ models, leads: [...originalLeads.values()], transaction });
  }
  for (const { row, leadId, appointment, initialUrl, observedAt } of attributedForms) {
    const lead = originalLeads.get(leadId);
    if (lead?.advertising_identity_conflict) continue;
    const ad = webAdAdvertisingIdentity(lead?.advertising_web_ad_identity, row.clinic_id);
    const meta = metaWebAdvertisingIdentity(lead?.advertising_identity, row.clinic_id);
    const identity = ad || meta;
    const accountId = identity?.account_id || row['leadIntake.google_ads_customer_id'];
    const campaignId = identity?.campaign_id || row['leadIntake.google_ads_campaign_id'];
    // Existing signed appointments can carry the Google campaign verified by their dedicated receiver.
    if (!identity && (!appointment || !/^\d{10}$/.test(accountId || '') || !/^[1-9]\d{0,31}$/.test(campaignId || ''))) continue;
    const key = JSON.stringify([Number(row.clinic_id), identity?.provider || 'google_ads', accountId, campaignId, destinationIdentifier(initialUrl)]);
    formLandingReceipts.set(key, Math.max(formLandingReceipts.get(key) || 0, observedAt));
  }
  for (const row of phoneContacts) {
    let destination = row.destination;
    // Older audits used the original phone lead's page and timestamp.
    const leadCreatedAt = new Date(row['leadIntake.created_at']).getTime();
    if (destination == null && row['leadIntake.source'] === 'web' && row['leadIntake.source_detail'] === 'tel_modal'
      && leadCreatedAt >= now.getTime() - RECEIPT_WINDOW_MS && leadCreatedAt <= now.getTime()) {
      const url = destinationKey(row['leadIntake.page_url']);
      if (url) destination = destinationIdentifier(url);
    }
    recordReceipt(row['leadIntake.clinica_id'], destination, row.created_at);
  }
  const whatsappReceipts = new Map();
  for (const row of whatsappContacts) {
    let attribution = row.campaign;
    if (typeof attribution === 'string') {
      try { attribution = JSON.parse(attribution); } catch { continue; }
    }
    let destination = row.destination;
    if (destination == null && ['google_ads', 'meta_ads'].includes(row['leadIntake.source'])
      && row['leadIntake.source_detail'] === 'whatsapp_dm') {
      const url = destinationKey(row['leadIntake.page_url']);
      if (url) destination = destinationIdentifier(url);
    }
    const at = new Date(row.created_at).getTime();
    if (!attribution || typeof destination !== 'string' || !/^[0-9a-f]{64}$/.test(destination)
      || !Number.isFinite(at) || at > +now || at < +now - RECEIPT_WINDOW_MS) continue;
    const key = JSON.stringify([Number(row['leadIntake.clinica_id']), attribution.provider, attribution.account_id, attribution.campaign_id, destination]);
    whatsappReceipts.set(key, Math.max(whatsappReceipts.get(key) || 0, at));
  }
  return new Map(eligible.map(campaign => {
    const destinations = [...new Set(campaign.urls.map(destinationKey))];
    const identifiers = destinations.map(url => url && destinationIdentifier(url));
    const dates = identifiers.map(identifier => identifier ? Math.max(receipts.get(`${campaign.clinicId}:${identifier}`) || 0,
      whatsappReceipts.get(JSON.stringify([campaign.clinicId, campaign.provider, campaign.account_id, campaign.campaign_id, identifier])) || 0,
      formLandingReceipts.get(JSON.stringify([
        campaign.clinicId, campaign.provider, campaign.account_id, campaign.campaign_id, identifier,
      ])) || 0) : null);
    const complete = dates.length > 0 && dates.every(Boolean);
    return [campaign.id, { checked: complete, ready: complete,
      receivedKeys: identifiers.filter((_id, index) => !!dates[index]),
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
