'use strict';

const keys = ['tone', 'context', 'promotions', 'guardrails', 'booking'];
const booleanFields = ['useClinicData', 'prioritizeEarliestBooking', 'allowLeadAppointmentOverlap'];
const longTextLimit = 120000;
const fail = (status, code) => Object.assign(new Error(code), { status, code });

function validate(input) {
  const { version, fields } = input || {};
  if (!Number.isSafeInteger(version) || version < 0 || !fields || typeof fields !== 'object' ||
      Array.isArray(fields) || Object.keys(fields).some(key => !keys.includes(key) && !booleanFields.includes(key)) ||
      booleanFields.some(key => Object.hasOwn(fields, key) && typeof fields[key] !== 'boolean') ||
      !keys.every(key => typeof fields[key] === 'string' && (['context', 'promotions'].includes(key)
        ? Array.from(fields[key]).length <= longTextLimit : fields[key].length <= 12000)) ||
      Object.keys(input).some(key => !['version', 'fields'].includes(key))) {
    throw fail(400, 'assistant_draft_invalid');
  }
}

function create(db) {
  async function clinicFor(clinicId, transaction) {
    const options = { attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'], raw: true };
    if (transaction) Object.assign(options, { transaction, lock: transaction.LOCK.UPDATE });
    const clinic = await db.Clinica.findByPk(clinicId, options);
    if (!clinic) throw fail(404, 'clinic_not_found');
    return clinic;
  }
  function present(clinic, row) {
    const fields = row ? row.fields : Object.fromEntries(keys.map(key => [key, '']));
    return { promotionCharacterLimit: longTextLimit, contextCharacterLimit: longTextLimit, clinicId: clinic.id_clinica, clinicName: clinic.nombre_clinica, version: row?.version || 0,
      fields, allowLeadOverlapFromInstructions: require('./leadAssistantOverlap.service').allowsLeadPair(fields.booking) };
  }
  async function read(clinicId) {
    const clinic = await clinicFor(clinicId);
    const [draft, openingHours] = await Promise.all([
      db.LeadAssistantDraft.findByPk(clinicId), require('./leadAssistantHours.service').readOpeningHours(db, clinic),
    ]);
    return { ...present(clinic, draft), openingHours };
  }
  async function save(clinicId, actorId, input) {
    validate(input);
    return db.sequelize.transaction(async transaction => {
      const clinic = await clinicFor(clinicId, transaction);
      const current = await db.LeadAssistantDraft.findByPk(clinicId, { transaction, lock: transaction.LOCK.UPDATE });
      if (input.version !== (current?.version || 0)) throw fail(409, 'assistant_draft_changed');
      const fields = { ...input.fields };
      for (const key of booleanFields) {
        if (!Object.hasOwn(fields, key) && typeof current?.fields?.[key] === 'boolean') fields[key] = current.fields[key];
      }
      const update = { version: input.version + 1, fields, updated_by: actorId, updated_at: new Date() };
      const row = current ? await current.update(update, { transaction })
        : await db.LeadAssistantDraft.create({ clinic_id: clinicId, ...update }, { transaction });
      return present(clinic, row);
    });
  }
  async function approve(clinicId, actorId, version) {
    if (!Number.isSafeInteger(version) || version < 1) throw fail(400, 'assistant_version_invalid');
    return db.sequelize.transaction(async transaction => {
      await clinicFor(clinicId, transaction);
      const draft = await db.LeadAssistantDraft.findByPk(clinicId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!draft || draft.version !== version) throw fail(409, 'assistant_draft_changed');
      if (!['tone', 'context', 'guardrails', 'booking'].every(key => draft.fields[key]?.trim())) {
        throw fail(409, 'assistant_draft_incomplete');
      }
      const where = { clinic_id: clinicId, version };
      const previous = await db.LeadAssistantPublication.findOne({ where, transaction });
      if (!previous) {
        await db.LeadAssistantPublication.create({
          ...where, fields: draft.fields, approved_by: actorId, approved_at: new Date(),
        }, { transaction });
      }
      return { clinicId, version };
    });
  }
  async function approvedVersion(clinicId) {
    const row = await db.LeadAssistantPublication.findOne({
      where: { clinic_id: clinicId }, attributes: ['version'], order: [['version', 'DESC']], raw: true,
    });
    return row?.version ?? null;
  }
  return { read, save, approve, approvedVersion };
}
module.exports = { create };
