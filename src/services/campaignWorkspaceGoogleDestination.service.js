'use strict';

const crypto = require('node:crypto');
const { settingScope } = require('./campaignWorkspaceSettings.service');
const { receptionAccount, receivingClinic } = require('./googleLeadReception.service');
const { googleAdsSearchRows } = require('../lib/googleAdsSearchRows');
const { googleUrlExpansionOptedOut } = require('../lib/googleAdsCampaignMeasurementDiagnosis');
const { ensureGoogleConnectionAccessToken, GOOGLE_ADS_SCOPE } = require('./googleAdsScopedRuntime.service');
const { assertGoogleAdsGrantTransport } = require('./googleAdsGrantTransport.service');
const destinationContract = require('../../services/integrations-broker/src/google-campaign-destinations-contract');

const SOURCE = 'workspace_google_ads';
const TTL_MS = 86400000;
const CACHE_KEY = 'workspace_google';
const CHECK_LEASE_MS = 120000;
const MAX_PARALLEL_DESTINATION_READS = 3;
const SITELINK_CHANNELS = new Set(['SEARCH', 'PERFORMANCE_MAX', 'VIDEO', 'DEMAND_GEN']);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value || null)).digest('hex');
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const queryOptions = transaction => ({ raw: true, transaction, ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) });
const serviceErrors = new Set(['broker_cohort_disabled', 'broker_configuration_invalid', 'operation_denied']);
const accessErrors = new Set(['broker_binding_invalid', 'asset_revoked', 'credential_revoked', 'connection_blocked', 'provider_unauthorized',
  'scope_denied', 'workspace_google_permissions_required', 'google_connection_missing', 'google_oauth_legacy_closed']);
const transientErrors = new Map([
  ['broker_timeout', 'workspace_google_check_timeout'],
  ['provider_timeout', 'workspace_google_check_timeout'],
  ['workspace_google_check_timeout', 'workspace_google_check_timeout'],
  ['broker_unavailable', 'workspace_google_unavailable'],
]);
const retryableDestinationErrors = new Set(['workspace_google_rate_limited', 'workspace_google_check_failed', ...transientErrors.values()]);
const checkErrors = new Set(['workspace_google_permissions_required', 'workspace_google_service_pending',
  ...retryableDestinationErrors]);
const contentionErrors = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

function googleDestinationCheck(detection, now = new Date()) {
  const status = ['checking', 'failed'].includes(detection?.status) ? detection.status : null;
  if (status === 'checking' && !(Date.parse(detection.started_at) > +now - CHECK_LEASE_MS)) {
    return { status: 'failed', error: 'workspace_google_check_failed' };
  }
  return { status, error: status === 'failed'
    ? checkErrors.has(detection.error) ? detection.error : 'workspace_google_check_failed' : null };
}

async function checkTransaction(sequelize, phase, run) {
  for (let attempt = 1; ; attempt++) {
    try { return await sequelize.transaction(run); }
    catch (error) {
      const original = error.original || error.parent || error;
      if (contentionErrors.has(original.code) && attempt < 3) {
        // The transaction has rolled back. Retry the local phase without replaying the Google read.
        await new Promise(resolve => setTimeout(resolve, 25 * attempt));
        continue;
      }
      if (error.name === 'SequelizeDatabaseError') {
        console.warn('Google campaign check DB error', { phase, errno: Number(original.errno) || null });
      }
      if (contentionErrors.has(original.code)) fail('workspace_google_check_busy');
      throw error;
    }
  }
}

function googleDestinationAccessError(error) {
  if (serviceErrors.has(error?.code)) return 'workspace_google_service_pending';
  if (accessErrors.has(error?.code) || /^google_lead_/.test(error?.code || '')) return 'workspace_google_permissions_required';
  return null;
}

function googleCampaignReference(input, write = false) {
  const keys = ['account_id', 'campaign_id', ...(write ? ['revision'] : [])];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))
    || !id(input.account_id) || !id(input.campaign_id) || write && !/^[a-f0-9]{64}$/.test(input.revision || '')) fail('invalid_google_destination', 400);
  return { provider: 'google_ads', account_id: input.account_id, campaign_id: input.campaign_id };
}

function googleDestinationDetection(raw) {
  const value = raw?.[CACHE_KEY];
  return value?.source === SOURCE && value.version === 1 ? value : null;
}

