'use strict';

// The director is assigned per clinic. The separate phone workflow may be off.
async function clinicPatientDirectors(db, clinicIds, transaction) {
  if (!clinicIds.length) return new Map();
  const profiles = await db.PatientDirectionProfile.findAll({
    where: { is_active: true }, attributes: ['user_id'],
    include: [
      { association: 'user', attributes: [], required: true, where: { estado_cuenta: 'activo' } },
      { association: 'clinicSettings', attributes: ['clinic_id'], required: true, where: { clinic_id: clinicIds } },
    ], raw: true, transaction,
  });
  return new Map(profiles.map(row => [Number(row['clinicSettings.clinic_id']), Number(row.user_id)]));
}

module.exports = { clinicPatientDirectors };
