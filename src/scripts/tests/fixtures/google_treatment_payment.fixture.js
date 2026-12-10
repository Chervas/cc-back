'use strict';

const assert = require('node:assert/strict');
const { Op } = require('sequelize');

function installTreatmentPaymentModels(models, appointment) {
  const budgetId = 212;
  const version = 3;
  const lineKey = 'treatment-line';
  const link = { budget_id: budgetId, event_type: 'appointment_linked', metadata: {
    appointment_id: appointment.id_cita, line_key: lineKey, budget_version: version,
  } };
  const scope = { clinic_id: appointment.clinica_id, patient_id: appointment.paciente_id };
  const state = { payments: [], duplicate: false };
  models.EconomicBudgetEvent = {
    findAll: async ({ where }) => where.metadata.appointment_id === appointment.id_cita
      ? state.duplicate ? [link, { ...link, budget_id: budgetId + 1 }] : [link]
      : [{ id: 8 }],
    findOne: async () => ({ version_number: version, event_type: 'accepted', metadata: { accepted_amount: 385 } }),
  };
  models.EconomicBudget = { findOne: async ({ where }) => {
    assert.equal(where.clinic_id, scope.clinic_id);
    assert.equal(where.patient_id, scope.patient_id);
    assert.equal(where.current_version, version);
    return { id: budgetId, status: 'accepted', accepted_amount: 385 };
  } };
  models.EconomicBudgetVersion = { findOne: async () => ({
    version_number: version, lines: [{ key: lineKey, treatment_id: appointment.tratamiento_id, quantity: 1, total: 385 }],
  }) };
  models.EconomicConceptAdjustment = { findOne: async () => null };
  models.EconomicFundingPart = { findAll: async () => state.payments.map(payment => ({ payment_id: payment.id, amount: payment.amount })) };
  models.EconomicPayment = { findAll: async ({ where }) => {
    assert.equal(where.clinic_id, scope.clinic_id);
    assert.equal(where.patient_id, scope.patient_id);
    assert.equal(where.budget_id, budgetId);
    assert.equal(where.budget_version, version);
    return state.payments.filter(payment => where.id[Op.in].includes(String(payment.id))
      && payment.status === where.status && payment.paidAt <= where.paid_at[Op.lte]);
  } };
  return state;
}

module.exports = { installTreatmentPaymentModels };