function googleGroupReportingSnapshot(raw) {
  const detection = googleDestinationDetection(raw);
  const snapshot = detection?.status === 'checked' && detection.complete === true ? detection : detection?.last_complete_web;
  if (snapshot?.kind !== 'web' || !Array.isArray(snapshot.urls) || !snapshot.urls.length || !Number.isFinite(Date.parse(snapshot.checked_at))) return null;
  return { kind: 'web', urls: snapshot.urls, checked_at: snapshot.checked_at };
}

function canInspectUnassignedGoogleCampaign({ scope, campaign, inventory }) {
  if (campaign.provider !== 'google_ads' || campaign.assigned || !scope.groupId || scope.isAll) return false;
  const account = inventory.accounts?.find(row => row.provider === 'google_ads' && row.id === campaign.account_id);
  const mappings = inventory.google?.filter(row => String(row.customerId).replace(/-/g, '') === campaign.account_id) || [];
  const isGroupOwner = row => row.assignmentScope === 'group' && Number(row.grupoClinicaId) === scope.groupId;
  return account?.shared === true && account.sharedOutsideScope === false && mappings.filter(isGroupOwner).length === 1
    && mappings.every(row => isGroupOwner(row) || row.assignmentScope === 'clinic'
      && inventory.selectedClinics?.some(clinic => Number(clinic.id_clinica) === Number(row.clinicaId)
        && Number(clinic.grupoClinicaId) === scope.groupId));
}

function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function trackingCoverage({ customer, campaign, groups, ads, assetGroups, sitelinks, accountId, campaignId, projected }) {
  const suffix = resource => projected ? resource?.attributionSuffix
    : destinationContract.attributionSuffix(resource?.finalUrlSuffix, accountId, campaignId);
  const groupSuffixes = new Map(groups.map(row => [String(row.adGroup.id), suffix(row.adGroup)]));
  const accountLevels = [suffix(campaign), suffix(customer)];
  const read = (resource, levels) => {
    const urls = [...(resource.finalUrls || []), ...(resource.finalMobileUrls || [])];
    if (!urls.length) return [];
    const selected = levels.findIndex(state => state !== 'inherited');
    const state = selected < 0 ? 'inherited' : levels[selected];
    if (state === undefined) return ['unknown'];
    const direct = urls.map(value => destinationContract.attributionSuffix(new URL(value).search, accountId, campaignId));
    // A final URL and its suffix can both supply the same parameter. Treat duplicated or conflicting values as pending.
    if (state === 'conflicting' || direct.includes('conflicting') || state === 'clinicaclick' && direct.includes('clinicaclick')) return ['conflicting'];
    if (state === 'clinicaclick' || direct.every(value => value === 'clinicaclick')) return ['configured'];
    if (direct.includes('clinicaclick')) return ['conflicting'];
    if (selected === levels.length - 1) return ['inherited'];
    return [selected >= 0 && selected < levels.length - accountLevels.length ? 'specific' : 'campaign'];
  };
  const groupLevels = groups.length ? [...new Set(groupSuffixes.values())] : ['inherited'];
  const sitelinkTracking = sitelinks.flatMap(row => {
    const applicableGroups = row.adGroup ? [groupSuffixes.get(String(row.adGroup.id))]
      : row.assetGroup ? ['inherited'] : groupLevels;
    return applicableGroups.flatMap(groupLevel => read(row.asset, [row.asset.attributionSuffix, groupLevel, ...accountLevels]));
  });
  const results = [...ads.flatMap(row => read(row.adGroupAd.ad,
    [suffix(row.adGroupAd.ad), groupSuffixes.get(String(row.adGroup.id)), ...accountLevels])),
  ...assetGroups.flatMap(row => read(row.assetGroup, accountLevels)), ...sitelinkTracking];
  if (!results.length || results.includes('unknown')) return null;
  const counts = { configured: 0, campaign: 0, specific: 0, inherited: 0, conflicting: 0 };
  for (const result of results) counts[result]++;
  return counts;
}

