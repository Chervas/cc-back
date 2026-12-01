'use strict';

const KINDS = new Set(['treatment', 'assessment', 'study', 'administrative']);

function invalid() {
  return Object.assign(new Error('Revisa el tipo de servicio y la consulta de valoración elegida.'), {
    code: 'booking_entry_invalid', status: 422, statusCode: 422,
  });
}

function optionalAssessmentId(value) {
  if (value == null) return null;
  if (!['number', 'string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value))
    || !Number.isSafeInteger(Number(value))) throw invalid();
  return Number(value);
}

function normalizeBookingEntry(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || !KINDS.has(value.kind)) throw invalid();
  const assessment = optionalAssessmentId(value.assessment_treatment_id);
  if (assessment && !['treatment', 'study'].includes(value.kind)) throw invalid();
  return { kind: value.kind, ...(assessment ? { assessment_treatment_id: assessment } : {}) };
}

function bookingEntry(treatment) {
  const value = treatment?.clinical_config;
  const config = typeof value === 'string' ? JSON.parse(value) : value;
  return normalizeBookingEntry(config?.booking_entry);
}

module.exports = { bookingEntry, normalizeBookingEntry, optionalAssessmentId };
