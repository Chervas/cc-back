'use strict';

const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { Op } = require('sequelize');
const { campaignIncluded, settingScope } = require('./campaignWorkspaceSettings.service');
const { MAX_WAIT_MS } = require('../lib/metaLeadBrokerCooldown');
const { webUrl, inspectCreative, validateDestination } = require('../../services/integrations-broker/src/meta-marketing-ad-destinations');

const graphId = value => typeof value === 'string' && /^[0-9]{1,64}$/.test(value) ? value : null;
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const revision = value => crypto.createHash('sha256').update(JSON.stringify(value || null)).digest('hex');
const query = transaction => ({ raw: true, transaction, ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) });
const mappingScopeKey = row => row.assignmentScope === 'group' ? `group:${row.grupoClinicaId}` : `clinic:${row.clinicaId}`;
const CHECK_LEASE_MS = 120000;
const ADS_BUSY_DELAY_MS = 3000;
const CHECK_ERRORS = new Set(['workspace_meta_permissions_required', 'workspace_meta_rate_limited',
  'workspace_meta_unavailable', 'workspace_meta_check_timeout', 'workspace_meta_check_busy', 'workspace_meta_identity_mismatch']);
const retryDates = new WeakMap();
const deferredChecks = new Set(['workspace_meta_rate_limited', 'workspace_meta_check_busy']);
const destinationRetryAt = error => retryDates.get(error);
const brokerCooldown = error => require('./metaMarketingAdsReader.service').cooldownDelay(error)
  || require('./metaMarketingLeadReader.service').cooldownDelay(error);
const { scopedDestinationRefreshAllowed } = require('../lib/campaignWorkspaceRollout');
const adsDestinationReaderEnabled = (env = process.env, owner = null, accountId = null) => env.META_MARKETING_ADS_SYNC_ENABLED === 'true'
  && (env.CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED === 'true'
    || !!owner && scopedDestinationRefreshAllowed(owner, 'meta_ads', accountId, env));
const initialAdsDiscoveryEnabled = env => env.META_MARKETING_ADS_SYNC_ENABLED === 'true'
  && env.META_MARKETING_LEADGEN_ENABLED === 'true'
  && env.CAMPAIGN_WORKSPACE_META_ADS_DESTINATIONS_ENABLED !== 'false'
  && env.CAMPAIGN_WORKSPACE_META_DESTINATION_REFRESH_ENABLED !== 'false';

function destinationCheck(detection) {
  const status = ['checking', 'failed'].includes(detection?.check_status) ? detection.check_status : null;
  const error = status === 'failed'
    ? CHECK_ERRORS.has(detection.check_error) ? detection.check_error : 'workspace_meta_unavailable' : null;
  const wait = deferredChecks.has(error) && Date.parse(detection.check_retry_at) - Date.parse(detection.check_finished_at);
  const retryAt = wait > 0 && wait <= MAX_WAIT_MS ? detection.check_retry_at : null;
  return { status, error, ...(retryAt ? { retryAt } : {}) };
}

function campaignReference(input, refresh = false) {
  const keys = ['account_id', 'campaign_id', ...(refresh ? ['revision'] : [])];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))
    || !graphId(input.account_id) || !graphId(input.campaign_id)
    || refresh && (typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision))) fail('invalid_meta_preparation', 400);
  return { provider: 'meta_ads', account_id: input.account_id, campaign_id: input.campaign_id };
}

function creativeDestinations(ad) {
  const { page_id, form_ids, urls, known } = ad.destination ? validateDestination(ad.destination) : inspectCreative(ad.creative);
  return { forms: form_ids.map(formId => ({ form_id: formId, page_id, ad_ids: [ad.id] })), urls, known };
}

