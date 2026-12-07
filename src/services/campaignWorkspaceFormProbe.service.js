'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const axios = require('axios');
const { resolveSafeHttpTarget } = require('../lib/safeHttpTarget');
const { nativeFormProbeIdentity } = require('../lib/campaign-contact-actions');
const { resolveWebLandingAttribution, resolveWebLandingInterest } = require('./webLandingAttribution.service');

const sign = (message, key) => createHmac('sha256', key).update(message).digest('hex');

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
  const form = nativeFormProbeIdentity(html, page);
  if (!form) return null;
  const { interest, ...identity } = form;
  const nonce = randomBytes(16).toString('hex');
  // The form selector comes from the inspected page. Attribution and private query data stay outside the probe.
  const pageUrl = page.origin + page.pathname;
  const encoded = Buffer.from(JSON.stringify({ version: 1, issued_at: Math.floor(+now / 1000), nonce, url: pageUrl, ...form }))
    .toString('base64url');
  try {
    await beforeRequest?.();
    const response = await request(new URL('/_clinicaclick/intake', page).href, { Accept: 'application/json',
      'Cache-Control': 'no-store', 'X-CC-Form-Probe': encoded, 'X-CC-Form-Probe-Signature': sign(`clinicaclick-form-probe:${encoded}`, key),
    }, signal);
    if (response.status === 200 && response.data?.native_web_ad_attribution === 1 && response.data.form_probe !== 1) return null;
    const { version, nonce: returnedNonce, body, signature } = response.data || {};
    if (response.status !== 200 || version !== 1 || returnedNonce !== nonce || typeof body !== 'string'
      || !/^[a-zA-Z0-9_-]{1,12000}$/.test(body) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
      || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(`clinicaclick-form-proof:${nonce}:${body}`, key)))) return 'pending';
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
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
