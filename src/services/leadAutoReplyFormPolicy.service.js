'use strict';

const { getPhoneIdentityCandidates } = require('../lib/phone');
const { resolveNativeMetaLeadIdentity } = require('./leadAdvertisingIdentity.service');

const RECENT_CALL_MS = 60 * 60 * 1000;
const EXCLUDED_STATES = new Set(['citado', 'acudio_cita', 'convertido', 'descartado']);
const FORM_PROVIDERS = new Set(['meta_leadgen', 'google_leadgen', 'google_ads_lead_form']);
const CANONICAL_AD = /^[1-9]\d{5,24}$/;
const FORM_ATTRIBUTES = [
  'id', 'clinica_id', 'grupo_clinica_id', 'source', 'source_detail', 'external_source', 'external_id',
  'telefono', 'created_at', 'call_initiated', 'call_initiated_at', 'call_outcome_at', 'consentimiento_canal',
  'web_form_id', 'archived_at', 'status_lead',
];

function isCall(lead) {
  return lead?.source === 'call_click' || lead?.call_initiated === true || lead?.call_initiated === 1 || lead?.call_initiated === '1';
}

function whatsappDeclined(lead) {
  const consent = lead?.consentimiento_canal;
  return consent?.whatsapp === false || consent?.whatsapp === 'false' || consent?.whatsapp === 0;
}

async function hasNearbyCall(db, lead, transaction) {
  const createdAt = +new Date(lead.created_at || lead.createdAt || '');
  if (!Number.isFinite(createdAt)) return false;
  const start = new Date(createdAt - RECENT_CALL_MS);
  const end = new Date(Math.min(Date.now(), createdAt + RECENT_CALL_MS));
  if (start > end) return false;
  const { Op } = db.Sequelize;
  const phones = getPhoneIdentityCandidates(lead.telefono);
  const matching = { clinica_id: lead.clinica_id, archived_at: null };
  const related = phones.length
    ? await db.LeadIntake.findAll({
      where: { ...matching, telefono: { [Op.in]: phones }, [Op.or]: [
        { call_initiated_at: { [Op.between]: [start, end] } },
        { call_outcome_at: { [Op.between]: [start, end] } },
      ] },
      attributes: ['id'], limit: 1, transaction, raw: true,
    })
    : [];
  if (related.length) return true;

  // Call attempts on other leads belonging to the same contact can predate this form.
  const attempts = await db.LeadContactAttempt.findOne({
    where: { canal: 'llamada', usuario_id: { [Op.gt]: 0 }, created_at: { [Op.between]: [start, end] } },
    include: [{
      model: db.LeadIntake, as: 'lead', attributes: [], required: true,
      where: phones.length ? { ...matching, telefono: { [Op.in]: phones } } : { ...matching, id: lead.id },
    }],
    attributes: ['id'], transaction, raw: true,
  });
  return !!attempts;
}

async function formSource(db, lead, transaction) {
  const provider = String(lead.external_source || '');
  if (FORM_PROVIDERS.has(provider) || lead.web_form_id || /^leadgen_form:[1-9]\d*$/.test(lead.source_detail || '')) return true;
  return !!(await db.FormSubmissionEvent.findOne({
    where: { clinic_id: lead.clinica_id, lead_intake_id: lead.id }, attributes: ['id'], transaction, raw: true,
  }));
}

async function inspect(db, lead, { transaction, verifyContact = true } = {}) {
  if (!lead || !lead.clinica_id || lead.archived_at || !getPhoneIdentityCandidates(lead.telefono).length)
    return { eligible: false, reason: 'lead_not_available' };
  if (isCall(lead)) return { eligible: false, reason: 'call_origin' };
  if (EXCLUDED_STATES.has(lead.status_lead) || whatsappDeclined(lead)) return { eligible: false, reason: 'lead_not_available' };
  if (!await formSource(db, lead, transaction)) return { eligible: false, reason: 'form_source_unverified' };
  if (await hasNearbyCall(db, lead, transaction)) return { eligible: false, reason: 'nearby_call' };
  if (verifyContact) {
    const contact = await require('./leadContactState.service')
      .evaluatePendingLeadContact({ leadId: lead.id, triggeredAt: lead.created_at, models: db });
    if (!contact.decision) return { eligible: false, reason: contact.reason };
  }
  return { eligible: true };
}

