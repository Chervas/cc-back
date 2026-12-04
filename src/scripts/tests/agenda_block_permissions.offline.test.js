'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs'), vm = require('node:vm');
const D = require('sequelize');
const { createPersonalBlockScopes, checkPersonalBlockScopePermissions } = require('../../lib/personal-block-scope');
const membership = { rol_clinica: 'personaldeclinica', subrol_clinica: 'Administrativos' };
const auxiliaryMembership = { rol_clinica: 'personaldeclinica', subrol_clinica: 'Auxiliares y enfermeros', estado_invitacion: 'aceptada' };
const pendingAuxiliary = { ...auxiliaryMembership, estado_invitacion: 'pendiente' };
const moduleStub = { exports: {} };
const models = {
  UsuarioClinica: { findOne: async ({ where }) => {
    if (where.id_clinica !== 72) return null;
    const row = { 143: auxiliaryMembership, 144: pendingAuxiliary, 145: { ...auxiliaryMembership, rol_clinica: 'agencia' } }[where.id_usuario]
      || { ...membership, estado_invitacion: 'aceptada' };
    return (!where.rol_clinica || row.rol_clinica === where.rol_clinica)
      && where[D.Op.or].some(condition => condition.estado_invitacion === row.estado_invitacion) ? row : null;
  } },
  PatientDirectionProfile: { findOne: async () => null },
  Clinica: { findByPk: async () => ({ grupoClinicaId: 29 }) },
  AccessPolicyOverride: { findAll: async () => [] },
};
vm.runInNewContext(fs.readFileSync(require.resolve('../../lib/access-policy'), 'utf8'), {
  module: moduleStub, exports: moduleStub.exports,
  require: name => name === '../../models' ? models : name === 'sequelize' ? D
    : name === './role-helpers' ? { isGlobalAdmin: id => id === 1 }
      : require('../../../services/platform-audit/src/access-policy-contract'),
});
const policy = moduleStub.exports;
const source = fs.readFileSync(require.resolve('../../controllers/personal.controller'), 'utf8');
const start = source.indexOf('async function canManageAuxiliaryBlocksInClinic('), end = source.indexOf('\n\nfunction ', start);
const canEdit = vm.runInNewContext(source.slice(start, end) + '\ncanEditBloqueos;', {
  UsuarioClinica: models.UsuarioClinica,
  ACTIVE_STAFF_INVITATION_WHERE: { [D.Op.or]: [{ estado_invitacion: 'aceptada' }, { estado_invitacion: null }] },
  roleCodeFromMembership: policy.roleCodeFromMembership, canUserAccessFeature: policy.canUserAccessFeature,
});
const dependencies = {
  globalAdminCheck: id => id === 1,
  staffPivotCheck: async (id, cid) => id === 201 && [72, 73].includes(cid) || id === 200 && cid === 72,
  ownerPivotCheck: async id => id === 201,
  teamManageCheck: (id, cid) => policy.canUserAccessFeature({ actorId: id, featureKey: 'team.manage', clinicId: cid }),
  selfScheduleCheck: (id, cid) => policy.canUserAccessFeature({ actorId: id, featureKey: 'team.schedule.self.manage', clinicId: cid }),
  adminClinicIdsLoader: async () => [], targetClinicIdsLoader: async () => [72],
};

test('administrative staff retains local appointment/team/room-block permissions without overrides', async () => {
  assert.equal(policy.roleCodeFromMembership(membership), 'admin_staff');
  for (const featureKey of ['team.view', 'team.manage', 'team.schedule.self.manage', 'appointments.manage', 'clinic.settings.edit']) {
    assert.equal(await policy.canUserAccessFeature({ actorId: 142, featureKey, clinicId: 72 }), true, featureKey);
    assert.equal(await policy.canUserAccessFeature({ actorId: 142, featureKey, clinicId: 73 }), false, featureKey);
  }
  assert.equal(await canEdit(142, 200, 72, dependencies), true);
  assert.equal(await canEdit(142, 200, null, dependencies), false);
  assert.equal(await canEdit(142, 200, 73, dependencies), false);
});

test('local team managers can block a proprietor agenda without gaining global or other-clinic authority', async () => {
  assert.equal(await canEdit(142, 201, 72, dependencies), true);
  assert.equal(await canEdit(142, 201, null, dependencies), false);
  assert.equal(await canEdit(142, 201, 73, dependencies), false);
  assert.equal(await canEdit(142, 201, 72, { ...dependencies, teamManageCheck: async () => false }), false);
  assert.equal(await canEdit(142, 201, 72, { ...dependencies, staffPivotCheck: async () => false }), false);
  assert.equal(await canEdit(1, 201, 72, dependencies), true);
});

