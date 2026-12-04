'use strict';

const { hash } = require('./cliniccloud-import/adapter');
const { normalizeBookingProfile, bookingProfileDurationMinutes } = require('./booking-profile');

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

function bookingDefinitionHash(appointment) {
  return hash({
    key: appointment.key,
    treatment_ids: appointment.treatment_ids,
    offset_days: appointment.offset_days,
    profile: normalizeBookingProfile(appointment.booking_profile, { allowIncomplete: true }),
  });
}

// An operational correction is recorded by the operator on a programme
// revision. It matches the purchased itinerary without rewriting its price,
// included treatments, cadence or immutable commercial snapshot.
function applyBookingRevision(snapshot, amendment, version) {
  if (Number(amendment?.from_program_version) !== Number(snapshot.program_version)
    || !Array.isArray(amendment.appointments)
    || amendment.appointments.length !== snapshot.appointments.length) return null;
  const entries = new Map(amendment.appointments.map(item => [item.key, item]));
  if (entries.size !== snapshot.appointments.length || snapshot.appointments.some(appointment =>
    entries.get(appointment.key)?.previous_definition_sha256 !== bookingDefinitionHash(appointment))) return null;

  return {
    version,
    appointments: snapshot.appointments.map(appointment => {
      const booking_profile = normalizeBookingProfile(entries.get(appointment.key).booking_profile);
      return { ...appointment, booking_profile, duration_minutes: bookingProfileDurationMinutes(booking_profile) };
    }),
  };
}

async function loadBookingRevision({ db, snapshot, clinicId, transaction }) {
  if (snapshot.kind !== 'program' || !db.TreatmentProgram || !db.TreatmentProgramRevision) return null;
  const program = await db.TreatmentProgram.findOne({
    where: { public_id: snapshot.program_id, clinic_id: clinicId, status: 'active' },
    attributes: ['id', 'version_number'],
    transaction,
  });
  if (!program || Number(program.version_number) <= Number(snapshot.program_version)) return null;

  // Sequelize doubles the JSON path's dollar sign in fn() arguments on MySQL.
  // The SQL path is static. The purchased version still goes through where().
  const fromVersion = db.Sequelize.literal("JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.operational_booking_amendment.from_program_version'))");
  const revision = await db.TreatmentProgramRevision.findOne({
    where: {
      program_id: program.id,
      version_number: { [db.Sequelize.Op.gt]: snapshot.program_version, [db.Sequelize.Op.lte]: program.version_number },
      [db.Sequelize.Op.and]: db.Sequelize.where(fromVersion, String(Number(snapshot.program_version))),
    },
    order: [['version_number', 'DESC']],
    transaction,
  });
  return revision ? applyBookingRevision(snapshot, parse(revision.snapshot).operational_booking_amendment, Number(revision.version_number)) : null;
}

module.exports = { bookingDefinitionHash, applyBookingRevision, loadBookingRevision };
