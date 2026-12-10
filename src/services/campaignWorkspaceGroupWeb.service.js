'use strict';

const { Op, json } = require('sequelize');
const { canInspectUnassignedGoogleCampaign, googleGroupReportingSnapshot } = require('./campaignWorkspaceGoogleDestination.service');
const { destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');
const { canonicalizeIntakeDomain } = require('../lib/intake-verification-attestation');
const { externalCampaignIdentityKey } = require('./externalCampaignAssignmentTargets.service');
const { areDestinationsCurrent } = require('./campaignWorkspaceLandingChecks.service');
const { groupWebsiteIncludesClinic } = require('./campaignMeasurementReadiness.service');

// Every destination must have a unique installation. A group installation can
// cover several active clinics, each explicitly configured as a recipient.
function groupWebsiteRoutes({ scope, inventory, installations, settings, now, requireCurrent = false }) {
  const routes = new Map();
  if (!scope.groupId || scope.isAll || !inventory.authorizedGroups?.includes(scope.groupId)) return routes;
  const setting = settings.find(row => row.scope_type === 'group' && Number(row.scope_id) === scope.groupId);
  const accounts = new Set((setting?.accounts || []).filter(row => row.provider === 'google_ads').map(row => row.account_id));
  if (!accounts.size) return routes;
  const snapshots = new Map();
  for (const raw of inventory.inventory || []) {
    if (raw.provider !== 'google_ads') continue;
    const key = externalCampaignIdentityKey(raw);
    snapshots.set(key, snapshots.has(key) ? null : googleGroupReportingSnapshot(raw.destination_detection));
  }
  const owners = new Map();
  for (const clinic of inventory.selectedClinics) {
    const id = Number(clinic.id_clinica);
    if (Number(clinic.grupoClinicaId) !== scope.groupId || ![true, 1, '1'].includes(clinic.estado_clinica)) continue;
    const installation = installations.get(id);
    const record = installation?.record;
    const groupRecordId = Number(record?.group_id) === scope.groupId && groupWebsiteIncludesClinic(record, id)
      && Number.isSafeInteger(Number(record.id)) && Number(record.id) > 0 ? Number(record.id) : null;
    if (!groupRecordId && (record?.assignment_scope !== 'clinic' || Number(record.clinic_id) !== id)) continue;
    for (const domain of installation.domains) {
      const owner = owners.get(domain);
      if (!owners.has(domain)) owners.set(domain, { groupRecordId, clinicIds: [id] });
      else if (groupRecordId && owner?.groupRecordId === groupRecordId) owner.clinicIds.push(id);
      else owners.set(domain, null);
    }
  }
  for (const campaign of inventory.campaigns) {
    const snapshot = snapshots.get(campaign.id);
    if (!snapshot || !(Date.parse(snapshot.checked_at) <= +now) || !accounts.has(campaign.account_id)
      || !canInspectUnassignedGoogleCampaign({ scope, campaign, inventory })) continue;
    if (requireCurrent && (campaign.status !== 'ENABLED' || campaign.destination !== 'web'
      || !areDestinationsCurrent(campaign, now))) continue;
    const pages = new Map();
    for (const value of snapshot.urls) {
      const key = destinationKey(value);
      const owner = key?.startsWith('https://') && owners.get(canonicalizeIntakeDomain(new URL(key).hostname));
      if (owner) pages.set(key, owner.clinicIds);
    }
    const clinicIds = [...new Set([...pages.values()].flat())].sort((a, b) => a - b);
    if (clinicIds.length > 1 && snapshot.urls.every(url => pages.has(destinationKey(url)))) {
      routes.set(campaign.id, { groupId: scope.groupId, clinicIds, pages });
    }
  }
  return routes;
}

function groupWebsiteParts(campaign, route) {
  return route?.clinicIds.map(clinicId => ({ ...campaign, id: `${campaign.id}:${clinicId}`, clinicId, assigned: true, sharedWebsite: true,
    urls: campaign.urls.filter(url => route.pages.get(destinationKey(url))?.includes(clinicId)),
  })) || [];
}

async function confirmsGroupWebsiteClinic({ models, identity, clinic, page, recordId, now, transaction, loadInventory,
  loadInstallations = require('./campaignWorkspaceLandingChecks.service').loadLandingInstallations }) {
  const groupId = Number(clinic.grupoClinicaId);
  const clinicId = Number(clinic.id_clinica);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return false;
  const clinics = await models.Clinica.findAll({ where: { grupoClinicaId: groupId }, attributes: ['id_clinica'], raw: true, transaction });
  const scope = { groupId, clinicIds: clinics.map(row => Number(row.id_clinica)) };
  if (!scope.clinicIds.includes(clinicId)) return false;
  const inventory = await loadInventory({ models, scope, accountReference: identity, transaction });
  const key = externalCampaignIdentityKey(identity);
  const campaign = inventory.campaigns.find(row => row.id === key);
  const age = +now - Date.parse(campaign?.destinationCheckedAt);
  if (!campaign?.destinationComplete || campaign.paused || !(age >= 0 && age < 86400000)) return false;
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: groupId }, raw: true, transaction });
  if (!setting) return false;
  const installations = await loadInstallations({ models, selectedClinics: inventory.selectedClinics, groups: inventory.groups, transaction });
  if (Number(installations.get(clinicId)?.record?.id) !== recordId) return false;
  const routes = groupWebsiteRoutes({ scope, inventory, installations, settings: [setting], now });
  const route = routes.get(key);
  return page == null ? route?.clinicIds.includes(clinicId) === true : route?.pages.get(page)?.includes(clinicId) === true;
}

