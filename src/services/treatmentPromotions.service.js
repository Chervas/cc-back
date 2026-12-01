'use strict';

const { randomUUID } = require('node:crypto');
const { Op } = require('sequelize');
const { positiveInteger, payloadHash, boundedText } = require('../lib/treatmentPrograms.contract');
const { formatDateLocal, resolveClinicTimezone } = require('../lib/availability-calendar');
const { hash: canonicalHash } = require('../lib/cliniccloud-import/adapter');
const contract = require('../lib/treatment-promotion-contract');
const { bookingEntry } = require('../lib/booking-entry');
const { individualBookingEligible } = require('../lib/appointment-booking-catalog');
const { profileFromTreatment } = require('../lib/economicPriceProfile');
const { loadScopedTreatment } = require('./treatmentBookingProfile.service');
const { assessmentInCatalogue, proposeEntry, rejectIfAssessmentPending } = require('./bookingEntry.service');

const json = value => typeof value === 'string' ? JSON.parse(value) : value;

function createTreatmentPromotionsService({ db, programs, now = () => new Date() }) {
  const { Clinica, TreatmentPromotion } = db;

  async function clinicFor(clinicId, transaction, lock = false) {
    const clinic = await Clinica.findByPk(positiveInteger(clinicId, 'clinic_id'),
      { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
    if (!clinic) throw contract.invalid('promotion_clinic_not_found', 'Clínica no encontrada.', 404);
    return clinic;
  }

  async function baseFor(offer, clinic, transaction) {
    const clinicId = Number(clinic.id_clinica);
    let base;
    if (offer.base_kind === 'service') {
      const treatment = await loadScopedTreatment({ db, treatmentId: offer.base_id, clinic, transaction });
      const entry = bookingEntry(treatment);
      base = {
        id: offer.base_id, kind: 'service', name: treatment.nombre, entry_kind: entry?.kind || null,
        price: treatment.precio_base == null ? null : Number(treatment.precio_base),
        assessment_is_base: entry?.kind === 'assessment',
        assessment_id: entry?.kind === 'assessment' ? Number(treatment.id_tratamiento) : entry?.assessment_treatment_id || null,
        price_profile: profileFromTreatment(treatment),
        ready: individualBookingEligible(treatment, clinicId) && json(treatment.clinical_config)?.fiscal_mapping_pending !== true,
      };
    } else {
      const { item } = await programs.get({ id: offer.base_id, clinicId, transaction });
      if (item.kind !== offer.base_kind) throw contract.invalid('promotion_base_kind_mismatch', 'La ficha elegida tiene otro tipo de catálogo.');
      base = {
        id: item.id, kind: item.kind, name: item.name, version: item.version, appointment_count: item.summary.appointment_count,
        price: item.total_price, assessment_id: item.assessment_treatment_id || null, assessment_is_base: false,
        price_profile: item.price_profile,
        ready: item.purchase_enabled === true,
      };
    }
    if (base.assessment_id) {
      try {
        const assessment = await assessmentInCatalogue({ db, clinic, assessmentId: base.assessment_id, transaction });
        base.assessment_name = assessment.nombre;
        base.assessment_price = require('../lib/appointment-type-pricing').treatmentAppointmentPrice(assessment, 'primera_con_trat');
      } catch (error) {
        if (error.code !== 'booking_assessment_unavailable') throw error;
        base.ready = false;
      }
    }
    return base;
  }

  async function prepare(offer, clinic, transaction) {
    const base = await baseFor(offer, clinic, transaction);
    const issues = [];
    if (!base.ready) issues.push({ code: 'promotion_base_not_ready', message: 'Completa y activa la ficha base y su consulta de valoración antes de activar la promoción.' });
    let pricing = null;
    try { pricing = contract.pricing(offer, base); } catch (error) {
      if (error.statusCode !== 422) throw error;
      issues.push({ code: error.code, message: error.message });
    }
    return { base, pricing, issues };
  }

  function present(row, clinic) {
    const terms = json(row.terms);
    return {
      id: row.public_id, clinic_id: Number(row.clinic_id), version: Number(row.version_number),
      ...contract.definition(row), ...terms,
      availability: contract.availability(row, resolveClinicTimezone(clinic), now()),
    };
  }

  async function find(clinicId, id, transaction, lock) {
    const row = await TreatmentPromotion.findOne({
      where: { clinic_id: clinicId, public_id: contract.publicId(id) }, transaction,
      ...(lock ? { lock } : {}),
    });
    if (!row) throw contract.invalid('promotion_not_found', 'Promoción no encontrada en esta clínica.', 404);
    return row;
  }

  async function list({ clinicId, query = {} }) {
    const clinic = await clinicFor(clinicId);
    const page = query.page == null ? 1 : positiveInteger(query.page, 'página');
    const size = query.page_size == null ? 25 : Math.min(50, positiveInteger(query.page_size, 'tamaño de página'));
    const q = boundedText(query.q, 'búsqueda', 100);
    const today = formatDateLocal(now(), resolveClinicTimezone(clinic));
    const where = {
      clinic_id: clinicId,
      ...(String(query.booking) === 'true'
        ? { status: 'active', starts_on: { [Op.lte]: today }, ends_on: { [Op.gte]: today } } : {}),
      ...(q ? { name: { [Op.like]: '%' + q.replace(/[\\%_]/g, '\\$&') + '%' } } : {}),
    };
    const { rows, count } = await TreatmentPromotion.findAndCountAll({
      where, limit: size, offset: (page - 1) * size, order: [['name', 'ASC'], ['id', 'ASC']],
    });
    return { items: rows.map(row => present(row, clinic)), page, page_size: size, total: count };
  }

  async function preview({ clinicId, payload }) {
    const offer = contract.definition(payload);
    const clinic = await clinicFor(clinicId);
    return { item: { ...offer, ...await prepare(offer, clinic) } };
  }

  async function save({ clinicId, actorId, id, payload }) {
    const offer = contract.definition(payload);
    const request = id ? null : boundedText(payload.request_key, 'clave de solicitud', 100);
    const requestKey = request ? payloadHash([clinicId, actorId, request]) : null;
    const requestHash = requestKey ? payloadHash(offer) : null;
    return db.sequelize.transaction(async transaction => {
      const clinic = await clinicFor(clinicId, transaction, !id);
      if (requestKey) {
        const prior = await TreatmentPromotion.findOne({ where: { clinic_id: clinicId, request_key: requestKey }, transaction });
        if (prior) {
          if (prior.request_hash !== requestHash) throw contract.invalid('promotion_request_conflict', 'La solicitud anterior contiene otra promoción.', 409);
          return { item: present(prior, clinic) };
        }
      }
      const row = id ? await find(clinicId, id, transaction, transaction.LOCK.UPDATE) : null;
      if (row && positiveInteger(payload.expected_version, 'versión esperada') !== Number(row.version_number)) {
        throw contract.invalid('promotion_version_changed', 'La promoción ha cambiado. Ábrela de nuevo para revisar la última versión.', 409);
      }
      const terms = row && offer.status === 'archived' ? json(row.terms) : await prepare(offer, clinic, transaction);
      if (offer.status === 'active' && terms.issues.length) throw contract.invalid(terms.issues[0].code, terms.issues[0].message);
      const values = { ...offer, terms, updated_by: actorId, version_number: row ? Number(row.version_number) + 1 : 1 };
      const saved = row ? await row.update(values, { transaction }) : await TreatmentPromotion.create({
        ...values, clinic_id: clinicId, public_id: randomUUID(), created_by: actorId, request_key: requestKey, request_hash: requestHash,
      }, { transaction });
      return { item: present(saved, clinic), created: !row };
    });
  }

  async function quote({ clinic, id, version, transaction, lock = false }) {
    const row = await find(Number(clinic.id_clinica), id, transaction, lock && transaction?.LOCK.SHARE);
    if (version != null && Number(row.version_number) !== version) {
      throw contract.invalid('promotion_version_changed', 'La promoción ha cambiado. Vuelve a seleccionarla.', 409);
    }
    if (row.status !== 'active') throw contract.invalid('promotion_inactive', 'Esta promoción ya no está disponible.', 409);
    const timeZone = resolveClinicTimezone(clinic);
    contract.assertContractPeriod(row, timeZone, now());
    const offer = contract.definition(row);
    const current = await prepare(offer, clinic, transaction);
    if (current.issues.length || canonicalHash(current) !== canonicalHash(json(row.terms))) {
      throw contract.invalid('promotion_base_changed', 'La ficha base ha cambiado. Revisa y guarda de nuevo la promoción.', 409);
    }
    return Object.freeze({
      id: row.public_id, version: Number(row.version_number), name: row.name, benefit: row.benefit,
      starts_on: row.starts_on, ends_on: row.ends_on, redeem_until: row.redeem_until, time_zone: timeZone,
      base: current.base, ...current.pricing, currency: contract.CURRENCY,
    });
  }

  async function getQuote({ clinicId, id }) {
    return { item: await quote({ clinic: await clinicFor(clinicId), id }) };
  }

  async function bookingQuote({ clinic, patientId, treatmentId, startsAt, selection, transaction }) {
    const terms = await quote({ clinic, ...selection, transaction, lock: true });
    contract.assertUseDate(terms, startsAt, terms.time_zone);
    const basis = terms.base;
    const assessmentId = basis.assessment_is_base ? Number(basis.id) : basis.assessment_id;
    const entry = await proposeEntry({ db, clinic, assessmentId, patientId, transaction });
    const standaloneAssessment = basis.assessment_is_base;
    if (entry.state === 'assessment_pending') rejectIfAssessmentPending(entry);
    const assessment = standaloneAssessment || entry.state === 'assessment_required';
    const valid = assessment ? Number(treatmentId) === assessmentId
      : basis.kind === 'service' && Number(treatmentId) === Number(basis.id);
    if (!valid) throw contract.invalid('promotion_wrong_appointment', 'Vuelve a elegir la cita que corresponde a la promoción.', 409);
    return {
      ...terms, treatment_id: Number(treatmentId), stage: assessment ? 'assessment' : 'service',
      appointment_price: standaloneAssessment ? terms.price : assessment ? terms.assessment_price : terms.price,
    };
  }

  return { list, preview, save, getQuote, quote, bookingQuote };
}

module.exports = { createTreatmentPromotionsService };
for (const name of ['list', 'preview', 'save', 'getQuote', 'quote', 'bookingQuote']) {
  module.exports[name] = async input => {
    try {
      return await createTreatmentPromotionsService({
        db: require('../../models'), programs: require('./treatmentPrograms.service'),
      })[name](input);
    } catch (error) {
      if (error.original?.code === 'ER_NO_SUCH_TABLE' && /TreatmentPromotions/.test(error.original?.message || '')) {
        throw contract.invalid('promotion_schema_pending', 'El catálogo de promociones está pendiente de la actualización de este entorno.', 503);
      }
      throw error;
    }
  };
}
