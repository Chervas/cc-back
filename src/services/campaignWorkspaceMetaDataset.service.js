'use strict';

const { Op } = require('sequelize');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { assessConsentMeasurementReadiness, resolveWebMeasurementMarketingState } = require('./campaignMeasurementReadiness.service');
const { canonicalizeIntakeDomain } = require('../lib/intake-verification-attestation');
const { normalizeMetaAdsConfig } = require('./effectiveMarketingAssets.service');
const { graphId } = require('./campaignWorkspaceMetaDestination.service');
const { canonicalExternalCampaignIdentity, externalCampaignIdentityKey } = require('./externalCampaignAssignmentTargets.service');

const DAY_MS = 86400000;

function selectedActiveCampaigns(inventory, accountId, setting) {
  const account = inventory.accounts.find(row => row.provider === 'meta_ads' && row.id === accountId);
  if (!account || account.sharedOutsideScope !== false) return [];
  const campaigns = inventory.campaigns.filter(row => row.provider === 'meta_ads' && row.account_id === accountId
    && row.paused === false && campaignIncluded(row, setting));
  const visible = new Set(campaigns.map(externalCampaignIdentityKey));
  const missing = inventory.inventory.some(row => {
    const identity = canonicalExternalCampaignIdentity(row);
    return identity?.provider === 'meta_ads' && identity.account_id === accountId && campaignIncluded(identity, setting)
      && !/PAUSED|REMOVED|DELETED|ARCHIVED/i.test(row.status || '') && !visible.has(externalCampaignIdentityKey(identity));
  });
  return missing ? [] : campaigns;
}

function verifiedCampaignDomains(campaign, now) {
  const age = +now - +new Date(campaign.destinationCheckedAt);
  if (!campaign.destinationCheckedAt || campaign.destinationComplete !== true || campaign.destinationCheck?.status
    || !Number.isFinite(age) || age < 0 || age >= DAY_MS || !Array.isArray(campaign.urls) || !campaign.urls.length) return [];
  try {
    const hosts = campaign.urls.map(value => {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? canonicalizeIntakeDomain(url.hostname) : null;
    });
    return hosts.every(Boolean) ? hosts : [];
  } catch { return []; }
}

function selectConfiguredDataset({ inventory, records, accountId, connectionId, setting, now, assess = assessConsentMeasurementReadiness }) {
  const campaigns = selectedActiveCampaigns(inventory, accountId, setting);
  if (campaigns.some(row => !row.assigned || !['web', 'mixed', 'native'].includes(row.destination))) return null;
  const web = campaigns.filter(row => row.destination === 'web' || row.destination === 'mixed');
  if (!web.length) return null;

  const destinations = new Set();
  const byClinic = new Map();
  for (const campaign of web) {
    const domains = verifiedCampaignDomains(campaign, now);
    if (!domains.length) return null;
    const clinicId = campaign.clinicId;
    if (!byClinic.has(clinicId)) {
      const clinic = inventory.selectedClinics.find(row => Number(row.id_clinica) === clinicId);
      if (!clinic || ![true, 1, '1'].includes(clinic.estado_clinica)) return null;
      const groupId = Number(clinic.grupoClinicaId) || null;
      const clinicRecord = records.find(row => row.assignment_scope === 'clinic' && Number(row.clinic_id) === clinicId);
      const groupRecord = groupId ? records.find(row => row.assignment_scope === 'group' && Number(row.group_id) === groupId) : null;
      const state = resolveWebMeasurementMarketingState({ assignment_scope: 'clinic', clinic_id: clinicId, group_id: groupId },
        { records: { clinicRecord, groupRecord } });
      if (!state.record || state.source === 'group_fallback') return null;
      const meta = normalizeMetaAdsConfig(state.record.config?.meta_ads);
      if (!meta.enabled || meta.connection_id !== connectionId || String(meta.ad_account_id || '').replace(/^act_/, '') !== accountId
        || !graphId(meta.pixel_id)) return null;
      const readiness = assess(state.marketingState);
      if (!readiness.ready) return null;
      byClinic.set(clinicId, new Set(readiness.domains));
      destinations.add(meta.pixel_id);
      if (destinations.size > 1) return null;
    }
    if (domains.some(domain => !byClinic.get(clinicId).has(domain))) return null;
  }
  const [dataset] = destinations;
  const previous = setting.signal_preparation?.meta_ads?.[accountId]?.dataset_id;
  // Keep the user's existing selection when the installation points elsewhere.
  return graphId(previous) && previous !== dataset ? null : dataset;
}

async function loadRecommendedMetaDataset({ models, scope, accountId, connectionId, setting, now, transaction = null }) {
  const inventory = await require('./campaignWorkspace.service').loadWorkspaceInventory({ models, scope, transaction,
    accountReference: { provider: 'meta_ads', account_id: accountId } });
  if (!selectedActiveCampaigns(inventory, accountId, setting).some(row => row.assigned && ['web', 'mixed'].includes(row.destination))) return null;
  const records = await models.IntakeConfig.findAll({ where: { [Op.or]: [
    { assignment_scope: 'clinic', clinic_id: { [Op.in]: scope.clinicIds } },
    ...(inventory.groups.length ? [{ assignment_scope: 'group', group_id: { [Op.in]: inventory.groups } }] : []),
  ] }, raw: true, transaction });
  return selectConfiguredDataset({ inventory, records, accountId, connectionId, setting, now });
}

module.exports = { loadRecommendedMetaDataset, selectConfiguredDataset };
