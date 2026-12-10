'use strict';

const { Op } = require('sequelize');
const { EVENT, allowedLine, linksFromEvents } = require('./budgetAppointmentLinks.service');
const { acceptedLines } = require('../lib/economic-concept-ledger');
const { GOOGLE_CRM_MILESTONE_MAX_AGE_MS } = require('../lib/google-appointment-milestone');

const RECHECK_MS = 6 * 3600000;
const TREATMENT_MAX_ATTEMPTS = Math.ceil(GOOGLE_CRM_MILESTONE_MAX_AGE_MS / RECHECK_MS) + 8;
const PAYMENT_PENDING = 'workspace_google_treatment_payment_pending';
const PAYMENT_CHANGED = 'workspace_google_treatment_payment_changed';

function waitForTreatmentPayment(occurredAt, now) {
  const lastCheck = +new Date(occurredAt) + GOOGLE_CRM_MILESTONE_MAX_AGE_MS - 60000;
  if (+now >= lastCheck) return { status: 'failed', retryable: false, error_message: PAYMENT_PENDING };
  return { status: 'waiting', nextAllowedAt: new Date(Math.min(+now + RECHECK_MS, lastCheck)), reason: PAYMENT_PENDING };
}

async function confirmedTreatmentValue(appointment, { models, occurredAt, valuationAt = occurredAt, transaction } = {}) {
  const { EconomicBudgetEvent, EconomicBudget, EconomicBudgetVersion, EconomicFundingPart,
    EconomicPayment, EconomicConceptAdjustment } = models;
  if (![EconomicBudgetEvent, EconomicBudget, EconomicBudgetVersion, EconomicFundingPart,
    EconomicPayment, EconomicConceptAdjustment].every(Boolean)) return null;
  const appointmentId = Number(appointment.id_cita);
  const scope = { clinic_id: Number(appointment.clinica_id), patient_id: Number(appointment.paciente_id) };
  const cutoff = new Date(valuationAt);
  if (!Number.isFinite(+cutoff) || ![appointmentId, ...Object.values(scope)].every(id => Number.isSafeInteger(id) && id > 0)) return null;
  const reads = { raw: true, transaction };
  const links = await EconomicBudgetEvent.findAll({ ...reads, where: { event_type: EVENT, metadata: { appointment_id: appointmentId } },
    attributes: ['budget_id', 'event_type', 'metadata'], limit: 2 });
  if (links.length !== 1) return null;
  const [link] = linksFromEvents(links);
  if (!link || link.appointment_id !== appointmentId || !link.line_key || !link.version) return null;
  const budgetId = links[0].budget_id;
  const budget = await EconomicBudget.findOne({ ...reads, where: { ...scope, id: budgetId, current_version: link.version,
    status: { [Op.in]: ['accepted', 'partially_accepted'] } }, attributes: ['id', 'status', 'accepted_amount'] });
  if (!budget) return null;
  const lineScope = { ...scope, budget_id: budgetId, budget_version: link.version, line_key: link.line_key };
  const [version, acceptance, lineLinks, adjustments, parts] = await Promise.all([
    EconomicBudgetVersion.findOne({ ...reads, where: { budget_id: budgetId, version_number: link.version }, attributes: ['lines', 'version_number'] }),
    EconomicBudgetEvent.findOne({ ...reads, where: { budget_id: budgetId, version_number: link.version,
      event_type: { [Op.in]: ['accepted', 'partially_accepted'] } }, order: [['id', 'DESC']],
    attributes: ['version_number', 'event_type', 'metadata'] }),
    EconomicBudgetEvent.findAll({ ...reads, where: { budget_id: budgetId, event_type: EVENT,
      metadata: { line_key: link.line_key, budget_version: link.version } }, attributes: ['id'], limit: 2 }),
    EconomicConceptAdjustment.findOne({ ...reads, where: lineScope, attributes: ['id'] }),
    EconomicFundingPart.findAll({ ...reads, where: { ...lineScope, source_kind: 'payment' },
      attributes: ['payment_id', 'amount'] }),
  ]);
  // Count only a paid single-session line tied exclusively to this appointment.
  const line = version ? acceptedLines(budget, version, acceptance ? [acceptance] : []).find(entry => entry.key === link.line_key) : null;
  if (!allowedLine(line, appointment) || Number(line.entitlement_units || line.quantity || 1) !== 1
    || line.program_snapshot || lineLinks.length !== 1 || adjustments || !parts.length) return null;
  const paymentIds = [...new Set(parts.map(part => String(part.payment_id)))];
  const payments = await EconomicPayment.findAll({ ...reads, where: { ...scope, budget_id: budgetId, budget_version: link.version,
    id: { [Op.in]: paymentIds }, status: 'confirmed', paid_at: { [Op.lte]: cutoff } }, attributes: ['id'] });
  const confirmedIds = new Set(payments.map(payment => String(payment.id)));
  const cents = parts.filter(part => confirmedIds.has(String(part.payment_id))).reduce((sum, part) => sum + Math.round(Number(part.amount) * 100), 0);
  const contracted = Math.round(Number(line.contracted_amount) * 100);
  return Number.isSafeInteger(cents) && cents > 0 && cents <= contracted
    ? { value: cents / 100, currency: 'EUR', value_provenance: 'payment', value_is_fallback: false } : null;
}

module.exports = { confirmedTreatmentValue, waitForTreatmentPayment, TREATMENT_MAX_ATTEMPTS, PAYMENT_PENDING, PAYMENT_CHANGED };
