'use strict';

const { Op } = require('sequelize');
const { setTimeout: delay } = require('node:timers/promises');
const { parseDocument } = require('htmlparser2');
const { webTagTargets, isTagTargets } = require('../../services/integrations-broker/src/google-web-tag-target');
const { preparationRevision } = require('../lib/intake-campaign-preparation');
const { createIntakeSiteInspection } = require('../lib/intake-site-inspection');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { publicHttpUrl } = require('../lib/safeHttpTarget');
const { resolveWebMeasurementMarketingState } = require('./campaignMeasurementReadiness.service');
const { webMeasurementUrl, destinationKey, destinationIdentifier } = require('./campaignWorkspaceReception.service');
const { scanContactActions, bookingForm } = require('../lib/campaign-contact-actions');
const { probePublishedForm } = require('./campaignWorkspaceFormProbe.service');

const DAY_MS = 86400000;
const RETRY_MS = 15 * 60000;
const CHECK_VERSION = 8;
const WHATSAPP_DESTINATION_VERSION = 7;
const BOOKING_TAG_VERSION = 6;
const SERVER_FORM_VERSION = 5;
const LEGACY_CONTACT_VERSION = 4;
const HTML_REQUEST_INTERVAL_MS = 850;
const BATCH_SIZE = 30;
const BOOKING_TARGETS_PER_PAGE = 2;
const BOOKING_TARGETS_PER_CAMPAIGN = 4;
const HOSTING_RATE_LIMIT = 'workspace_destination_site_rate_limited';
const RESULTS = new Set(['verified', 'unreachable', 'destination_changed', 'capture_missing',
  'consent_unverified', 'legal_unverified']);
const RESULTS_WITH_RUNTIME = new Set(['verified', 'consent_unverified', 'legal_unverified']);
const CONTACT_ACTIONS = ['form', 'phone', 'whatsapp', 'booking'];
const FORM_PROBE_RESULTS = ['verified', 'pending'];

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

function hasCurrentDestinationObservation(campaign, now) {
  const age = +now - +new Date(campaign.destinationCheckedAt);
  return !!campaign.destinationCheckedAt && !campaign.destinationCheck?.status && age >= 0 && age < DAY_MS;
}

function areDestinationsCurrent(campaign, now) {
  return campaign.destinationComplete === true && hasCurrentDestinationObservation(campaign, now);
}

function readableContactObservation(observation) {
  return [LEGACY_CONTACT_VERSION, SERVER_FORM_VERSION, BOOKING_TAG_VERSION, WHATSAPP_DESTINATION_VERSION, CHECK_VERSION].includes(observation?.version);
}

function currentRenderedActions(observation, now) {
  const recent = {};
  if (!readableContactObservation(observation) || !RESULTS_WITH_RUNTIME.has(observation.status)) return recent;
  for (const action of CONTACT_ACTIONS) {
    const stored = observation.rendered_actions?.[action];
    // Older browser observations used a boolean in the last HTML observation.
    const observedAt = stored === true ? observation.checked_at : stored;
    const age = typeof observedAt === 'string' ? +now - Date.parse(observedAt) : NaN;
    if (age >= 0 && age < DAY_MS) recent[action] = observedAt;
  }
  return recent;
}

function publishedContactActions(observation, now) {
  const html = observation.contact_actions;
  const rendered = currentRenderedActions(observation, now);
  if (!Object.keys(rendered).length) return html;
  const booking = html?.booking || (rendered.booking ? 'unverified' : undefined);
  return { form: !!(html?.form || rendered.form), phone: !!(html?.phone || rendered.phone),
    whatsapp: !!(html?.whatsapp || rendered.whatsapp), ...(booking ? { booking } : {}) };
}

