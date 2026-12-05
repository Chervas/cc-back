'use strict';

const { createHash } = require('node:crypto');
const { Op, json } = require('sequelize');
const { isTrackingParameter } = require('../../services/integrations-broker/src/meta-marketing-ad-destinations');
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

async function loadWebReceiptEvidence({ models, campaigns, captureByClinic, now = new Date(), transaction = null }) {
  const eligible = campaigns.filter(campaign => campaign.assigned && ['web', 'mixed'].includes(campaign.destination));
  if (!eligible.length) return new Map();
  const clinicIds = [...new Set(eligible.map(campaign => campaign.clinicId))];
  const formClinicIds = clinicIds.filter(id => captureByClinic.get(id)?.forms);
  const phoneClinicIds = clinicIds.filter(id => captureByClinic.get(id)?.phone);
  const withinWindow = { [Op.between]: [new Date(now.getTime() - RECEIPT_WINDOW_MS), now] };
  // Read only delivery evidence written by the signed lead receiver or the verified WhatsApp capture.
  const [forms, phoneContacts, whatsappContacts] = await Promise.all([
    formClinicIds.length ? models.FormSubmissionEvent.findAll({
      where: { clinic_id: { [Op.in]: formClinicIds }, created_at: withinWindow },
      attributes: ['clinic_id', 'page_url', 'created_at'],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id'],
        where: { clinica_id: { [Op.in]: formClinicIds } } }], raw: true, transaction,
    }) : [],
    phoneClinicIds.length ? models.LeadAttributionAudit.findAll({
      where: { 'attribution_steps.web_contact_receipt': 'tel_modal', created_at: withinWindow },
      attributes: ['created_at'],
      include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id', 'page_url'],
        where: { clinica_id: { [Op.in]: phoneClinicIds }, created_at: withinWindow, source: 'web', source_detail: 'tel_modal' } }],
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
  const rows = [
    ...forms.filter(row => Number(row.clinic_id) === Number(row['leadIntake.clinica_id'])),
    ...phoneContacts.map(row => ({ clinic_id: row['leadIntake.clinica_id'], page_url: row['leadIntake.page_url'], created_at: row.created_at })),
  ];
  const receipts = new Map();
  for (const row of rows) {
    const url = destinationKey(row.page_url);
    const receivedAt = new Date(row.created_at).getTime();
    if (!url || !Number.isFinite(receivedAt) || receivedAt > now.getTime() || receivedAt < now.getTime() - RECEIPT_WINDOW_MS) continue;
    const key = `${Number(row.clinic_id)}:${url}`;
    receipts.set(key, Math.max(receipts.get(key) || 0, receivedAt));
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
    const dates = destinations.map((url, index) => url ? Math.max(receipts.get(`${campaign.clinicId}:${url}`) || 0,
      whatsappReceipts.get(JSON.stringify([campaign.clinicId, campaign.provider, campaign.account_id, campaign.campaign_id, identifiers[index]])) || 0) : null);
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

module.exports = { webMeasurementUrl, destinationKey, destinationIdentifier, loadWebReceiptEvidence, combineReceptionEvidence };