async function adReference(db, lead) {
  const identity = await resolveNativeMetaLeadIdentity({ models: db, lead });
  if (!identity || !CANONICAL_AD.test(identity.ad_id)) return null;
  const { provider, ad_id, account_id, campaign_id } = identity;
  return { provider, ad_id, account_id, campaign_id };
}

async function findAd(db, clinicId, reference) {
  if (!reference || ![reference.account_id, reference.campaign_id, reference.ad_id]
    .every(id => CANONICAL_AD.test(id))) return null;
  const [rows] = await db.sequelize.query(`SELECT ad.name, ad.parent_id, ad.creative_payload, adset.name AS adset_name
    FROM SocialAdsEntities ad
    INNER JOIN SocialAdsEntities adset ON adset.level='adset' AND adset.entity_id=ad.parent_id
      AND adset.ad_account_id IN (:accountIds) AND adset.parent_id=:campaignId
    INNER JOIN Clinicas clinic ON clinic.id_clinica=:clinicId
    WHERE ad.level='ad' AND ad.entity_id=:adId AND ad.ad_account_id IN (:accountIds)
    AND EXISTS (SELECT 1 FROM ClinicMetaAssets asset
      WHERE asset.assetType='ad_account' AND asset.isActive=1 AND asset.metaAssetId IN (:accountIds)
      AND ((asset.assignmentScope='clinic' AND asset.clinicaId=clinic.id_clinica)
        OR (asset.assignmentScope='group' AND asset.grupoClinicaId=clinic.grupoClinicaId)))`, {
    replacements: { clinicId, accountIds: [reference.account_id, 'act_' + reference.account_id],
      campaignId: reference.campaign_id, adId: reference.ad_id },
    logging: false,
  });
  return rows.length === 1 && CANONICAL_AD.test(rows[0].parent_id) ? rows[0] : null;
}

async function adContext(db, thread, form) {
  if (Number(thread.lead_id) !== form.leadId) return null;
  const lead = await db.LeadIntake.findOne({ where: { id: form.leadId, clinica_id: thread.clinic_id, archived_at: null },
    attributes: ['id', 'clinica_id', 'source', 'external_source', 'external_id'], raw: true });
  const reference = lead && await adReference(db, lead);
  if (!reference || (form.adId && reference.ad_id !== form.adId)) return null;
  const ad = await findAd(db, thread.clinic_id, reference);
  if (!ad) return null;
  const creative = require('./adSharing.service').creativeFromSnapshot(ad.creative_payload,
    { ...reference, group_id: ad.parent_id }, new Date());
  // A lead form identifies the ad, not necessarily which variant was shown.
  // Use only a common headline across its verified alternatives.
  const choices = creative?.alternatives?.length ? creative.alternatives : [creative];
  function shared(field) {
    const values = new Set(choices.map(item => item?.[field]?.trim() || ''));
    return values.size === 1 ? [...values][0] : '';
  }
  const headline = shared('headline'), body = shared('body');
  return { id: reference.ad_id, title: typeof ad.name === 'string' ? ad.name.slice(0, 250) : null,
    ...(headline && {headline:headline.slice(0,250)}), ...(body && {body:body.slice(0,900)}),
    ...(ad.adset_name && {groupTitle:ad.adset_name.slice(0,250)}) };
}