function googleTagDeclarations(html) {
  const pending = parseDocument(html).children.slice();
  const targets = new Set();
  const containerId = /^GTM-[A-Z0-9]{4,16}$/;
  let tagManager = false;
  let tagTargetsComplete = true;
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'script') {
      const { src, type } = node.attribs;
      const source = src || node.attribs['data-src'] || node.attribs['data-cmplz-src'];
      if (source && /^(?:https:)?\/\/www\.googletagmanager\.com\/gtm\.js\?/.test(source)) {
        const url = new URL(source, 'https://www.googletagmanager.com');
        tagManager ||= containerId.test(url.searchParams.get('id') || '');
      }
      const code = node.children.map(child => child.data || '').join('');
      tagManager ||= /\/\/www\.googletagmanager\.com\/gtm\.js\?id=/.test(code)
        && /['"]GTM-[A-Z0-9]{4,16}['"]/.test(code);
      if (src !== undefined || !tagTargetsComplete
        || !['', 'text/javascript', 'application/javascript', 'module'].includes((type || '').trim().toLowerCase())) continue;
      const found = webTagTargets(code);
      if (found === null) {
        tagTargetsComplete = false;
        continue;
      }
      for (const target of found) targets.add(target);
      tagTargetsComplete = isTagTargets([...targets]);
    } else if (node.type === 'tag' && !['template', 'noscript'].includes(node.name)) {
      for (const child of node.children) pending.push(child);
    }
  }
  return {
    google_web_tags: tagTargetsComplete ? [...targets].sort() : null,
    ...(tagManager ? { google_tag_manager_declared: true } : {}),
  };
}

function verifiedBookingTags(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= BOOKING_TARGETS_PER_PAGE && value.every(row =>
    row && typeof row.page_id === 'string' && /^[a-f0-9]{64}$/.test(row.page_id) && isTagTargets(row.google_web_tags));
}

function validWhatsappDestinationKeys(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 20
    && value.every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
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
      && (prior.status === 'verified' || readableContactObservation(prior));
    const covered = !!domain && installation?.domains.includes(domain);
    const status = !covered ? 'installation_missing' : !valid ? 'pending' : prior.status;
    const contactActions = covered && valid && readableContactObservation(prior) ? publishedContactActions(prior, now) : null;
    const tagObservation = covered && valid && campaign.provider === 'google_ads'
      && (prior.google_web_tags === null || isTagTargets(prior.google_web_tags));
    const bookingTags = covered && valid && campaign.provider === 'google_ads' && [BOOKING_TAG_VERSION, WHATSAPP_DESTINATION_VERSION, CHECK_VERSION].includes(prior.version)
      && verifiedBookingTags(prior.google_booking_tags) ? prior.google_booking_tags.map(row => ({
        id: row.page_id, tags: row.google_web_tags, tagManager: row.google_tag_manager_declared === true, checkedAt: +new Date(prior.checked_at),
      })) : null;
    const currentVersion = prior?.version === CHECK_VERSION || campaign.provider !== 'google_ads'
      && [SERVER_FORM_VERSION, WHATSAPP_DESTINATION_VERSION].includes(prior?.version);
    pages.set(key || raw, { id, key, url: parsed?.href || raw, domain, status,
      ...(contactActions ? { contactActions } : {}),
      ...(status === 'verified' && validWhatsappDestinationKeys(prior.whatsapp_destination_keys)
        ? { whatsappDestinationKeys: prior.whatsapp_destination_keys } : {}),
      ...(status === 'consent_unverified' && prior.consent_cache_stale === true ? { consentCacheStale: true } : {}),
      ...(tagObservation && prior.google_web_tags !== null ? { googleWebTags: prior.google_web_tags } : {}),
      ...(tagObservation && prior.google_tag_manager_declared === true ? { googleTagManagerDeclared: true } : {}),
      ...(bookingTags ? { googleBookingTags: bookingTags } : {}),
      ...(status === 'verified' && campaign.provider === 'google_ads' && currentVersion
        && /^[a-f0-9]{64}$/.test(prior.booking_form_destination || '') ? { bookingFormDestination: prior.booking_form_destination } : {}),
      ...(RESULTS_WITH_RUNTIME.has(status) && FORM_PROBE_RESULTS.includes(prior?.form_probe) ? { formProbe: prior.form_probe } : {}),
      ...(covered && valid && [SERVER_FORM_VERSION, BOOKING_TAG_VERSION, WHATSAPP_DESTINATION_VERSION, CHECK_VERSION].includes(prior.version) && prior.server_form === true
        && RESULTS_WITH_RUNTIME.has(prior.status) ? { serverForm: true } : {}),
      due: covered && (!valid || (status !== 'verified' || !currentVersion
        || campaign.provider === 'google_ads' && !tagObservation) && age >= RETRY_MS) });
  }
  return [...pages.values()];
}