function detectDestinations(ads, complete, now = new Date()) {
  const forms = new Map(); const urls = new Set(); const unknown = new Set();
  for (const ad of ads) {
    const found = creativeDestinations(ad);
    if (!found.known) unknown.add(ad.id);
    found.urls.forEach(url => urls.add(url));
    for (const form of found.forms) {
      const old = forms.get(form.form_id);
      if (old && old.page_id && form.page_id && old.page_id !== form.page_id) { unknown.add(ad.id); continue; }
      forms.set(form.form_id, { ...form, page_id: form.page_id || old?.page_id || null,
        ad_ids: [...new Set([...(old?.ad_ids || []), ...form.ad_ids])] });
    }
  }
  const checked = complete && ads.length > 0 && unknown.size === 0;
  return { version: 1, source: 'workspace_meta_graph', kind: checked
    ? forms.size && urls.size ? 'mixed' : forms.size ? 'lead_form' : 'web' : 'unknown',
  complete: checked, checked_at: now.toISOString(), ad_count: ads.length, unknown_ad_count: unknown.size,
  ...(complete && unknown.size ? { unknown_ad_ids: [...unknown].filter(graphId).slice(0, 20) } : {}),
  forms: [...forms.values()], urls: [...urls] };
}

function providerError(error) {
  if (error.code?.startsWith('workspace_meta_')) return error;
  const code = Number(error.response?.data?.error?.code);
  return Object.assign(new Error('Meta check failed'), { status: 409,
    code: /^(META_RATE_LIMIT|rate_limited)/.test(error.code || '') || [4, 17, 613].includes(code) ? 'workspace_meta_rate_limited'
      : error.code === 'oauth_flow_busy' ? 'workspace_meta_check_busy'
      : ['provider_timeout', 'broker_timeout'].includes(error.code) ? 'workspace_meta_check_timeout'
      : ['scope_denied', 'asset_revoked', 'provider_unauthorized', 'credential_revoked', 'meta_ads_sync_disabled'].includes(error.code)
        || [10, 190, 200].includes(code) || [401, 403].includes(error.response?.status)
        ? 'workspace_meta_permissions_required' : 'workspace_meta_unavailable' });
}

async function graphList(path, fields, token, read, maxPages = 20) {
  const rows = []; const seen = new Set(); let after;
  for (let page = 0; page < maxPages; page++) {
    const response = await read(path, { accessToken: token, params: { fields, limit: 100, ...(after ? { after } : {}) },
      timeout: 15000, source: 'campaign_workspace', operation: 'meta_destination_check' });
    const data = response.data;
    if (!Array.isArray(data?.data) || data.error) fail('workspace_meta_unavailable');
    rows.push(...data.data);
    if (!data.paging?.next) return { rows, complete: true };
    // Never follow provider-supplied URLs with a credential. Keep the original endpoint and only use its cursor.
    after = data.paging?.cursors?.after;
    if (typeof after !== 'string' || !after || after.length > 4096 || seen.has(after)) return { rows, complete: false };
    seen.add(after);
  }
  return { rows, complete: false };
}

