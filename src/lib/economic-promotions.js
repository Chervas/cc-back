'use strict';

const contract = require('./treatment-promotion-contract');
const promotions = require('../services/treatmentPromotions.service');

function hasReferences(payload) {
  const lines = payload.lines || payload.lineas;
  return Array.isArray(lines) && lines.some(row => row?.promotion_id);
}

async function resolveLines(lines, { clinic, transaction, resolve = promotions.quote }) {
  if (!Array.isArray(lines) || lines.length > 500) return lines;
  const result = [];
  const used = new Set();
  for (const raw of lines) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      result.push(raw);
      continue;
    }
    const { promotion_id, promotion_version, promotion_snapshot, ...line } = raw;
    if (!promotion_id) {
      if (promotion_version || promotion_snapshot) throw contract.invalid('promotion_reference_required', 'Vuelve a elegir la promoción desde el catálogo.');
      result.push(line);
      continue;
    }
    const selection = contract.reference({ promotion_id, promotion_version });
    if (used.has(selection.id) || Number(line.quantity ?? line.cantidad) !== 1) {
      throw contract.invalid('promotion_budget_quantity', 'Añade la promoción una vez por presupuesto.');
    }
    used.add(selection.id);
    const terms = await resolve({ ...selection, clinic, transaction, lock: true });
    delete line.program_id;
    delete line.program_version;
    delete line.program_snapshot;
    delete line.entitlement_units;
    delete line.catalogoId;
    const { base } = terms;
    result.push({
      ...line,
      treatment_id: base.kind === 'service' ? Number(base.id) : null,
      ...(base.kind === 'service' ? {} : { program_id: base.id, program_version: base.version }),
      name: base.name, product_type: base.kind === 'service' ? 'treatment' : base.kind === 'voucher' ? 'voucher' : 'pack',
      quantity: 1, unit_price: terms.price, discount_percent: 0,
      description: 'Promoción · ' + terms.name,
      promotion_id: terms.id, promotion_version: terms.version, promotion_snapshot: terms,
    });
  }
  return result;
}

async function assertContractable(lines, { clinic, transaction, revalidate = false, keys, resolve = promotions.quote } = {}) {
  const selected = keys == null ? null : new Set(keys);
  for (const line of lines) {
    const terms = line.promotion_snapshot;
    if (!terms || selected && !selected.has(line.key)) continue;
    contract.assertContractPeriod(terms, terms.time_zone);
    if (revalidate) {
      const current = await resolve({ ...contract.reference(line), clinic, transaction, lock: !!transaction });
      if (current.price !== terms.price) throw contract.invalid('promotion_price_changed', 'Actualiza el presupuesto con el precio de la promoción.', 409);
    }
  }
}

function limitValidity(lines, desired) {
  let validUntil = desired;
  for (const line of lines) {
    const terms = line.promotion_snapshot;
    if (!terms) continue;
    const lastInstant = new Date(+contract.expiry({ redeem_until: terms.ends_on }, terms.time_zone) - 1);
    if (!validUntil || lastInstant < validUntil) validUntil = lastInstant;
  }
  return validUntil;
}

module.exports = { hasReferences, resolveLines, assertContractable, limitValidity };