async function recordRenderedContactActions({ models, record, domain, eventSourceUrl, payload, now = new Date() }) {
  if (!payload || payload.version !== 1 || typeof payload.page_url !== 'string' || payload.page_url.length > 1024
    || !payload.actions || Object.getPrototypeOf(payload.actions) !== Object.prototype
    || Object.keys(payload.actions).some(key => !CONTACT_ACTIONS.includes(key) || payload.actions[key] !== true)) return;
  const page = webMeasurementUrl(publicHttpUrl(payload.page_url, { requireHttps: true }));
  const canonicalDomain = page && canonicalizeIntakeDomain(page.hostname);
  if (!canonicalDomain || canonicalDomain !== canonicalizeIntakeDomain(domain)
    || !canonicalizeIntakeDomains(record?.domains).includes(canonicalDomain)
    || destinationKey(page.href) !== destinationKey(eventSourceUrl)) return;
  const revision = preparationRevision(record);
  const pageId = destinationIdentifier(destinationKey(page.href));
  const additions = value => {
    if (value?.config?.features?.webevents_enabled !== true) return [];
    const cache = value?.config?.campaign_landing_checks;
    const prior = cache?.observations?.[pageId];
    const age = +now - Date.parse(prior?.checked_at);
    if (cache?.revision !== revision || !readableContactObservation(prior) || age < 0 || !(age < DAY_MS)
      || !RESULTS_WITH_RUNTIME.has(prior.status)) return [];
    const known = publishedContactActions(prior, now);
    return CONTACT_ACTIONS.filter(key => payload.actions[key] === true && !known?.[key]);
  };
  if (!additions(record).length) return;
  await models.sequelize.transaction(async transaction => {
    const current = await models.IntakeConfig.findByPk(record.id, { raw: true, transaction, lock: transaction.LOCK.UPDATE });
    if (preparationRevision(current) !== revision) return;
    const novel = additions(current);
    if (!novel.length) return;
    const cache = current.config.campaign_landing_checks;
    const prior = cache.observations[pageId];
    const rendered_actions = { ...currentRenderedActions(prior, now), ...Object.fromEntries(novel.map(key => [key, now.toISOString()])) };
    await models.IntakeConfig.update({ config: { ...current.config, campaign_landing_checks: { ...cache,
      observations: { ...cache.observations, [pageId]: { ...prior, rendered_actions } } } } }, { where: { id: record.id }, transaction, silent: true });
  });
}

function pendingLandingChecks(campaign, installation, now) {
  const observedDynamicPages = campaign.provider === 'google_ads' && campaign.assigned
    && campaign.googleDynamicDestinations === 'observed' && hasCurrentDestinationObservation(campaign, now);
  return ['web', 'mixed'].includes(campaign.destination) && (areDestinationsCurrent(campaign, now) || observedDynamicPages)
    && landingPages(campaign, installation, now).some(page => page.due);
}

function hostingRateLimit() {
  return Object.assign(new Error(HOSTING_RATE_LIMIT), { code: HOSTING_RATE_LIMIT });
}