async function metaCampaignContext({ models, scope, reference, loadInventory, transaction = null, now = new Date(), reader }) {
  const owner = settingScope(scope);
  if (transaction) {
    const record = await (scope.groupId ? models.GrupoClinica : models.Clinica).findByPk(owner.scope_id, query(transaction));
    if (!record) fail('scope_not_found', 404);
    if (scope.groupId) {
      const members = await models.Clinica.findAll({ where: { grupoClinicaId: scope.groupId }, attributes: ['id_clinica'], ...query(transaction) });
      if (members.some(row => !scope.clinicIds.includes(Number(row.id_clinica)))) fail('workspace_scope_changed');
    }
  }
  const inventory = await loadInventory({ models, scope, transaction, accountReference: reference });
  const campaign = inventory.campaigns.find(row => row.provider === 'meta_ads'
    && row.account_id === reference.account_id && row.campaign_id === reference.campaign_id);
  const setting = await models.CampaignWorkspaceSetting.findOne({ where: owner, ...query(transaction) });
  if (!campaign || !campaignIncluded(campaign, setting)) fail('workspace_campaign_not_in_scope', 403);
  if (!campaign.assigned) fail('workspace_clinic_assignment_required');
  const clinic = inventory.selectedClinics.find(row => Number(row.id_clinica) === campaign.clinicId);
  if (!clinic || ![true, 1, '1'].includes(clinic.estado_clinica)) fail('workspace_clinic_inactive');
  const mappings = await models.ClinicMetaAsset.findAll({ where: { isActive: true, assetType: 'ad_account',
    metaAssetId: { [Op.in]: [reference.account_id, `act_${reference.account_id}`] }, [Op.or]: [
      { assignmentScope: 'clinic', clinicaId: campaign.clinicId },
      ...(clinic.grupoClinicaId ? [{ assignmentScope: 'group', grupoClinicaId: clinic.grupoClinicaId }] : []),
    ] }, attributes: ['id', 'metaConnectionId', 'metaAssetId', 'assignmentScope', 'clinicaId', 'grupoClinicaId'], ...query(transaction) });
  const authorized = mappings;
  const preferred = authorized.filter(row => row.assignmentScope === owner.scope_type
    && Number(owner.scope_type === 'group' ? row.grupoClinicaId : row.clinicaId) === owner.scope_id);
  const eligible = preferred.length ? preferred : authorized;
  if (!eligible.length) fail('workspace_meta_permissions_required');
  if (new Set(eligible.map(row => Number(row.metaConnectionId))).size !== 1) fail('workspace_meta_connection_ambiguous');
  const source = reader || require('./metaMarketingLeadReader.service').forModels(models);
  let accountContext, account;
  try {
    accountContext = await source.prepareAccount(Number(eligible[0].id), { transaction });
    account = await source.assertAccount(accountContext, { transaction });
  } catch { fail('workspace_meta_permissions_required'); }
  if (account.id !== reference.account_id || !account.clinicIds.includes(Number(campaign.clinicId))) fail('workspace_meta_permissions_required');
  const cached = await models.ExternalCampaignInventory.findAll({ where: { provider: 'meta_ads',
    customer_id: { [Op.in]: [reference.account_id, `act_${reference.account_id}`] }, campaign_id: reference.campaign_id }, ...query(transaction) });
  if (cached.length > 1) fail('workspace_meta_inventory_ambiguous');
  return { campaign, connection: { id: account.connectionId }, accountAssetId: Number(eligible[0].id), accountContext,
    reader: source, authorityFingerprint: revision(account), setting, cached: cached[0] || null, revision: revision(cached[0]?.destination_detection) };
}

async function campaignPagePairs({ models, context, transaction = null }) {
  const { Op } = require('sequelize');
  const account = await context.reader.assertAccount(context.accountContext, { transaction });
  const registry = context.setting?.preferences?.meta_lead_routes;
  const routes = require('./metaLeadRoutes.service').routes(registry);
  const owners = await models.MetaMarketingBrokerBinding.findAll({ where: { mapping_id: context.accountAssetId, state: 'active' },
    attributes: ['enrollment_id', 'scope_key', 'connection_ref'], ...query(transaction), limit: 2 });
  if (owners.length !== 1 || !owners[0].enrollment_id || owners[0].scope_key !== account.scopeKey
    || owners[0].connection_ref !== account.connectionRef) fail('workspace_meta_permissions_required');
  // A canonical identity can legitimately serve different reviewed cohorts.
  // Page discovery must retain the account's enrollment boundary.
  const bindings = await models.MetaMarketingBrokerBinding.findAll({ where: { meta_connection_id: context.connection.id,
    enrollment_id: owners[0].enrollment_id, scope_key: owners[0].scope_key, connection_ref: owners[0].connection_ref,
    state: 'active', asset_ref: { [Op.like]: 'meta-facebook_page:%' } }, attributes: ['mapping_id', 'asset_ref'], ...query(transaction), limit: 101 });
  if (bindings.length > 100) fail('workspace_meta_page_ambiguous');
  const pairs = [];
  for (const binding of bindings) {
    // A reviewed Page route belongs to one account. Do not attempt another
    // account's Page just because both share the same enrollment. An absent
    // registry retains the existing scoped destination-read behavior; an
    // explicit registry must contain this exact Page/account pair.
    if (registry !== undefined && !routes.some(route => route.pageAssetRef === binding.asset_ref
      && route.adAccountAssetRef === `meta-ad_account:${account.id}`)) continue;
    const pair = await context.reader.preparePair(Number(binding.mapping_id), context.accountAssetId, { transaction });
    const authority = await context.reader.assertPair(pair, { transaction });
    if (authority.page.clinicIds.includes(Number(context.campaign.clinicId))) pairs.push({ pair, authority });
  }
  if (!pairs.length) fail('workspace_meta_page_connection_required');
  return pairs;
}

