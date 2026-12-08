'use strict';

const { selectedGoogleCampaigns } = require('./googleAdsEffectiveGoals.service');
const { googlePreparationContext } = require('./campaignWorkspaceGooglePreparation.service');
const { checkedProof } = require('./campaignWorkspaceSignalAuthorization.service');
const { inspectCanonicalConversion, conversionFingerprint } = require('./googleAdsConversionPreparation.service');
const { readGoogleCampaignAttribution } = require('./googleAdsCampaignAttribution.service');
const { loadGoogleSignalEvidence } = require('./campaignWorkspaceGoogleSignalEvidence.service');

async function readGoogleFormMeasurement({ models, scope, runtime, listed, campaignId, now = new Date(),
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory,
  loadContext = googlePreparationContext, readAttribution = readGoogleCampaignAttribution, readDelivery = loadGoogleSignalEvidence }) {
  const unavailable = { status: 'unavailable' };
  if (runtime.deliveryMode !== 'broker') return unavailable;
  const customerId = runtime.customerId;
  const loadSelection = async () => {
    const selection = await selectedGoogleCampaigns({ models, scope, customerId, loadInventory });
    const campaign = selection.targets?.find(row => row.campaign_id === campaignId && ['web', 'mixed'].includes(row.destination));
    return { selection, campaign };
  };
  try {
    const { selection, campaign } = await loadSelection();
    if (!campaign) return unavailable;
    const clinicId = campaign.clinicId;
    const actionId = listed.clinicaclick_mapping?.lead;
    const action = inspectCanonicalConversion({ listed, customerId, conversionActionId: actionId, event: 'lead' })
      ? null : listed.actions.find(row => row.id === actionId);
    const result = { status: 'checked', campaign_id: campaignId, clinic_id: clinicId,
      google_test: action ? 'pending' : 'needs_setup', delivery: null, attribution: null };
    if (!action) return result;

    const contextInput = { models, scope, accountId: customerId };
    const context = await loadContext(contextInput).catch(() => null);
    const attributionInput = { models, scope, runtime, listed, now, loadInventory,
      webForm: { campaignId, clinicId } };
    const [deliveryRows, attributed] = await Promise.all([
      readDelivery({ models, campaigns: [campaign], selectedClinics: selection.selectedClinics, now,
        webLeadAction: action.resource_name }).catch(() => null),
      readAttribution(attributionInput).catch(() => null),
    ]);
    const delivery = deliveryRows?.get(campaign.id);
    if (delivery?.checked && (delivery.received > 0 || delivery.failed > 0)) {
      result.delivery = { processed: delivery.processed, received: delivery.received,
        ...(delivery.failed > 0 ? { failed: delivery.failed } : {}) };
    }
    if (attributed?.status === 'checked' && attributed.campaigns_checked === 1) {
      const hits = attributed.conversions;
      if (hits.length <= 1 && hits.every(row => row.event === 'lead' && row.action_id === actionId && row.campaign_id === campaignId
        && row.clinic_id === clinicId && Number.isFinite(row.count) && row.count > 0)) {
        result.attribution = { count: hits[0]?.count || 0, period: attributed.period };
      }
    }

    const current = await loadSelection();
    if (current.campaign?.clinicId !== clinicId || current.selection.settingId !== selection.settingId
      || current.selection.settingVersion !== selection.settingVersion) return unavailable;
    if (context?.brokerGrant && context.setting.id === selection.settingId && context.setting.version === selection.settingVersion) {
      const latest = await loadContext(contextInput).catch(() => null);
      if (!latest?.brokerGrant || latest.fingerprint !== context.fingerprint || latest.setting.id !== context.setting.id
        || latest.setting.version !== context.setting.version) return unavailable;
      const proof = latest.setting.signal_preparation?.google_ads?.[customerId];
      if (checkedProof(proof, latest, now) && latest.events.includes('lead') && proof.events?.some(row => row.event === 'lead' && row.action_id === actionId
        && row.action_fingerprint === conversionFingerprint(action) && row.state === 'verified' && row.error === null)) {
        result.google_test = 'verified';
      }
    }
    return result;
  } catch (_) {
    return unavailable;
  }
}

module.exports = { readGoogleFormMeasurement };
