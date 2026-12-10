'use strict';

const { Op } = require('sequelize');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { assessConsentMeasurementReadiness, resolveWebMeasurementMarketingState } = require('./campaignMeasurementReadiness.service');
const { canonicalizeIntakeDomain } = require('../lib/intake-verification-attestation');
const { normalizeMetaAdsConfig } = require('./effectiveMarketingAssets.service');
const { graphId, revision } = require('./campaignWorkspaceMetaDestination.service');
const { canonicalExternalCampaignIdentity, externalCampaignIdentityKey } = require('./externalCampaignAssignmentTargets.service');

const DAY_MS = 86400000;

function withMetaDatasetChoices(targets, { setting, accountId, grantFingerprint }) {
  const choices = setting.signal_preparation?.meta_capi_choices?.[accountId];
  if (!grantFingerprint || choices?.grant_fingerprint !== grantFingerprint) return targets;
  return targets.map(target => {
    const datasetId = choices.clinics?.[target.clinicId];
    return !target.blockedReason && !target.datasetId && graphId(datasetId)
      ? { ...target, datasetId, selectedDataset: true } : target;
  });
}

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

function selectConfiguredDestinations({ inventory, records, accountId, connectionId, setting, now,
  includeSources = false, includeLabels = false, allowNative = false, allowAutomatic = false,
  assess = assessConsentMeasurementReadiness }) {
  const selected = selectedActiveCampaigns(inventory, accountId, setting);
  const partial = allowAutomatic && allowNative;
  const campaigns = selected.filter(row => row.assigned && ['web', 'mixed', 'native'].includes(row.destination));
  if (!partial && selected.length !== campaigns.length) return [];
  const web = campaigns.filter(row => row.destination === 'web' || row.destination === 'mixed');
  const webClinics = new Set(web.map(row => row.clinicId));
  const nativeClinics = new Set(campaigns.filter(row => ['native', 'mixed'].includes(row.destination)).map(row => row.clinicId));
  const selectedClinics = new Set(allowNative ? [...webClinics, ...nativeClinics] : webClinics);
  const byClinic = new Map();
  for (const clinicId of selectedClinics) {
    const clinic = inventory.selectedClinics.find(row => Number(row.id_clinica) === clinicId);
    if (!clinic || ![true, 1, '1'].includes(clinic.estado_clinica)) return [];
    const groupId = Number(clinic.grupoClinicaId) || null;
    const clinicRecord = records.find(row => row.assignment_scope === 'clinic' && Number(row.clinic_id) === clinicId);
    const groupRecord = groupId ? records.find(row => row.assignment_scope === 'group' && Number(row.group_id) === groupId) : null;
    const hasWeb = webClinics.has(clinicId);
    const hasNative = nativeClinics.has(clinicId);
    const state = hasWeb ? resolveWebMeasurementMarketingState({ assignment_scope: 'clinic', clinic_id: clinicId, group_id: groupId },
      { records: { clinicRecord, groupRecord } }) : null;
    const webRecord = hasWeb && state.source !== 'group_fallback' ? state.record : null;
    const record = hasWeb ? webRecord || (partial && hasNative ? clinicRecord : null) : clinicRecord;
    const meta = normalizeMetaAdsConfig(record?.config?.meta_ads);
    const configuredAccount = String(meta.ad_account_id || '').replace(/^act_/, '');
    const explicitMatches = meta.connection_id === connectionId && configuredAccount === accountId;
    const compatible = (!meta.connection_id || meta.connection_id === connectionId)
      && (!configuredAccount || configuredAccount === accountId);
    const target = { clinicId, datasetId: meta.pixel_id, clinicName: clinic.nombre_clinica,
      webCampaigns: [], hasVerifiedWeb: false, hasNative };
    if (!meta.enabled || (hasWeb && !webRecord && !partial)
      || (allowAutomatic ? !compatible || (meta.pixel_id !== null && !graphId(meta.pixel_id))
        : !explicitMatches || !graphId(meta.pixel_id))) {
      if (partial) {
        byClinic.set(clinicId, { ...target, datasetId: null, blockedReason: !meta.enabled ? 'measurement_disabled' : 'different_destination' });
        continue;
      }
      if (hasWeb) return [];
      continue;
    }
    if (hasWeb) {
      const readiness = webRecord ? assess(state.marketingState) : null;
      if (!readiness?.ready) {
        if (!partial) return [];
        target.webPending = true;
      } else target.domains = new Set(readiness.domains);
    }
    byClinic.set(clinicId, target);
  }
  for (const campaign of web) {
    const domains = verifiedCampaignDomains(campaign, now);
    const target = byClinic.get(campaign.clinicId);
    if (target.blockedReason || !target.domains) continue;
    if (!graphId(campaign.campaign_id) || !domains.length || domains.some(domain => !target.domains.has(domain))) {
      if (!partial) return [];
      target.webPending = true;
      continue;
    }
    target.hasVerifiedWeb = true;
    if (includeSources) {
      const origins = [...new Set(campaign.urls.map(url => new URL(url).origin))].sort();
      target.webCampaigns.push({ id: campaign.campaign_id, origins });
    }
  }
  return [...byClinic.values()].map(({ clinicId, datasetId, webCampaigns, clinicName, hasVerifiedWeb, hasNative, webPending, blockedReason }) => {
    const reason = blockedReason || (webPending && !hasNative && !hasVerifiedWeb ? 'website_required' : null);
    return { clinicId, datasetId: reason ? null : datasetId,
      ...(includeSources ? { webCampaigns: webCampaigns.sort((a, b) => a.id.localeCompare(b.id)), hasNative } : {}),
      ...(includeLabels && typeof clinicName === 'string' && clinicName.trim() ? { clinicName: clinicName.trim().slice(0, 255) } : {}),
      ...(reason ? { blockedReason: reason } : webPending ? { webPending: true } : {}),
    };
  }).sort((a, b) => a.clinicId - b.clinicId);
}