async function saveDetection({ models, context, reference, detection, transaction, now }) {
  if (context.cached) await models.ExternalCampaignInventory.update({ destination_detection: detection }, {
    where: { id: context.cached.id }, transaction,
  });
  else await models.ExternalCampaignInventory.create({ provider: 'meta_ads', customer_id: reference.account_id,
    campaign_id: reference.campaign_id, campaign_name: context.campaign.name, account_name: context.campaign.accountName,
    status: context.campaign.status, source: 'provider_sync', destination_detection: detection,
    last_seen_at: context.campaign.lastSeenAt || now }, { transaction });
}

async function readCampaignDestinations(reference, readPage) {
  const rows = new Map(); const cursors = new Set();
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const result = await readPage(cursor);
    for (const row of result.results) {
      if (!graphId(row.id) || row.account_id !== reference.account_id || row.campaign_id !== reference.campaign_id
        || rows.has(row.id) && JSON.stringify(rows.get(row.id)) !== JSON.stringify(row)) fail('workspace_meta_identity_mismatch');
      rows.set(row.id, row);
    }
    if (result.nextCursor === null) return { rows: [...rows.values()], complete: true };
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) fail('workspace_meta_unavailable');
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return { rows: [...rows.values()], complete: false };
}

async function refreshMetaCampaignDestinations({ models, scope, input, loadInventory, now = () => new Date(), reader, adsReader, authorize,
  env = process.env, initialAdsDiscovery = false }) {
  const reference = campaignReference(input, true);
  const clock = typeof now === 'function' ? now : () => now;
  const runId = crypto.randomUUID();
  const ads = adsReader || (adsDestinationReaderEnabled(env, settingScope(scope), reference.account_id)
    || initialAdsDiscovery && initialAdsDiscoveryEnabled(env)
    ? require('./metaMarketingAdsReader.service').forModels(models) : null);
  const readMethod = ads ? 'ads' : 'lead_forms';
  // Invalidate the old proof before I/O. A rejected token, timeout or worker crash must not retain an old green check.
  const { context, pending } = await models.sequelize.transaction(async transaction => {
    if (authorize) await authorize({ transaction });
    const context = await metaCampaignContext({ models, scope, reference, loadInventory, transaction, now: clock(), reader });
    if (context.revision !== input.revision) fail('workspace_meta_check_conflict');
    const previous = context.cached?.destination_detection;
    const previousCheck = destinationCheck(previous);
    if (previousCheck.retryAt && Date.parse(previousCheck.retryAt) > +clock()) {
      const error = Object.assign(new Error('Meta check is waiting'), { status: 409, code: previousCheck.error });
      retryDates.set(error, new Date(previousCheck.retryAt));
      throw error;
    }
    const started = +new Date(previous?.check_started_at);
    if (destinationCheck(previous).status === 'checking' && Number.isFinite(started)
      && started <= +clock() && started + CHECK_LEASE_MS > +clock()) fail('workspace_meta_check_busy');
    const pending = { ...(previous || detectDestinations([], false, clock())), complete: false, read_method: readMethod,
      check_status: 'checking', check_id: runId, check_started_at: clock().toISOString(), check_error: null };
    delete pending.check_retry_at;
    await saveDetection({ models, context, reference, detection: pending, transaction, now: clock() });
    return { context, pending };
  });
  const deadline = Date.now() + 45000;
  const budget = () => {
    const remaining = deadline - Date.now();
    if (remaining < 1000) fail('workspace_meta_check_timeout');
    return { timeoutMs: Math.min(30000, remaining) };
  };
  const brokerRead = (pair, operation, payload) => context.reader.read(pair, operation, payload, budget());
  let detection; let failure;
  try {
    let pairs; let list;
    if (ads) {
      const account = await ads.prepare(context.accountAssetId);
      if (revision(await ads.assert(account)) !== context.authorityFingerprint) fail('workspace_meta_permissions_required');
      list = await readCampaignDestinations(reference, async pageToken => {
        const request = { campaignId: reference.campaign_id, pageToken };
        let page;
        try { page = await ads.read(account, 'destinations', request, budget()); }
        catch (error) {
          // A busy enrollment rejects before dispatch. Retry only this read, within the original time limit.
          if (error?.code !== 'oauth_flow_busy' || deadline - Date.now() < ADS_BUSY_DELAY_MS + 1000) throw error;
          await wait(ADS_BUSY_DELAY_MS);
          if (authorize) await authorize();
          page = await ads.read(account, 'destinations', request, budget());
        }
        return { results: page.results, nextCursor: page.nextPageToken };
      });
    } else {
      pairs = await campaignPagePairs({ models, context });
      list = await readCampaignDestinations(reference, async cursor => {
        const page = await brokerRead(pairs[0].pair, 'destinations', { campaignId: reference.campaign_id, cursor });
        return { ...page, results: page.results.map(row => ({ ...row, destination: {
          page_id: row.creative.page_id, form_ids: row.creative.lead_gen_form_id ? [row.creative.lead_gen_form_id] : [],
          urls: [], known: !!row.creative.lead_gen_form_id,
        } })) };
      });
    }
    detection = detectDestinations(list.rows.filter(row => !/^(DELETED|ARCHIVED)$/.test(row.effective_status || '')), list.complete, clock());
    detection.read_method = readMethod;
    if (detection.forms.length && !pairs) {
      try { pairs = await campaignPagePairs({ models, context }); }
      catch (error) {
        if (!['workspace_meta_page_connection_required', 'meta_leads_disabled'].includes(error.code)) throw error;
        pairs = [];
      }
    }
    // Only form metadata is inspected here; neither contact answers nor test leads are requested.
    for (const form of detection.forms) {
      try {
        const selected = pairs.filter(item => item.authority.page.id === form.page_id);
        if (selected.length !== 1) fail('workspace_meta_page_connection_required');
        const { form: data } = await brokerRead(selected[0].pair, 'form', { formId: form.form_id });
        if (data?.id !== form.form_id || !graphId(data?.page_id) || form.page_id && form.page_id !== data.page_id) fail('workspace_meta_identity_mismatch');
        form.page_id = data.page_id; form.name = typeof data.name === 'string' ? data.name.slice(0, 255) : null;
        form.status = typeof data.status === 'string' ? data.status.slice(0, 32) : null; form.metadata_accessible = true;
      } catch (error) {
        if (brokerCooldown(error)) throw error;
        if (error.code === 'workspace_meta_identity_mismatch') throw error;
        if (Number(error.response?.data?.error?.code) === 190 || error.response?.status === 401) throw error;
        form.metadata_accessible = false; form.check_error = providerError(error).code;
        if (['workspace_meta_rate_limited', 'workspace_meta_check_timeout'].includes(form.check_error)) break;
      }
    }
  } catch (error) {
    failure = providerError(error);
    const failedAt = clock();
    const delay = brokerCooldown(error);
    const retryAt = deferredChecks.has(failure.code) && delay ? new Date(+failedAt + delay) : null;
    if (retryAt) retryDates.set(failure, retryAt);
    detection = { ...pending, check_status: 'failed', check_finished_at: failedAt.toISOString(),
      check_error: CHECK_ERRORS.has(failure.code) ? failure.code : 'workspace_meta_unavailable',
      ...(retryAt ? { check_retry_at: retryAt.toISOString() } : {}) };
  }
  try { await models.sequelize.transaction(async transaction => {
    if (authorize) await authorize({ transaction });
    const latest = await metaCampaignContext({ models, scope, reference, loadInventory, transaction, now: clock(), reader });
    // MySQL can reorder JSON object keys when saving the lease. Compare the persisted content.
    if (!isDeepStrictEqual(latest.cached?.destination_detection, pending) || Number(latest.connection.id) !== Number(context.connection.id)
      || latest.authorityFingerprint !== context.authorityFingerprint
      || latest.campaign.clinicId !== context.campaign.clinicId || revision(latest.setting) !== revision(context.setting)) fail('workspace_meta_check_conflict');
    // Update only the destination cache. No campaign, asset assignment, subscription or advertising setting changes.
    await saveDetection({ models, context: latest, reference, detection, transaction, now: clock() });
  }); } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') fail('workspace_meta_check_conflict');
    throw error;
  }
  if (failure) throw failure;
  return { success: true };
}

module.exports = { CHECK_LEASE_MS, destinationCheck, destinationRetryAt, graphId, revision, campaignReference, webUrl, creativeDestinations, detectDestinations, graphList,
  metaCampaignContext, refreshMetaCampaignDestinations, campaignPagePairs, adsDestinationReaderEnabled, initialAdsDiscoveryEnabled };