async function inspectContactActions(fetched, inspect, bookingChecks, evidence, checkLegal, trackBookingTags, checkForm, captureBookingForms) {
  const { form, serverForm, phone, whatsapp, booking, inlineBooking, uncheckedBooking, bookingTargets, whatsappNumbers } =
    scanContactActions(fetched.html, fetched.finalUrl);
  const actions = { form, phone, whatsapp };
  let hasServerForm = serverForm && evidence.security_transport === 'same_origin_server_bridge';
  const formProbes = [];
  if (hasServerForm && checkForm) formProbes.push(await checkForm(fetched));
  const google_booking_tags = [];

  let verified = inlineBooking || bookingTargets.length > 0;
  for (const target of bookingTargets.slice(0, BOOKING_TARGETS_PER_PAGE)) {
    const key = destinationKey(target);
    if (!bookingChecks.targets.has(key) && !bookingChecks.throttled && bookingChecks.targets.size < BOOKING_TARGETS_PER_CAMPAIGN) {
      bookingChecks.targets.set(key, await inspectBookingTarget(target, inspect, bookingChecks, checkLegal, trackBookingTags, checkForm, captureBookingForms).catch(() => null));
    }
    const checked = bookingChecks.targets.get(key);
    if (!checked) verified = false;
    if (checked?.serverForm) hasServerForm = true;
    formProbes.push(checked?.formProbe);
    if (isTagTargets(checked?.tags?.google_web_tags)) google_booking_tags.push({ page_id: destinationIdentifier(key), ...checked.tags });
  }
  if (booking) actions.booking = verified && !uncheckedBooking && bookingTargets.length <= BOOKING_TARGETS_PER_PAGE
    ? 'form_detected' : 'unverified';
  const formProbe = FORM_PROBE_RESULTS.find(result => formProbes.includes(result));
  const bookingKey = verified && !uncheckedBooking && !inlineBooking && bookingTargets.length === 1
    ? destinationKey(bookingTargets[0]) : null;
  const bookingFormDestination = bookingKey && bookingChecks.targets.get(bookingKey)?.formCaptured
    ? destinationIdentifier(bookingKey) : null;
  const whatsappDestinations = evidence.security_transport === 'same_origin_server_bridge'
    ? whatsappNumbers.slice(0, 20).map(destinationIdentifier) : [];
  return { contact_actions: actions, ...(hasServerForm ? { server_form: true } : {}),
    ...(whatsappDestinations.length ? { whatsapp_destination_keys: whatsappDestinations } : {}),
    ...(formProbe ? { form_probe: formProbe } : {}),
    ...(bookingFormDestination ? { booking_form_destination: bookingFormDestination } : {}),
    ...(google_booking_tags.length ? { google_booking_tags } : {}) };
}

async function inspectBookingTarget(target, inspect, bookingChecks, checkLegal, trackBookingTags, checkForm, captureBookingForms) {
  const sameOrigin = new URL(target).origin;
  const page = await inspect.fetchFirstHtml([target], false, true, { sameOrigin });
  if (page.lastError?.response?.status === 429) bookingChecks.throttled = true;
  if (!page.html || destinationKey(page.finalUrl) !== destinationKey(target)) return null;
  const { form, serverForm } = bookingForm(page.html, page.finalUrl);
  if (!form) return null;
  const evidence = await inspect.evaluateSnippetHtml(page.html, page.finalUrl);
  if (evidence.installed !== true || evidence.runtime_compatible !== true) return null;
  const tags = trackBookingTags ? googleTagDeclarations(page.html) : undefined;
  const serverCapture = serverForm && evidence.security_transport === 'same_origin_server_bridge';
  if (!serverCapture && !captureBookingForms) return { serverForm: false, tags };
  const ready = evidence.consent_mode_detected && evidence.google_consent_mode_detected
    && (await checkLegal(page.finalUrl)).legal_urls_detected === true;
  const formProbe = serverCapture ? await checkForm?.(page) : undefined;
  return { serverForm: serverCapture && ready === true, tags, formProbe,
    formCaptured: trackBookingTags && ready === true && (serverCapture || captureBookingForms) };
}