function selectConfiguredDataset(input) {
  const { setting, accountId } = input;
  const destinations = new Set(selectConfiguredDestinations(input).map(row => row.datasetId));
  if (destinations.size !== 1) return null;
  const [dataset] = destinations;
  const previous = setting.signal_preparation?.meta_ads?.[accountId]?.dataset_id;
  // Keep the user's existing selection when the installation points elsewhere.
  return graphId(previous) && previous !== dataset ? null : dataset;
}

async function loadMetaDatasetInputs({ models, scope, accountId, connectionId, setting, now, transaction = null, allowNative = false }) {
  const inventory = await require('./campaignWorkspace.service').loadWorkspaceInventory({ models, scope, transaction,
    accountReference: { provider: 'meta_ads', account_id: accountId } });
  const needsConfig = selectedActiveCampaigns(inventory, accountId, setting).some(row => row.assigned
    && (allowNative || ['web', 'mixed'].includes(row.destination)));
  const records = needsConfig ? await models.IntakeConfig.findAll({ where: { [Op.or]: [
    { assignment_scope: 'clinic', clinic_id: { [Op.in]: scope.clinicIds } },
    ...(inventory.groups.length ? [{ assignment_scope: 'group', group_id: { [Op.in]: inventory.groups } }] : []),
  ] }, raw: true, transaction }) : [];
  return { inventory, records, accountId, connectionId, setting, now };
}

async function loadRecommendedMetaDataset(input) {
  return selectConfiguredDataset(await loadMetaDatasetInputs(input));
}

async function loadRecommendedMetaDestinations(input) {
  return selectConfiguredDestinations({ ...await loadMetaDatasetInputs({ ...input, allowNative: true }), allowNative: true,
    allowAutomatic: true, includeSources: true, includeLabels: input.includeLabels }).map(target => ({ ...target,
    sourceKey: revision([target.webCampaigns, target.hasNative, target.webPending || false, target.blockedReason || null]),
  }));
}

module.exports = { loadRecommendedMetaDataset, selectConfiguredDataset, loadRecommendedMetaDestinations, selectConfiguredDestinations, withMetaDatasetChoices };