test('active auxiliaries can manage staff blocks in their own clinic without team, global or outside clinic permissions', async () => {
  assert.equal(await policy.canUserAccessFeature({ actorId: 143, featureKey: 'team.manage', clinicId: 72 }), false);
  assert.equal(await canEdit(143, 143, 72, dependencies), true);
  assert.equal(await canEdit(143, 201, 72, dependencies), true);
  assert.equal(await canEdit(143, 201, 73, dependencies), false);
  assert.equal(await canEdit(143, 202, 72, dependencies), false);
  assert.equal(await canEdit(143, 201, null, dependencies), false);
  assert.equal(await canEdit(144, 201, 72, dependencies), false);
  assert.equal(await canEdit(145, 201, 72, dependencies), false);
});

test('native permissions and create handler preserve conflict, global and shared clinic safeguards for auxiliaries', async () => {
  const native = {}; let created = [], conflict = null;
  let scopes = createPersonalBlockScopes([]);
  const canEditPersonalBlockScope = (actor, target, metadata) => checkPersonalBlockScopePermissions(metadata, clinic => canEdit(actor, target, clinic, dependencies));
  const context = { exports: native, console, DEFAULT_TIMEZONE: 'Europe/Madrid',
    canEditBloqueos: (actor, target, clinic) => canEdit(actor, target, clinic, dependencies),
    canAccessTargetPersonal: async () => true, getAccessibleClinicIdsForUser: async () => [72, 73],
    personalBlockScopeContext: async () => scopes, canEditPersonalBlockScope,
    pinPersonalBlockAccess: async (_req, actor, target, block) => canEditPersonalBlockScope(actor, target, scopes.metadata(block)),
    personalBlocksForActor: async (_actor, _target, rows) => rows,
    personalCalendarUndo: { sendUndoError: () => false }, sendPersonalScheduleTransferError: () => false, sendCalendarMutationError: () => false,
    parseIntOrNull: value => Number(value) || null, getClinicTimezoneById: async () => 'Europe/Madrid',
    buildPersonalBlockRange: () => ({ start: new Date('2030-01-01T09:00:00Z'), end: new Date('2030-01-01T10:00:00Z') }),
    normalizeBloqueoTipo: () => 'ausencia', normalizePersonalBlockRecurrence: () => ({ recurrente: 'none', recurrente_hasta: null }),
    findPersonalBlockAppointmentConflict: async () => conflict,
    withPersonalAvailabilityMutation: async (_req, _target, work) => work({}),
    DoctorBloqueo: { create: async values => { created.push(values); return { id: 900001, ...values }; } },
    serializeBloqueo: value => value, availabilityResponse: (_req, value) => value,
  };
  for (const name of ['getPersonalBloqueosPermissions', 'createPersonalBloqueo']) {
    const from = source.indexOf('exports.' + name + ' ='), to = source.indexOf('\nexports.', from + 10);
    vm.runInNewContext(source.slice(from, to), context);
  }
  const call = async (handler, req) => { let status = 200, body;
    await handler(req, { status(code) { status = code; return this; }, json(value) { body = value; } });
    return { status, body };
  };
  const req = { userData: { userId: 143 }, params: { id: '201' }, body: { clinica_id: 72, tipo: 'ausencia' } };
  const permissions = await call(native.getPersonalBloqueosPermissions, req);
  assert.equal(permissions.body.can_write_bloqueos, true);
  assert.equal(permissions.body.can_create_global_bloqueo, false);
  assert.deepEqual(Array.from(permissions.body.allowed_clinic_ids_for_bloqueos), [72]);
  assert.equal((await call(native.createPersonalBloqueo, req)).status, 201);
  assert.equal(created.length, 1); assert.equal(created[0].doctor_id, 201); assert.equal(created[0].clinica_id, 72);
  assert.equal(created[0].creado_por, 143); assert.equal(created[0].aplica_a_todas_clinicas, false);
  conflict = { id_cita: 900099 };
  assert.equal((await call(native.createPersonalBloqueo, req)).status, 409);
  assert.equal((await call(native.createPersonalBloqueo, { ...req, body: { clinica_id: 73 } })).status, 403);
  assert.equal((await call(native.createPersonalBloqueo, { ...req, body: {} })).status, 403);
  conflict = null;
  scopes = createPersonalBlockScopes([
    { id: 1, doctor_id: 201, clinica_id: 72, activo: true, shared_schedule_source_id: 1 },
    { id: 2, doctor_id: 201, clinica_id: 73, activo: true, shared_schedule_source_id: 1 },
  ]);
  assert.equal((await call(native.getPersonalBloqueosPermissions, req)).body.can_write_bloqueos, false);
  assert.equal((await call(native.createPersonalBloqueo, req)).status, 403);
  assert.equal(created.length, 1);
});
