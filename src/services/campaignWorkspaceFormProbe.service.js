'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const axios = require('axios');
const { resolveSafeHttpTarget } = require('../lib/safeHttpTarget');
const { publishedFormProbe } = require('../lib/campaign-contact-actions');
const { authenticatePublicIntakeRequest } = require('../lib/intakePublicAuthentication');
const { canonicalizeIntakeDomain, canonicalizeIntakeDomains } = require('../lib/intake-verification-attestation');
const { destinationKey } = require('./campaignWorkspaceReception.service');
const { resolveWebLandingAttribution, resolveWebLandingInterest } = require('./webLandingAttribution.service');

const sign = (message, key) => createHmac('sha256', key).update(message).digest('hex');

function verifyAppointmentProof(payload, rawBody, signature, { pageUrl, record, formId, interest }) {
  const form = payload.form_submission;
  const domain = canonicalizeIntakeDomain(new URL(pageUrl).hostname);
  return payload.clinic_id === Number(record.clinic_id) && payload.source === 'web' && payload.source_detail === 'web_form'
    && payload.external_source === 'wordpress_appointment' && canonicalizeIntakeDomains(record.domains).includes(domain)
    && canonicalizeIntakeDomain(payload.domain) === domain && destinationKey(payload.page_url) === destinationKey(pageUrl)
    && destinationKey(form?.page_url) === destinationKey(pageUrl) && form.form_id === formId
    && typeof payload.event_id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(payload.event_id)
    && payload.external_id === payload.event_id
    && payload.lead_data?.email === 'form-probe@example.invalid' && payload.lead_data?.telefono === '+12025550123'
    && form.fields?.email === 'form-probe@example.invalid' && form.fields?.phone === '+12025550123' && form.fields?.privacy_consent === '1'
    && (!interest || !!form.fields?.interest_label) && payload.channel === 'organic'
    && payload.consent?.contact === 'granted' && payload.consent?.ad_storage === 'denied' && payload.consent?.ad_user_data === 'denied'
    && payload.consent?.ad_personalization === 'denied' && payload.attribution && Object.keys(payload.attribution).length === 0
    && !new URL(payload.page_url).search && !new URL(form.page_url).search
    && authenticatePublicIntakeRequest({ req: { rawBody, headers: { 'x-cc-signature': signature } }, config: record }).ok;
}

async function requestProof(url, headers, signal) {
  const target = await resolveSafeHttpTarget(url);
  try {
    return await axios.options(target.url, { headers, signal, maxRedirects: 0, timeout: 5000,
      maxContentLength: 16384, validateStatus: () => true, proxy: false,
      httpsAgent: target.httpsAgent, httpAgent: target.httpAgent });
  } finally {
    target.httpAgent.destroy();
    target.httpsAgent.destroy();
  }
}

async function probePublishedForm({ models, record, html, url, beforeRequest, signal,
  request = requestProof, resolvePublication = resolveWebLandingAttribution, now = new Date() }) {
  const page = new URL(url);
  const key = record.hmac_key?.trim();
  if (page.protocol !== 'https:' || page.username || page.password || record.assignment_scope !== 'clinic' || !key || key.length < 16) return null;
  const form = publishedFormProbe(html, page);
  if (!form) return null;
  const { interest, server_form_id: formId, ...identity } = form.claim;
  if (formId && !canonicalizeIntakeDomains(record.domains).includes(canonicalizeIntakeDomain(page.hostname))) return null;
  const nonce = randomBytes(16).toString('hex');
  // The form selector comes from the inspected page. Attribution and private query data stay outside the probe.
  const pageUrl = page.origin + page.pathname;
  const encoded = Buffer.from(JSON.stringify({ version: 1, issued_at: Math.floor(+now / 1000), nonce, url: pageUrl, ...form.claim }))
    .toString('base64url');
  try {
    await beforeRequest?.();
    const response = await request(form.endpoint, { Accept: 'application/json',
      'Cache-Control': 'no-store', 'X-CC-Form-Probe': encoded, 'X-CC-Form-Probe-Signature': sign(`clinicaclick-form-probe:${encoded}`, key),
    }, signal);
    if (response.status === 200 && response.data?.native_web_ad_attribution === 1 && response.data.form_probe !== 1) return null;
    const { version, nonce: returnedNonce, body, signature } = response.data || {};
    if (response.status !== 200 || version !== 1 || returnedNonce !== nonce || typeof body !== 'string'
      || !/^[a-zA-Z0-9_-]{1,12000}$/.test(body) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
      || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(`clinicaclick-form-proof:${nonce}:${body}`, key)))) return 'pending';
    const rawBody = Buffer.from(body, 'base64url');
    const payload = JSON.parse(rawBody.toString('utf8'));
    if (formId) return verifyAppointmentProof(payload, rawBody, response.data.intake_signature,
      { pageUrl, record, formId, interest }) ? 'verified' : 'pending';
    if (Object.entries(identity).some(([field, value]) => payload[field] !== value)
      || new URL(payload.page_url).origin !== page.origin || payload.email !== 'form-probe@example.invalid'
      || payload.telefono !== '+12025550123' || payload.form_submission?.fields?.interest !== interest
      || payload.channel !== 'organic' || payload.consent?.ad_user_data !== 'denied') return 'pending';
    const publication = await resolvePublication({ body: payload, models, now });
    if (publication?.clinic_id !== Number(record.clinic_id)) return 'pending';
    resolveWebLandingInterest(publication, payload.form_submission?.fields);
    return 'verified';
  } catch (_) {
    return 'pending';
  }
}

module.exports = { probePublishedForm };