async function saveObservedGoogleDestination({ models, reference, detection, beforeWrite }) {
  const { account_id: customerId, campaign_id: campaignId } = googleCampaignReference(reference);
  // Both the nightly writer and the interactive check lock the current row before merging JSON.
  return models.sequelize.transaction(async transaction => {
    if (beforeWrite) await beforeWrite({ transaction });
    const inventory = await models.ExternalCampaignInventory.findOne({ where: { provider: 'google_ads',
      customer_id: customerId, campaign_id: campaignId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!inventory) return 0;
    const current = inventory.destination_detection && typeof inventory.destination_detection === 'object' ? inventory.destination_detection : {};
    const freshUrls = Array.isArray(detection.urls) && detection.urls.length > 0;
    await inventory.update({ destination_detection: { ...current, ...detection, [CACHE_KEY]: current[CACHE_KEY],
      ...(!freshUrls && Array.isArray(current.urls) && current.urls.length ? {
        status: 'observed_stale', urls: current.urls, domains: current.domains || [], primary_url: current.primary_url || current.urls[0],
        observed_destination_count: current.observed_destination_count || current.urls.length,
        expanded_beyond_primary: detection.url_expansion_enabled === true && current.urls.length > 1,
      } : {}),
    } }, { transaction });
    return 1;
  });
}

async function googleDestinationContext({ models, scope, reference, loadInventory, transaction = null, now = new Date(), expectedBrokerGrant = null }) {
  const owner = settingScope(scope); const options = queryOptions(transaction);
  const ownerRow = await (scope.groupId ? models.GrupoClinica : models.Clinica).findByPk(owner.scope_id, options);
  if (!ownerRow) fail('scope_not_found', 404);
  const inventory = await loadInventory({ models, scope, transaction, accountReference: reference });
  const campaign = inventory.campaigns.find(row => row.provider === 'google_ads'
    && row.account_id === reference.account_id && row.campaign_id === reference.campaign_id);
  if (!campaign) fail('workspace_campaign_not_in_scope', 403);
  // The group can inspect ad destinations before routing the campaign. The
  // account and all of its owners must be inside the current group workspace.
  const groupAccount = canInspectUnassignedGoogleCampaign({ scope, campaign, inventory });
  if (!campaign.assigned && !groupAccount) fail('workspace_clinic_assignment_required');
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: owner, ...options });
  if (!setting) fail('workspace_account_not_selected', 403);
  let account;
  try { account = await receptionAccount({ models, settingId: setting.id, accountId: reference.account_id, now, transaction, expectedBrokerGrant }); }
  catch (error) {
    const code = googleDestinationAccessError(error);
    if (code) fail(code);
    throw error;
  }
  if (JSON.stringify(account.members.map(row => Number(row.id_clinica)).sort((a, b) => a - b))
    !== JSON.stringify([...scope.clinicIds].sort((a, b) => a - b))) fail('workspace_scope_changed');
  if (groupAccount) {
    // A group-owned account can use its own grant. A clinic-owned account
    // still requires a receiving clinic, even inside a group workspace.
    const [mapping] = account.eligible;
    if (account.eligible.length !== 1 || mapping.assignmentScope !== 'group'
      || Number(mapping.grupoClinicaId) !== scope.groupId) fail('workspace_clinic_assignment_required');
  } else {
    let clinic;
    try { clinic = await receivingClinic({ models, context: account, identity: reference, transaction }); }
    catch (error) {
      if (!/^google_lead_/.test(error.code || '')) throw error;
      fail(error.code === 'google_lead_campaign_not_selected' ? 'workspace_account_not_selected' : 'workspace_clinic_assignment_required');
    }
    if (Number(clinic.id_clinica) !== campaign.clinicId) fail('workspace_scope_changed');
  }
  const rows = await models.ExternalCampaignInventory.findAll({ where: { provider: 'google_ads',
    customer_id: reference.account_id, campaign_id: reference.campaign_id }, ...options });
  if (rows.length !== 1) fail('workspace_google_inventory_ambiguous');
  const cached = rows[0]; const detection = googleDestinationDetection(cached.destination_detection);
  return { campaign, account, cached, detection, revision: hash(detection) };
}