const signedForms = new Set(['wordpress_appointment', 'wordpress_elementor']);
const id = value => String(value);
const sameOrigin = (a, b) => !!a && !!b && new URL(a).origin === new URL(b).origin;

// Prove reporting attribution with the original receipt. A later form or
// a click without a received WhatsApp message cannot prove acquisition.
async function attachGroupWebsiteLeadRoutes({ models, leads, routes }) {
  if (!routes.size) return;
  const candidates = new Map();
  for (const lead of leads) {
    if (lead.channel !== 'paid' || lead.advertising_identity_conflict || !/^\d{10}$/.test(lead.google_ads_customer_id || '')
      || !/^[1-9]\d{0,31}$/.test(lead.google_ads_campaign_id || '')) continue;
    const campaignId = externalCampaignIdentityKey({ provider: 'google_ads', account_id: lead.google_ads_customer_id,
      campaign_id: lead.google_ads_campaign_id });
    const route = routes.get(campaignId);
    const landing = destinationKey(lead.landing_url || lead.page_url);
    const clinicId = Number(lead.clinica_id);
    if (!route?.pages.get(landing)?.includes(clinicId) || Number(lead.grupo_clinica_id) !== route.groupId) continue;
    candidates.set(id(lead.id), { lead, landing, clinicId, campaignId, groupId: route.groupId });
  }
  const ids = [...candidates.keys()];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    const forms = batch.filter(key => signedForms.has(candidates.get(key).lead.external_source));
    if (forms.length) {
      const receipts = await models.FormSubmissionEvent.findAll({ where: { lead_intake_id: { [Op.in]: forms } },
        attributes: ['lead_intake_id', 'clinic_id', 'group_id', 'page_url', [json('payload_json.event_id'), 'event_id']], raw: true });
      for (const receipt of receipts) {
        const { lead, landing, clinicId, campaignId, groupId } = candidates.get(id(receipt.lead_intake_id));
        if (lead.event_id && lead.event_id === receipt.event_id && Number(receipt.clinic_id) === clinicId
          && Number(receipt.group_id) === groupId && sameOrigin(landing, destinationKey(receipt.page_url))) lead.group_web_campaign_id = campaignId;
      }
    }
    const phone = batch.filter(key => candidates.get(key).lead.source_detail === 'tel_modal');
    const whatsapp = batch.filter(key => candidates.get(key).lead.source === 'google_ads' && candidates.get(key).lead.source_detail === 'whatsapp_dm');
    if (!phone.length && !whatsapp.length) continue;
    const receipts = await models.LeadAttributionAudit.findAll({
      where: { lead_intake_id: { [Op.in]: [...new Set([...phone, ...whatsapp])] },
        'attribution_steps.web_contact_receipt': { [Op.in]: ['tel_modal', 'whatsapp_web'] } },
      attributes: ['lead_intake_id', [json('attribution_steps.web_contact_receipt'), 'channel'],
        [json('attribution_steps.web_phone_destination'), 'phone_destination'],
        [json('attribution_steps.web_phone_event'), 'phone_event'],
        [json('attribution_steps.web_whatsapp_destination'), 'whatsapp_destination'],
        [json('attribution_steps.web_whatsapp_campaign'), 'whatsapp_campaign']], raw: true });
    for (const receipt of receipts) {
      const { lead, landing, campaignId } = candidates.get(id(receipt.lead_intake_id));
      const page = destinationKey(lead.page_url);
      if (!sameOrigin(landing, page)) continue;
      if (receipt.channel === 'tel_modal' && lead.source_detail === 'tel_modal' && lead.event_id
        && receipt.phone_event === destinationIdentifier(lead.event_id) && receipt.phone_destination === destinationIdentifier(page)) {
        lead.group_web_campaign_id = campaignId;
      }
      if (receipt.channel === 'whatsapp_web' && lead.source_detail === 'whatsapp_dm' && landing === page
        && receipt.whatsapp_destination === destinationIdentifier(landing)) {
        let identity = receipt.whatsapp_campaign;
        if (typeof identity === 'string') { try { identity = JSON.parse(identity); } catch { continue; } }
        if (externalCampaignIdentityKey(identity) === campaignId) lead.group_web_campaign_id = campaignId;
      }
    }
  }
}

module.exports = { groupWebsiteRoutes, groupWebsiteParts, confirmsGroupWebsiteClinic, attachGroupWebsiteLeadRoutes };
