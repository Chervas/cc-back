'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recoverSignedWebGoogleAccount } = require('../../services/webGoogleCampaignAccount.service');

function fixture() {
  const state = { reads: 0, groupId: 7, assignments: [{ customer_id: '1234567890', grupo_clinica_id: 7 }],
    accounts: [{ assignmentScope: 'group', grupoClinicaId: 7 }] };
  const input = {
    authentication: 'intake_config_hmac',
    config: { clinic_id: 66, assignment_scope: 'clinic', domains: ['fixture.example.test'] },
    clinicId: 66, pageUrl: 'https://fixture.example.test/cita/?oferta=ficticia', campaignId: '12345',
    click: { gclid: 'fictitious-click' }, consent: { marketing: true },
    models: {
      Clinica: { findByPk: async id => { assert.equal(id, 66); state.reads++; return { grupoClinicaId: state.groupId }; } },
      ExternalCampaignAssignment: { findAll: async ({ where, limit }) => {
        assert.deepEqual(where, { provider: 'google_ads', campaign_id: '12345', clinica_id: 66, status: 'active' });
        assert.equal(limit, 2);
        state.reads++;
        return state.assignments;
      } },
      ClinicGoogleAdsAccount: { findAll: async ({ where }) => {
        assert.deepEqual(where, { customerId: '1234567890', isActive: true });
        state.reads++;
        return state.accounts;
      } },
    },
  };
  return { input, state };
}

test('signed clinic and group sites recover only the exact active assignment and preserve consent', async () => {
  const { input, state } = fixture();
  assert.equal(await recoverSignedWebGoogleAccount(input), '1234567890');
  assert.equal(state.reads, 3);
  const consent = { marketing: true, ad_storage: 'granted', ad_user_data: 'denied' };
  const group = { ...input, config: { group_id: 7, assignment_scope: 'group', domains: input.config.domains }, consent };
  assert.equal(await recoverSignedWebGoogleAccount(group), '1234567890');
  assert.equal(consent.ad_user_data, 'denied');
  state.groupId = 8;
  assert.equal(await recoverSignedWebGoogleAccount(group), null);
});

test('unsigned, unconsented, foreign or clickless requests never look up the campaign', async () => {
  const { input, state } = fixture();
  for (const patch of [{ authentication: 'global_intake_secret' }, { consent: null }, { consent: { analytics: true } },
    { consent: { marketing: false } }, { consent: { marketing: true, ad_storage: 'denied' } }, { click: {} },
    { pageUrl: 'https://foreign.example.test/cita/' }, { pageUrl: 'http://fixture.example.test/' }, { clinicId: 65 }]) {
    assert.equal(await recoverSignedWebGoogleAccount({ ...input, ...patch }), null);
  }
  assert.equal(state.reads, 0);
});

test('ambiguous assignments, unrelated accounts and mismatched groups cannot supply an account', async () => {
  const { input, state } = fixture();
  const [assignment] = state.assignments;
  for (const assignments of [[], [assignment, { ...assignment, customer_id: '2345678901' }],
    [{ ...assignment, grupo_clinica_id: 8 }]]) {
    state.assignments = assignments;
    assert.equal(await recoverSignedWebGoogleAccount(input), null);
  }
  state.assignments = [assignment];
  for (const accounts of [[], [{ assignmentScope: 'group', grupoClinicaId: 8, clinicaId: 66 }],
    [{ assignmentScope: 'clinic', clinicaId: 65 }]]) {
    state.accounts = accounts;
    assert.equal(await recoverSignedWebGoogleAccount(input), null);
  }
});