async function checkLandingLegal({ inspect, checkedUrl, legalUrls, legalChecks }) {
  // Path-relative legacy links can resolve to different pages within the same site.
  const key = legalUrls.every(url => typeof url === 'string' && /^(?:https?:\/\/|\/(?!\/))/i.test(url.trim()))
    ? new URL(checkedUrl).origin : checkedUrl;
  const legal = legalChecks?.get(key) || await inspect.verifyConfiguredLegalPages(checkedUrl);
  if (Object.values(legal.legal_pages || {}).some(result => result.reason === 'rate_limited')) throw hostingRateLimit();
  legalChecks?.set(key, legal);
  return legal;
}

async function inspectLanding(page, record, { createInspection = createIntakeSiteInspection, beforeHtmlFetch, legalChecks,
  bookingChecks = { targets: new Map(), throttled: false }, trackBookingTags = false, checkForm } = {}) {
  const recordConfig = record.config || {};
  const group = record.assignment_scope === 'group';
  const inspect = createInspection({
    domain: page.domain, record, recordConfig, allowlist: record.domains,
    expectedAttr: group ? 'data-group-id' : 'data-clinic-id', expectedId: group ? record.group_id : record.clinic_id,
    signal: AbortSignal.timeout(15000), beforeHtmlFetch,
  });
  const fetched = await inspect.fetchFirstHtml([page.url], false, true);
  if (fetched.lastError?.response?.status === 429) throw hostingRateLimit();
  if (!fetched.html) return { status: 'unreachable' };
  // A different offer, route or protocol needs its own observation. www and trailing slash are equivalent.
  if (destinationKey(fetched.finalUrl) !== page.key) return { status: 'destination_changed' };
  const evidence = await inspect.evaluateSnippetHtml(fetched.html, fetched.finalUrl);
  const texts = recordConfig.texts || {};
  const legalUrls = [texts.legal_url || texts.terms_url, texts.cookies_url, texts.privacy_url];
  const checkLegal = checkedUrl => checkLandingLegal({ inspect, checkedUrl, legalUrls, legalChecks });
  const observation = async status => ({ status, ...googleTagDeclarations(fetched.html),
    ...await inspectContactActions(fetched, inspect, bookingChecks, evidence, checkLegal, trackBookingTags,
      RESULTS_WITH_RUNTIME.has(status) ? checkForm : undefined,
      trackBookingTags && recordConfig.features?.form_intercept_enabled === true).catch(() => null) });
  if (!evidence.installed || !evidence.runtime_compatible) return observation('capture_missing');
  if (!evidence.consent_mode_detected || !evidence.google_consent_mode_detected) {
    const result = await observation('consent_unverified');
    const newerRevision = await inspect.findCachedConsentRevision(fetched.finalUrl, evidence);
    return newerRevision ? { ...result, consent_cache_stale: true } : result;
  }
  const legal = await checkLegal(fetched.finalUrl);
  return observation(legal.legal_urls_detected ? 'verified' : 'legal_unverified');
}