// Inspect only configuration metadata. No submissions, form answers or webhook credentials are requested.
async function inspectGoogleDestinations({ reference, accessToken, loginCustomerId, read = googleAdsSearchRows, readSection, now = new Date() }) {
  const { account_id: accountId, campaign_id: campaignId } = reference;
  const deadline = Date.now() + 50000;
  const search = async section => {
    const remaining = deadline - Date.now();
    if (remaining < 1000) fail('workspace_google_check_timeout');
    const rows = readSection ? await readSection(section, remaining)
      : await read({ customerId: accountId, accessToken, loginCustomerId,
        query: destinationContract.query({ section, campaignId }, { customerId: accountId }), maxPages: 5, timeoutMs: remaining });
    if (Date.now() >= deadline) fail('workspace_google_check_timeout');
    if (!Array.isArray(rows) || rows.length > 2000 || rows.some(row => String(row.customer?.id) !== accountId)) fail('workspace_google_destination_incomplete');
    return rows;
  };
  const campaignRows = await search('campaign');
  if (campaignRows.length !== 1 || String(campaignRows[0].campaign?.id) !== campaignId) fail('workspace_google_campaign_unavailable');
  const campaign = campaignRows[0].campaign;
  const performanceMax = campaign.advertisingChannelType === 'PERFORMANCE_MAX';
  const sections = ['ad_groups', 'campaign_forms', 'account_forms', 'ad_group_forms', 'ads'];
  if (performanceMax) sections.push('asset_groups', 'asset_group_forms');
  const sitelinkSections = SITELINK_CHANNELS.has(campaign.advertisingChannelType)
    ? ['campaign_sitelinks', 'account_sitelinks', 'ad_group_sitelinks'] : [];
  if (performanceMax) sitelinkSections.push('asset_group_sitelinks');
  sections.push(...sitelinkSections);
  const results = new Map();
  // Wait for each batch to settle before persisting a proof or releasing the check lease.
  for (let offset = 0; offset < sections.length; offset += MAX_PARALLEL_DESTINATION_READS) {
    const batch = sections.slice(offset, offset + MAX_PARALLEL_DESTINATION_READS);
    const responses = await Promise.allSettled(batch.map(search));
    const failed = responses.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    batch.forEach((section, index) => results.set(section, responses[index].value));
  }
  const groups = results.get('ad_groups');
  const groupIds = new Set(groups.map(row => String(row.adGroup?.id)));
  const campaignForms = results.get('campaign_forms');
  const accountForms = results.get('account_forms');
  const groupForms = results.get('ad_group_forms');
  const assetGroups = results.get('asset_groups') || [];
  const assetForms = results.get('asset_group_forms') || [];
  const ads = results.get('ads');
  const sitelinks = sitelinkSections.flatMap(section => results.get(section).map(row =>
    destinationContract.project(row, { section, campaignId }, { customerId: accountId }, { projected: !!readSection })));
  for (const row of [...groups, ...campaignForms, ...groupForms, ...ads]) if (String(row.campaign?.id) !== campaignId) fail('workspace_google_destination_identity_mismatch');
  for (const row of [...assetGroups, ...assetForms]) if (row.assetGroup?.campaign !== `customers/${accountId}/campaigns/${campaignId}`) fail('workspace_google_destination_identity_mismatch');
  if (groups.some(row => !id(String(row.adGroup?.id)))) fail('workspace_google_destination_identity_mismatch');
  const forms = new Map(); const reasons = new Set(); const urls = new Set();
  const addForms = (rows, level) => rows.forEach(row => {
    const formId = String(row.asset?.id || '');
    if (!id(formId) || !row.asset?.leadFormAsset?.headline) fail('workspace_google_destination_incomplete');
    const form = { form_id: formId, name: String(row.asset.name || row.asset.leadFormAsset.headline).slice(0, 255), metadata_accessible: true };
    const previous = forms.get(formId);
    if (previous && previous.name !== form.name) fail('workspace_google_destination_identity_mismatch');
    forms.set(formId, { ...form, levels: [...new Set([...(previous?.levels || []), level])] });
  });
  // Specific links override inherited ones. Keep all remaining applicable groups in the coverage check.
  const baseForms = campaignForms.length ? campaignForms : accountForms;
  const overriddenGroups = new Set(groupForms.filter(row => groupIds.has(String(row.adGroup?.id))).map(row => String(row.adGroup.id)));
  const assetGroupIds = new Set(assetGroups.map(row => String(row.assetGroup?.id)));
  if (sitelinks.some(row => row.adGroup && !groupIds.has(String(row.adGroup.id))
    || row.assetGroup && !assetGroupIds.has(String(row.assetGroup.id)))) fail('workspace_google_destination_identity_mismatch');
  if (groupForms.some(row => !groupIds.has(String(row.adGroup?.id)))
    || assetForms.some(row => !assetGroupIds.has(String(row.assetGroup?.id)))) fail('workspace_google_destination_identity_mismatch');
  const overriddenAssetGroups = new Set(assetForms.filter(row => assetGroupIds.has(String(row.assetGroup?.id))).map(row => String(row.assetGroup.id)));
  if ((!groupIds.size && !assetGroupIds.size) || [...groupIds].some(group => !overriddenGroups.has(group))
    || [...assetGroupIds].some(group => !overriddenAssetGroups.has(group))) addForms(baseForms, campaignForms.length ? 'campaign' : 'account');
  addForms(groupForms.filter(row => groupIds.has(String(row.adGroup?.id))), 'ad_group');
  addForms(assetForms.filter(row => assetGroupIds.has(String(row.assetGroup?.id))), 'asset_group');
  const readUrls = (values, fallback = []) => {
    if (values != null && !Array.isArray(values)) fail('workspace_google_destination_incomplete');
    const list = values || fallback;
    for (const value of list) { const url = safeUrl(value); if (url) urls.add(url); else reasons.add('unsupported_url'); }
    return list.length;
  };
  for (const row of ads) {
    const ad = row.adGroupAd?.ad;
    if (!id(String(ad?.id)) || !groupIds.has(String(row.adGroup?.id))) fail('workspace_google_destination_identity_mismatch');
    const count = readUrls(ad.finalUrls) + readUrls(ad.finalMobileUrls);
    const applicableForms = overriddenGroups.has(String(row.adGroup.id)) ? groupForms.filter(form => form.adGroup.id === row.adGroup.id) : baseForms;
    if (!ad.type || /CALL|APP|TRAVEL|SHOPPING|HOTEL/.test(ad.type) || !count && !applicableForms.length) reasons.add('unsupported_ad_destination');
    if (/DYNAMIC_SEARCH/.test(ad.type || '')) reasons.add('dynamic_web_destinations');
  }
  for (const row of assetGroups) {
    if (!id(String(row.assetGroup.id))) fail('workspace_google_destination_identity_mismatch');
    readUrls(row.assetGroup.finalUrls); readUrls(row.assetGroup.finalMobileUrls);
  }
  for (const { asset } of sitelinks) {
    if (readUrls(asset.finalUrls) + readUrls(asset.finalMobileUrls) === 0) reasons.add('unsupported_sitelink_destination');
  }
  if (campaign.advertisingChannelType === 'PERFORMANCE_MAX' && !googleUrlExpansionOptedOut(campaign)) reasons.add('dynamic_web_destinations');
  let observedPages;
  if (reasons.has('dynamic_web_destinations')) {
    try {
      const section = destinationContract.EXPANDED_PAGES;
      const rows = await search(section);
      if (rows.length > destinationContract.MAX_EXPANDED_PAGES) fail('workspace_google_destination_incomplete');
      const pages = rows.map(row => destinationContract.project(row, { section, campaignId }, { customerId: accountId },
        { projected: !!readSection }).expandedLandingPageView.expandedFinalUrl);
      const urls = [...new Set(pages.filter(Boolean))];
      observedPages = { status: urls.length ? 'observed' : pages.length ? 'unresolved' : 'no_clicks', urls,
        unresolved: pages.includes(null) };
    } catch (error) {
      if (/^(workspace_google_check_conflict|workspace_scope_changed|marketing_scope_forbidden|asset_revoked|scope_denied)$/.test(error?.code || '')) throw error;
      observedPages = { status: 'unavailable', urls: [] };
    }
  }
  if (!ads.length && !assetGroups.length) reasons.add('no_ads');
  if (!forms.size && !urls.size) reasons.add('no_destinations');
  const tracking = !reasons.size && urls.size ? trackingCoverage({ customer: campaignRows[0].customer, campaign,
    groups, ads, assetGroups, sitelinks, accountId, campaignId, projected: !!readSection }) : null;
  const strategy = destinationContract.biddingStrategyType(campaign.biddingStrategyType);
  return { version: 1, source: SOURCE, status: 'checked', checked_at: now.toISOString(), account_id: accountId,
    campaign_id: campaignId, kind: forms.size && urls.size ? 'mixed' : forms.size ? 'lead_form' : urls.size ? 'web' : 'unknown',
    complete: reasons.size === 0, unknown_reasons: [...reasons], forms: [...forms.values()], urls: [...urls], ad_count: ads.length,
    ...(observedPages ? { expanded_landing_pages: observedPages } : {}),
    ...(strategy ? { bidding_strategy_type: strategy } : {}),
    ...(tracking ? { tracking_suffix: tracking } : {}) };
}

