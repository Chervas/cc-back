'use strict';

const { Op } = require('sequelize');
const { setTimeout: delay } = require('node:timers/promises');
const { preparationRevision } = require('../lib/intake-campaign-preparation');
const { createIntakeSiteInspection } = require('../lib/intake-site-inspection');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { publicHttpUrl } = require('../lib/safeHttpTarget');
const { resolveWebMeasurementMarketingState } = require('./campaignMeasurementReadiness.service');
const { webMeasurementUrl, destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');

const DAY_MS = 86400000;
const RETRY_MS = 15 * 60000;
const CHECK_VERSION = 2;
const HTML_REQUEST_INTERVAL_MS = 850;
const BATCH_SIZE = 30;
const RESULTS = new Set(['verified', 'unreachable', 'destination_changed', 'capture_missing',
  'consent_unverified', 'legal_unverified']);

function landingInstallation(clinic, records) {
  const scope = { assignment_scope: 'clinic', clinic_id: Number(clinic.id_clinica), group_id: Number(clinic.grupoClinicaId) || null };
  const state = resolveWebMeasurementMarketingState(scope, { records: {
    clinicRecord: records.find(row => row.assignment_scope === 'clinic' && Number(row.clinic_id) === scope.clinic_id),
    groupRecord: records.find(row => row.assignment_scope === 'group' && Number(row.group_id) === scope.group_id),
  } });
  const record = state.source === 'group_fallback' ? null : state.record;
  const revision = preparationRevision(record);
  const cache = record?.config?.campaign_landing_checks;
  return { record, revision, domains: canonicalizeIntakeDomains(record?.domains),
    observations: cache?.revision === revision ? cache.observations || {} : {} };
}

async function loadLandingInstallations({ models, selectedClinics, groups, transaction = null }) {
  if (!selectedClinics.length) return new Map();
  const ids = selectedClinics.map(row => row.id_clinica);
  const records = await models.IntakeConfig.findAll({ where: { [Op.or]: [
    { assignment_scope: 'clinic', clinic_id: { [Op.in]: ids } },
    ...(groups.length ? [{ assignment_scope: 'group', group_id: { [Op.in]: groups } }] : []),
  ] }, raw: true, transaction });
  return new Map(selectedClinics.map(clinic => [Number(clinic.id_clinica), landingInstallation(clinic, records)]));
}

function areDestinationsCurrent(campaign, now) {
  const age = +now - +new Date(campaign.destinationCheckedAt);
  return !!campaign.destinationCheckedAt && campaign.destinationComplete === true && !campaign.destinationCheck?.status
    && age >= 0 && age < DAY_MS;
}

function landingPages(campaign, installation, now) {
  const pages = new Map();
  for (const raw of campaign.urls || []) {
    const parsed = webMeasurementUrl(publicHttpUrl(raw, { requireHttps: true }));
    const domain = parsed && canonicalizeIntakeDomain(parsed.hostname);
    const key = parsed && destinationKey(parsed.href);
    const id = key && destinationIdentifier(key);
    const prior = id && installation?.observations[id];
    const age = prior ? +now - Date.parse(prior.checked_at) : NaN;
    const valid = RESULTS.has(prior?.status) && age >= 0 && age < DAY_MS
      && (prior.status === 'verified' || prior.version === CHECK_VERSION);
    const covered = !!domain && installation?.domains.includes(domain);
    const status = !covered ? 'installation_missing' : !valid ? 'pending' : prior.status;
    pages.set(key || raw, { id, key, url: parsed?.href || raw, domain, status,
      due: covered && (!valid || status !== 'verified' && age >= RETRY_MS) });
  }
  return [...pages.values()];
}

function pendingLandingChecks(campaign, installation, now) {
  return ['web', 'mixed'].includes(campaign.destination) && areDestinationsCurrent(campaign, now)
    && landingPages(campaign, installation, now).some(page => page.due);
}

function hostingRateLimit() {
  return Object.assign(new Error('workspace_destination_site_rate_limited'), { code: 'workspace_destination_site_rate_limited' });
}

async function inspectLanding(page, record, { createInspection = createIntakeSiteInspection, beforeHtmlFetch, legalChecks } = {}) {
  const recordConfig = record.config || {};
  const group = record.assignment_scope === 'group';
  const inspect = createInspection({
    domain: page.domain, record, recordConfig, allowlist: record.domains,
    expectedAttr: group ? 'data-group-id' : 'data-clinic-id', expectedId: group ? record.group_id : record.clinic_id,
    signal: AbortSignal.timeout(15000), beforeHtmlFetch,
  });
  const fetched = await inspect.fetchFirstHtml([page.url], false, true);
  if (fetched.lastError?.response?.status === 429) throw hostingRateLimit();
  if (!fetched.html) return 'unreachable';
  // A different offer, route or protocol needs its own observation. www and trailing slash are equivalent.
  if (destinationKey(fetched.finalUrl) !== page.key) return 'destination_changed';
  const evidence = await inspect.evaluateSnippetHtml(fetched.html, fetched.finalUrl);
  if (!evidence.installed || !evidence.runtime_compatible) return 'capture_missing';
  if (!evidence.consent_mode_detected || !evidence.google_consent_mode_detected) return 'consent_unverified';
  const texts = recordConfig.texts || {};
  const legalUrls = [texts.legal_url || texts.terms_url, texts.cookies_url, texts.privacy_url];
  // Path-relative legacy links can resolve to different pages within the same site.
  const key = legalUrls.every(url => typeof url === 'string' && /^(?:https?:\/\/|\/(?!\/))/i.test(url.trim()))
    ? new URL(fetched.finalUrl).origin : fetched.finalUrl;
  const legal = legalChecks?.get(key) || await inspect.verifyConfiguredLegalPages(fetched.finalUrl);
  if (Object.values(legal.legal_pages || {}).some(result => result.reason === 'rate_limited')) throw hostingRateLimit();
  legalChecks?.set(key, legal);
  return legal.legal_urls_detected ? 'verified' : 'legal_unverified';
}

async function refreshLandingChecks({ models, campaign, installation, authorize, now = () => new Date(), inspect = inspectLanding }) {
  if (!pendingLandingChecks(campaign, installation, now())) return 0;
  const { record, revision } = installation;
  const pages = landingPages(campaign, installation, now()).filter(page => page.due);
  const legalChecks = new Map();
  let lastHtmlRequest = 0;
  const beforeHtmlFetch = async () => {
    const wait = lastHtmlRequest + HTML_REQUEST_INTERVAL_MS - Date.now();
    if (wait > 0) await delay(wait);
    lastHtmlRequest = Date.now();
  };
  let checked = 0;
  for (let batchStart = 0; batchStart < pages.length; batchStart += BATCH_SIZE) {
    await authorize();
    const batch = pages.slice(batchStart, batchStart + BATCH_SIZE);
    const observed = {};
    for (const page of batch) {
      const status = await inspect(page, record, { beforeHtmlFetch, legalChecks });
      if (!RESULTS.has(status)) throw new Error('Invalid public landing observation');
      observed[page.id] = { status, checked_at: now().toISOString(), version: CHECK_VERSION };
    }
    const saved = await models.sequelize.transaction(async transaction => {
      await authorize({ transaction });
      const current = await models.IntakeConfig.findByPk(record.id, { raw: true, transaction, lock: transaction.LOCK.UPDATE });
      if (preparationRevision(current) !== revision) return false;
      const prior = current.config?.campaign_landing_checks;
      const cutoff = +now() - DAY_MS;
      const observations = Object.fromEntries(Object.entries(prior?.revision === revision ? prior.observations || {} : {})
        .filter(([, value]) => Date.parse(value.checked_at) > cutoff));
      for (const [id, value] of Object.entries(observed)) {
        if (!observations[id] || Date.parse(observations[id].checked_at) <= Date.parse(value.checked_at)) observations[id] = value;
      }
      await models.IntakeConfig.update({ config: { ...current.config, campaign_landing_checks: { revision, observations } } },
        { where: { id: record.id }, transaction });
      return true;
    });
    if (!saved) break;
    checked += batch.length;
  }
  return checked;
}

module.exports = { CHECK_VERSION, loadLandingInstallations, areDestinationsCurrent, landingPages, pendingLandingChecks, refreshLandingChecks, inspectLanding };
