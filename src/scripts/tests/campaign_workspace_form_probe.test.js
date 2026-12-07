'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { probePublishedForm } = require('../../services/campaignWorkspaceFormProbe.service');

const identity = {
  web_project_id: '515828d2-8e95-449e-991b-a65ad3d69390',
  web_revision_id: '06208090-d15b-4fea-98a5-9d601da23223',
  web_page_id: 'f46a1aa5-bab1-4fa9-9b82-d892bd238b9c', web_form_id: 'cita-form',
};
const html = `<form method="post" action="/_clinicaclick/intake" data-cc-native-intake="true">
  ${Object.entries(identity).map(([field, value]) => `<input type="hidden" name="${field}" value="${value}">`).join('')}
  <input type="email" name="email"></form>`;
const hmacKey = 'synthetic-server-only-probe-key';
const pageUrl = 'https://clinic.example.test/landing/cita/';
const sign = value => createHmac('sha256', hmacKey).update(value).digest('hex');

function fixture() {
  const calls = [];
  const state = { clinic: 72 };
  return { calls, state, input: { html, record: { assignment_scope: 'clinic', clinic_id: 72, hmac_key: hmacKey },
    url: pageUrl + '?gclid=discarded&utm_campaign=discarded',
    async request(url, headers) {
      assert.equal(url, 'https://clinic.example.test/_clinicaclick/intake');
      const encoded = headers['X-CC-Form-Probe'];
      assert.equal(headers['X-CC-Form-Probe-Signature'], sign(`clinicaclick-form-probe:${encoded}`));
      const claim = JSON.parse(Buffer.from(encoded, 'base64url').toString());
      assert.equal(claim.url, pageUrl);
      assert.match(claim.nonce, /^[a-f0-9]{32}$/);
      assert.deepEqual(Object.fromEntries(Object.keys(identity).map(key => [key, claim[key]])), identity);
      calls.push('options');
      if (state.oldPlugin) return { status: 200, data: { native_web_ad_attribution: 1 } };
      const payload = { ...identity, page_url: claim.url, email: 'form-probe@example.invalid', telefono: '+12025550123', channel: 'organic',
        consent: { ad_user_data: 'denied' }, ...(state.payload || {}) };
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const data = { version: 1, nonce: claim.nonce, body, signature: sign(`clinicaclick-form-proof:${claim.nonce}:${body}`), ...state.response };
      return { status: state.http || 200, data };
    },
    async resolvePublication({ body }) {
      calls.push('published-form');
      assert.equal(body.web_form_id, identity.web_form_id);
      return { clinic_id: state.clinic };
    },
  } };
}

test('form probe checks the response and resolves the published form to its exact clinic', async () => {
  const { calls, input } = fixture();
  assert.equal(await probePublishedForm(input), 'verified');
  assert.deepEqual(calls, ['options', 'published-form']);
});

test('form probe hides unsupported forms and fails closed on identity, response or routing changes', async t => {
  for (const [label, change, expected, reads] of [
    ['older plugin', f => { f.state.oldPlugin = true; }, null, ['options']],
    ['generic form', f => { f.input.html = html.replace('data-cc-native-intake', 'data-custom-mark'); }, null, []],
    ['two forms', f => { f.input.html += html; }, null, []],
    ['another endpoint', f => { f.input.html = html.replace('/_clinicaclick/intake', 'https://another.example.test/_clinicaclick/intake'); }, null, []],
    ['redirect', f => { f.state.http = 301; }, 'pending', ['options']],
    ['replayed check', f => { f.state.response = { nonce: '0'.repeat(32) }; }, 'pending', ['options']],
    ['wrong signature', f => { f.state.response = { signature: '0'.repeat(64) }; }, 'pending', ['options']],
    ['different form', f => { f.state.payload = { web_form_id: 'wrong-form' }; }, 'pending', ['options']],
    ['different clinic', f => { f.state.clinic = 66; }, 'pending', ['options', 'published-form']],
  ]) await t.test(label, async () => {
    const example = fixture();
    change(example);
    assert.equal(await probePublishedForm(example.input), expected);
    assert.deepEqual(example.calls, reads);
  });
});

test('appointment form probe checks the selected treatment and the actual intake signature', async t => {
  const appointmentUrl = 'https://clinic.example.test/pedir-cita/';
  const appointmentHtml = `<form method="post" action="/pedir-cita/#solicitud" data-cc-server-intake="true" data-cc-server-probe="bs-pedir-cita">
    <input type="email" name="email"><select name="interest">
      <option value="corporal">Corporal</option><option value="facial" selected>Facial</option>
    </select></form>`;
  const event = '712658d3-83ae-41d9-a904-f2c35a978f9b';
  const synthetic = { email: 'form-probe@example.invalid', phone: '+12025550123' };
  for (const [label, expected, override] of [
    ['valid signed payload', 'verified', {}],
    ['domain outside its installation', null, { domains: ['wrong.example.test'] }],
    ['another endpoint', null, { html: appointmentHtml.replace('/pedir-cita/#', '/another/#') }],
    ['marked but browser-only form', null, { html: appointmentHtml.replace('data-cc-server-intake="true"', '') }],
    ['wrong intake signature', 'pending', { intakeSignature: '0'.repeat(64) }],
    ['wrong clinic', 'pending', { payload: { clinic_id: 66 } }],
    ['wrong received route', 'pending', { payload: { page_url: 'https://clinic.example.test/other/' } }],
    ['advertising click on the synthetic payload', 'pending', { payload: { attribution: { gclid: 'ficticio' } } }],
    ['disabled ad data missing', 'pending', { payload: { consent: { contact: 'granted' } } }],
  ]) await t.test(label, async () => {
    let options = 0;
    let observed;
    const outcome = await probePublishedForm({
      record: { assignment_scope: 'clinic', clinic_id: 72, hmac_key: hmacKey, domains: override.domains || ['clinic.example.test'] },
      html: override.html || appointmentHtml,
      url: appointmentUrl + '?tratamiento=facial&gclid=discarded',
      async request(url, headers) {
        options++;
        const encoded = headers['X-CC-Form-Probe'];
        const claim = JSON.parse(Buffer.from(encoded, 'base64url'));
        observed = { url, claim, signed: headers['X-CC-Form-Probe-Signature'] === sign(`clinicaclick-form-probe:${encoded}`) };
        const payload = {
          clinic_id: 72, domain: 'clinic.example.test', page_url: appointmentUrl,
          source: 'web', source_detail: 'web_form', channel: 'organic', external_source: 'wordpress_appointment',
          external_id: event, event_id: event, lead_data: { email: synthetic.email, telefono: synthetic.phone },
          consent: { contact: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' },
          attribution: [], form_submission: { form_id: 'bs-pedir-cita', page_url: appointmentUrl,
            fields: { ...synthetic, interest_label: 'Facial', privacy_consent: '1' } }, ...override.payload,
        };
        const raw = JSON.stringify(payload);
        const body = Buffer.from(raw).toString('base64url');
        return { status: 200, data: { version: 1, nonce: claim.nonce, body, signature: sign(`clinicaclick-form-proof:${claim.nonce}:${body}`),
          intake_signature: override.intakeSignature || sign(raw) } };
      },
    });
    assert.equal(outcome, expected);
    assert.equal(options, expected === null ? 0 : 1);
    if (observed) {
      assert.equal(observed.url, appointmentUrl);
      assert.equal(observed.claim.url, appointmentUrl);
      assert.equal(observed.claim.interest, 'facial');
      assert.equal(observed.claim.server_form_id, 'bs-pedir-cita');
      assert.equal(observed.signed, true);
    }
  });
});
