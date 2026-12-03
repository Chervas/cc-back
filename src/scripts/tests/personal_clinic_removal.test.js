'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../../controllers/personal.controller.js'), 'utf8');
const { Op } = require('sequelize');
function fixture({ admin = true, owner = false } = {}) {
    let sites = [10, 20], blocked, saves = 0;
    const tx = { LOCK: { UPDATE: 'UPDATE' } };
    const user = { save: async options => { assert.equal(options.transaction, tx); saves++; } };
    const db = {
        sequelize: { transaction: async (options, run) => {
            assert.equal(options.isolationLevel, 'READ COMMITTED');
            const original = [...sites];
            try { return await run(tx); } catch (error) { sites = original; throw error; }
        }},
        Usuario: { findByPk: async () => user }, Clinica: {},
        UsuarioClinica: {
            findAll: async () => [{ id_clinica: 10 }], findOne: async ({ where, transaction, lock }) => {
                assert.equal(transaction, tx); assert.equal(lock, tx.LOCK.UPDATE);
                const id = where.id_clinica;
                return sites.includes(id) ? { rol_clinica: owner ? 'propietario' : 'personaldeclinica', destroy: async () => { sites = sites.filter(site => site !== id); } } : null;
            },
            upsert: async (row, options) => { assert.equal(options.transaction, tx); sites.push(row.id_clinica); },
        },
        DoctorClinica: { findAll: async () => [], destroy: async ({where, transaction}) => {
            assert.equal(transaction, tx); if (where.clinica_id === blocked) throw Object.assign(Error('Revisa las citas'), { code: 'booking_calendar_conflict' });
        }},
        DoctorBloqueo: { destroy: async () => {} },
    };
    const context = { ...db, exports: {}, Op, console, STAFF_ROLES: ['personaldeclinica'], ACTIVE_STAFF_INVITATION_WHERE: {},
        isAdmin: () => admin, getStaffInvitationWhereForUser: () => ({}), canManagePersonalInClinic: () => true,
        canManageOwnerMembershipInClinic: () => admin, professionalTitlePatch: () => ({}),
        require: () => ({ guardCredentialMutation: async () => false }), withCalendarMutation: ({mutate, protectLegacyAppointments}) => {
            assert.equal(protectLegacyAppointments, true); return mutate();
        },
    };
    const update = source.slice(source.indexOf('exports.updatePersonalMember ='), source.indexOf('// Onboarding: búsqueda'));
    const unlink = source.slice(source.indexOf('class ClinicUnlinkError'), source.indexOf('exports.removeClinicCollaboration ='));
    vm.runInNewContext(update + '\n' + unlink, context);
    return { sites: () => sites, saves: () => saves, block: id => { blocked = id; }, async save(body) {
        const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
        await context.exports.updatePersonalMember({ userData: {userId:1}, params:{id:123}, body }, res);
        return res.statusCode;
    } };
}
test('PATCH conserva asignaciones omitidas y permite reintentar una baja específica', async () => {
    const f = fixture();
    assert.equal(await f.save({ clinicas: [] }), 200); assert.deepEqual(f.sites(), [10, 20]);
    for (let i = 0; i < 2; i++) assert.equal(await f.save({ removed_clinic_ids: [10] }), 200);
    assert.deepEqual(f.sites(), [20]);
});
test('un conflicto con citas revierte todas las bajas y conserva la ficha', async () => {
    const f = fixture(); f.block(20);
    assert.equal(await f.save({ removed_clinic_ids: [10, 20] }), 409);
    assert.deepEqual(f.sites(), [10, 20]); assert.equal(f.saves(), 0);
});
test('rechaza la baja fuera del ámbito y protege a los propietarios', async () => {
    const ordinary = fixture({ admin: false });
    assert.equal(await ordinary.save({ removed_clinic_ids: [20] }), 403);
    const protectedMember = fixture({ admin: false, owner: true });
    assert.equal(await protectedMember.save({ removed_clinic_ids: [10] }), 403);
    assert.deepEqual(protectedMember.sites(), [10, 20]);
});
test('rechaza una sede a la vez eliminada y reasignada y los ID mal formados', async () => {
    const f = fixture();
    for (const body of [{removed_clinic_ids:[10],clinicas:[{id_clinica:10}]},{removed_clinic_ids:[null]},{removed_clinic_ids:'10'}]) {
        assert.equal(await f.save(body), 400);
    }
    assert.deepEqual(f.sites(), [10, 20]);
});
