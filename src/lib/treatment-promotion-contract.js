'use strict';

const { domainError, boundedText, positiveInteger } = require('./treatmentPrograms.contract');
const { formatDateLocal, localDateTimeToUtc } = require('./availability-calendar');
const { addDays, normalizeDateOnly } = require('./personal-schedule-recurring');
const CURRENCY = 'EUR';

function invalid(code, message, status = 422) {
  return domainError(status, code, message);
}

function publicId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw invalid('promotion_id_invalid', 'Selecciona una promoción del catálogo.', 400);
  }
  return value.toLowerCase();
}

function day(value, label) {
  if (typeof value !== 'string' || !value || normalizeDateOnly(value) !== value) {
    throw invalid('promotion_date_invalid', 'Revisa ' + label + ' de la promoción.');
  }
  return value;
}

function decimal(value) {
  if (value == null || value === '') return null;
  const text = String(value);
  if (!['string', 'number'].includes(typeof value) || !/^\d{1,10}(?:\.\d{1,2})?$/.test(text)) {
    throw invalid('promotion_amount_invalid', 'Indica un importe con un máximo de dos decimales.');
  }
  return Number(text);
}

function definition(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalid('promotion_definition_invalid', 'Revisa los datos de la promoción.', 400);
  }
  const name = boundedText(payload?.name, 'nombre de la promoción', 100, true);
  const status = payload.status || 'draft';
  const { base_kind, benefit } = payload;
  if (!['draft', 'active', 'archived'].includes(status)
    || !['service', 'voucher', 'program'].includes(base_kind)
    || !['price', 'assessment', 'both'].includes(benefit)) {
    throw invalid('promotion_definition_invalid', 'Revisa el estado, la base y la ventaja de la promoción.');
  }
  const base_id = base_kind === 'service'
    ? String(positiveInteger(payload.base_id, 'servicio de base')) : publicId(payload.base_id);
  const starts_on = day(payload.starts_on, 'la fecha de inicio');
  const ends_on = day(payload.ends_on, 'la fecha de fin de contratación');
  const redeem_until = payload.redeem_until ? day(payload.redeem_until, 'la fecha límite de uso') : null;
  if (starts_on > ends_on || redeem_until && redeem_until < ends_on) {
    throw invalid('promotion_dates_out_of_order', 'El uso puede terminar el último día de contratación o después.');
  }
  const price_mode = benefit === 'assessment' ? null : payload.price_mode;
  if (benefit !== 'assessment' && !['final', 'percent'].includes(price_mode)) {
    throw invalid('promotion_price_mode_invalid', 'Elige precio final o porcentaje de descuento.');
  }
  const amount = price_mode ? decimal(payload.amount) : null;
  if (price_mode === 'percent' && amount !== null && (amount <= 0 || amount > 100)) {
    throw invalid('promotion_percent_invalid', 'El descuento debe ser mayor que 0 y como máximo del 100 %.');
  }
  return { name, status, base_kind, base_id, benefit, price_mode, amount, starts_on, ends_on, redeem_until };
}

function pricing(offer, basis) {
  const regular = decimal(basis.price);
  const free = offer.benefit !== 'price';
  if (free && !basis.assessment_id) {
    throw invalid('promotion_assessment_missing', 'La base necesita una consulta de valoración vinculada.');
  }
  if (offer.benefit === 'both' && basis.assessment_is_base) {
    throw invalid('promotion_assessment_is_base', 'Para una consulta de valoración individual, elige precio especial o valoración gratuita.');
  }
  // A separately bookable assessment may be free ahead of the plan. It does
  // not discount the base, even when both services share one budget.
  const assessmentOnly = free && basis.assessment_is_base;
  if (regular === null && !assessmentOnly) {
    throw invalid('promotion_regular_price_missing', 'Completa el precio habitual de la base en su ficha.');
  }
  let total = assessmentOnly ? 0 : regular;
  if (offer.benefit !== 'assessment') {
    if (offer.amount === null) throw invalid('promotion_amount_missing', 'Indica el precio o el descuento.');
    if (offer.price_mode === 'percent') {
      const cents = BigInt(Math.round(regular * 100));
      const basisPoints = BigInt(Math.round(offer.amount * 100));
      total = Number((cents * (10000n - basisPoints) + 5000n) / 10000n) / 100;
    } else {
      total = offer.amount;
    }
    if (total >= regular) throw invalid('promotion_price_not_lower', 'El precio promocional debe ser inferior al precio habitual.');
  }
  return {
    regular_price: regular,
    price: total,
    free_assessment: free,
    assessment_price: free ? 0 : decimal(basis.assessment_price),
  };
}

function availability(offer, timeZone, now = new Date()) {
  if (offer.status !== 'active') return offer.status;
  const today = formatDateLocal(now, timeZone);
  if (today < offer.starts_on) return 'scheduled';
  return today > offer.ends_on ? 'expired' : 'available';
}

function assertContractPeriod(offer, timeZone, now = new Date()) {
  if (availability({ ...offer, status: 'active' }, timeZone, now) !== 'available') {
    throw invalid('promotion_outside_contract_period', 'La promoción está fuera del plazo de contratación.', 409);
  }
}

function canUseAt(offer, start, timeZone = offer?.time_zone) {
  return !offer?.redeem_until || formatDateLocal(new Date(start), timeZone) <= offer.redeem_until;
}

function assertUseDate(offer, start, timeZone) {
  if (!canUseAt(offer, start, timeZone)) {
    throw invalid('promotion_outside_use_period', 'Elige una cita dentro del plazo de uso de la promoción.', 409);
  }
}

function expiry(offer, timeZone) {
  return offer?.redeem_until ? localDateTimeToUtc(addDays(offer.redeem_until, 1), '00:00:00', timeZone) : null;
}

function reference(payload) {
  try {
    return { id: publicId(payload.promotion_id), version: positiveInteger(payload.promotion_version, 'versión de la promoción') };
  } catch (error) {
    if (error.code !== 'program_invalid_input') throw error;
    throw invalid('promotion_version_invalid', 'Vuelve a elegir la versión de la promoción.', 400);
  }
}

function appointmentTerms(appointment) {
  const raw = appointment?.import_metadata;
  if (typeof raw !== 'string') return raw?.source_catalog_promotion || null;
  try { return JSON.parse(raw)?.source_catalog_promotion || null; } catch { return null; }
}

function assertAppointmentChange(previous, values) {
  const terms = appointmentTerms(previous);
  if (!terms) return;
  if (Number(previous.tratamiento_id) !== Number(values.tratamiento_id)
    || Number(previous.paciente_id) !== Number(values.paciente_id)
    || Number(previous.clinica_id) !== Number(values.clinica_id)) {
    throw invalid('promotion_appointment_identity_changed', 'La promoción está vinculada a esta cita y a este paciente.', 409);
  }
  if (+new Date(previous.inicio) !== +new Date(values.inicio)) assertUseDate(terms, values.inicio, terms.time_zone);
}

function acquiredAppointmentTerms(terms, treatmentId, price, stage = 'service') {
  return terms ? {
    id: terms.id, version: terms.version, name: terms.name, redeem_until: terms.redeem_until,
    time_zone: terms.time_zone, treatment_id: Number(treatmentId), appointment_price: price, stage,
  } : null;
}

module.exports = { CURRENCY, invalid, publicId, definition, pricing, availability, assertContractPeriod,
  canUseAt, assertUseDate, expiry, reference, appointmentTerms, assertAppointmentChange, acquiredAppointmentTerms };