async function refreshLandingChecks({ models, campaign, installation, authorize, now = () => new Date(), inspect = inspectLanding,
  probe = probePublishedForm }) {
  if (!pendingLandingChecks(campaign, installation, now())) return 0;
  const { record, revision } = installation;
  const pages = landingPages(campaign, installation, now()).filter(page => page.due);
  const legalChecks = new Map();
  const bookingChecks = { targets: new Map(), throttled: false };
  let lastHtmlRequest = 0;
  const beforeHtmlFetch = async () => {
    const wait = lastHtmlRequest + HTML_REQUEST_INTERVAL_MS - Date.now();
    if (wait > 0) await delay(wait);
    lastHtmlRequest = Date.now();
  };
  const formChecks = new Map();
  const checkForm = async ({ html, finalUrl }) => {
    const key = destinationKey(finalUrl);
    if (!formChecks.has(key) && formChecks.size < BOOKING_TARGETS_PER_CAMPAIGN) {
      const result = await probe({ models, record, html, url: finalUrl, beforeRequest: beforeHtmlFetch,
        signal: AbortSignal.timeout(6000), now: now() });
      formChecks.set(key, result);
    }
    return formChecks.get(key);
  };
  let checked = 0;
  for (let batchStart = 0; batchStart < pages.length; batchStart += BATCH_SIZE) {
    await authorize();
    const observed = {};
    let rateLimit;
    try {
      for (const page of pages.slice(batchStart, batchStart + BATCH_SIZE)) {
        const { status, contact_actions, consent_cache_stale, server_form, google_web_tags, google_tag_manager_declared,
          google_booking_tags, form_probe, whatsapp_destination_keys, booking_form_destination } =
          await inspect(page, record, { beforeHtmlFetch, legalChecks, bookingChecks, checkForm, trackBookingTags: campaign.provider === 'google_ads' });
        if (!RESULTS.has(status)) throw new Error('Invalid public landing observation');
        observed[page.id] = { status, ...(contact_actions ? { contact_actions } : {}),
          ...(status === 'consent_unverified' && consent_cache_stale === true ? { consent_cache_stale: true } : {}),
          ...(google_web_tags === null || isTagTargets(google_web_tags) ? { google_web_tags } : {}),
          ...(google_tag_manager_declared === true ? { google_tag_manager_declared } : {}),
          ...(verifiedBookingTags(google_booking_tags) ? { google_booking_tags } : {}),
          ...(RESULTS_WITH_RUNTIME.has(status) && FORM_PROBE_RESULTS.includes(form_probe) ? { form_probe } : {}),
          ...(status === 'verified' && validWhatsappDestinationKeys(whatsapp_destination_keys) ? { whatsapp_destination_keys } : {}),
          ...(status === 'verified' && /^[a-f0-9]{64}$/.test(booking_form_destination || '') ? { booking_form_destination } : {}),
          ...(server_form === true && RESULTS_WITH_RUNTIME.has(status) ? { server_form } : {}), checked_at: now().toISOString(), version: CHECK_VERSION };
      }
    } catch (error) {
      if (error?.code !== HOSTING_RATE_LIMIT) throw error;
      rateLimit = error;
    }
    const observedCount = Object.keys(observed).length;
    if (!observedCount && rateLimit) throw rateLimit;
    const saved = await models.sequelize.transaction(async transaction => {
      await authorize({ transaction });
      const current = await models.IntakeConfig.findByPk(record.id, { raw: true, transaction, lock: transaction.LOCK.UPDATE });
      if (preparationRevision(current) !== revision) return false;
      const prior = current.config?.campaign_landing_checks;
      const savedAt = now();
      const cutoff = +savedAt - DAY_MS;
      const previousObservations = prior?.revision === revision ? prior.observations || {} : {};
      const observations = Object.fromEntries(Object.entries(previousObservations)
        .filter(([, value]) => Date.parse(value.checked_at) > cutoff));
      for (const [id, value] of Object.entries(observed)) {
        const previous = previousObservations[id];
        if (previous && Date.parse(previous.checked_at) > Date.parse(value.checked_at)) continue;
        const rendered = RESULTS_WITH_RUNTIME.has(value.status) ? currentRenderedActions(previous, savedAt) : {};
        observations[id] = Object.keys(rendered).length ? { ...value, rendered_actions: rendered } : value;
      }
      await models.IntakeConfig.update({ config: { ...current.config, campaign_landing_checks: { revision, observations } } },
        { where: { id: record.id }, transaction });
      return true;
    });
    if (rateLimit) throw rateLimit;
    if (!saved) break;
    checked += observedCount;
  }
  return checked;
}

module.exports = { CHECK_VERSION, loadLandingInstallations, areDestinationsCurrent, hasCurrentDestinationObservation, landingPages, pendingLandingChecks,
  refreshLandingChecks, inspectLanding, recordRenderedContactActions };