async function adImage(db, clinicId, reference, now = new Date()) {
  const ad = await findAd(db, clinicId, reference);
  if (!ad) return null;
  const creative = require('./adSharing.service').creativeFromSnapshot(ad.creative_payload,
    { ...reference, group_id: ad.parent_id }, now);
  if (!creative) return null;
  // Lead Ads identifies the ad. Prefer its original image, then any verified
  // image from that ad, then the supplied cover for a video or dynamic ad.
  const candidates = [creative, ...(creative.alternatives || [])];
  return candidates.find(item => item.available && item.kind === 'IMAGE' && item.imageUrl)?.imageUrl
    || candidates.find(item => item.thumbnailUrl)?.thumbnailUrl
    || null;
}

async function recontact(db, lead) {
  if (!lead || lead.archived_at || isCall(lead) || EXCLUDED_STATES.has(lead.status_lead) ||
      whatsappDeclined(lead) || await hasNearbyCall(db,lead)) return null;
  const thread = await db.Conversation.findOne({
    where:{clinic_id:lead.clinica_id,lead_id:lead.id,channel:'whatsapp'},order:[['last_inbound_at','DESC']],
    attributes:['id','last_inbound_at','patient_id','contact_id'],raw:true,
  });
  const lastInboundAt = +new Date(thread?.last_inbound_at || '');
  if (!thread || !Number.isFinite(lastInboundAt) || lastInboundAt > Date.now() - 86400000) return null;
  const message = await db.Message.findOne({where:{conversation_id:thread.id,direction:'inbound'},order:[['id','DESC']],raw:true});
  const meta = message?.metadata;
  if (!message || message.message_type !== 'text' || !meta?.wamid || meta.historical || meta.recovery_without_automation ||
      meta.automatic_actions_allowed === false || (meta.passive_recovery && !meta.fresh_inbound_authorization_id)) return null;
  const claim = await db.AutomationInboundMessageClaim.findOne({where:{
    clinic_id:lead.clinica_id,conversation_id:thread.id,message_id:message.id,channel:'whatsapp',
    provider_message_id:meta.wamid,status:'completed',
  },attributes:['id'],raw:true});
  if (!claim) return null;
  const { assistantCommercialText, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');
  const captured = meta.inboundLeadCapture;
  if (!assistantCommercialText(message.content) ||
      !(captured?.decision?.kind === 'interest' || asksForCommercialInformation(message.content))) return null;
  const { Op } = db.Sequelize;
  const later = await db.Message.findOne({
    where:{conversation_id:thread.id,direction:'outbound',id:{[Op.gt]:message.id},
      message_type:{[Op.ne]:'event'},status:{[Op.ne]:'failed'}},attributes:['id'],raw:true,
  });
  if (later) return null;
  const state = await db.LeadAssistantSession.findOne({where:{conversation_id:thread.id},attributes:['state'],raw:true});
  if (state && ['operator','human','unassigned'].includes(state.state)) return null;
  const held = await require('./marketingOptOut.service').getActiveContactRestrictionsForPatient({
    clinicIds:[lead.clinica_id],patientId:thread.patient_id,phone:thread.contact_id,
  });
  if (held.marketing_opt_out || held.whatsapp_number_invalid || held.whatsapp_channel_opt_out) return null;
  if (captured?.origin === 'whatsapp_campaign' && captured.campaignId && Number(captured.leadId) === Number(lead.id))
    return {kind:'bulk',messageId:message.id};
  const earlier = await db.Message.findOne({
    where:{conversation_id:thread.id,direction:'outbound',id:{[Op.lt]:message.id},
      message_type:{[Op.notIn]:['event','template']},status:{[Op.in]:['sent','delivered','read']}},attributes:['id'],raw:true,
  });
  return earlier ? {kind:'resume',messageId:message.id} : null;
}

module.exports = { FORM_ATTRIBUTES, RECENT_CALL_MS, isCall, whatsappDeclined, hasNearbyCall, inspect, adReference, adContext, adImage, recontact };