async function refreshGoogleDestinations({ models, scope, actorId, input, hasAccess, loadInventory,
  now = () => new Date(), read, ensureToken = ensureGoogleConnectionAccessToken }) {
  const reference = googleCampaignReference(input, true);
  const permitted = async () => {
    if (!Number.isSafeInteger(actorId) || actorId < 1 || !hasAccess || !await hasAccess({ userId: actorId, clinicIds: scope.clinicIds, access: 'write' })) fail('marketing_scope_forbidden', 403);
  };
  const store = async (context, value, transaction) => models.ExternalCampaignInventory.update({ destination_detection: {
    ...context.cached.destination_detection, [CACHE_KEY]: value,
  } }, { where: { id: context.cached.id }, transaction });
  const runId = crypto.randomUUID();
  const started = await checkTransaction(models.sequelize, 'claim', async transaction => {
    await permitted(); const context = await googleDestinationContext({ models, scope, reference, loadInventory, now: now(), transaction });
    if (context.revision !== input.revision) fail('workspace_google_check_conflict');
    if (googleDestinationCheck(context.detection, now()).status === 'checking') fail('workspace_google_check_busy');
    const reportSnapshot = !context.campaign.assigned && googleGroupReportingSnapshot(context.cached.destination_detection);
    await store(context, { ...context.detection, ...(reportSnapshot ? { last_complete_web: reportSnapshot } : {}),
      version: 1, source: SOURCE, status: 'checking', complete: false,
      started_at: now().toISOString(), run_id: runId }, transaction);
    return context;
  });
  const currentContext = async transaction => {
    await permitted();
    const context = await googleDestinationContext({ models, scope, reference, loadInventory, transaction, now: now(),
      expectedBrokerGrant: started.account.brokerGrant });
    if (context.detection?.run_id !== runId || context.detection.status !== 'checking'
      || context.account.fingerprint !== started.account.fingerprint || context.campaign.clinicId !== started.campaign.clinicId) fail('workspace_google_check_conflict');
    if (started.account.brokerGrant) await assertGoogleAdsGrantTransport(started.account.brokerGrant, { clinicId: context.campaign.clinicId, transaction });
    return context;
  };
  let detection;
  try {
    if (started.account.brokerGrant) {
      detection = await inspectGoogleDestinations({ reference, now: now(), readSection: async (section, timeoutMs) => {
        const deadline = Date.now() + timeoutMs;
        await currentContext();
        const runtime = await assertGoogleAdsGrantTransport(started.account.brokerGrant, { clinicId: started.campaign.clinicId });
        const remaining = deadline - Date.now();
        if (remaining < 1000) fail('workspace_google_check_timeout');
        return runtime.broker.read(runtime.account, runtime.brokerContext, 'campaign_destinations',
          { campaignId: reference.campaign_id, section }, { timeoutMs: remaining, beforeExecute: () => currentContext() });
      } });
    } else {
      const { accessToken } = await ensureToken(started.account.connection, { requiredScopes: [GOOGLE_ADS_SCOPE] });
      detection = await inspectGoogleDestinations({ reference, accessToken, loginCustomerId: started.account.loginCustomerId, read, now: now() });
    }
  } catch (error) {
    const { checkError } = require('./campaignWorkspaceGooglePreparation.service');
    detection = { version: 1, source: SOURCE, status: 'failed', complete: false, kind: 'unknown',
      forms: [], urls: [], checked_at: now().toISOString(),
      error: googleDestinationAccessError(error) || transientErrors.get(error?.code) || checkError(error) };
  }
  await checkTransaction(models.sequelize, 'finalize', async transaction => {
    const context = await currentContext(transaction);
    const lastComplete = !context.campaign.assigned && !detection.complete && context.detection.last_complete_web;
    await store(context, { ...detection, ...(lastComplete ? { last_complete_web: lastComplete } : {}),
      access_fingerprint: context.account.fingerprint }, transaction);
  });
  return { success: true };
}

module.exports = { SOURCE, TTL_MS, CACHE_KEY, googleCampaignReference, googleDestinationDetection, googleDestinationCheck, googleDestinationAccessError,
  googleGroupReportingSnapshot, canInspectUnassignedGoogleCampaign, googleDestinationContext, inspectGoogleDestinations, refreshGoogleDestinations,
  saveObservedGoogleDestination, retryableDestinationErrors };
