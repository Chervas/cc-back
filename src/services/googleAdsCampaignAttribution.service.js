'use strict';

const { reportPeriod } = require('./campaignWorkspaceReport.service');
const { isValidTimeZone } = require('../lib/availability-calendar');
const { inspectCanonicalConversion, VALID_EVENTS } = require('./googleAdsConversionPreparation.service');
const { safe } = require('./googleAdsBrokerReader.service');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');

async function loadSharedCampaigns({ models, scope, inventory, now }) {
  const { groupWebsiteRoutes } = require('./campaignWorkspaceGroupWeb.service');
  const { loadLandingInstallations } = require('./campaignWorkspaceLandingChecks.service');
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: scope.groupId }, raw: true });
  if (!setting) return [];
  const selected = inventory.campaigns.filter(row => row.provider === 'google_ads' && !row.assigned && campaignIncluded(row, setting));
  if (!selected.length) return [];
  const installations = await loadLandingInstallations({ models, selectedClinics: inventory.selectedClinics, groups: inventory.groups });
  const routes = groupWebsiteRoutes({ scope, inventory, installations, settings: [setting], now });
  return selected.filter(row => routes.has(row.id));
}

async function readGoogleCampaignAttribution({ models, scope, runtime, listed, now = new Date(),
  loadInventory = require('./campaignWorkspace.service').loadWorkspaceInventory, loadShared = loadSharedCampaigns,
  webForm = null, withCoverage = false, includeShared = false }) {
  if (runtime.deliveryMode !== 'broker') return { status: 'unavailable' };
  const accountId = runtime.customerId;
  const actionEvents = new Map((webForm ? ['lead'] : VALID_EVENTS).flatMap(event => {
    const id = listed.clinicaclick_mapping?.[event];
    return inspectCanonicalConversion({ listed, customerId: accountId, conversionActionId: id, event }) ? [] : [[id, event]];
  }));
  if (!actionEvents.size) return { status: 'no_actions' };
  const clinicIds = new Set(scope.clinicIds);
  const campaignScope = async () => {
    const inventory = await loadInventory({ models, scope, accountReference: { provider: 'google_ads', account_id: accountId } });
    const assigned = inventory.campaigns.filter(row => row.provider === 'google_ads' && row.account_id === accountId
      && row.assigned && clinicIds.has(row.clinicId) && (!webForm || row.campaign_id === webForm.campaignId && row.clinicId === webForm.clinicId))
      .map(row => [row.campaign_id, row.clinicId]);
    const shared = scope.groupId && includeShared && !webForm
      ? await loadShared({ models, scope, inventory, now }) : [];
    const entries = [...assigned, ...shared.filter(row => row.provider === 'google_ads' && row.account_id === accountId && !row.assigned)
      .map(row => [row.campaign_id, null])];
    return new Map(entries.sort(([a], [b]) => a.localeCompare(b)));
  };
  const authorized = await campaignScope();
  if (!authorized.size) return { status: 'no_campaigns' };
  const campaignIds = [...authorized.keys()];
  const timeZone = runtime.account?.timeZone;
  const { start, end } = reportPeriod(30, now, isValidTimeZone(timeZone) ? timeZone : undefined);
  const deadline = Date.now() + 18000;
  const rows = [];
  const actionIds = [...actionEvents.keys()];
  try {
    for (let offset = 0; offset < campaignIds.length; offset += 200) {
      // The broker reads at most five actions at once, including on previous releases.
      for (let actionOffset = 0; actionOffset < actionIds.length; actionOffset += 5) {
        const remaining = deadline - Date.now();
        if (remaining < 1000) return { status: 'unavailable' };
        rows.push(...await runtime.broker.read(runtime.account, runtime.brokerContext, 'campaign_attribution', {
          campaignIds: campaignIds.slice(offset, offset + 200), actionIds: actionIds.slice(actionOffset, actionOffset + 5),
          startDate: start, endDate: end,
        }, { timeoutMs: remaining }));
      }
    }
  } catch (error) {
    return { status: 'unavailable', reason: safe(error) };
  }
  if (JSON.stringify([...authorized]) !== JSON.stringify([...(await campaignScope())])) return { status: 'unavailable' };
  const seen = new Set();
  const conversions = [];
  for (const row of rows) {
    const campaignId = row.campaign?.id;
    const actionId = row.segments?.conversionAction?.split('/').at(-1);
    const count = row.metrics?.allConversionsByConversionDate;
    const key = `${campaignId}:${actionId}`;
    if (row.customer?.id !== accountId || !authorized.has(campaignId) || !actionEvents.has(actionId)
      || row.segments?.conversionAction !== `customers/${accountId}/conversionActions/${actionId}`
      || seen.has(key) || !Number.isFinite(count) || webForm && count < 0) return { status: 'unavailable' };
    seen.add(key);
    const clinicId = authorized.get(campaignId);
    if (count > 0) conversions.push({ campaign_id: campaignId, ...(clinicId === null ? {} : { clinic_id: clinicId }),
      action_id: actionId, event: actionEvents.get(actionId), count });
  }
  return { status: 'checked', period: { start, end }, campaigns_checked: campaignIds.length, conversions,
    ...(withCoverage ? { coverage: { campaigns: new Map([...authorized].filter(([, clinicId]) => clinicId !== null)), actions: actionEvents } } : {}) };
}

module.exports = { readGoogleCampaignAttribution };
