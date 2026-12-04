const { Op, fn, col, where } = require('sequelize');
const {
    Usuario,
    Clinica,
    ClinicaHorario,
    UsuarioClinica,
    DoctorClinica,
    DoctorHorario,
    DoctorHorarioExcepcion,
    DoctorBloqueo,
    DoctorBloqueoExcepcion,
    CitaPaciente,
    Paciente,
    Instalacion,
    Tratamiento,
    sequelize,
} = require('../../models');
const bcrypt = require('bcryptjs');
const {
    ADMIN_USER_IDS,
    STAFF_ROLES,
    ADMIN_ROLES,
    INVITABLE_ROLES,
    ROLES_CLINICA: ROLES_CLINICA_ARR,
    SUBROLES_CLINICA: SUBROLES_CLINICA_ARR,
    ESTADO_CUENTA: ESTADO_CUENTA_ARR,
    ESTADO_INVITACION: ESTADO_INVITACION_ARR,
    isGlobalAdmin,
    isStaffRole,
    isAdminRole,
    canManagePersonal: canManagePersonalHelper,
} = require('../lib/role-helpers');
const {
    canUserAccessFeature,
    getAccessibleClinicIdsForFeature,
    roleCodeFromMembership,
} = require('../lib/access-policy');
const personalPresenceService = require('../services/personalPresence.service');
const { withCalendarMutation, sendCalendarMutationError, assertDoctorIdentityMutable } = require('../services/appointmentCalendarMutation.service');
const withDoctorCalendarMutation = (doctorId, mutate) => withCalendarMutation({ protectLegacyAppointments: true, db: require('../../models'), doctorId, mutate });
const personalCalendarUndo = require('../services/personalCalendarUndo.service');
const scheduleSharing = require('../services/personalScheduleSharing.service');
const personalBlockScope = require('../lib/personal-block-scope');
const { professionalTitlePatch } = require('../lib/professional-title');
const scheduleDb = () => require('../../models');

async function personalBlockScopeContext(doctorId, transaction = null) {
    return personalBlockScope.loadPersonalBlockScopes({ db: scheduleDb(), doctorIds: [Number(doctorId)], transaction });
}
async function canEditPersonalBlockScope(actorId, doctorId, metadata) {
    return personalBlockScope.checkPersonalBlockScopePermissions(metadata, id => canEditBloqueos(actorId, doctorId, id));
}
function personalBlockPinState(block) {
    const row = block.toJSON ? block.toJSON() : block;
    const instant = value => value == null ? null : new Date(value).toISOString();
    return { id: Number(row.id), doctor_id: Number(row.doctor_id), clinica_id: row.clinica_id == null ? null : Number(row.clinica_id),
        aplica_a_todas_clinicas: row.aplica_a_todas_clinicas === true || row.aplica_a_todas_clinicas === 1,
        fecha_inicio: instant(row.fecha_inicio), fecha_fin: instant(row.fecha_fin),
        tipo: row.tipo || 'ausencia', motivo: row.motivo || '', recurrente: row.recurrente || 'none',
        recurrente_hasta: row.recurrente_hasta == null ? null : String(row.recurrente_hasta).slice(0,10) };
}
async function pinPersonalBlockAccess(req, actorId, doctorId, block) {
    const scopes = await personalBlockScopeContext(doctorId), metadata = scopes.metadata(block);
    if (!await canEditPersonalBlockScope(actorId, doctorId, metadata)) return false;
    const revision = scheduleDb().PersonalCalendarRevision
        ? await scheduleDb().PersonalCalendarRevision.findByPk(Number(doctorId)) : null;
    (req.personalBlockScopePins ||= []).push({ doctorId: Number(doctorId),
        block: { doctor_id: Number(doctorId), clinica_id: block.clinica_id ?? null,
            aplica_a_todas_clinicas: block.aplica_a_todas_clinicas === true || block.aplica_a_todas_clinicas === 1 },
        ...(Number.isSafeInteger(Number(block.id)) && Number(block.id)>0 ? { persistedState: personalBlockPinState(block) } : {}),
        metadata, revision: String(revision?.revision || '0') });
    return true;
}
async function validatePersonalBlockScopePins(req, transaction) {
    for (const pin of req.personalBlockScopePins || []) {
        // A SELECT may have returned an old Sequelize instance before the
        // revision was captured. Re-read the actual definition under the
        // doctor's calendar mutex; revision equality alone cannot prove that
        // the earlier row and ACL decision refer to that revision.
        const current = pin.persistedState ? await DoctorBloqueo.findOne({
            where: { id: pin.persistedState.id, doctor_id: pin.doctorId }, transaction,
            ...(transaction.LOCK?.UPDATE ? { lock: transaction.LOCK.UPDATE } : {}),
        }) : null;
        if (pin.persistedState && (!current || JSON.stringify(personalBlockPinState(current)) !== JSON.stringify(pin.persistedState)))
            rejectPersonalScheduleTransfer(409, { code: 'personal_block_scope_stale', message: 'El bloqueo ha cambiado. Actualiza la vista antes de guardar.' });
        const scopes = await personalBlockScopeContext(pin.doctorId, transaction), metadata = scopes.metadata(current || pin.block);
        const revision = scheduleDb().PersonalCalendarRevision
            ? await scheduleDb().PersonalCalendarRevision.findByPk(pin.doctorId, { transaction }) : null;
        if (JSON.stringify(metadata) !== JSON.stringify(pin.metadata) || String(revision?.revision || '0') !== pin.revision)
            rejectPersonalScheduleTransfer(409, { code: 'personal_block_scope_stale', message: 'El vínculo del bloqueo ha cambiado. Actualiza la vista antes de guardar.' });
        if (!await canEditPersonalBlockScope(Number(req.userData?.userId), pin.doctorId, metadata))
            rejectPersonalScheduleTransfer(403, { message: 'No tienes permiso para modificar el bloqueo en todas las clínicas vinculadas.' });
    }
}
function blockScopeFields(block) {
    return block?.scope ? { scope: block.scope, canonical_clinica_id: block.canonical_clinica_id ?? null,
        effective_clinic_ids: block.effective_clinic_ids || [], can_edit: block.can_edit === true,
        ...(block.motivo_redacted ? { motivo_redacted: true } : {}) } : {};
}
async function personalBlocksForActor(actorId, doctorId, blocks, { clinicId = null, scopes = null } = {}) {
    scopes ||= await personalBlockScopeContext(doctorId);
    const unrestricted = isAdmin(actorId) || Number(actorId) === Number(doctorId);
    const visible = unrestricted ? null : await getAccessibleClinicIdsForUser(actorId);
    const permissionCache = new Map();
    const permitted = metadata => {
        const key = JSON.stringify(metadata);
        if (!permissionCache.has(key)) permissionCache.set(key, canEditPersonalBlockScope(actorId, doctorId, metadata));
        return permissionCache.get(key);
    };
    const selected = Number.isFinite(Number(clinicId)) && clinicId != null ? scopes.filter(blocks, clinicId) : blocks;
    const output = [];
    for (const value of selected) {
        const row = value.toJSON ? value.toJSON() : value, metadata = scopes.metadata(row);
        if (!unrestricted && metadata.scope !== 'global' && !metadata.effective_clinic_ids.some(id => visible.includes(id))) continue;
        const privateReason = !unrestricted && row.clinica_id != null && !visible.includes(Number(row.clinica_id));
        output.push({ ...row, ...metadata, can_edit: await permitted(metadata),
            ...(privateReason ? { tipo: 'ausencia', motivo: '', motivo_redacted: true } : {}) });
    }
    return output;
}

async function scheduleSharingContext(doctorId, clinicId, transaction = null) {
    const dc = await DoctorClinica.findOne({ where: { doctor_id: Number(doctorId), clinica_id: Number(clinicId) },
        transaction, skipSharedScheduleProjection: true });
    if (!dc || dc.shared_schedule_source_id == null) return { dc, source: dc,
        memberRows: dc ? [dc] : [], clinicIds: [Number(clinicId)] };
    return await scheduleSharing.resolveEffectiveDoctorClinica({ db: scheduleDb(), doctorId: Number(doctorId),
        clinicId: Number(clinicId), transaction });
}

async function canEditSharedHorarios(actorId, doctorId, clinicId, transaction = null) {
    if (!await canEditHorarios(actorId, doctorId, clinicId)) return false;
    const context = await scheduleSharingContext(doctorId, clinicId, transaction);
    const clinicIds = context?.clinicIds?.length ? context.clinicIds : [Number(clinicId)];
    for (const memberId of clinicIds) if (!await canEditHorarios(actorId, doctorId, memberId)) return false;
    return true;
}

async function pinSharedScheduleAccess(req, actorId, doctorId, clinicId) {
    if (!await canEditSharedHorarios(actorId, doctorId, clinicId)) return false;
    const context = await scheduleSharingContext(doctorId, clinicId);
    const revision = scheduleDb().PersonalCalendarRevision
        ? await scheduleDb().PersonalCalendarRevision.findByPk(Number(doctorId)) : null;
    const pin = { doctorId: Number(doctorId), clinicId: Number(clinicId), revision: String(revision?.revision || '0'),
        sourceId: Number(context?.source?.id || context?.dc?.id || 0),
        clinicIds: (context?.clinicIds?.length ? context.clinicIds : [Number(clinicId)]).map(Number).sort((a, b) => a - b) };
    (req.personalSharedSchedulePins ||= []).push(pin);
    return true;
}

async function validateSharedSchedulePins(req, transaction) {
    for (const pin of req.personalSharedSchedulePins || []) {
        const context = await scheduleSharingContext(pin.doctorId, pin.clinicId, transaction);
        const ids = (context?.clinicIds?.length ? context.clinicIds : [pin.clinicId]).map(Number).sort((a, b) => a - b);
        const revision = scheduleDb().PersonalCalendarRevision
            ? await scheduleDb().PersonalCalendarRevision.findByPk(pin.doctorId, { transaction }) : null;
        if (String(revision?.revision || '0') !== pin.revision
            || Number(context?.source?.id || context?.dc?.id || 0) !== pin.sourceId || JSON.stringify(ids) !== JSON.stringify(pin.clinicIds)) {
            rejectPersonalScheduleTransfer(409, { code: 'personal_schedule_sharing_stale',
                message: 'El vínculo del horario ha cambiado. Actualiza la vista antes de guardar.' });
        }
        if (!await canEditSharedHorarios(Number(req.userData?.userId), pin.doctorId, pin.clinicId, transaction)) {
            rejectPersonalScheduleTransfer(403, { message: 'No tienes permiso para modificar el horario en todas las clínicas vinculadas.' });
        }
    }
}

async function ownedDoctorClinicaWhere(doctorId, clinicId, transaction = null) {
    const context = await scheduleSharingContext(doctorId, clinicId, transaction);
    return { doctor_id: Number(doctorId), ...(context?.source?.id
        ? { id: Number(context.source.id) } : { clinica_id: Number(clinicId) }) };
}

async function withPersonalAvailabilityMutation(req, doctorIds, mutate) {
    const result = await withCalendarMutation({ protectLegacyAppointments: true, db: require('../../models'),
        doctorIds: Array.isArray(doctorIds) ? doctorIds.map(Number) : [Number(doctorIds)],
        auditActor: require('../services/platformAudit.clinicalActions').requestActor(req),
        undoContext: { actorId: Number(req.userData?.userId) }, mutate: async transaction => {
            await validateSharedSchedulePins(req, transaction);
            await validatePersonalBlockScopePins(req, transaction);
            return mutate(transaction);
        } });
    if (result && Object.prototype.hasOwnProperty.call(result, 'value') && Object.prototype.hasOwnProperty.call(result, 'undo')) {
        req.personalAvailabilityUndo = result.undo; return result.value;
    }
    return result;
}
function availabilityResponse(req, payload = {}) {
    if (!req.personalAvailabilityUndo) return payload;
    return Array.isArray(payload) ? { horarios: payload, undo: req.personalAvailabilityUndo }
        : { ...payload, undo: req.personalAvailabilityUndo };
}

const {
    normalizeDateOnly,
    addDays,
    validateHorarioRecurrenceFields,
    buildHorarioExceptionMap,
    buildBloqueoExceptionMap,
    expandHorariosForDate,
    expandHorariosForRange,
    matchesHorarioOnDate,
    dayIndexFromDate,
    removedHorarioIntervals,
    horarioTransferFields,
} = require('../lib/personal-schedule-recurring');

const { buildDoctorBloqueoRowsForDate } = require('../lib/availability-calendar');

const DEFAULT_TIMEZONE = 'Europe/Madrid';
// Nota: columna DoctorBloqueos.tipo es STRING(32) (sin ENUM). Mantener lista alineada con el front.
const BLOQUEO_TIPOS = new Set(['vacaciones', 'enfermedad', 'ausencia', 'formacion', 'congreso', 'otro']);

function normalizeRecibeCitas(val, defaultValue = false) {
    if (val == null) return !!defaultValue;
    if (typeof val === 'boolean') return val;
    const normalized = String(val).trim().toLowerCase();
    if (['1', 'true', 'si', 'sí', 'yes'].includes(normalized)) return true;
    if (['0', 'false', 'no'].includes(normalized)) return false;
    return !!defaultValue;
}

function parseRecibeCitasInput(value) {
    if (value == null) return null;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'si', 'sí', 'yes'].includes(normalized)) return true;
    if (['0', 'false', 'no'].includes(normalized)) return false;
    return null;
}
const ESTADO_CUENTA = new Set(ESTADO_CUENTA_ARR);
const ESTADO_INVITACION = new Set(ESTADO_INVITACION_ARR);
const ROLES_CLINICA = new Set(ROLES_CLINICA_ARR);
const SUBROLES_CLINICA = new Set(SUBROLES_CLINICA_ARR);
const INVITE_RESEND_COOLDOWN_HOURS = Math.max(1, Number(process.env.INVITE_RESEND_COOLDOWN_HOURS || 4));
const INVITE_RESEND_COOLDOWN_MS = INVITE_RESEND_COOLDOWN_HOURS * 60 * 60 * 1000;
const GANTT_DAY_START_HM = '07:00';
const GANTT_DAY_END_HM = '22:00';

const UNAVAILABLE_REASONS = {
    CLINIC_CLOSED: 'CLINIC_CLOSED',
    ADVANCED_MISSING: 'ADVANCED_MISSING_CLINIC_SCHEDULE',
};

const isAdmin = (userId) => isGlobalAdmin(userId);
const ACTIVE_STAFF_INVITATION_WHERE = {
    [Op.or]: [
        { estado_invitacion: 'aceptada' },
        { estado_invitacion: null },
    ],
};
const PROVISIONAL_STAFF_INVITATION_WHERE = {
    [Op.or]: [
        { estado_invitacion: 'aceptada' },
        { estado_invitacion: 'pendiente' },
        { estado_invitacion: null },
    ],
};


function isMissingClinicaHorarioTableError(error) {
    if (!error) return false;
    const code = error?.original?.code || error?.parent?.code || error?.code;
    if (code === 'ER_NO_SUCH_TABLE') return true;
    const message = String(error?.original?.message || error?.message || '').toLowerCase();
    return message.includes('clinicahorarios') && (message.includes("doesn't exist") || message.includes('no such table'));
}

async function getAccessibleClinicIdsForUser(userId) {
    return getAccessibleClinicIdsForFeature({
        actorId: userId,
        featureKey: 'team.view',
    });
}

function parseBool(value) {
    if (value === true) return true;
    if (value === false) return false;
    const v = String(value || '').trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes';
}

function parseIntOrNull(value) {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

function parseDateOrNull(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function normalizeEmail(value) {
    if (value == null) return null;
    const email = String(value).trim().toLowerCase();
    if (!email || !email.includes('@')) return null;
    return email;
}

function normalizePhone(value) {
    if (value == null) return null;
    const digits = String(value).replace(/[^\d+]/g, '');
    return digits || null;
}

function normalizeTrimmed(value) {
    if (value == null) return null;
    const s = String(value).trim();
    return s || null;
}

function escapeLike(value) {
    return String(value).replace(/[\\%_]/g, '\\$&');
}

function escapeJsonString(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function maskEmail(value) {
    const email = normalizeEmail(value);
    if (!email) return null;
    const [local, domain] = email.split('@');
    if (!local || !domain) return null;
    if (local.length <= 2) {
        return `${local[0] || '*'}***@${domain}`;
    }
    return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

function maskPhone(value) {
    const phone = normalizePhone(value);
    if (!phone) return null;
    if (phone.length <= 4) return `***${phone.slice(-2)}`;
    return `${phone.slice(0, 2)}***${phone.slice(-2)}`;
}

function normalizeRolClinica(value, defaultValue = 'personaldeclinica') {
    if (value == null || String(value).trim() === '') {
        return defaultValue;
    }
    const rol = String(value).trim();
    if (!ROLES_CLINICA.has(rol)) return null;
    return rol;
}

function normalizeSubrolClinica(value) {
    if (value == null || String(value).trim() === '') {
        return null;
    }
    const subrol = String(value).trim();
    if (!SUBROLES_CLINICA.has(subrol)) return null;
    return subrol;
}

function normalizeEstadoCuenta(value, defaultValue = 'activo') {
    if (value == null || String(value).trim() === '') {
        return defaultValue;
    }
    const estado = String(value).trim().toLowerCase();
    if (!ESTADO_CUENTA.has(estado)) return null;
    return estado;
}

function normalizeEstadoInvitacion(value, defaultValue = 'aceptada') {
    if (value == null || String(value).trim() === '') {
        return defaultValue;
    }
    const estado = String(value).trim().toLowerCase();
    if (!ESTADO_INVITACION.has(estado)) return null;
    return estado;
}

async function isProvisionalUser(userId) {
    if (!Number.isFinite(Number(userId))) return false;
    const user = await Usuario.findByPk(Number(userId), {
        attributes: ['es_provisional'],
        raw: true,
    });
    return !!user?.es_provisional;
}

async function getStaffInvitationWhereForUser(userId) {
    return (await isProvisionalUser(userId))
        ? PROVISIONAL_STAFF_INVITATION_WHERE
        : ACTIVE_STAFF_INVITATION_WHERE;
}

function isOperationalStaffPivotForUser(userJson, pivot) {
    const estado = normalizeEstadoInvitacion(pivot?.estado_invitacion, 'aceptada') || 'aceptada';
    if (estado === 'aceptada') return true;
    return estado === 'pendiente' && !!userJson?.es_provisional;
}

function serializeOperationalStaffUser(userInstance) {
    const userJson = userInstance?.toJSON ? userInstance.toJSON() : userInstance;
    if (!userJson) return null;

    const clinicas = Array.isArray(userJson.Clinicas) ? userJson.Clinicas : [];
    userJson.Clinicas = clinicas.filter((clinica) =>
        isOperationalStaffPivotForUser(userJson, clinica?.UsuarioClinica)
    );

    return userJson.Clinicas.length ? userJson : null;
}

function getInviteResendRemainingMs(lastInvitedAt, now = new Date()) {
    if (!lastInvitedAt) return 0;
    const last = new Date(lastInvitedAt);
    if (!Number.isFinite(last.getTime())) return 0;
    const elapsed = now.getTime() - last.getTime();
    return Math.max(0, INVITE_RESEND_COOLDOWN_MS - elapsed);
}

function formatCooldownWindowLabel(ms) {
    const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours <= 0) return `${minutes} min`;
    if (minutes <= 0) return `${hours} h`;
    return `${hours} h ${minutes} min`;
}

function defaultDisponibilidadConfigFromSubrol(subrolClinica) {
    // Regla de producto:
    // - Doctores: visibles en agenda por defecto
    // - Resto del personal: no visibles en agenda por defecto
    if (subrolClinica === 'Doctores') {
        return { recibe_citas: true };
    }
    return { recibe_citas: false };
}

function parseClinicConfig(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (error) {
            return null;
        }
    }
    return null;
}

function isValidTimeZone(value) {
    if (!value || typeof value !== 'string') return false;
    try {
        Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
        return true;
    } catch (error) {
        return false;
    }
}

function resolveClinicTimezone(clinica) {
    const cfg = parseClinicConfig(clinica && clinica.configuracion);
    const candidates = [
        cfg && (cfg.timezone || cfg.timeZone || cfg.tz),
        clinica && (clinica.timezone || clinica.time_zone || clinica.tz),
    ];

    for (const candidate of candidates) {
        if (isValidTimeZone(candidate)) return candidate;
    }
    return DEFAULT_TIMEZONE;
}

function formatPartsInTimeZone(date, timeZone) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    }).formatToParts(date);

    const bag = {};
    parts.forEach((p) => {
        if (p.type !== 'literal') bag[p.type] = p.value;
    });

    return {
        year: Number(bag.year),
        month: Number(bag.month),
        day: Number(bag.day),
        hour: Number(bag.hour) === 24 ? 0 : Number(bag.hour),
        minute: Number(bag.minute),
        second: Number(bag.second),
    };
}

function offsetMinutesForTimeZone(date, timeZone) {
    const p = formatPartsInTimeZone(date, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((asUtc - date.getTime()) / 60000);
}

function normalizeHm(value) {
    if (value == null) return null;
    const raw = String(value).trim();
    const match = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!match) return null;
    const hh = match[1].padStart(2, '0');
    const mm = match[2];
    return `${hh}:${mm}`;
}

function localDateTimeToUtc(fechaLocal, timeValue, timeZone) {
    if (!fechaLocal || typeof fechaLocal !== 'string') return null;
    const d = fechaLocal.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!d) return null;

    const rawTime = String(timeValue || '').trim();
    const t = rawTime.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!t) return null;

    const year = Number(d[1]);
    const month = Number(d[2]);
    const day = Number(d[3]);
    const hour = Number(t[1]);
    const minute = Number(t[2]);
    const second = Number(t[3] || '00');

    const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    let ts = naiveUtc;
    for (let i = 0; i < 2; i++) {
        const offsetMin = offsetMinutesForTimeZone(new Date(ts), timeZone);
        ts = naiveUtc - offsetMin * 60000;
    }
    return new Date(ts);
}

function buildDateTime(dateOrIso, hm, fallbackHm, timeZone = DEFAULT_TIMEZONE) {
    if (!dateOrIso) return null;

    const raw = String(dateOrIso).trim();
    const hasExplicitTz = /[Zz]$|[+-]\d{2}:\d{2}$/.test(raw);
    const localMatch = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?$/);
    if (localMatch && !normalizeDateOnly(localMatch[1])) return null;

    if (hm) {
        const day = localMatch ? localMatch[1] : (hasExplicitTz ? toDay(raw, timeZone) : raw.slice(0, 10));
        return localDateTimeToUtc(day, `${hm}:00`, timeZone);
    }

    if (localMatch && !hasExplicitTz) {
        return localDateTimeToUtc(localMatch[1], localMatch[2] || `${fallbackHm || '00:00'}:00`, timeZone);
    }

    const parsed = parseDateOrNull(raw);
    if (parsed) return parsed;

    if (localMatch && fallbackHm) {
        return localDateTimeToUtc(localMatch[1], `${fallbackHm}:00`, timeZone);
    }

    if (raw.length === 10 && fallbackHm) {
        return localDateTimeToUtc(raw, `${fallbackHm}:00`, timeZone);
    }

    return null;
}

function buildPersonalBlockRange(body, timeZone, existing = null) {
    const startInput = body.fecha_inicio || body.fecha || (existing && toDay(existing.fecha_inicio, timeZone));
    let endInput = body.fecha_fin || body.fecha || (existing && toDay(existing.fecha_fin, timeZone));
    const noHours = [body.hora_inicio, body.hora_fin].every(value => value == null || value === '');
    const allDay = body.all_day === true || (!existing && body.all_day !== false && noHours
        && normalizeDateOnly(startInput) && normalizeDateOnly(endInput));
    if (allDay) {
        // Date-only end dates are inclusive in the form. Persist the next
        // local midnight, so a DST day and its final minute are fully covered.
        if (existing && !body.fecha_fin && !body.fecha && toHm(existing.fecha_fin, timeZone) === '00:00') {
            endInput = addDays(endInput, -1);
        }
        const first = normalizeDateOnly(startInput), last = normalizeDateOnly(endInput);
        if (!first || !last || last < first) return null;
        return { start: localDateTimeToUtc(first, '00:00:00', timeZone),
            end: localDateTimeToUtc(addDays(last, 1), '00:00:00', timeZone) };
    }
    const startHm = Object.prototype.hasOwnProperty.call(body, 'hora_inicio')
        ? normalizeHm(body.hora_inicio) : (existing ? toHm(existing.fecha_inicio, timeZone) : null);
    const endHm = Object.prototype.hasOwnProperty.call(body, 'hora_fin')
        ? normalizeHm(body.hora_fin) : (existing ? toHm(existing.fecha_fin, timeZone) : null);
    if ((Object.prototype.hasOwnProperty.call(body, 'hora_inicio') && !startHm)
        || (Object.prototype.hasOwnProperty.call(body, 'hora_fin') && !endHm)) return null;
    return { start: buildDateTime(startInput, startHm, '00:00', timeZone),
        end: buildDateTime(endInput, endHm, '23:59', timeZone) };
}

function normalizePersonalBlockRecurrence(body, existing, start, timeZone) {
    const recurrence = body.recurrente ?? existing?.recurrente ?? 'none';
    if (!['none', 'daily', 'weekly', 'monthly'].includes(recurrence)) return { error: 'recurrente inválido' };
    const rawUntil = Object.prototype.hasOwnProperty.call(body, 'recurrente_hasta')
        ? body.recurrente_hasta : existing?.recurrente_hasta;
    const until = rawUntil == null || rawUntil === '' ? null : normalizeDateOnly(rawUntil);
    if (rawUntil != null && rawUntil !== '' && !until) return { error: 'recurrente_hasta inválida' };
    if (recurrence === 'none') {
        if (Object.prototype.hasOwnProperty.call(body, 'recurrente_hasta') && until) return { error: 'recurrente_hasta requiere un bloqueo recurrente' };
        return { recurrente: recurrence, recurrente_hasta: null };
    }
    if (until && until < toDay(start, timeZone)) return { error: 'recurrente_hasta debe ser igual o posterior al inicio' };
    return { recurrente: recurrence, recurrente_hasta: until };
}

function toHm(dateValue, timeZone = DEFAULT_TIMEZONE) {
    const date = parseDateOrNull(dateValue);
    if (!date) return null;
    const p = formatPartsInTimeZone(date, timeZone);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function toDay(dateValue, timeZone = DEFAULT_TIMEZONE) {
    const date = parseDateOrNull(dateValue);
    if (!date) return null;
    const p = formatPartsInTimeZone(date, timeZone);
    return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

async function getClinicTimezoneById(clinicaId) {
    const id = Number(clinicaId);
    if (!Number.isFinite(id)) return DEFAULT_TIMEZONE;
    const clinica = await Clinica.findByPk(id, {
        attributes: ['id_clinica', 'configuracion'],
        raw: true,
    });
    return resolveClinicTimezone(clinica);
}

async function buildClinicTimezoneMap(clinicIds) {
    const ids = Array.from(new Set(
        (clinicIds || [])
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id))
    ));

    if (!ids.length) {
        return new Map();
    }

    const rows = await Clinica.findAll({
        where: { id_clinica: { [Op.in]: ids } },
        attributes: ['id_clinica', 'configuracion'],
        raw: true,
    });

    const map = new Map();
    rows.forEach((row) => {
        map.set(Number(row.id_clinica), resolveClinicTimezone(row));
    });
    return map;
}

function timezoneForClinicId(clinicaId, timezoneMap) {
    const id = Number(clinicaId);
    if (Number.isFinite(id) && timezoneMap && timezoneMap.has(id)) {
        return timezoneMap.get(id);
    }
    return DEFAULT_TIMEZONE;
}

function normalizeBloqueoTipo(value) {
    if (value == null || String(value).trim() === '') {
        return 'ausencia';
    }
    const tipo = String(value).trim().toLowerCase();
    if (!BLOQUEO_TIPOS.has(tipo)) {
        return null;
    }
    return tipo;
}

async function canManagePersonalInClinic(actorId, clinicaId) {
    if (isAdmin(actorId)) return true;
    return canManageTeamInClinic(actorId, clinicaId);
}

async function canManageOwnerMembershipInClinic(actorId, clinicaId) {
    if (isAdmin(actorId)) return true;
    return isOwnerPivot(actorId, clinicaId);
}

function invitationStateRank(value) {
    const estado = normalizeEstadoInvitacion(value, 'aceptada');
    if (estado === 'aceptada') return 4;
    if (estado === 'pendiente') return 3;
    if (estado === 'rechazada') return 2;
    if (estado === 'cancelada') return 1;
    return 0;
}

function pickBetterInvitationState(a, b) {
    return invitationStateRank(a) >= invitationStateRank(b) ? a : b;
}

function roleRank(value) {
    // Una fusión global nunca puede degradar un pivot de propietario a agencia.
    // Mantener rangos distintos también hace el resultado independiente del
    // orden principal/secundario elegido por el operador.
    if (value === 'propietario') return 4;
    if (value === 'agencia') return 3;
    if (value === 'personaldeclinica') return 2;
    if (value === 'paciente') return 1;
    return 0;
}

function pickBetterRole(a, b) {
    return roleRank(a) >= roleRank(b) ? a : b;
}

async function actorCanMergeUsers(actorId, primaryUserId, secondaryUserId) {
    if (isAdmin(actorId)) return true;
    const agencyClinicIds = await getAgencyClinicIdsForUser(actorId);
    if (!agencyClinicIds.length) return false;
    const agencySet = new Set(agencyClinicIds);

    const rows = await UsuarioClinica.findAll({
        where: {
            id_usuario: { [Op.in]: [Number(primaryUserId), Number(secondaryUserId)] },
            rol_clinica: { [Op.in]: STAFF_ROLES },
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_clinica'],
        raw: true,
    });
    const neededClinicIds = Array.from(new Set(
        rows
            .map((r) => Number(r.id_clinica))
            .filter((id) => Number.isFinite(id))
    ));
    if (!neededClinicIds.length) {
        return false;
    }
    return neededClinicIds.every((id) => agencySet.has(id));
}

async function findUserByEmailIncludingAlternatives(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return null;

    const altLike = `%"${escapeJsonString(normalized)}%"`;
    return Usuario.findOne({
        where: {
            [Op.or]: [
                { email_usuario: normalized },
                { emails_alternativos: { [Op.like]: altLike } },
            ],
        },
    });
}

async function ensureDoctorClinicaRow({
    userId,
    clinicaId,
    subrolClinica,
    activo,
    recibeCitas = null,
}) {
    const shouldUpdateActivo = typeof activo === 'boolean';
    return withDoctorCalendarMutation(Number(userId), async transaction => {
    const doctorClinica = await DoctorClinica.findOne({
        where: {
            doctor_id: Number(userId),
            clinica_id: Number(clinicaId),
        },
        transaction,
    });

    const defaultConfig = defaultDisponibilidadConfigFromSubrol(subrolClinica);
    const rolEnClinica = normalizeTrimmed(subrolClinica) || 'personal';
    const resolvedRecibeCitas = typeof recibeCitas === 'boolean'
        ? recibeCitas
        : defaultConfig.recibe_citas;

    if (!doctorClinica) {
        await DoctorClinica.create({
            doctor_id: Number(userId),
            clinica_id: Number(clinicaId),
            rol_en_clinica: rolEnClinica,
            recibe_citas: resolvedRecibeCitas,
            activo: shouldUpdateActivo ? !!activo : false,
        }, { transaction });
        return;
    }

    doctorClinica.rol_en_clinica = rolEnClinica;
    if (typeof recibeCitas === 'boolean') {
        doctorClinica.recibe_citas = recibeCitas;
    } else if (doctorClinica.recibe_citas == null) {
        doctorClinica.recibe_citas = defaultConfig.recibe_citas;
    }
    if (shouldUpdateActivo) {
        doctorClinica.activo = !!activo;
    }
    await doctorClinica.save({ transaction });
    });
}

async function canAccessTargetPersonal(actorId, targetUserId, clinicId) {
    if (isAdmin(actorId)) {
        return true;
    }

    if (Number(actorId) === Number(targetUserId)) {
        if (clinicId !== null && clinicId !== undefined && Number.isFinite(Number(clinicId))) {
            return canUserAccessFeature({
                actorId: Number(actorId),
                featureKey: 'team.view',
                clinicId: Number(clinicId),
            });
        }
        return (await getAccessibleClinicIdsForUser(actorId)).length > 0;
    }

    const actorClinicIds = await getAccessibleClinicIdsForUser(actorId);
    if (!actorClinicIds.length) {
        return false;
    }

    let allowedClinicIds = actorClinicIds;
    if (Number.isFinite(clinicId)) {
        if (!actorClinicIds.includes(clinicId)) {
            return false;
        }
        allowedClinicIds = [clinicId];
    }

    const targetInvitationWhere = await getStaffInvitationWhereForUser(targetUserId);
    const match = await UsuarioClinica.findOne({
        where: {
            id_usuario: Number(targetUserId),
            rol_clinica: { [Op.in]: STAFF_ROLES },
            id_clinica: { [Op.in]: allowedClinicIds },
            ...targetInvitationWhere,
        },
        attributes: ['id_clinica'],
        raw: true,
    });

    return !!match;
}

function serializeBloqueo(bloqueo, timeZone = DEFAULT_TIMEZONE) {
    const startDay = toDay(bloqueo.fecha_inicio, timeZone), endDay = toDay(bloqueo.fecha_fin, timeZone);
    const allDay = toHm(bloqueo.fecha_inicio, timeZone) === '00:00'
        && toHm(bloqueo.fecha_fin, timeZone) === '00:00' && endDay > startDay;
    return {
        id: bloqueo.id,
        id_usuario: bloqueo.doctor_id,
        personal_id: bloqueo.doctor_id,
        doctor_id: bloqueo.doctor_id,
        clinica_id: bloqueo.clinica_id ?? null,
        fecha_inicio: bloqueo.fecha_inicio,
        fecha_fin: bloqueo.fecha_fin,
        fecha: toDay(bloqueo.fecha_inicio, timeZone),
        timezone: timeZone,
        all_day: allDay,
        fecha_fin_dia: allDay ? addDays(endDay, -1) : endDay,
        hora_inicio: toHm(bloqueo.fecha_inicio, timeZone),
        hora_fin: toHm(bloqueo.fecha_fin, timeZone),
        motivo: bloqueo.motivo || '',
        tipo: bloqueo.tipo || 'ausencia',
        recurrente: bloqueo.recurrente || 'none',
        recurrente_hasta: normalizeDateOnly(bloqueo.recurrente_hasta),
        aplica_a_todas_clinicas: !!bloqueo.aplica_a_todas_clinicas,
        excepciones: Array.isArray(bloqueo.excepciones)
            ? bloqueo.excepciones.map((row) => serializeBloqueoExceptionRow(row))
            : [],
        created_at: bloqueo.created_at,
        updated_at: bloqueo.updated_at,
        ...blockScopeFields(bloqueo),
    };
}

function serializeHorarioExceptionRow(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        doctor_horario_id: Number(row.doctor_horario_id),
        fecha: normalizeDateOnly(row.fecha),
        cancelado: row.cancelado === true,
        hora_inicio_override: row.hora_inicio_override || null,
        hora_fin_override: row.hora_fin_override || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}

function serializeBloqueoExceptionRow(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        doctor_bloqueo_id: Number(row.doctor_bloqueo_id),
        fecha: normalizeDateOnly(row.fecha),
        cancelado: row.cancelado !== false,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}

function respondPresenceError(res, error, fallbackMessage) {
    const status = Number(error?.status || error?.statusCode || 500);
    return res.status(status >= 400 && status < 600 ? status : 500).json({
        message: error?.message || fallbackMessage,
        details: error?.details || null,
    });
}

exports.getPresenceToday = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }
        const workspace = await personalPresenceService.getPresenceWorkspace({
            actorId,
            query: req.query || {},
        });
        return res.json(workspace);
    } catch (error) {
        console.error('[personal.getPresenceToday] Error:', error);
        return respondPresenceError(res, error, 'Error al obtener presencia');
    }
};

exports.createPresenceEvent = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }
        const workspace = await personalPresenceService.createPresenceEvent({
            actorId,
            payload: req.body || {},
        });
        return res.status(201).json(workspace);
    } catch (error) {
        console.error('[personal.createPresenceEvent] Error:', error);
        return respondPresenceError(res, error, 'Error al registrar fichaje');
    }
};

exports.getPersonal = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const accessibleClinicIds = await getAccessibleClinicIdsForUser(actorId);

        const clinicaId = parseIntOrNull(req.query?.clinica_id ?? req.query?.clinic_id);
        const groupId = parseIntOrNull(req.query?.group_id ?? req.query?.grupo_id);
        const all = parseBool(req.query?.all);

        let targetClinicIds = [];

        if (all) {
            if (!isAdmin(actorId)) {
                return res.status(403).json({ message: 'Forbidden' });
            }
            targetClinicIds = accessibleClinicIds;
        } else if (groupId != null) {
            // No filtramos por pertenencia a grupo "propietario", solo por clinicas accesibles (no filtramos mas por falta de modelo de ownership)
            const clinicsInGroup = await Clinica.findAll({
                where: {
                    grupoClinicaId: groupId,
                    id_clinica: { [Op.in]: accessibleClinicIds },
                },
                attributes: ['id_clinica'],
                raw: true,
            });
            targetClinicIds = clinicsInGroup
                .map((c) => Number(c.id_clinica))
                .filter((id) => Number.isFinite(id));
        } else if (clinicaId != null) {
            if (!accessibleClinicIds.includes(clinicaId) && !isAdmin(actorId)) {
                return res.status(403).json({ message: 'Forbidden' });
            }
            targetClinicIds = [clinicaId];
        } else {
            // Evitar dumps enormes: para no-admin exigimos clinica_id; para admin permitimos (pero no recomendado)
            if (!isAdmin(actorId)) {
                return res.status(400).json({ message: 'clinica_id is required' });
            }
            targetClinicIds = accessibleClinicIds;
        }

        if (!targetClinicIds.length) {
            return res.json([]);
        }

        const users = await Usuario.findAll({
            attributes: { exclude: ['password_usuario'] },
            include: [
                {
                    model: Clinica,
                    as: 'Clinicas',
                    required: true,
                    where: {
                        id_clinica: { [Op.in]: targetClinicIds },
                    },
                    through: {
                        attributes: ['rol_clinica', 'subrol_clinica', 'estado_invitacion'],
                        where: {
                            rol_clinica: { [Op.in]: STAFF_ROLES },
                            ...PROVISIONAL_STAFF_INVITATION_WHERE,
                        },
                    },
                },
            ],
            order: [['nombre', 'ASC']],
        });

        const operationalUsers = users
            .map((user) => serializeOperationalStaffUser(user))
            .filter(Boolean);

        return res.json(operationalUsers);
    } catch (error) {
        console.error('[personal.getPersonal] Error:', error);
        return res.status(500).json({ message: 'Error retrieving personal', error: error.message });
    }
};

exports.getPersonalById = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const accessibleClinicIds = await getAccessibleClinicIdsForUser(actorId);

        const user = await Usuario.findByPk(targetUserId, {
            attributes: { exclude: ['password_usuario'] },
            include: [
                {
                    model: Clinica,
                    as: 'Clinicas',
                    required: true,
                    where: isAdmin(actorId)
                        ? undefined
                        : { id_clinica: { [Op.in]: accessibleClinicIds } },
                    through: {
                        attributes: ['rol_clinica', 'subrol_clinica', 'estado_invitacion'],
                        where: {
                            rol_clinica: { [Op.in]: STAFF_ROLES },
                            ...PROVISIONAL_STAFF_INVITATION_WHERE,
                        },
                    },
                },
            ],
        });

        const operationalUser = serializeOperationalStaffUser(user);

        if (!operationalUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.json(operationalUser);
    } catch (error) {
        console.error('[personal.getPersonalById] Error:', error);
        return res.status(500).json({ message: 'Error retrieving personal member', error: error.message });
    }
};

exports.updatePersonalMember = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        // Permisos:
        // - Admin: puede editar cualquiera
        // - Propietario: puede editar usuarios que pertenecen a alguna de sus clinicas (rol_clinica=propietario)
        const actorOwnerClinicRows = await UsuarioClinica.findAll({
            where: {
                id_usuario: actorId,
                rol_clinica: 'propietario',
                ...ACTIVE_STAFF_INVITATION_WHERE,
            },
            attributes: ['id_clinica'],
            raw: true,
        });
        const actorOwnerClinicIds = actorOwnerClinicRows
            .map((r) => Number(r.id_clinica))
            .filter((id) => Number.isFinite(id));

        const canEdit =
            isAdmin(actorId) ||
            actorOwnerClinicIds.length > 0;

        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        if (!isAdmin(actorId)) {
            // Verificar interseccion clinica entre actor propietario y usuario objetivo
            const targetInvitationWhere = await getStaffInvitationWhereForUser(targetUserId);
            const targetClinics = await UsuarioClinica.findAll({
                where: {
                    id_usuario: targetUserId,
                    id_clinica: { [Op.in]: actorOwnerClinicIds },
                    rol_clinica: { [Op.in]: STAFF_ROLES },
                    ...targetInvitationWhere,
                },
                attributes: ['id_clinica'],
                raw: true,
            });
            if (!targetClinics.length) {
                return res.status(403).json({ message: 'Forbidden' });
            }
        }

        if (Array.isArray(req.body.clinicas)
            && req.body.clinicas.some((row) => String(row?.subrol_clinica || '').trim() === 'Director de pacientes')) {
            return res.status(400).json({
                message: 'Director de pacientes se asigna desde Usuarios, no desde Personal.',
                code: 'patient_direction_is_not_clinic_staff',
            });
        }

        const user = await Usuario.findByPk(targetUserId);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        let titlePatch;
        try { titlePatch = professionalTitlePatch(req.body); }
        catch (error) { return res.status(400).json({ code: error.code, message: error.message }); }

        if (await require('../services/authCredentialMutationGuard.service').guardCredentialMutation(user, req.body, res)) return;

        const fieldsToUpdate = [
            'nombre',
            'apellidos',
            'email_usuario',
            'email_factura',
            'email_notificacion',
            'id_gestor',
            'notas_usuario',
            'telefono',
            'cargo_usuario',
            'cumpleanos',
            'isProfesional',
        ];

        for (const field of fieldsToUpdate) {
            if (req.body[field] !== undefined) {
                user[field] = req.body[field];
            }
        }
        Object.assign(user, titlePatch);

        if (req.body.password_usuario) {
            user.password_usuario = await bcrypt.hash(req.body.password_usuario, 8);
        }

        const removedClinics = req.body.removed_clinic_ids === undefined ? [] : req.body.removed_clinic_ids;
        if (!Array.isArray(removedClinics) || removedClinics.some(id => !Number.isSafeInteger(id) || id <= 0)
            || (Array.isArray(req.body.clinicas) && req.body.clinicas.some(row => removedClinics.includes(Number(row?.id_clinica))))) {
            return res.status(400).json({ message: 'Revisa las asignaciones de clínicas antes de guardar.' });
        }
        if (!isAdmin(actorId) && removedClinics.some(id => !actorOwnerClinicIds.includes(id))) {
            return res.status(403).json({ message: 'No puedes quitar la colaboración en esa clínica.' });
        }
        await sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
            for (const clinicaId of [...new Set(removedClinics)].sort((a, b) => a - b)) {
                await unlinkStaffInClinic({ actorId, targetUserId, clinicaId, ignoreMissing: true }, transaction);
            }
            await user.save({ transaction });

            // Actualizar pivot clinicas (sin borrar asignaciones fuera del scope)
            if (Array.isArray(req.body.clinicas)) {
                const allowedClinicIdsForPivot = isAdmin(actorId) ? null : actorOwnerClinicIds;

                for (const clinicaData of req.body.clinicas) {
                    const id_clinica = Number(clinicaData?.id_clinica);
                    if (!Number.isFinite(id_clinica)) continue;

                    if (allowedClinicIdsForPivot && !allowedClinicIdsForPivot.includes(id_clinica)) {
                        continue;
                    }

                    const rol = (clinicaData?.rol_clinica ? String(clinicaData.rol_clinica).trim() : 'paciente');
                    const subrol = (clinicaData?.subrol_clinica ? String(clinicaData.subrol_clinica).trim() : null);

                    await UsuarioClinica.upsert({
                        id_usuario: targetUserId,
                        id_clinica,
                        rol_clinica: rol,
                        subrol_clinica: subrol,
                    }, { transaction });
                }
            }
        });

        // Releer para devolver datos (y evitar filtrar contrasena)
        const updatedUser = await Usuario.findByPk(targetUserId, {
            attributes: { exclude: ['password_usuario'] },
            include: [
                {
                    model: Clinica,
                    as: 'Clinicas',
                    required: false,
                    through: { attributes: ['rol_clinica', 'subrol_clinica'] },
                },
            ],
        });

        return res.json({
            message: 'Usuario actualizado exitosamente',
            user: updatedUser,
        });
    } catch (error) {
        const rejection = clinicUnlinkRejection(error);
        if (rejection) return res.status(rejection.status).json(rejection.body);
        console.error('[personal.updatePersonalMember] Error:', error);
        return res.status(500).json({ message: 'Error updating personal member', error: error.message });
    }
};

// ────────────────────────────────────────────────────────────────
// Onboarding: búsqueda / invitación / reclamación
// ────────────────────────────────────────────────────────────────

// Compat legacy: /api/personal/search
exports.searchPersonal = async (req, res) => {
    try {
        const body = req.body || {};
        const actorId = Number(req.userData?.userId);

        let clinicaId = parseIntOrNull(body.clinica_id ?? body.id_clinica ?? body.clinic_id);
        if (!Number.isFinite(clinicaId) && Number.isFinite(actorId)) {
            const clinicIds = await getAccessibleClinicIdsForUser(actorId);
            clinicaId = clinicIds[0] || null;
        }

        const query = normalizeTrimmed(
            body.query
            || body.q
            || body.email
            || body.email_usuario
            || body.telefono
            || [body.nombre, body.apellidos].filter(Boolean).join(' '),
        );

        req.body = {
            ...body,
            query,
            clinica_id: clinicaId,
        };

        return exports.buscarPersonal(req, res);
    } catch (error) {
        console.error('[personal.searchPersonal.compat] Error:', error);
        return res.status(500).json({ message: 'Error searching personal', error: error.message });
    }
};

// Compat legacy: /api/personal/invite
exports.invitePersonal = async (req, res) => {
    try {
        const body = req.body || {};
        const idUsuario = parseIntOrNull(body.id_usuario ?? body.usuario_id ?? body.user_id);

        req.body = {
            ...body,
            clinica_id: parseIntOrNull(body.clinica_id ?? body.id_clinica ?? body.clinic_id),
            id_usuario: Number.isFinite(idUsuario) ? idUsuario : undefined,
            email_usuario: body.email_usuario ?? body.email,
        };

        return exports.invitarPersonal(req, res);
    } catch (error) {
        console.error('[personal.invitePersonal.compat] Error:', error);
        return res.status(500).json({ message: 'Error inviting personal', error: error.message });
    }
};

exports.claimProvisionalAccount = async (req, res) => {
    try {
        const email = normalizeEmail(req.body?.email_usuario ?? req.body?.email);
        const requestedUserId = parseIntOrNull(req.body?.id_usuario ?? req.body?.usuario_id ?? req.body?.user_id);
        const password = String(req.body?.password || '').trim();

        if (!email || password.length < 8) {
            return res.status(400).json({
                message: 'email and password (min 8 chars) are required',
            });
        }

        const user = await findUserByEmailIncludingAlternatives(email);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (Number.isFinite(requestedUserId) && Number(requestedUserId) !== Number(user.id_usuario)) {
            return res.status(403).json({ message: 'User mismatch for claim request' });
        }

        const estadoCuenta = normalizeEstadoCuenta(user.estado_cuenta, 'activo');
        if (estadoCuenta !== 'provisional') {
            return res.status(409).json({
                message: 'Account is not provisional',
                code: 'account_not_provisional',
            });
        }

        user.password_usuario = await bcrypt.hash(password, 8);
        user.estado_cuenta = 'activo';
        user.ultimo_login = new Date();
        await user.save({ fields: ['password_usuario', 'estado_cuenta', 'ultimo_login'] });

        return res.status(200).json({
            message: 'Account claimed successfully',
            user: {
                id_usuario: Number(user.id_usuario),
                estado_cuenta: 'activo',
            },
        });
    } catch (error) {
        console.error('[personal.claimProvisionalAccount] Error:', error);
        return res.status(500).json({ message: 'Error claiming provisional account', error: error.message });
    }
};

exports.getMyInvitations = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const rows = await UsuarioClinica.findAll({
            where: {
                id_usuario: actorId,
                estado_invitacion: 'pendiente',
                rol_clinica: { [Op.in]: STAFF_ROLES },
            },
            attributes: [
                'id_usuario',
                'id_clinica',
                'rol_clinica',
                'subrol_clinica',
                'estado_invitacion',
                'invitado_por',
                'fecha_invitacion',
            ],
            include: [
                {
                    model: Clinica,
                    as: 'Clinica',
                    required: false,
                    attributes: ['id_clinica', 'nombre_clinica', 'url_avatar'],
                },
                {
                    model: Usuario,
                    as: 'Invitador',
                    required: false,
                    attributes: ['id_usuario', 'nombre', 'apellidos', 'email_usuario', 'avatar'],
                },
            ],
            order: [['fecha_invitacion', 'DESC']],
        });

        return res.json({
            items: rows.map((row) => ({
                id_usuario: Number(row.id_usuario),
                clinica_id: Number(row.id_clinica),
                clinica_nombre: row.Clinica?.nombre_clinica || '',
                clinica_avatar: row.Clinica?.url_avatar || null,
                rol_clinica: row.rol_clinica,
                subrol_clinica: row.subrol_clinica || null,
                estado_invitacion: normalizeEstadoInvitacion(row.estado_invitacion, 'pendiente') || 'pendiente',
                fecha_invitacion: row.fecha_invitacion || null,
                invitado_por: row.invitado_por ? Number(row.invitado_por) : null,
                invitador: row.Invitador
                    ? {
                        id_usuario: Number(row.Invitador.id_usuario),
                        nombre: row.Invitador.nombre || '',
                        apellidos: row.Invitador.apellidos || '',
                        email_masked: maskEmail(row.Invitador.email_usuario),
                        avatar: row.Invitador.avatar || null,
                    }
                    : null,
            })),
        });
    } catch (error) {
        console.error('[personal.getMyInvitations] Error:', error);
        return res.status(500).json({ message: 'Error retrieving invitations', error: error.message });
    }
};

exports.acceptMyInvitation = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const clinicaId = parseIntOrNull(req.params?.clinicaId);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid clinicaId' });
        }

        const pivot = await UsuarioClinica.findOne({
            where: {
                id_usuario: actorId,
                id_clinica: clinicaId,
            },
        });
        if (!pivot) {
            return res.status(404).json({ message: 'Invitation not found' });
        }

        const estado = normalizeEstadoInvitacion(pivot.estado_invitacion, 'aceptada');
        if (estado !== 'pendiente' && estado !== 'rechazada') {
            return res.status(409).json({
                message: `Invitation is in state "${estado}" and cannot be accepted`,
                code: 'invitation_invalid_state',
            });
        }

        pivot.estado_invitacion = 'aceptada';
        await pivot.save({ fields: ['estado_invitacion', 'updated_at'] });

        await ensureDoctorClinicaRow({
            userId: actorId,
            clinicaId,
            subrolClinica: pivot.subrol_clinica,
            activo: true,
        });

        return res.status(200).json({
            message: 'Invitation accepted',
            clinica_id: clinicaId,
            estado_invitacion: 'aceptada',
        });
    } catch (error) {
        console.error('[personal.acceptMyInvitation] Error:', error);
        return res.status(500).json({ message: 'Error accepting invitation', error: error.message });
    }
};

exports.rejectMyInvitation = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const clinicaId = parseIntOrNull(req.params?.clinicaId);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid clinicaId' });
        }

        const pivot = await UsuarioClinica.findOne({
            where: {
                id_usuario: actorId,
                id_clinica: clinicaId,
            },
        });
        if (!pivot) {
            return res.status(404).json({ message: 'Invitation not found' });
        }

        const estado = normalizeEstadoInvitacion(pivot.estado_invitacion, 'aceptada');
        if (estado !== 'pendiente') {
            return res.status(409).json({
                message: `Invitation is in state "${estado}" and cannot be rejected`,
                code: 'invitation_invalid_state',
            });
        }

        await withDoctorCalendarMutation(actorId, async transaction => {
        pivot.estado_invitacion = 'rechazada';
        await pivot.save({ fields: ['estado_invitacion', 'updated_at'], transaction });
        const doctorClinica = await DoctorClinica.findOne({
            where: {
                doctor_id: actorId,
                clinica_id: clinicaId,
            },
        });
        if (doctorClinica) {
            doctorClinica.activo = false;
            await doctorClinica.save({ fields: ['activo', 'updated_at'], transaction });
        }
        });

        return res.status(200).json({
            message: 'Invitation rejected',
            clinica_id: clinicaId,
            estado_invitacion: 'rechazada',
        });
    } catch (error) {
        if (sendCalendarMutationError(error, res)) return;
        console.error('[personal.rejectMyInvitation] Error:', error);
        return res.status(500).json({ message: 'Error rejecting invitation', error: error.message });
    }
};

exports.cancelInvitation = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = parseIntOrNull(req.params?.id);
        const clinicaId = parseIntOrNull(req.params?.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid params' });
        }

        const canManage = await canManagePersonalInClinic(actorId, clinicaId);
        if (!canManage) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const pivot = await UsuarioClinica.findOne({
            where: {
                id_usuario: targetUserId,
                id_clinica: clinicaId,
            },
        });
        if (!pivot) {
            return res.status(404).json({ message: 'Invitation not found' });
        }

        const estado = normalizeEstadoInvitacion(pivot.estado_invitacion, 'aceptada');
        if (estado !== 'pendiente') {
            return res.status(409).json({
                message: `Invitation is in state "${estado}" and cannot be cancelled`,
                code: 'invitation_invalid_state',
            });
        }

        await withDoctorCalendarMutation(targetUserId, async transaction => {
        pivot.estado_invitacion = 'cancelada';
        await pivot.save({ fields: ['estado_invitacion', 'updated_at'], transaction });
        const doctorClinica = await DoctorClinica.findOne({
            where: {
                doctor_id: targetUserId,
                clinica_id: clinicaId,
            },
        });
        if (doctorClinica) {
            doctorClinica.activo = false;
            await doctorClinica.save({ fields: ['activo', 'updated_at'], transaction });
        }
        });

        return res.status(200).json({
            message: 'Invitation cancelled',
            id_usuario: targetUserId,
            clinica_id: clinicaId,
            estado_invitacion: 'cancelada',
        });
    } catch (error) {
        if (sendCalendarMutationError(error, res)) return;
        console.error('[personal.cancelInvitation] Error:', error);
        return res.status(500).json({ message: 'Error cancelling invitation', error: error.message });
    }
};

class ClinicUnlinkError extends Error {
    constructor(status, message, { code } = {}) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function clinicUnlinkRejection(error) {
    if (error instanceof ClinicUnlinkError) return { status: error.status, body: { message: error.message, code: error.code } };
    if (/^booking_calendar_/.test(error.code || '')) return { status: 409, body: { message: error.message, code: error.code, details: error.details } };
    return null;
}

async function removeClinicCollaborationInternal(params) {
    try {
        await sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, transaction => unlinkStaffInClinic(params, transaction));
        return { status: 200, body: { message: 'Collaboration removed successfully', id_usuario: params.targetUserId, clinica_id: params.clinicaId } };
    } catch (error) {
        const rejection = clinicUnlinkRejection(error);
        if (rejection) return rejection;
        console.error('[personal.removeClinicCollaboration] Error:', error);
        return { status: 500, body: { message: 'Error removing clinic collaboration', error: error.message } };
    }
}

async function unlinkStaffInClinic({ actorId, targetUserId, clinicaId, allowSelf = false, ignoreMissing = false }, transaction) {
    if (!Number.isFinite(actorId)) throw new ClinicUnlinkError(401, 'Auth failed!');
    if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) throw new ClinicUnlinkError(400, 'Invalid params');

    const isSelf = actorId === targetUserId;
    if (!(allowSelf && isSelf)) {
        if (!(await canManagePersonalInClinic(actorId, clinicaId))) throw new ClinicUnlinkError(403, 'Forbidden');
        if (!isAdmin(actorId) && isSelf) {
            throw new ClinicUnlinkError(409, 'No puedes eliminar tu propia colaboración desde esta acción.', { code: 'self_unlink_forbidden' });
        }
    }

    const pivot = await UsuarioClinica.findOne({
        where: { id_usuario: targetUserId, id_clinica: clinicaId, rol_clinica: { [Op.in]: STAFF_ROLES } },
        transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!pivot) {
        if (ignoreMissing) return;
        throw new ClinicUnlinkError(404, 'Collaboration not found');
    }
    if (pivot.rol_clinica === 'propietario' && !(await canManageOwnerMembershipInClinic(actorId, clinicaId))) {
        throw new ClinicUnlinkError(403, 'No puedes eliminar a un propietario de la clínica.', { code: 'owner_unlink_forbidden' });
    }

    await withCalendarMutation({
        protectLegacyAppointments: true, db: require('../../models'), doctorId: targetUserId, transaction,
        mutate: async () => {
            const doctorClinicaRows = await DoctorClinica.findAll({
                where: { doctor_id: targetUserId, clinica_id: clinicaId },
                attributes: ['id'],
                transaction,
            });
            const doctorClinicaIds = doctorClinicaRows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id));

            if (doctorClinicaIds.length) {
                await DoctorHorario.destroy({
                    where: { doctor_clinica_id: { [Op.in]: doctorClinicaIds } },
                    transaction,
                });
            }

            await DoctorClinica.destroy({
                where: { doctor_id: targetUserId, clinica_id: clinicaId },
                transaction,
            });

            await DoctorBloqueo.destroy({
                where: { doctor_id: targetUserId, clinica_id: clinicaId },
                transaction,
            });

            await pivot.destroy({ transaction });
        },
    });
}

exports.removeClinicCollaboration = async (req, res) => {
    const actorId = Number(req.userData?.userId);
    const targetUserId = parseIntOrNull(req.params?.id);
    const clinicaId = parseIntOrNull(req.params?.clinicaId);
    const result = await removeClinicCollaborationInternal({
        actorId,
        targetUserId,
        clinicaId,
        allowSelf: false,
    });
    return res.status(result.status).json(result.body);
};

exports.leaveMyClinicCollaboration = async (req, res) => {
    const actorId = Number(req.userData?.userId);
    const clinicaId = parseIntOrNull(req.params?.clinicaId);
    const result = await removeClinicCollaborationInternal({
        actorId,
        targetUserId: actorId,
        clinicaId,
        allowSelf: true,
    });
    return res.status(result.status).json(result.body);
};

exports.mergePersonalAccounts = async (req, res) => {
    const transaction = await sequelize.transaction({ isolationLevel: 'READ COMMITTED' });
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            await transaction.rollback();
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const principalUserId = parseIntOrNull(req.body?.principal_user_id);
        const secondaryUserId = parseIntOrNull(req.body?.secondary_user_id);

        if (!Number.isFinite(principalUserId) || !Number.isFinite(secondaryUserId) || principalUserId === secondaryUserId) {
            await transaction.rollback();
            return res.status(400).json({ message: 'principal_user_id and secondary_user_id are required and must be different' });
        }

        const canMerge = await actorCanMergeUsers(actorId, principalUserId, secondaryUserId);
        if (!canMerge) {
            await transaction.rollback();
            return res.status(403).json({ message: 'Forbidden' });
        }

        const [principal, secondary] = await Promise.all([
            Usuario.findByPk(principalUserId, { transaction }),
            Usuario.findByPk(secondaryUserId, { transaction }),
        ]);
        if (!principal || !secondary) {
            await transaction.rollback();
            return res.status(404).json({ message: 'One or both users not found' });
        }

        await assertDoctorIdentityMutable({ db: require('../../models'), doctorIds: [principalUserId, secondaryUserId], transaction });
        const secondaryPivotRows = await UsuarioClinica.findAll({
            where: { id_usuario: secondaryUserId },
            transaction,
        });
        for (const row of secondaryPivotRows) {
            const existing = await UsuarioClinica.findOne({
                where: {
                    id_usuario: principalUserId,
                    id_clinica: row.id_clinica,
                },
                transaction,
            });

            if (!existing) {
                row.id_usuario = principalUserId;
                await row.save({ transaction });
                continue;
            }

            existing.rol_clinica = pickBetterRole(existing.rol_clinica, row.rol_clinica);
            existing.subrol_clinica = existing.subrol_clinica || row.subrol_clinica || null;
            existing.estado_invitacion = pickBetterInvitationState(existing.estado_invitacion, row.estado_invitacion);
            existing.invitado_por = existing.invitado_por || row.invitado_por || null;
            existing.fecha_invitacion = existing.fecha_invitacion || row.fecha_invitacion || null;
            await existing.save({ transaction });
            await row.destroy({ transaction });
        }

        const secondaryDoctorClinicas = await DoctorClinica.findAll({
            where: { doctor_id: secondaryUserId },
            transaction,
        });
        for (const row of secondaryDoctorClinicas) {
            const existing = await DoctorClinica.findOne({
                where: {
                    doctor_id: principalUserId,
                    clinica_id: row.clinica_id,
                },
                transaction,
            });

            if (!existing) {
                row.doctor_id = principalUserId;
                await row.save({ transaction });
                continue;
            }

            await DoctorHorario.update(
                { doctor_clinica_id: existing.id },
                {
                    where: { doctor_clinica_id: row.id },
                    transaction,
                }
            );

            existing.activo = !!(existing.activo || row.activo);
            existing.recibe_citas = normalizeRecibeCitas(
                existing.recibe_citas || row.recibe_citas,
                false,
            );
            existing.rol_en_clinica = existing.rol_en_clinica || row.rol_en_clinica || null;
            await existing.save({ transaction });

            await row.destroy({ transaction });
        }

        await DoctorBloqueo.update(
            { doctor_id: principalUserId },
            {
                where: { doctor_id: secondaryUserId },
                transaction,
            }
        );

        await CitaPaciente.update(
            { doctor_id: principalUserId },
            {
                where: { doctor_id: secondaryUserId },
                transaction,
            }
        );

        const principalAlt = Array.isArray(principal.emails_alternativos)
            ? principal.emails_alternativos.map((e) => normalizeEmail(e)).filter(Boolean)
            : [];
        const extraEmails = [secondary.email_usuario]
            .concat(Array.isArray(secondary.emails_alternativos) ? secondary.emails_alternativos : [])
            .map((e) => normalizeEmail(e))
            .filter(Boolean);
        const altSet = new Set([...principalAlt, ...extraEmails].filter((e) => e && e !== normalizeEmail(principal.email_usuario)));
        principal.emails_alternativos = Array.from(altSet);
        await principal.save({ fields: ['emails_alternativos', 'updated_at'], transaction });

        const nowStamp = Date.now();
        const fallbackMail = `merged+${secondaryUserId}.${nowStamp}@invalid.local`;
        secondary.estado_cuenta = 'suspendido';
        secondary.email_usuario = fallbackMail;
        secondary.password_usuario = null;
        secondary.email_notificacion = null;
        secondary.email_factura = null;
        secondary.notas_usuario = `${secondary.notas_usuario ? `${secondary.notas_usuario}\n` : ''}[MERGED] Migrada a usuario ${principalUserId} el ${new Date().toISOString()} por actor ${actorId}`;
        await secondary.save({
            fields: [
                'estado_cuenta',
                'email_usuario',
                'password_usuario',
                'email_notificacion',
                'email_factura',
                'notas_usuario',
                'updated_at',
            ],
            transaction,
        });

        // The identity guard holds both calendar mutexes. Invalidate edits
        // validated before this merge, including independent calendars.
        await personalCalendarUndo.bumpRevisions({ db: scheduleDb(),
            doctorIds: [principalUserId, secondaryUserId], transaction });
        await transaction.commit();

        return res.status(200).json({
            message: 'Accounts merged successfully',
            principal_user_id: principalUserId,
            secondary_user_id: secondaryUserId,
        });
    } catch (error) {
        await transaction.rollback();
        if (sendCalendarMutationError(error, res)) return;
        console.error('[personal.mergePersonalAccounts] Error:', error);
        return res.status(500).json({ message: 'Error merging accounts', error: error.message });
    }
};

// ────────────────────────────────────────────────────────────────
// Bloqueos permissions (server-truth)
// ────────────────────────────────────────────────────────────────

exports.getPersonalBloqueosPermissions = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canAccess = await canAccessTargetPersonal(actorId, targetUserId, null);
        if (!canAccess) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const canCreateGlobal = await canEditBloqueos(actorId, targetUserId, null);
        const targetClinicIds = await getAccessibleClinicIdsForUser(targetUserId);

        const scopes = await personalBlockScopeContext(targetUserId);
        const decisions = await Promise.all(targetClinicIds.map(async (clinicId) => ({
            clinicId,
            allowed: await canEditPersonalBlockScope(actorId, targetUserId,
                scopes.metadata({ doctor_id: targetUserId, clinica_id: clinicId })),
        })));
        const allowedClinicIds = decisions.filter(decision => decision.allowed).map(decision => decision.clinicId);

        return res.json({
            can_write_bloqueos: allowedClinicIds.length > 0 || !!canCreateGlobal,
            can_create_global_bloqueo: !!canCreateGlobal,
            allowed_clinic_ids_for_bloqueos: allowedClinicIds,
        });
    } catch (error) {
        if (sendPersonalScheduleTransferError(error, res)) return;
        console.error('[personal.getPersonalBloqueosPermissions] Error:', error);
        return res.status(500).json({ message: 'Error retrieving bloqueos permissions', error: error.message });
    }
};

exports.getPersonalBloqueosPermissionsForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.getPersonalBloqueosPermissions(req, res);
};

exports.getPersonalBloqueos = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const clinicaId = parseIntOrNull(req.query?.clinica_id ?? req.query?.clinic_id);
        const canAccess = await canAccessTargetPersonal(actorId, targetUserId, clinicaId);
        if (!canAccess) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const fromRaw = req.query?.from || req.query?.fecha_inicio;
        const toRaw = req.query?.to || req.query?.fecha_fin;
        const queryTimezone = Number.isFinite(clinicaId)
            ? await getClinicTimezoneById(clinicaId)
            : DEFAULT_TIMEZONE;
        const fromDate = buildDateTime(fromRaw, null, '00:00', queryTimezone);
        const toDate = buildDateTime(toRaw, null, '23:59', queryTimezone);

        const where = { doctor_id: targetUserId };
        if (fromDate && toDate) {
            where[Op.and] = [
                { fecha_inicio: { [Op.lte]: toDate } },
                { [Op.or]: [{ fecha_fin: { [Op.gte]: fromDate } }, { recurrente: { [Op.ne]: 'none' } }] },
            ];
        } else if (fromDate) {
            where[Op.and] = [{ [Op.or]: [{ fecha_fin: { [Op.gte]: fromDate } }, { recurrente: { [Op.ne]: 'none' } }] }];
        } else if (toDate) {
            where.fecha_inicio = { [Op.lte]: toDate };
        }

        const rows = await DoctorBloqueo.findAll({
            where,
            include: [{ model: DoctorBloqueoExcepcion, as: 'excepciones' }],
            order: [['fecha_inicio', 'ASC']],
        });

        const visibleRows = await personalBlocksForActor(actorId, targetUserId, rows, { clinicId: clinicaId });
        const timezoneMap = await buildClinicTimezoneMap(visibleRows.map((r) => r.clinica_id));
        return res.json(
            visibleRows.map((row) => serializeBloqueo(row, timezoneForClinicId(row.clinica_id, timezoneMap)))
        );
    } catch (error) {
        if (sendPersonalScheduleTransferError(error, res)) return;
        console.error('[personal.getPersonalBloqueos] Error:', error);
        return res.status(500).json({ message: 'Error retrieving personal bloqueos', error: error.message });
    }
};

exports.getPersonalBloqueosForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.getPersonalBloqueos(req, res);
};

exports.createPersonalBloqueo = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const clinicaId = parseIntOrNull(req.body?.clinica_id ?? req.body?.clinic_id);
        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, { doctor_id: targetUserId, clinica_id: clinicaId });
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const clinicTimezone = clinicaId == null
            ? DEFAULT_TIMEZONE
            : await getClinicTimezoneById(clinicaId);

        const range = buildPersonalBlockRange(req.body || {}, clinicTimezone);
        const fechaInicio = range?.start;
        const fechaFin = range?.end;
        const tipo = normalizeBloqueoTipo(req.body?.tipo);

        if (!fechaInicio || !fechaFin) {
            return res.status(400).json({ message: 'fecha_inicio/fecha_fin inválidas' });
        }

        if (!tipo) {
            return res.status(400).json({
                message: 'tipo inválido',
                allowed: Array.from(BLOQUEO_TIPOS),
            });
        }

        if (fechaInicio >= fechaFin) {
            return res.status(400).json({ message: 'Rango inválido: fecha_fin debe ser mayor que fecha_inicio' });
        }

        const recurrenceFields = normalizePersonalBlockRecurrence(req.body || {}, null, fechaInicio, clinicTimezone);
        if (recurrenceFields.error) return res.status(400).json({ message: recurrenceFields.error });

        const overlapCita = await findPersonalBlockAppointmentConflict({
            doctorId: targetUserId, clinicaId, start: fechaInicio, end: fechaFin,
        });

        if (overlapCita) {
            return res.status(409).json({
                message: 'No se puede bloquear: hay citas en ese rango',
                reason: 'STAFF_HAS_APPOINTMENTS',
                cita_conflictiva: overlapCita,
            });
        }

        const bloqueo = await withPersonalAvailabilityMutation(req, targetUserId, transaction => DoctorBloqueo.create({
            doctor_id: targetUserId,
            clinica_id: clinicaId,
            fecha_inicio: fechaInicio,
            fecha_fin: fechaFin,
            tipo,
            motivo: (req.body?.motivo || '').toString().slice(0, 255),
            ...recurrenceFields,
            aplica_a_todas_clinicas: clinicaId == null ? true : false,
            creado_por: actorId,
        }, { transaction }));

        const [visibleBlock] = await personalBlocksForActor(actorId, targetUserId, [bloqueo]);
        const serialized = serializeBloqueo(visibleBlock, clinicTimezone);

        return res.status(201).json(availabilityResponse(req, serialized));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.createPersonalBloqueo] Error:', error);
        return res.status(500).json({ message: 'Error creating personal bloqueo', error: error.message });
    }
};

exports.createPersonalBloqueoForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.createPersonalBloqueo(req, res);
};

exports.updatePersonalBloqueo = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(bloqueoId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) {
            return res.status(404).json({ message: 'Bloqueo no encontrado' });
        }

        // PATCH semantics:
        // - Si clinica_id/clinic_id NO viene en el body, conservar el valor actual del bloqueo.
        // - Si viene explícitamente como null/'' => bloqueo global (todas las clínicas).
        const body = req.body || {};
        const hasClinicaField =
            Object.prototype.hasOwnProperty.call(body, 'clinica_id') ||
            Object.prototype.hasOwnProperty.call(body, 'clinic_id');

        let clinicaId;
        if (hasClinicaField) {
            const clinicaIdRaw = body.clinica_id ?? body.clinic_id;
            clinicaId = (clinicaIdRaw === null || clinicaIdRaw === undefined || String(clinicaIdRaw).trim() === '')
                ? null
                : parseIntOrNull(clinicaIdRaw);
        } else {
            clinicaId = bloqueo.clinica_id ?? null;
        }

        const currentClinicaId = bloqueo.clinica_id ?? null;
        // A projection in another member is the SAME block, not a move of its
        // ownership. Moving out of the group or selecting global stays explicit.
        if (hasClinicaField && clinicaId != null && currentClinicaId != null) {
            const scopes = await personalBlockScopeContext(targetUserId), currentScope = scopes.metadata(bloqueo);
            if (currentScope.scope === 'linked' && currentScope.effective_clinic_ids.includes(Number(clinicaId)))
                clinicaId = currentClinicaId;
        }
        const nextGlobal = hasClinicaField ? clinicaId == null
            : bloqueo.clinica_id == null || bloqueo.aplica_a_todas_clinicas === true || bloqueo.aplica_a_todas_clinicas === 1;
        const [canEditCurrent, canEditDestination] = await Promise.all([
            pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo),
            pinPersonalBlockAccess(req, actorId, targetUserId, { doctor_id: targetUserId, clinica_id: clinicaId, aplica_a_todas_clinicas: nextGlobal }),
        ]);
        if (!canEditCurrent || !canEditDestination) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const clinicTimezone = clinicaId == null
            ? DEFAULT_TIMEZONE
            : await getClinicTimezoneById(clinicaId);

        const range = buildPersonalBlockRange(req.body || {}, clinicTimezone, bloqueo);
        const fechaInicio = range?.start;
        const fechaFin = range?.end;

        if (!fechaInicio || !fechaFin) {
            return res.status(400).json({ message: 'fecha_inicio/fecha_fin inválidas' });
        }
        if (fechaInicio >= fechaFin) {
            return res.status(400).json({ message: 'Rango inválido: fecha_fin debe ser mayor que fecha_inicio' });
        }

        const tipo = req.body?.tipo !== undefined
            ? normalizeBloqueoTipo(req.body?.tipo)
            : (normalizeBloqueoTipo(bloqueo.tipo) || 'ausencia');

        if (req.body?.tipo !== undefined && !tipo) {
            return res.status(400).json({
                message: 'tipo inválido',
                allowed: Array.from(BLOQUEO_TIPOS),
            });
        }

        // Evitar crear/editar bloqueos que oculten citas existentes.
        const recurrenceFields = normalizePersonalBlockRecurrence(req.body || {}, bloqueo, fechaInicio, clinicTimezone);
        if (recurrenceFields.error) return res.status(400).json({ message: recurrenceFields.error });

        const overlapCita = await findPersonalBlockAppointmentConflict({
            doctorId: targetUserId, clinicaId, start: fechaInicio, end: fechaFin, aplica_a_todas_clinicas: nextGlobal,
        });

        if (overlapCita) {
            return res.status(409).json({
                message: 'No se puede actualizar el bloqueo: hay citas en ese rango',
                reason: 'STAFF_HAS_APPOINTMENTS',
                cita_conflictiva: overlapCita,
            });
        }

        await withPersonalAvailabilityMutation(req, targetUserId, transaction => bloqueo.update({
            clinica_id: clinicaId,
            fecha_inicio: fechaInicio,
            fecha_fin: fechaFin,
            tipo: tipo || 'ausencia',
            motivo: (req.body?.motivo ?? bloqueo.motivo ?? '').toString().slice(0, 255),
            ...recurrenceFields,
            aplica_a_todas_clinicas: nextGlobal,
        }, { transaction }));

        const [visibleBlock] = await personalBlocksForActor(actorId, targetUserId, [bloqueo]);
        return res.json(availabilityResponse(req, serializeBloqueo(visibleBlock, clinicTimezone)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.updatePersonalBloqueo] Error:', error);
        return res.status(500).json({ message: 'Error updating personal bloqueo', error: error.message });
    }
};

exports.updatePersonalBloqueoForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.updatePersonalBloqueo(req, res);
};

exports.deletePersonalBloqueo = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(bloqueoId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) {
            return res.status(404).json({ message: 'Bloqueo no encontrado' });
        }

        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        await withPersonalAvailabilityMutation(req, targetUserId, transaction => bloqueo.destroy({ transaction }));
        return req.personalAvailabilityUndo ? res.json(availabilityResponse(req)) : res.status(204).end();
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.deletePersonalBloqueo] Error:', error);
        return res.status(500).json({ message: 'Error deleting personal bloqueo', error: error.message });
    }
};

exports.deletePersonalBloqueoForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.deletePersonalBloqueo(req, res);
};

exports.getPersonalBloqueoExcepcionesForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.getPersonalBloqueoExcepciones(req, res);
};

exports.getPersonalBloqueoExcepciones = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        if (![actorId, targetUserId, bloqueoId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) return res.status(404).json({ message: 'Bloqueo no encontrado' });

        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const rows = await DoctorBloqueoExcepcion.findAll({
            where: { doctor_bloqueo_id: bloqueoId },
            order: [['fecha', 'ASC'], ['id', 'ASC']],
        });
        return res.json(rows.map((row) => serializeBloqueoExceptionRow(row)));
    } catch (error) {
        console.error('[personal.getPersonalBloqueoExcepciones] Error:', error);
        return res.status(500).json({ message: 'Error retrieving bloqueo exceptions', error: error.message });
    }
};

exports.createPersonalBloqueoExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.createPersonalBloqueoExcepcion(req, res);
};

exports.createPersonalBloqueoExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        if (![actorId, targetUserId, bloqueoId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) return res.status(404).json({ message: 'Bloqueo no encontrado' });

        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const payload = normalizeBloqueoExceptionInput(req.body || {});
        if (payload.error) return res.status(400).json({ message: payload.error });

        const [row] = await withPersonalAvailabilityMutation(req, targetUserId, transaction => DoctorBloqueoExcepcion.upsert({
            doctor_bloqueo_id: bloqueoId,
            fecha: payload.fecha,
            cancelado: payload.cancelado,
            creado_por: actorId,
        }, { returning: true, transaction }));

        const persisted = row || await DoctorBloqueoExcepcion.findOne({
            where: { doctor_bloqueo_id: bloqueoId, fecha: payload.fecha },
        });
        return res.status(201).json(availabilityResponse(req, serializeBloqueoExceptionRow(persisted)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.createPersonalBloqueoExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error creating bloqueo exception', error: error.message });
    }
};

exports.patchPersonalBloqueoExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.patchPersonalBloqueoExcepcion(req, res);
};

exports.patchPersonalBloqueoExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        const exceptionId = Number(req.params.exceptionId);
        if (![actorId, targetUserId, bloqueoId, exceptionId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) return res.status(404).json({ message: 'Bloqueo no encontrado' });

        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const exception = await DoctorBloqueoExcepcion.findOne({
            where: { id: exceptionId, doctor_bloqueo_id: bloqueoId },
        });
        if (!exception) return res.status(404).json({ message: 'Bloqueo exception not found' });

        const payload = normalizeBloqueoExceptionInput({
            fecha: req.body?.fecha ?? exception.fecha,
            cancelado: Object.prototype.hasOwnProperty.call(req.body || {}, 'cancelado') ? req.body.cancelado : exception.cancelado,
        });
        if (payload.error) return res.status(400).json({ message: payload.error });

        await withPersonalAvailabilityMutation(req, targetUserId, transaction => exception.update({
            fecha: payload.fecha,
            cancelado: payload.cancelado,
        }, { transaction }));
        return res.json(availabilityResponse(req, serializeBloqueoExceptionRow(exception)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.patchPersonalBloqueoExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error updating bloqueo exception', error: error.message });
    }
};

exports.deletePersonalBloqueoExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.deletePersonalBloqueoExcepcion(req, res);
};

exports.deletePersonalBloqueoExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const bloqueoId = Number(req.params.bloqueoId);
        const exceptionId = Number(req.params.exceptionId);
        if (![actorId, targetUserId, bloqueoId, exceptionId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const bloqueo = await DoctorBloqueo.findOne({
            where: { id: bloqueoId, doctor_id: targetUserId },
        });
        if (!bloqueo) return res.status(404).json({ message: 'Bloqueo no encontrado' });

        const canEdit = await pinPersonalBlockAccess(req, actorId, targetUserId, bloqueo);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const deleted = await withPersonalAvailabilityMutation(req, targetUserId, transaction => DoctorBloqueoExcepcion.destroy({
            where: { id: exceptionId, doctor_bloqueo_id: bloqueoId },
            transaction,
        }));
        if (!deleted) return res.status(404).json({ message: 'Bloqueo exception not found' });
        return req.personalAvailabilityUndo ? res.json(availabilityResponse(req)) : res.status(204).end();
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.deletePersonalBloqueoExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error deleting bloqueo exception', error: error.message });
    }
};

// ────────────────────────────────────────────────────────────────
// Schedule / Horarios (canónico /api/personal/*)
// Persistencia actual: DoctorClinicas + DoctorHorarios (alias semántico "personal")
// ────────────────────────────────────────────────────────────────

function normalizeDiaSemana(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (n < 0 || n > 6) return null;
    return Math.trunc(n);
}

async function hasStaffPivot(userId, clinicId) {
    if (!Number.isFinite(Number(userId)) || !Number.isFinite(Number(clinicId))) return false;
    const invitationWhere = await getStaffInvitationWhereForUser(userId);
    const row = await UsuarioClinica.findOne({
        where: {
            id_usuario: Number(userId),
            id_clinica: Number(clinicId),
            rol_clinica: { [Op.in]: STAFF_ROLES },
            ...invitationWhere,
        },
        attributes: ['id_usuario'],
        raw: true,
    });
    return !!row;
}

async function isOwnerPivot(userId, clinicId) {
    if (!Number.isFinite(Number(userId)) || !Number.isFinite(Number(clinicId))) return false;
    const row = await UsuarioClinica.findOne({
        where: {
            id_usuario: Number(userId),
            id_clinica: Number(clinicId),
            rol_clinica: 'propietario',
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_usuario'],
        raw: true,
    });
    return !!row;
}

async function hasAdminScopePivot(userId, clinicId) {
    if (!Number.isFinite(Number(userId)) || !Number.isFinite(Number(clinicId))) return false;
    const row = await UsuarioClinica.findOne({
        where: {
            id_usuario: Number(userId),
            id_clinica: Number(clinicId),
            rol_clinica: { [Op.in]: ADMIN_ROLES },
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_usuario'],
        raw: true,
    });
    return !!row;
}

async function canManageTeamInClinic(userId, clinicId) {
    if (!Number.isFinite(Number(userId)) || !Number.isFinite(Number(clinicId))) return false;
    if (await hasAdminScopePivot(userId, clinicId)) return true;
    return canUserAccessFeature({
        actorId: Number(userId),
        featureKey: 'team.manage',
        clinicId: Number(clinicId),
    });
}

async function canManageOwnScheduleInClinic(userId, clinicId, dependencies = {}) {
    const staffPivotCheck = dependencies.staffPivotCheck || hasStaffPivot;
    const featureCheck = dependencies.featureCheck || canUserAccessFeature;
    if (!Number.isFinite(Number(userId)) || !Number.isFinite(Number(clinicId))) return false;
    if (!await staffPivotCheck(Number(userId), Number(clinicId))) return false;
    return featureCheck({
        actorId: Number(userId),
        featureKey: 'team.schedule.self.manage',
        clinicId: Number(clinicId),
    });
}

async function canEditHorarios(actorId, targetUserId, clinicId, dependencies = {}) {
    const globalAdminCheck = dependencies.globalAdminCheck || isAdmin;
    const selfScheduleCheck = dependencies.selfScheduleCheck || canManageOwnScheduleInClinic;
    const teamManageCheck = dependencies.teamManageCheck || canManageTeamInClinic;
    const staffPivotCheck = dependencies.staffPivotCheck || hasStaffPivot;
    if (globalAdminCheck(actorId)) return true;
    if (!Number.isFinite(Number(clinicId))) return false;

    // La edición del horario propio es una capacidad explícita. Ser miembro de
    // staff no basta: una agencia de Marketing también tiene pivot, pero no
    // pertenece al equipo operativo ni puede usar las rutas /personal/me.
    if (Number(actorId) === Number(targetUserId)) {
        return selfScheduleCheck(actorId, clinicId);
    }

    // Editar horarios de terceros requiere team.manage en esa clínica.
    const actorCanManageTeam = await teamManageCheck(actorId, clinicId);
    if (!actorCanManageTeam) return false;

    // Evitar generar schedules "huérfanos" en clínicas donde el usuario no pertenece
    return staffPivotCheck(targetUserId, clinicId);
}

async function getOwnerClinicIdsForUser(userId) {
    if (!Number.isFinite(Number(userId))) return [];
    const rows = await UsuarioClinica.findAll({
        where: {
            id_usuario: Number(userId),
            rol_clinica: 'propietario',
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_clinica'],
        raw: true,
    });
    return rows
        .map((r) => Number(r.id_clinica))
        .filter((id) => Number.isFinite(id));
}

async function getAgencyClinicIdsForUser(userId) {
    if (!Number.isFinite(Number(userId))) return [];
    const rows = await UsuarioClinica.findAll({
        where: {
            id_usuario: Number(userId),
            rol_clinica: 'agencia',
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_clinica'],
        raw: true,
    });
    return rows
        .map((r) => Number(r.id_clinica))
        .filter((id) => Number.isFinite(id));
}

async function getAdminScopedClinicIdsForUser(userId) {
    if (!Number.isFinite(Number(userId))) return [];
    const rows = await UsuarioClinica.findAll({
        where: {
            id_usuario: Number(userId),
            rol_clinica: { [Op.in]: ADMIN_ROLES },
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['id_clinica'],
        raw: true,
    });
    return rows
        .map((r) => Number(r.id_clinica))
        .filter((id) => Number.isFinite(id));
}

async function canManageAuxiliaryBlocksInClinic(actorId, clinicId) {
    const membership = await UsuarioClinica.findOne({
        where: {
            id_usuario: actorId,
            id_clinica: clinicId,
            rol_clinica: 'personaldeclinica',
            ...ACTIVE_STAFF_INVITATION_WHERE,
        },
        attributes: ['rol_clinica', 'subrol_clinica'],
        raw: true,
    });
    return roleCodeFromMembership(membership) === 'assistant'
        && canUserAccessFeature({ actorId, clinicId, featureKey: 'team.view' });
}

async function canEditBloqueos(actorId, targetUserId, clinicaId, dependencies = {}) {
    const globalAdminCheck = dependencies.globalAdminCheck || isAdmin;
    const staffPivotCheck = dependencies.staffPivotCheck || hasStaffPivot;
    const teamManageCheck = dependencies.teamManageCheck || canManageTeamInClinic;
    const auxiliaryBlockCheck = dependencies.auxiliaryBlockCheck || canManageAuxiliaryBlocksInClinic;
    const selfScheduleCheck = dependencies.selfScheduleCheck || canManageOwnScheduleInClinic;
    const adminClinicIdsLoader = dependencies.adminClinicIdsLoader || getAdminScopedClinicIdsForUser;
    const targetClinicIdsLoader = dependencies.targetClinicIdsLoader || getAccessibleClinicIdsForUser;

    if (globalAdminCheck(actorId)) return true;

    // Self: requiere la capacidad explícita de gestión operativa propia. Esto
    // conserva el acceso de doctores/recepción/administrativos y excluye a la
    // agencia aunque tenga una membresía válida para Marketing.
    if (Number(actorId) === Number(targetUserId)) {
        if (clinicaId != null && Number.isFinite(Number(clinicaId))) {
            return selfScheduleCheck(actorId, Number(clinicaId));
        }
        const targetClinicIds = await targetClinicIdsLoader(targetUserId);
        if (!targetClinicIds.length) return false;
        const decisions = await Promise.all(targetClinicIds.map((clinicId) =>
            selfScheduleCheck(actorId, clinicId)
        ));
        return decisions.every(Boolean);
    }

    // Los bloqueos globales siguen reservados a propietarios con cobertura en
    // todas las clínicas del objetivo. Conceder team.manage en una clínica no
    // debe convertir ese permiso local en autoridad global.
    if (clinicaId == null) {
        const adminScopedClinicIds = await adminClinicIdsLoader(actorId);
        if (!adminScopedClinicIds.length) return false;
        const targetClinicIds = await targetClinicIdsLoader(targetUserId);
        if (!targetClinicIds.length) return false;
        const adminScopedSet = new Set(adminScopedClinicIds);
        return targetClinicIds.every((id) => adminScopedSet.has(id));
    }

    const cid = Number(clinicaId);
    if (!Number.isFinite(cid)) return false;

    // Auxiliares y Enfermería gestionan bloqueos locales. La edición de
    // horarios y la administración del personal conservan su propio permiso.
    if (!await teamManageCheck(actorId, cid) && !await auxiliaryBlockCheck(Number(actorId), cid)) return false;

    // Evitar bloqueos huérfanos: el usuario objetivo debe pertenecer a la clínica.
    return staffPivotCheck(targetUserId, cid);
}


function normalizeHorarioRows(body) {
    const rows = Array.isArray(body)
        ? body
        : (Array.isArray(body?.horarios) ? body.horarios : []);

    const out = [];
    for (const r of rows) {
        const dia = normalizeDiaSemana(r?.dia_semana);
        const inicio = normalizeHm(r?.hora_inicio);
        const fin = normalizeHm(r?.hora_fin);
        if (dia == null || !inicio || !fin) continue;
        if (inicio >= fin) continue;
        const recurrenceError = validateHorarioRecurrenceFields({
            dia_semana: dia,
            rrule: r?.rrule ?? null,
            fecha_inicio_vigencia: r?.fecha_inicio_vigencia ?? null,
            fecha_fin_vigencia: r?.fecha_fin_vigencia ?? null,
        });
        if (recurrenceError) continue;
        out.push({
            dia_semana: dia,
            hora_inicio: inicio,
            hora_fin: fin,
            activo: r?.activo === false ? false : true,
            rrule: typeof r?.rrule === 'string' && r.rrule.trim() ? r.rrule.trim() : null,
            fecha_inicio_vigencia: normalizeDateOnly(r?.fecha_inicio_vigencia),
            fecha_fin_vigencia: normalizeDateOnly(r?.fecha_fin_vigencia),
        });
    }
    return out;
}

function hmToMinutes(hm) {
    const normalized = normalizeHm(hm);
    if (!normalized) return null;
    const [hh, mm] = normalized.split(':').map(Number);
    return hh * 60 + mm;
}

function hmRangesOverlap(aInicio, aFin, bInicio, bFin) {
    const aStart = hmToMinutes(aInicio);
    const aEnd = hmToMinutes(aFin);
    const bStart = hmToMinutes(bInicio);
    const bEnd = hmToMinutes(bFin);
    if ([aStart, aEnd, bStart, bEnd].some((v) => v == null)) return false;
    return aStart < bEnd && bStart < aEnd;
}

function mergeIntervalsByDay(rows = []) {
    const byDay = new Map();
    for (const row of rows) {
        if (!row || row.activo === false) continue;
        const dia = normalizeDiaSemana(row.dia_semana);
        const inicio = normalizeHm(row.hora_inicio);
        const fin = normalizeHm(row.hora_fin);
        if (dia == null || !inicio || !fin) continue;
        if (inicio >= fin) continue;

        const list = byDay.get(dia) || [];
        list.push({
            startMin: hmToMinutes(inicio),
            endMin: hmToMinutes(fin),
        });
        byDay.set(dia, list);
    }

    const out = [];
    for (const [dia, intervals] of byDay.entries()) {
        const sorted = intervals
            .filter((it) => Number.isFinite(it.startMin) && Number.isFinite(it.endMin) && it.startMin < it.endMin)
            .sort((a, b) => a.startMin - b.startMin);
        if (!sorted.length) continue;

        const merged = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
            const curr = sorted[i];
            const last = merged[merged.length - 1];
            if (curr.startMin <= last.endMin) {
                last.endMin = Math.max(last.endMin, curr.endMin);
            } else {
                merged.push({ ...curr });
            }
        }

        merged.forEach((it) => {
            const startHh = String(Math.floor(it.startMin / 60)).padStart(2, '0');
            const startMm = String(it.startMin % 60).padStart(2, '0');
            const endHh = String(Math.floor(it.endMin / 60)).padStart(2, '0');
            const endMm = String(it.endMin % 60).padStart(2, '0');
            out.push({
                dia_semana: Number(dia),
                hora_inicio: `${startHh}:${startMm}`,
                hora_fin: `${endHh}:${endMm}`,
                activo: true,
            });
        });
    }

    return out.sort((a, b) => {
        if (a.dia_semana !== b.dia_semana) return a.dia_semana - b.dia_semana;
        if (a.hora_inicio !== b.hora_inicio) return a.hora_inicio.localeCompare(b.hora_inicio);
        return a.hora_fin.localeCompare(b.hora_fin);
    });
}

function findOverlappingRows(rows = []) {
    const byDay = new Map();
    for (const row of rows) {
        if (!row || row.activo === false) continue;
        const dia = normalizeDiaSemana(row.dia_semana);
        const inicio = normalizeHm(row.hora_inicio);
        const fin = normalizeHm(row.hora_fin);
        if (dia == null || !inicio || !fin) continue;
        if (inicio >= fin) continue;
        const list = byDay.get(dia) || [];
        list.push({ dia_semana: dia, hora_inicio: inicio, hora_fin: fin });
        byDay.set(dia, list);
    }

    for (const [dia, intervals] of byDay.entries()) {
        const sorted = intervals.sort((a, b) => a.hora_inicio.localeCompare(b.hora_inicio));
        for (let i = 0; i < sorted.length - 1; i++) {
            const current = sorted[i];
            const next = sorted[i + 1];
            if (hmRangesOverlap(current.hora_inicio, current.hora_fin, next.hora_inicio, next.hora_fin)) {
                return { dia_semana: dia, left: current, right: next };
            }
        }
    }
    return null;
}


async function getClinicaHorariosMap(clinicIds = [], transaction = null) {
    const ids = Array.from(new Set(
        (clinicIds || [])
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id))
    ));
    if (!ids.length) {
        return new Map();
    }

    let rows = [];
    try {
        rows = await ClinicaHorario.findAll({
            where: {
                clinica_id: { [Op.in]: ids },
            },
            attributes: ['clinica_id', 'dia_semana', 'activo', 'hora_inicio', 'hora_fin'],
            order: [['clinica_id', 'ASC'], ['dia_semana', 'ASC'], ['hora_inicio', 'ASC']],
            raw: true,
            transaction,
        });
    } catch (error) {
        if (isMissingClinicaHorarioTableError(error)) {
            return new Map();
        }
        throw error;
    }

    const map = new Map();
    for (const row of rows) {
        const clinicId = Number(row.clinica_id);
        if (!Number.isFinite(clinicId)) continue;
        const dia = normalizeDiaSemana(row.dia_semana);
        const inicio = normalizeHm(row.hora_inicio);
        const fin = normalizeHm(row.hora_fin);
        if (dia == null || !inicio || !fin || inicio >= fin) continue;

        const list = map.get(clinicId) || [];
        list.push({
            dia_semana: dia,
            activo: row.activo !== false,
            hora_inicio: inicio,
            hora_fin: fin,
        });
        map.set(clinicId, list);
    }

    for (const [clinicId, clinicRows] of map.entries()) {
        map.set(clinicId, mergeIntervalsByDay(clinicRows));
    }

    return map;
}

async function findCrossClinicScheduleConflicts({ targetUserId, clinicaId, candidateHorarios, excludeHorarioIds = [], transaction = null }) {
    const activeCandidate = (candidateHorarios || []).filter((h) => h && h.activo !== false);
    if (!activeCandidate.length) return [];
    const excludedHorarioIdSet = new Set(
        (Array.isArray(excludeHorarioIds) ? excludeHorarioIds : [excludeHorarioIds])
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id)),
    );

    const sharedContext = await scheduleSharingContext(targetUserId, clinicaId, transaction);
    const sharedClinicIds = new Set((sharedContext?.clinicIds || [Number(clinicaId)]).map(Number));
    const otherDoctorClinicas = await DoctorClinica.findAll({
        where: {
            doctor_id: Number(targetUserId),
            activo: true,
            clinica_id: { [Op.ne]: Number(clinicaId) },
        },
        include: [
            {
                model: Clinica,
                as: 'clinica',
                attributes: ['id_clinica', 'nombre_clinica'],
            },
            {
                model: DoctorHorario,
                as: 'horarios',
                attributes: ['id', 'doctor_clinica_id', 'dia_semana', 'hora_inicio', 'hora_fin', 'activo', 'rrule', 'fecha_inicio_vigencia', 'fecha_fin_vigencia', 'created_at'],
                include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }],
            },
        ],
        transaction,
    });

    const horizon = resolveScheduleRange({});
    const conflicts = [];
    for (const candidate of activeCandidate) {
        const candidateExceptionMap = buildHorarioExceptionMap((candidate.excepciones || [])
            .map(exception => ({ ...exception, doctor_horario_id: -1 })));
        const candidateOccurrences = expandHorariosForRange(
            [{ id: -1, doctor_clinica_id: null, ...candidate, created_at: new Date() }],
            candidate.fecha_inicio_vigencia || horizon.from,
            candidate.fecha_fin_vigencia || horizon.to,
            candidateExceptionMap,
        );
        for (const dc of otherDoctorClinicas) {
            if (sharedClinicIds.has(Number(dc.clinica_id))) continue;
            const horarios = Array.isArray(dc.horarios) ? dc.horarios : [];
            const existingExceptionMap = buildHorarioExceptionMap(
                horarios.flatMap((row) => Array.isArray(row.excepciones) ? row.excepciones : [])
            );
            for (const existing of horarios) {
                if (existing?.activo === false) continue;
                if (excludedHorarioIdSet.has(Number(existing?.id))) continue;
                const existingOccurrences = expandHorariosForRange(
                    [existing],
                    candidate.fecha_inicio_vigencia || horizon.from,
                    candidate.fecha_fin_vigencia || horizon.to,
                    existingExceptionMap,
                );

                for (const occurrence of candidateOccurrences) {
                    const overlapExisting = existingOccurrences.find((it) =>
                        it.fecha === occurrence.fecha
                        && hmRangesOverlap(occurrence.hora_inicio, occurrence.hora_fin, it.hora_inicio, it.hora_fin)
                    );
                    if (!overlapExisting) continue;

                    conflicts.push({
                        clinica_id: Number(dc.clinica_id),
                        nombre_clinica: dc?.clinica?.nombre_clinica || null,
                        dia_semana: Number(candidate.dia_semana),
                        fecha: occurrence.fecha,
                        nuevo_hora_inicio: occurrence.hora_inicio,
                        nuevo_hora_fin: occurrence.hora_fin,
                        conflicto_hora_inicio: overlapExisting.hora_inicio,
                        conflicto_hora_fin: overlapExisting.hora_fin,
                    });
                    break;
                }
            }
        }
    }

    return conflicts;
}

async function validateHorarioExceptionCandidate({ targetUserId, clinicaId, horarioId, fecha, hora_inicio, hora_fin }) {
    const sharedContext = await scheduleSharingContext(targetUserId, clinicaId);
    const sharedClinicIds = new Set((sharedContext?.clinicIds || [Number(clinicaId)]).map(Number));
    const otherDoctorClinicas = await DoctorClinica.findAll({
        where: {
            doctor_id: Number(targetUserId),
            activo: true,
            clinica_id: { [Op.ne]: Number(clinicaId) },
        },
        include: [
            {
                model: Clinica,
                as: 'clinica',
                attributes: ['id_clinica', 'nombre_clinica'],
            },
            {
                model: DoctorHorario,
                as: 'horarios',
                attributes: ['id', 'doctor_clinica_id', 'dia_semana', 'hora_inicio', 'hora_fin', 'activo', 'rrule', 'fecha_inicio_vigencia', 'fecha_fin_vigencia', 'created_at'],
                include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }],
            },
        ],
    });

    for (const dc of otherDoctorClinicas) {
        if (sharedClinicIds.has(Number(dc.clinica_id))) continue;
        const exceptionMap = buildHorarioExceptionMap(
            (dc.horarios || []).flatMap((row) => Array.isArray(row.excepciones) ? row.excepciones : [])
        );
        const existingOccurrences = expandHorariosForDate(dc.horarios || [], fecha, exceptionMap);
        const overlapExisting = existingOccurrences.find((it) =>
            Number(it.horario_id) !== Number(horarioId)
            && hmRangesOverlap(hora_inicio, hora_fin, it.hora_inicio, it.hora_fin)
        );
        if (overlapExisting) {
            return {
                status: 409,
                body: {
                    message: 'El horario se solapa con la disponibilidad del profesional en otra clínica.',
                    code: 'STAFF_SCHEDULE_OVERLAP_OTHER_CLINIC',
                    can_force: false,
                    conflicts: [{
                        clinica_id: Number(dc.clinica_id),
                        nombre_clinica: dc?.clinica?.nombre_clinica || null,
                        fecha,
                        nuevo_hora_inicio: hora_inicio,
                        nuevo_hora_fin: hora_fin,
                        conflicto_hora_inicio: overlapExisting.hora_inicio,
                        conflicto_hora_fin: overlapExisting.hora_fin,
                    }],
                },
            };
        }
    }

    // Presence may span clinic closures. Appointment availability intersects
    // this calendar with the clinic's opening hours separately.
    return null;
}

async function getOperationalStaffClinicIdsForUser(userId, dependencies = {}) {
    const normalizedUserId = Number(userId);
    if (!Number.isFinite(normalizedUserId)) return [];

    const invitationWhereLoader = dependencies.invitationWhereLoader || getStaffInvitationWhereForUser;
    const staffPivotFindAll = dependencies.staffPivotFindAll
        || ((options) => UsuarioClinica.findAll(options));
    const invitationWhere = await invitationWhereLoader(normalizedUserId);
    const rows = await staffPivotFindAll({
        where: {
            id_usuario: normalizedUserId,
            rol_clinica: { [Op.in]: STAFF_ROLES },
            ...invitationWhere,
        },
        attributes: ['id_clinica'],
        raw: true,
    });

    return Array.from(new Set(
        rows
            .map((row) => Number(row.id_clinica))
            .filter((clinicId) => Number.isFinite(clinicId)),
    ));
}

async function getAllowedClinicIdsForActorTarget(actorId, targetUserId, dependencies = {}) {
    const targetClinicIdsLoader = dependencies.targetClinicIdsLoader
        || ((userId) => getOperationalStaffClinicIdsForUser(userId, dependencies.operationalStaffDependencies));
    const actorClinicIdsLoader = dependencies.actorClinicIdsLoader || getAccessibleClinicIdsForUser;
    const adminCheck = dependencies.adminCheck || isAdmin;

    // La agenda de un provisional es operativa desde que se crea la invitación.
    // Su estado pendiente no concede acceso al actor: ese acceso se sigue
    // comprobando con las clínicas aceptadas y permisos de quien gestiona.
    const targetClinicIds = await targetClinicIdsLoader(targetUserId);
    if (adminCheck(actorId) || Number(actorId) === Number(targetUserId)) {
        return targetClinicIds;
    }

    const actorClinicIds = await actorClinicIdsLoader(actorId);
    const actorSet = new Set(actorClinicIds);
    return targetClinicIds.filter((id) => actorSet.has(id));
}

async function buildScheduleResponse(actorId, targetUserId, query = {}) {
    const scheduleRange = resolveScheduleRange(query);
    const user = await Usuario.findByPk(targetUserId, {
        attributes: ['id_usuario', 'nombre', 'apellidos', 'email_usuario'],
        raw: true,
    });

    const allowedClinicIds = await getAllowedClinicIdsForActorTarget(actorId, targetUserId);
    const clinicaHorariosMap = await getClinicaHorariosMap(allowedClinicIds);

    const doctorClinicaRows = allowedClinicIds.length
        ? await DoctorClinica.findAll({
            where: {
                doctor_id: targetUserId,
                clinica_id: { [Op.in]: allowedClinicIds },
                activo: true,
            },
            include: [
                { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'url_avatar', 'grupoClinicaId'] },
                {
                    model: DoctorHorario,
                    as: 'horarios',
                    include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }],
                },
            ],
            order: [['clinica_id', 'ASC']],
        })
        : [];

    // Fuente de verdad de pertenencia de staff por clínica: UsuarioClinica.
    // Esto permite devolver filas de Gantt en modo básico aunque aún no existan horarios
    // persistidos en DoctorClinica/DoctorHorario para ese miembro.
    const targetStaffInvitationWhere = await getStaffInvitationWhereForUser(targetUserId);
    const staffPivots = allowedClinicIds.length
        ? await UsuarioClinica.findAll({
            where: {
                id_usuario: Number(targetUserId),
                id_clinica: { [Op.in]: allowedClinicIds },
                rol_clinica: { [Op.in]: STAFF_ROLES },
                ...targetStaffInvitationWhere,
            },
            attributes: ['id_clinica', 'rol_clinica', 'subrol_clinica'],
            include: [
                { model: Clinica, as: 'Clinica', attributes: ['id_clinica', 'nombre_clinica', 'url_avatar', 'grupoClinicaId'] },
            ],
            order: [['id_clinica', 'ASC']],
        })
        : [];

    const clinicasById = new Map();

    for (const row of doctorClinicaRows) {
        const clinicId = Number(row.clinica_id);
        if (!Number.isFinite(clinicId)) continue;

        clinicasById.set(clinicId, {
            clinica_id: clinicId,
            nombre_clinica: row.clinica?.nombre_clinica || '',
            url_avatar: row.clinica?.url_avatar || null,
            grupo_clinica_id: row.clinica?.grupoClinicaId ?? null,
            activo: !!row.activo,
            recibe_citas: normalizeRecibeCitas(row.recibe_citas, false),
            allow_overlap_confirmation: row.allow_overlap_confirmation === true || row.allow_overlap_confirmation === 1,
            shared_schedule_source_id: row.shared_schedule_source_id ?? null,
            // Source resolution is internal; clinic names and membership are
            // visible only when the actor can view the complete shared group.
            shared_schedule: row.shared_schedule?.clinic_ids?.every(id => allowedClinicIds.includes(Number(id)))
                ? row.shared_schedule : undefined,
            horarios: row.horarios || [],
            rol_clinica: null,
            subrol_clinica: null,
            agenda_capable: true,
        });
    }

    for (const pivot of staffPivots) {
        const clinicId = Number(pivot.id_clinica);
        if (!Number.isFinite(clinicId)) continue;

        const rolClinica = pivot.rol_clinica || null;
        const subrolClinica = pivot.subrol_clinica || null;
        const defaultConfig = defaultDisponibilidadConfigFromSubrol(subrolClinica);
        const existing = clinicasById.get(clinicId);

        if (existing) {
            existing.rol_clinica = existing.rol_clinica || rolClinica;
            existing.subrol_clinica = existing.subrol_clinica || subrolClinica;
            if (existing.recibe_citas == null) {
                existing.recibe_citas = defaultConfig.recibe_citas;
            }
            if (!existing.nombre_clinica) {
                existing.nombre_clinica = pivot.Clinica?.nombre_clinica || '';
            }
            if (!existing.url_avatar) {
                existing.url_avatar = pivot.Clinica?.url_avatar || null;
            }
            if (existing.grupo_clinica_id == null) {
                existing.grupo_clinica_id = pivot.Clinica?.grupoClinicaId ?? null;
            }
            continue;
        }

        clinicasById.set(clinicId, {
            clinica_id: clinicId,
            nombre_clinica: pivot.Clinica?.nombre_clinica || '',
            url_avatar: pivot.Clinica?.url_avatar || null,
            grupo_clinica_id: pivot.Clinica?.grupoClinicaId ?? null,
            activo: true,
            recibe_citas: defaultConfig.recibe_citas,
            horarios: [],
            rol_clinica: rolClinica,
            subrol_clinica: subrolClinica,
            agenda_capable: true,
        });
    }

    const hasActiveHorarios = (horarios = []) =>
        Array.isArray(horarios) && horarios.some((h) => h && h.activo !== false);

    const clinicasBase = Array.from(clinicasById.values())
        .sort((a, b) => Number(a.clinica_id) - Number(b.clinica_id))
        .map((c) => {
            const defaultConfig = defaultDisponibilidadConfigFromSubrol(c.subrol_clinica);
            const recibeCitas = normalizeRecibeCitas(c.recibe_citas, defaultConfig.recibe_citas);
            const horarios = Array.isArray(c.horarios) ? c.horarios : [];
            const horariosApertura = clinicaHorariosMap.get(Number(c.clinica_id)) || [];
            const onboardingPendiente = (c.agenda_capable !== false)
                && !hasActiveHorarios(horarios);

            return {
                ...c,
                recibe_citas: recibeCitas,
                horarios,
                horarios_apertura: horariosApertura,
                onboarding_horario_pendiente: onboardingPendiente,
                onboarding_horario_completado: !onboardingPendiente,
            };
        });

    const editableClinicEntries = await Promise.all(
        clinicasBase.map(async (c) => {
            const clinicId = Number(c.clinica_id);
            if (!Number.isFinite(clinicId)) return [clinicId, false];
            return [
                clinicId,
                await canEditSharedHorarios(actorId, targetUserId, clinicId),
            ];
        }),
    );
    const editableClinicIds = new Set(
        editableClinicEntries
            .filter(([, canEdit]) => canEdit)
            .map(([clinicId]) => clinicId),
    );
    const configurableClinicIds = new Set((await Promise.all(clinicasBase.map(async c =>
        await canEditHorarios(actorId, targetUserId, Number(c.clinica_id)) ? Number(c.clinica_id) : null)))
        .filter(id => id != null));

    const scheduleClinicIds = clinicasBase.map((c) => Number(c.clinica_id)).filter((id) => Number.isFinite(id));
    const scheduleTimezoneMap = await buildClinicTimezoneMap(scheduleClinicIds);
    const overlapEditableIds = new Set(await getAccessibleClinicIdsForFeature({ actorId, featureKey: 'clinic.settings.edit' }));
    const scheduleAppointmentRows = await loadAppointmentsForScheduleRange({
        actorId,
        doctorId: targetUserId,
        clinicIds: scheduleClinicIds,
        from: scheduleRange.from,
        to: scheduleRange.to,
    });

    const clinicas = clinicasBase.map((c) => {
        const clinicId = Number(c.clinica_id);
        const canEditClinic = editableClinicIds.has(clinicId);
        const clinicTimeZone = timezoneForClinicId(clinicId, scheduleTimezoneMap);
        const horarioExceptionMap = buildHorarioExceptionMap(
            (c.horarios || []).flatMap((h) => Array.isArray(h.excepciones) ? h.excepciones : [])
        );
        const horariosExpandidos = expandHorariosForRange(
            c.horarios || [],
            scheduleRange.from,
            scheduleRange.to,
            horarioExceptionMap,
        ).map((he) => enrichExpandedShiftWithAppointments(
            { ...he, clinica_id: clinicId, shared_clinic_ids: c.shared_schedule?.clinic_ids?.filter(id => allowedClinicIds.includes(Number(id))) },
            scheduleAppointmentRows,
            clinicTimeZone,
        ));
        return {
            ...c,
            timezone: clinicTimeZone,
            horarios: (c.horarios || []).map((h) => serializeHorarioRow(h)),
            horarios_expandidos: horariosExpandidos,
            permissions: {
                can_edit_horarios: canEditClinic,
                can_edit_disponibilidad_config: configurableClinicIds.has(clinicId),
                can_edit_overlap_confirmation: overlapEditableIds.has(clinicId),
            },
        };
    });

    const onboardingClinicasPendientes = clinicas
        .filter((c) => c.onboarding_horario_pendiente)
        .map((c) => ({
            clinica_id: Number(c.clinica_id),
            nombre_clinica: c.nombre_clinica || '',
        }));

    // Bloqueos: limitar a las clínicas visibles (o global) cuando no es admin / self
    const bloqueosWhere = { doctor_id: targetUserId };
    const blockDefinitions = await DoctorBloqueo.findAll({
        where: bloqueosWhere,
        include: [{ model: DoctorBloqueoExcepcion, as: 'excepciones' }],
        order: [['fecha_inicio', 'ASC']],
    });
    const bloqueos = await personalBlocksForActor(actorId, targetUserId, blockDefinitions);
    const timezoneMap = await buildClinicTimezoneMap(bloqueos.map((b) => b.clinica_id));
    const bloqueoExceptionMap = buildBloqueoExceptionMap(
        bloqueos.flatMap((b) => Array.isArray(b.excepciones) ? b.excepciones : [])
    );
    const bloqueosExpandidos = bloqueos.flatMap((b) =>
        expandBloqueoForRange(
            b,
            scheduleRange.from,
            scheduleRange.to,
            timezoneForClinicId(b.clinica_id, timezoneMap),
            bloqueoExceptionMap,
        )
    );

    return {
        doctor_id: String(targetUserId),
        doctor_nombre: user ? `${user.nombre || ''} ${user.apellidos || ''}`.trim() : '',
        schedule_range: scheduleRange,
        gantt_range: {
            day_start_hm: GANTT_DAY_START_HM,
            day_end_hm: GANTT_DAY_END_HM,
        },
        unavailable_reasons: UNAVAILABLE_REASONS,
        clinicas,
        bloqueos: bloqueos.map((b) => serializeBloqueo(b, timezoneForClinicId(b.clinica_id, timezoneMap))),
        bloqueos_expandidos: bloqueosExpandidos,
        onboarding_horario_pendiente: onboardingClinicasPendientes.length > 0,
        onboarding_horario_clinicas_pendientes: onboardingClinicasPendientes,
    };
}

async function sharingPermissions(actorId, doctorId, clinicIds) {
    for (const clinicId of clinicIds) if (!await canEditHorarios(actorId, doctorId, clinicId)
        || !await canEditBloqueos(actorId, doctorId, clinicId)) return false;
    return true;
}

async function sharingStateForActor(actorId, doctorId, state) {
    const allowed = new Set((await getAllowedClinicIdsForActorTarget(actorId, doctorId)).map(Number));
    const clinicas = await Promise.all((state.clinicas || []).filter(row => allowed.has(Number(row.clinica_id)))
        .map(async row => ({ ...row, can_view: true, can_edit: await sharingPermissions(actorId, doctorId, [row.clinica_id]) })));
    const groups = (state.groups || []).filter(group => group.clinic_ids.every(id => allowed.has(Number(id))));
    const editable = new Set(clinicas.filter(row => row.active && row.can_edit).map(row => Number(row.clinica_id)));
    return { ...state, clinicas, groups, can_manage: editable.size >= 2
        || groups.some(group => group.clinic_ids.every(id => editable.has(Number(id)))) };
}

async function sharingRequestIdentity(req, res) {
    const actorId = Number(req.userData?.userId), doctorId = Number(req.params.id);
    if (!Number.isSafeInteger(actorId) || actorId <= 0) { res.status(401).json({ message: 'Auth failed!' }); return null; }
    if (!Number.isSafeInteger(doctorId) || doctorId <= 0) { res.status(400).json({ message: 'Invalid id' }); return null; }
    if (!await canAccessTargetPersonal(actorId, doctorId, null)) { res.status(403).json({ message: 'Forbidden' }); return null; }
    return { actorId, doctorId };
}

function sendSharingRequestError(error, res) {
    if (sendPersonalScheduleTransferError(error, res) || personalCalendarUndo.sendUndoError(error, res)
        || sendCalendarMutationError(error, res)) return;
    console.error('[personal.scheduleSharing] failed');
    res.status(500).json({ message: 'No se pudo gestionar la disponibilidad compartida. Actualiza la vista antes de reintentarlo.' });
}

exports.getScheduleSharing = async (req, res) => {
    try {
        const identity = await sharingRequestIdentity(req, res); if (!identity) return;
        const state = await scheduleSharing.getScheduleSharing({ db: scheduleDb(), doctorId: identity.doctorId });
        return res.json(await sharingStateForActor(identity.actorId, identity.doctorId, state));
    } catch (error) { sendSharingRequestError(error, res); }
};

exports.previewScheduleSharing = async (req, res) => {
    try {
        const identity = await sharingRequestIdentity(req, res); if (!identity) return;
        const preview = await scheduleSharing.previewScheduleSharing({ db: scheduleDb(), doctorId: identity.doctorId,
            input: req.body, checkAll: ({ clinicIds }) => sharingPermissions(identity.actorId, identity.doctorId, clinicIds) });
        return res.json(preview);
    } catch (error) { sendSharingRequestError(error, res); }
};

exports.updateScheduleSharing = async (req, res) => {
    try {
        const identity = await sharingRequestIdentity(req, res); if (!identity) return;
        const result = await withPersonalAvailabilityMutation(req, identity.doctorId, async transaction => {
            const value = await scheduleSharing.applyScheduleSharing({ db: scheduleDb(), doctorId: identity.doctorId,
                input: req.body, transaction,
                checkAll: ({ clinicIds }) => sharingPermissions(identity.actorId, identity.doctorId, clinicIds) });
            if (req.body?.operation === 'link') {
                for (const clinicId of value.preview.affected_clinic_ids) {
                    const context = await scheduleSharingContext(identity.doctorId, clinicId, transaction);
                    const schedules = context?.source?.horarios || [];
                    const conflicts = await findCrossClinicScheduleConflicts({ targetUserId: identity.doctorId, clinicaId: clinicId,
                        candidateHorarios: schedules, transaction });
                    if (conflicts.length) rejectPersonalScheduleTransfer(409, { code: 'STAFF_SCHEDULE_OVERLAP_OTHER_CLINIC',
                        message: 'El calendario compartido se solapa con un turno de otra sede.', can_force: false });
                }
            }
            return value;
        });
        // The mutation advanced the durable version after apply's callback.
        const current = await scheduleSharing.getScheduleSharing({ db: scheduleDb(), doctorId: identity.doctorId });
        return res.json(availabilityResponse(req, await sharingStateForActor(identity.actorId, identity.doctorId,
            { ...current, preview: result.preview })));
    } catch (error) { sendSharingRequestError(error, res); }
};

exports.getScheduleForCurrent = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }
        if (!await canAccessTargetPersonal(actorId, actorId, null)) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const schedule = await buildScheduleResponse(actorId, actorId, req.query || {});
        return res.json(schedule);
    } catch (error) {
        console.error('[personal.getScheduleForCurrent] Error:', error);
        return res.status(500).json({ message: 'Error retrieving personal schedule', error: error.message });
    }
};

exports.getScheduleForPersonal = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        if (!Number.isFinite(targetUserId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canAccess = await canAccessTargetPersonal(actorId, targetUserId, null);
        if (!canAccess) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const schedule = await buildScheduleResponse(actorId, targetUserId, req.query || {});
        return res.json(schedule);
    } catch (error) {
        console.error('[personal.getScheduleForPersonal] Error:', error);
        return res.status(500).json({ message: 'Error retrieving personal schedule', error: error.message });
    }
};

exports.previewHorarioImpactForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.previewHorarioImpact(req, res);
};

exports.previewHorarioImpact = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const isBlockImpact = ['block', 'create_block', 'update_block'].includes(req.body?.action);
        const blockAnchor = req.body?.aplica_a_todas_clinicas === true ? null : clinicaId;
        const canEdit = isBlockImpact
            ? await pinPersonalBlockAccess(req, actorId, targetUserId, { doctor_id: targetUserId, clinica_id: blockAnchor })
            : await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const impactContext = !isBlockImpact ? await scheduleSharingContext(targetUserId, clinicaId) : null;
        const blockScopes = isBlockImpact ? await personalBlockScopeContext(targetUserId) : null;
        const blockMetadata = blockScopes?.metadata({ doctor_id: targetUserId, clinica_id: blockAnchor });
        const impactClinicIds = blockMetadata?.effective_clinic_ids || impactContext?.clinicIds || [clinicaId];
        if (['delete_row', 'delete-row'].includes(req.body?.action)) {
            const clinicTimezone = await getClinicTimezoneById(clinicaId);
            const appointments = (await Promise.all(impactClinicIds.map(impactId => findFutureAppointmentsForRowImpact({ actorId,
                doctorId: targetUserId, clinicaId: impactId, timeZone: clinicTimezone })))).flat();
            return res.json({ scope: 'row', clinic_timezone: clinicTimezone, intervals: [],
                has_affected_appointments: appointments.length > 0, affected_count: appointments.length, appointments });
        }

        const horarioId = Number(req.body?.horario_id || req.body?.horarioId || req.params.horarioId);
        let fallback = {};
        if (Number.isFinite(horarioId)) {
            const existing = await DoctorHorario.findOne({
                where: { id: horarioId },
                include: [
                    { model: DoctorHorarioExcepcion, as: 'excepciones' },
                    {
                        model: DoctorClinica,
                        as: 'doctorClinica',
                        where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                        attributes: ['id'],
                        required: true,
                    },
                ],
            });
            if (!existing) {
                return res.status(404).json({ message: 'Horario not found' });
            }
            fallback = {
                original_start: existing.hora_inicio,
                original_end: existing.hora_fin,
            };
            const sourceDate = normalizeDateOnly(req.body?.source_fecha || req.body?.fecha || req.body?.date);
            if (sourceDate && ['delete_shift', 'update_shift', 'resize_shift', 'move_shift'].includes(req.body?.action)) {
                const [occurrence] = expandHorariosForDate([existing], sourceDate,
                    buildHorarioExceptionMap(existing.excepciones || []));
                const requestedStart = normalizeHm(req.body?.original_start || req.body?.hora_inicio_original);
                const requestedEnd = normalizeHm(req.body?.original_end || req.body?.hora_fin_original);
                if (!occurrence || requestedStart && requestedStart !== normalizeHm(occurrence.hora_inicio)
                    || requestedEnd && requestedEnd !== normalizeHm(occurrence.hora_fin)) {
                    return res.status(409).json({ code: 'personal_schedule_preview_stale',
                        message: 'El horario ha cambiado. Actualiza la vista antes de continuar.' });
                }
                fallback = { original_start: occurrence.hora_inicio, original_end: occurrence.hora_fin };
            }
        }

        const clinicTimezone = await getClinicTimezoneById(clinicaId);
        if (['block', 'create_block', 'update_block'].includes(req.body?.action)) {
            const blockRange = buildPersonalBlockRange(req.body || {}, clinicTimezone);
            const recurrenceFields = normalizePersonalBlockRecurrence(req.body || {}, null, blockRange?.start, clinicTimezone);
            if (recurrenceFields.error) return res.status(400).json({ message: recurrenceFields.error });
        }
        const intervals = buildImpactIntervalsFromBody(req.body || {}, fallback, clinicTimezone);
        const validNoRemoval = ['update_shift', 'resize_shift', 'move_shift'].includes(req.body?.action)
            && normalizeDateOnly(req.body?.fecha || req.body?.date || req.body?.source_fecha)
            && normalizeHm(req.body?.next_start || req.body?.hora_inicio)
            && normalizeHm(req.body?.next_end || req.body?.hora_fin)
            && normalizeHm(fallback.original_start || req.body?.original_start || req.body?.hora_inicio_original)
            && normalizeHm(fallback.original_end || req.body?.original_end || req.body?.hora_fin_original);
        if (!intervals.length && !validNoRemoval) {
            return res.status(400).json({
                message: 'No se pudo calcular el impacto del cambio de horario',
                reason: 'INVALID_IMPACT_PAYLOAD',
            });
        }

        const appointments = ['block', 'create_block', 'update_block'].includes(req.body?.action)
            && ['daily', 'weekly', 'monthly'].includes(req.body?.recurrente)
            ? (await Promise.all(impactClinicIds.map(impactId => findAppointmentsForRecurringBlockImpact({ actorId,
                doctorId: targetUserId, clinicaId: impactId, body: req.body, timeZone: clinicTimezone })))).flat()
            : (await Promise.all(impactClinicIds.map(impactId => findAppointmentsForImpact({
            actorId, doctorId: targetUserId, clinicaId: impactId, intervals, timeZone: clinicTimezone,
        })))).flat();

        return res.json({
            has_affected_appointments: appointments.length > 0,
            affected_count: appointments.length,
            intervals,
            appointments,
            clinic_timezone: clinicTimezone,
            ...(blockMetadata || {}),
        });
    } catch (error) {
        if (sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.previewHorarioImpact] Error:', error);
        return res.status(500).json({ message: 'Error calculating horario impact', error: error.message });
    }
};


async function getHorariosFor(targetUserId, clinicId) {
    const context = await scheduleSharingContext(targetUserId, clinicId);
    const dc = context?.dc;
    /* The selected clinic retains its receives-appointments setting. */
    /* Source patterns and exception IDs remain canonical across members. */
    const source = context?.source || dc;

    if (!dc) {
        return { doctor_clinica_id: null, horarios: [], recibe_citas: false };
    }

    const horarios = await DoctorHorario.findAll({
        where: { doctor_clinica_id: source.id },
        include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }],
        order: [['dia_semana', 'ASC'], ['hora_inicio', 'ASC']],
    });

    return {
        doctor_clinica_id: dc.id,
        horarios: horarios.map((row) => serializeHorarioRow(row)),
        recibe_citas: normalizeRecibeCitas(dc.recibe_citas, false),
    };
}

function serializeHorarioRow(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        doctor_clinica_id: Number(row.doctor_clinica_id),
        dia_semana: Number(row.dia_semana),
        hora_inicio: row.hora_inicio,
        hora_fin: row.hora_fin,
        activo: row.activo !== false,
        rrule: row.rrule || null,
        fecha_inicio_vigencia: normalizeDateOnly(row.fecha_inicio_vigencia),
        fecha_fin_vigencia: normalizeDateOnly(row.fecha_fin_vigencia),
        excepciones: Array.isArray(row.excepciones)
            ? row.excepciones.map((exception) => serializeHorarioExceptionRow(exception))
            : [],
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}

function resolveScheduleRange(query = {}) {
    const today = new Date().toISOString().slice(0, 10);
    const from = normalizeDateOnly(query?.from || query?.date_from || today) || today;
    let to = normalizeDateOnly(query?.to || query?.date_to || addDays(from, 27)) || addDays(from, 27);
    if (to < from) {
        to = from;
    }
    const maxTo = addDays(from, 92);
    if (to > maxTo) {
        to = maxTo;
    }
    return { from, to };
}

const ACTIVE_APPOINTMENT_WHERE = {
    estado: { [Op.notIn]: ['cancelada'] },
};

function overlapsDateRange(aStart, aEnd, bStart, bEnd) {
    const startA = parseDateOrNull(aStart);
    const endA = parseDateOrNull(aEnd);
    const startB = parseDateOrNull(bStart);
    const endB = parseDateOrNull(bEnd);
    if (!startA || !endA || !startB || !endB) return false;
    return startA < endB && endA > startB;
}

function appointmentPatientName(row) {
    const patient = row?.paciente || row?.Paciente || null;
    const full = `${patient?.nombre || ''} ${patient?.apellidos || ''}`.trim();
    return full || row?.titulo || 'Paciente';
}

function serializeScheduleAppointment(row, timeZone = DEFAULT_TIMEZONE) {
    if (!row) return null;
    const plain = row.toJSON ? row.toJSON() : row;
    const patient = plain.paciente || null;
    const instalacion = plain.instalacion || null;
    const tratamiento = plain.tratamiento || null;
    const startDay = toDay(plain.inicio, timeZone);
    const startHm = toHm(plain.inicio, timeZone);
    const endHm = toHm(plain.fin, timeZone);

    return {
        id_cita: Number(plain.id_cita),
        clinica_id: plain.clinica_id != null ? Number(plain.clinica_id) : null,
        doctor_id: plain.doctor_id != null ? Number(plain.doctor_id) : null,
        paciente_id: plain.paciente_id != null ? Number(plain.paciente_id) : null,
        paciente_nombre: appointmentPatientName(plain),
        paciente_telefono: patient?.telefono_movil || patient?.telefono_secundario || null,
        inicio: plain.inicio,
        fin: plain.fin,
        duration_minutes: (new Date(plain.fin) - new Date(plain.inicio)) / 60000,
        fecha: startDay,
        fecha_fin: toDay(plain.fin, timeZone),
        hora_inicio: startHm,
        hora_fin: endHm,
        ...(Array.isArray(plain.affected_phases) ? { affected_phases: plain.affected_phases } : {}),
        estado: plain.estado || null,
        titulo: plain.titulo || null,
        motivo: plain.motivo || null,
        instalacion_id: plain.instalacion_id != null ? Number(plain.instalacion_id) : null,
        instalacion_nombre: instalacion?.nombre || null,
        tratamiento_id: plain.tratamiento_id != null ? Number(plain.tratamiento_id) : null,
        tratamiento_nombre: tratamiento?.nombre || null,
        ...(plain.source_system ? { source_system: plain.source_system } : {}),
        ...(plain.program_context ? { program_context: plain.program_context } : {}),
        ...(plain.booking_segments?.length ? { booking_segments: plain.booking_segments } : {}),
    };
}

function appointmentInclude() {
    return [
        Paciente ? { model: Paciente, as: 'paciente', required: false, attributes: ['id_paciente', 'nombre', 'apellidos', 'telefono_movil', 'telefono_secundario'] } : null,
        Instalacion ? { model: Instalacion, as: 'instalacion', required: false, attributes: ['id', 'nombre'] } : null,
        Tratamiento ? { model: Tratamiento, as: 'tratamiento', required: false, attributes: ['id_tratamiento', 'nombre'] } : null,
    ].filter(Boolean);
}

async function loadAppointmentsForScheduleRange({ actorId, doctorId, clinicIds, from, to }) {
    const ids = (clinicIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id));
    if (!Number.isFinite(Number(doctorId)) || !ids.length) return [];

    // Buffer de 1 día para no perder citas por diferencias UTC/local.
    const utcFrom = new Date(`${addDays(from, -1)}T00:00:00.000Z`);
    const utcTo = new Date(`${addDays(to, 1)}T23:59:59.999Z`);

    const segments = await require('../services/appointmentResourceCalendar.service').resourceAppointments({
        db: require('../../models'), doctorId: Number(doctorId), start: utcFrom, end: utcTo,
    });
    const visible = segments.filter(row => ids.includes(Number(row.clinica_id)));
    if (!visible.length) return [];
    const appointments = await CitaPaciente.findAll({
        where: {
            id_cita: { [Op.in]: [...new Set(visible.map(row => row.id_cita))] },
            clinica_id: { [Op.in]: ids },
            ...ACTIVE_APPOINTMENT_WHERE,
        },
        include: appointmentInclude(),
        order: [['inicio', 'ASC']],
    });
    await require('../services/personalScheduleProgramRead.service').attach({ db: require('../../models'), appointments, actorId,
        accessibleClinics: getAccessibleClinicIdsForFeature });
    // Preserve the whole clinical appointment for rescheduling. Its resource
    // phases determine impact, but must never shorten a 60-minute appointment
    // into the 20-minute phase occupied by this professional.
    return appointments.map(appointment => {
        const plain = appointment.toJSON ? appointment.toJSON() : appointment;
        return { ...plain, schedule_phases: visible
            .filter(segment => Number(segment.id_cita) === Number(plain.id_cita))
            .map(segment => ({ doctor_id: segment.doctor_id, instalacion_id: segment.instalacion_id,
                inicio: segment.inicio, fin: segment.fin, segmented: segment.segmented === true })) };
    });
}

async function findPersonalBlockAppointmentConflict({ doctorId, clinicaId, start, end, aplica_a_todas_clinicas = false }) {
    const scopes = await personalBlockScopeContext(doctorId);
    const definition = { doctor_id: doctorId, clinica_id: clinicaId, aplica_a_todas_clinicas };
    // Keep resource-calendar reads within its bounded contract for long leave.
    // The future reservation guard still validates the mutation atomically.
    for (let from = new Date(start); from < end;) {
        const to = new Date(Math.min(new Date(end).getTime(), from.getTime() + 366 * 86400000));
        const rows = await require('../services/appointmentResourceCalendar.service').resourceAppointments({
            db: require('../../models'), doctorId, start: from, end: to,
        });
        const conflict = rows.find(row => scopes.applies(definition, row.clinica_id));
        if (conflict) return { id_cita: Number(conflict.id_cita), inicio: conflict.inicio, fin: conflict.fin,
            clinica_id: Number(conflict.clinica_id) };
        from = to;
    }
    return null;
}

async function findFutureAppointmentsForRowImpact({ actorId, doctorId, clinicaId, timeZone = DEFAULT_TIMEZONE, now = new Date(), earliestStart = null, latestEnd = null }) {
    const lowerBound = new Date(Math.max(new Date(now).getTime(), earliestStart ? new Date(earliestStart).getTime() : 0));
    const db = require('../../models');
    const enabled = require('../services/treatmentBookingProfile.service').bookingCapabilities().simple;
    const primary = await CitaPaciente.findAll({ where: { doctor_id: Number(doctorId), clinica_id: Number(clinicaId),
        fin: { [Op.gt]: lowerBound }, ...(latestEnd ? { inicio: { [Op.lt]: latestEnd } } : {}), ...ACTIVE_APPOINTMENT_WHERE },
        attributes: ['id_cita', 'clinica_id', 'doctor_id', 'instalacion_id', 'inicio', 'fin'],
        order: [['inicio', 'ASC']], limit: 2001, raw: true });
    const review = () => rejectPersonalScheduleTransfer(409, { code: 'booking_calendar_review_required', review_required: true,
        message: 'Hay muchas reservas afectadas. Revisa el horario por partes antes de vaciar la fila.' });
    if (primary.length > 2000) review();
    let phases = primary;
    if (enabled) {
        const ledger = await db.AppointmentBookingOccupancy.findAll({ where: {
            [Op.or]: [{ resource_key: `doctor:${Number(doctorId)}`, end_at: { [Op.gt]: lowerBound }, ...(latestEnd ? { start_at: { [Op.lt]: latestEnd } } : {}) },
                ...(primary.length ? [{ appointment_id: { [Op.in]: primary.map(row => row.id_cita) } }] : [])],
        }, include: [{ model: CitaPaciente, as: 'appointment', required: true, attributes: ['id_cita', 'clinica_id'],
            where: { clinica_id: Number(clinicaId), ...ACTIVE_APPOINTMENT_WHERE } }],
        order: [['start_at', 'ASC']], limit: 2001 });
        if (ledger.length > 2000) review();
        const segmentedIds = new Set(ledger.map(row => Number(row.appointment_id)));
        phases = [...primary.filter(row => !segmentedIds.has(Number(row.id_cita))), ...ledger
            .filter(row => row.resource_key === `doctor:${Number(doctorId)}` && new Date(row.end_at) > lowerBound && (!latestEnd || new Date(row.start_at) < latestEnd))
            .map(row => ({ id_cita: Number(row.appointment_id), clinica_id: Number(clinicaId), doctor_id: row.doctor_id,
                instalacion_id: row.installation_id, inicio: row.start_at, fin: row.end_at, segmented: true }))];
    }
    const ids = [...new Set(phases.map(row => Number(row.id_cita)))];
    if (ids.length > 2000) review();
    if (!ids.length) return [];
    const appointments = await CitaPaciente.findAll({ where: { id_cita: { [Op.in]: ids }, clinica_id: Number(clinicaId),
        ...ACTIVE_APPOINTMENT_WHERE }, include: appointmentInclude(), order: [['inicio', 'ASC']], limit: 2001 });
    await require('../services/personalScheduleProgramRead.service').attach({ db, appointments, actorId,
        accessibleClinics: getAccessibleClinicIdsForFeature });
    return appointments.map(appointment => {
        const plain = appointment.toJSON ? appointment.toJSON() : appointment;
        const affected = phases.filter(phase => Number(phase.id_cita) === Number(plain.id_cita))
            .map(({ id_cita, clinica_id, ...phase }) => phase);
        return serializeScheduleAppointment({ ...plain, affected_phases: affected }, timeZone);
    });
}

async function findAppointmentsForRecurringBlockImpact({ actorId, doctorId, clinicaId, body, timeZone }) {
    const range = buildPersonalBlockRange(body, timeZone);
    if (!range?.start || !range?.end || range.start >= range.end) return [];
    const block = { id: -1, doctor_id: doctorId, clinica_id: clinicaId, fecha_inicio: range.start,
        fecha_fin: range.end, recurrente: body.recurrente, recurrente_hasta: normalizeDateOnly(body.recurrente_hasta), excepciones: [] };
    const spanDays = Math.round((new Date(`${toDay(range.end, timeZone)}T12:00:00Z`) - new Date(`${toDay(range.start, timeZone)}T12:00:00Z`)) / 86400000);
    const latestEnd = block.recurrente_hasta ? localDateTimeToUtc(addDays(block.recurrente_hasta, spanDays), toHm(range.end, timeZone), timeZone) : null;
    const appointments = await findFutureAppointmentsForRowImpact({ actorId, doctorId, clinicaId, timeZone, earliestStart: range.start, latestEnd });
    return appointments.map(appointment => {
        const phases = (appointment.affected_phases || []).filter(phase => {
            const last = toDay(phase.fin, timeZone);
            for (let day = toDay(phase.inicio, timeZone); day && day <= last; day = addDays(day, 1)) {
                if (buildDoctorBloqueoRowsForDate([block], day, timeZone).some(projected =>
                    overlapsDateRange(phase.inicio, phase.fin, projected.fecha_inicio, projected.fecha_fin))) return true;
            }
            return false;
        });
        return phases.length ? { ...appointment, affected_phases: phases } : null;
    }).filter(Boolean);
}

function enrichExpandedShiftWithAppointments(shift, appointmentRows, timeZone = DEFAULT_TIMEZONE) {
    if (!shift?.fecha || !shift?.hora_inicio || !shift?.hora_fin) return shift;
    const clinicId = Number(shift.clinica_id);
    const shiftStart = buildDateTime(shift.fecha, shift.hora_inicio, '00:00', timeZone);
    const shiftEnd = buildDateTime(shift.fecha, shift.hora_fin, '23:59', timeZone);
    if (!shiftStart || !shiftEnd) return shift;

    const seen = new Set();
    const matches = (appointmentRows || []).filter((row) => {
        const plain = row.toJSON ? row.toJSON() : row;
        if (clinicId && !(shift.shared_clinic_ids || [clinicId]).map(Number).includes(Number(plain.clinica_id))) return false;
        return (plain.schedule_phases || [plain]).some(phase =>
            overlapsDateRange(phase.inicio, phase.fin, shiftStart, shiftEnd));
    }).filter(row => {
        if (seen.has(Number(row.id_cita))) return false;
        seen.add(Number(row.id_cita)); return true;
    });

    return {
        ...shift,
        appointments_count: matches.length,
        appointments_preview: matches.slice(0, 8).map((row) => serializeScheduleAppointment(row, timeZone)),
    };
}

function buildImpactIntervalsFromBody(body = {}, fallback = {}, timeZone = DEFAULT_TIMEZONE) {
    const action = String(body.action || fallback.action || '').trim();
    const date = normalizeDateOnly(body.source_fecha || body.fecha || body.date || fallback.fecha);
    const originalStart = normalizeHm(body.original_start || body.hora_inicio_original || fallback.original_start);
    const originalEnd = normalizeHm(body.original_end || body.hora_fin_original || fallback.original_end);
    const nextStart = normalizeHm(body.next_start || body.hora_inicio || fallback.next_start);
    const nextEnd = normalizeHm(body.next_end || body.hora_fin || fallback.next_end);
    const intervals = [];

    if (action === 'create_block' || action === 'update_block' || action === 'block') {
        if (body.all_day === true || body.fecha_inicio || body.fecha_fin) {
            const range = buildPersonalBlockRange({ ...body, fecha: body.fecha || body.date }, timeZone);
            if (!range?.start || !range?.end || range.start >= range.end) return intervals;
            let day = toDay(range.start, timeZone);
            const lastDay = toDay(range.end, timeZone);
            while (day && day <= lastDay) {
                const start = day === toDay(range.start, timeZone) ? toHm(range.start, timeZone) : '00:00';
                const end = day === lastDay ? toHm(range.end, timeZone) : '24:00';
                if (start < end) intervals.push({ fecha: day, start, end, reason: 'block' });
                day = addDays(day, 1);
            }
            return intervals;
        }
        const blockStart = normalizeHm(body.block_start || body.hora_inicio || nextStart || originalStart);
        const blockEnd = normalizeHm(body.block_end || body.hora_fin || nextEnd || originalEnd);
        if (blockStart && blockEnd && blockStart < blockEnd) {
            intervals.push({ fecha: date, start: blockStart, end: blockEnd, reason: 'block' });
        }
        return intervals;
    }

    if (!date || !originalStart || !originalEnd || originalStart >= originalEnd) return intervals;
    if (action === 'delete_shift' || action === 'delete-row' || action === 'delete_row') {
        return [{ fecha: date, start: originalStart, end: originalEnd, reason: 'delete_shift' }];
    }

    if (action === 'update_shift' || action === 'resize_shift' || action === 'move_shift') {
        if (!nextStart || !nextEnd || nextStart >= nextEnd) {
            intervals.push({ fecha: date, start: originalStart, end: originalEnd, reason: 'invalid_next_range' });
            return intervals;
        }

        const targetDate = normalizeDateOnly(body.target_fecha);
        const removed = action === 'move_shift' && targetDate && targetDate !== date
            ? [{ start: originalStart, end: originalEnd }]
            : removedHorarioIntervals(originalStart, originalEnd, nextStart, nextEnd);
        intervals.push(...removed.map(interval => ({ fecha: date, ...interval, reason: 'removed_shift_time' })));
    }

    return intervals.filter((it) => it.start && it.end && it.start < it.end);
}

async function findAppointmentsForImpact({ actorId, doctorId, clinicaId, intervals, timeZone = DEFAULT_TIMEZONE }) {
    const validIntervals = (intervals || []).filter((it) => it?.fecha && it?.start && it?.end && it.start < it.end);
    if (!Number.isFinite(Number(doctorId)) || !Number.isFinite(Number(clinicaId)) || !validIntervals.length) {
        return [];
    }

    const minDay = validIntervals.map((it) => it.fecha).sort()[0];
    const maxDay = validIntervals.map((it) => it.fecha).sort().slice(-1)[0];
    const rows = await loadAppointmentsForScheduleRange({
        actorId,
        doctorId,
        clinicIds: [clinicaId],
        from: minDay,
        to: maxDay,
    });

    const affected = rows.map((row) => {
        const plain = row.toJSON ? row.toJSON() : row;
        const phases = (plain.schedule_phases || [plain]).filter(phase => validIntervals.some(interval => {
            const start = buildDateTime(interval.fecha, interval.start, '00:00', timeZone);
            const end = interval.end === '24:00'
                ? localDateTimeToUtc(addDays(interval.fecha, 1), '00:00:00', timeZone)
                : buildDateTime(interval.fecha, interval.end, '23:59', timeZone);
            return start && end && overlapsDateRange(phase.inicio, phase.fin, start, end);
        }));
        return phases.length ? { ...plain, affected_phases: phases } : null;
    }).filter(Boolean);

    const seen = new Set();
    return affected
        .filter((row) => {
            const id = Number(row?.id_cita);
            if (!Number.isFinite(id) || seen.has(id)) return false;
            seen.add(id);
            return true;
        })
        .map((row) => serializeScheduleAppointment(row, timeZone));
}

function normalizeHorarioExceptionInput(body = {}) {
    const fecha = normalizeDateOnly(body?.fecha);
    if (!fecha) return { error: 'fecha inválida' };
    const hasCancelado = Object.prototype.hasOwnProperty.call(body, 'cancelado');
    const cancelado = hasCancelado ? body.cancelado === true || String(body.cancelado).toLowerCase() === 'true' : false;
    const horaInicio = normalizeHm(body?.hora_inicio_override);
    const horaFin = normalizeHm(body?.hora_fin_override);

    if (!cancelado) {
        if (!horaInicio || !horaFin || horaInicio >= horaFin) {
            return { error: 'hora_inicio_override/hora_fin_override inválidas' };
        }
    }

    return {
        fecha,
        cancelado,
        hora_inicio_override: cancelado ? null : horaInicio,
        hora_fin_override: cancelado ? null : horaFin,
    };
}

function normalizeBloqueoExceptionInput(body = {}) {
    const fecha = normalizeDateOnly(body?.fecha);
    if (!fecha) return { error: 'fecha inválida' };
    const cancelado = !Object.prototype.hasOwnProperty.call(body, 'cancelado')
        ? true
        : body.cancelado === true || String(body.cancelado).toLowerCase() === 'true';
    return { fecha, cancelado };
}

function expandBloqueoForRange(bloqueo, fromDate, toDate, timeZone = DEFAULT_TIMEZONE, exceptionMap = new Map()) {
    const from = normalizeDateOnly(fromDate), to = normalizeDateOnly(toDate);
    if (!bloqueo || !from || !to || from > to) return [];
    const rows = [];
    const source = { ...(bloqueo.toJSON ? bloqueo.toJSON() : bloqueo),
        excepciones: exceptionMap.get(Number(bloqueo.id)) || bloqueo.excepciones || [] };
    for (let date = from; date && date <= to; date = addDays(date, 1)) {
        const nextDay = addDays(date, 1);
        for (const projected of buildDoctorBloqueoRowsForDate([source], date, timeZone)) {
            rows.push({ bloqueo_id: Number(bloqueo.id), doctor_id: Number(bloqueo.doctor_id),
                clinica_id: bloqueo.clinica_id ?? null, fecha: date,
                hora_inicio: toHm(projected.fecha_inicio, timeZone),
                hora_fin: toDay(projected.fecha_fin, timeZone) === nextDay ? '24:00' : toHm(projected.fecha_fin, timeZone),
                motivo: bloqueo.motivo || '', tipo: bloqueo.tipo || 'ausencia', recurrente: bloqueo.recurrente || 'none', ...blockScopeFields(bloqueo) });
        }
    }
    return rows;
}

async function getOrCreateDoctorClinica(targetUserId, clinicaId, options = {}) {
    const transaction = options?.transaction;
    let dc = await DoctorClinica.findOne({
        where: { doctor_id: Number(targetUserId), clinica_id: Number(clinicaId) },
        transaction,
    });
    if (!dc) {
        const invitationWhere = await getStaffInvitationWhereForUser(targetUserId);
        const pivot = await UsuarioClinica.findOne({
            where: {
                id_usuario: Number(targetUserId),
                id_clinica: Number(clinicaId),
                rol_clinica: { [Op.in]: STAFF_ROLES },
                ...invitationWhere,
            },
            attributes: ['subrol_clinica'],
            raw: true,
            transaction,
        });
        const defaultConfig = defaultDisponibilidadConfigFromSubrol(pivot?.subrol_clinica || null);
        dc = await DoctorClinica.create({
            doctor_id: Number(targetUserId),
            clinica_id: Number(clinicaId),
            recibe_citas: defaultConfig.recibe_citas,
            activo: true,
        }, { transaction });
        return dc;
    }
    if (!dc.activo) {
        dc.activo = true;
        await dc.save({ transaction });
    }
    if (options.resolveShared !== false && Number(dc.shared_schedule_source_id) > 0) {
        const context = await scheduleSharingContext(targetUserId, clinicaId, transaction);
        return DoctorClinica.findByPk(Number(context.source.id), { transaction });
    }
    return dc;
}

async function validateSingleHorarioCandidate({ targetUserId, clinicaId, candidateHorario, excludeHorarioIds = [], transaction = null }) {
    if (!candidateHorario || candidateHorario.activo === false) {
        return null;
    }

    const sharingContext = await scheduleSharingContext(targetUserId, clinicaId, transaction);
    const sameClinicDoctorPivot = sharingContext?.source || sharingContext?.dc;

    if (sameClinicDoctorPivot) {
        const dia = normalizeDiaSemana(candidateHorario.dia_semana);
        const inicio = normalizeHm(candidateHorario.hora_inicio);
        const fin = normalizeHm(candidateHorario.hora_fin);
        const excludeIds = Array.isArray(excludeHorarioIds)
            ? excludeHorarioIds.map((id) => Number(id)).filter((id) => Number.isFinite(id))
            : [];

        const whereExisting = {
            doctor_clinica_id: sameClinicDoctorPivot.id,
            activo: true,
        };

        if (excludeIds.length) {
            whereExisting.id = { [Op.notIn]: excludeIds };
        }

        const sameClinicRows = await DoctorHorario.findAll({
            where: whereExisting,
            attributes: ['id', 'doctor_clinica_id', 'dia_semana', 'hora_inicio', 'hora_fin', 'activo', 'rrule', 'fecha_inicio_vigencia', 'fecha_fin_vigencia', 'created_at'],
            include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }],
            transaction,
        });

        const horizon = resolveScheduleRange({});
        const candidateOccurrences = expandHorariosForRange(
            [{ id: -1, doctor_clinica_id: sameClinicDoctorPivot.id, ...candidateHorario, created_at: new Date() }],
            candidateHorario.fecha_inicio_vigencia || horizon.from,
            candidateHorario.fecha_fin_vigencia || horizon.to,
            buildHorarioExceptionMap((candidateHorario.excepciones || [])
                .map(exception => ({ ...exception, doctor_horario_id: -1 }))),
        );
        const existingExceptionMap = buildHorarioExceptionMap(
            sameClinicRows.flatMap((row) => Array.isArray(row.excepciones) ? row.excepciones : []),
        );
        const existingOccurrences = expandHorariosForRange(
            sameClinicRows,
            candidateHorario.fecha_inicio_vigencia || horizon.from,
            candidateHorario.fecha_fin_vigencia || horizon.to,
            existingExceptionMap,
        );
        const overlapSameClinic = candidateOccurrences.find((occurrence) =>
            existingOccurrences.find((existing) =>
                existing.fecha === occurrence.fecha
                && hmRangesOverlap(
                    occurrence.hora_inicio,
                    occurrence.hora_fin,
                    normalizeHm(existing.hora_inicio),
                    normalizeHm(existing.hora_fin),
                )
            )
        );

        if (overlapSameClinic) {
            return {
                status: 409,
                body: {
                    message: 'El horario se solapa con otro tramo en esta clínica.',
                    code: 'STAFF_SCHEDULE_OVERLAP_SAME_CLINIC',
                    can_force: false,
                    conflicts: [{
                        clinica_id: Number(clinicaId),
                        dia_semana: dia,
                        fecha: overlapSameClinic.fecha,
                        nuevo_hora_inicio: overlapSameClinic.hora_inicio || inicio,
                        nuevo_hora_fin: overlapSameClinic.hora_fin || fin,
                        conflicto_hora_inicio: normalizeHm(
                            existingOccurrences.find((existing) =>
                                existing.fecha === overlapSameClinic.fecha
                                && hmRangesOverlap(
                                    overlapSameClinic.hora_inicio,
                                    overlapSameClinic.hora_fin,
                                    normalizeHm(existing.hora_inicio),
                                    normalizeHm(existing.hora_fin),
                                )
                            )?.hora_inicio,
                        ),
                        conflicto_hora_fin: normalizeHm(
                            existingOccurrences.find((existing) =>
                                existing.fecha === overlapSameClinic.fecha
                                && hmRangesOverlap(
                                    overlapSameClinic.hora_inicio,
                                    overlapSameClinic.hora_fin,
                                    normalizeHm(existing.hora_inicio),
                                    normalizeHm(existing.hora_fin),
                                )
                            )?.hora_fin,
                        ),
                    }],
                },
            };
        }
    }

    const crossClinicConflicts = await findCrossClinicScheduleConflicts({
        targetUserId: Number(targetUserId),
        clinicaId: Number(clinicaId),
        candidateHorarios: [candidateHorario],
        excludeHorarioIds,
        transaction,
    });
    if (crossClinicConflicts.length) {
        return {
            status: 409,
            body: {
                message: 'El horario se solapa con la disponibilidad del profesional en otra clínica.',
                code: 'STAFF_SCHEDULE_OVERLAP_OTHER_CLINIC',
                can_force: false,
                conflicts: crossClinicConflicts,
            },
        };
    }

    // A staff shift records presence, including preparation or work while the
    // clinic is closed. Reservable windows still use clinic opening hours.
    return null;
}

exports.getHorariosClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.getHorariosClinica(req, res);
};

exports.getHorariosClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canAccess = await canAccessTargetPersonal(actorId, targetUserId, clinicaId);
        if (!canAccess) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const data = await getHorariosFor(targetUserId, clinicaId);
        return res.json(data);
    } catch (error) {
        console.error('[personal.getHorariosClinica] Error:', error);
        return res.status(500).json({ message: 'Error retrieving horarios', error: error.message });
    }
};

exports.createHorarioClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.createHorarioClinica(req, res);
};

exports.createHorarioClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const horarios = normalizeHorarioRows(Array.isArray(req.body) ? req.body : [req.body]);
        if (horarios.length !== 1) {
            return res.status(400).json({ message: 'horario inválido' });
        }
        const candidate = horarios[0];

        const validationError = await validateSingleHorarioCandidate({
            targetUserId,
            clinicaId,
            candidateHorario: candidate,
        });
        if (validationError) {
            return res.status(validationError.status).json(validationError.body);
        }

        const created = await withPersonalAvailabilityMutation(req, targetUserId, async transaction => {
          const dc = await getOrCreateDoctorClinica(targetUserId, clinicaId, { transaction });
          return DoctorHorario.create({
            doctor_clinica_id: dc.id,
            dia_semana: candidate.dia_semana,
            hora_inicio: candidate.hora_inicio,
            hora_fin: candidate.hora_fin,
            activo: candidate.activo !== false,
            rrule: candidate.rrule,
            fecha_inicio_vigencia: candidate.fecha_inicio_vigencia,
            fecha_fin_vigencia: candidate.fecha_fin_vigencia,
          }, { transaction });
        });

        return res.status(201).json(availabilityResponse(req, serializeHorarioRow(created)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.createHorarioClinica] Error:', error);
        return res.status(500).json({ message: 'Error creating horario', error: error.message });
    }
};

exports.patchHorarioClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.patchHorarioClinica(req, res);
};

exports.patchHorarioClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId) || !Number.isFinite(horarioId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const existing = await DoctorHorario.findOne({
            where: { id: horarioId },
            include: [
                {
                    model: DoctorClinica,
                    as: 'doctorClinica',
                    where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                    attributes: ['id'],
                    required: true,
                },
            ],
        });
        if (!existing) {
            return res.status(404).json({ message: 'Horario not found' });
        }

        const mergedRaw = {
            dia_semana: req.body?.dia_semana ?? existing.dia_semana,
            hora_inicio: req.body?.hora_inicio ?? existing.hora_inicio,
            hora_fin: req.body?.hora_fin ?? existing.hora_fin,
            activo: req.body?.activo ?? existing.activo,
            rrule: req.body?.rrule ?? existing.rrule ?? null,
            fecha_inicio_vigencia: req.body?.fecha_inicio_vigencia ?? existing.fecha_inicio_vigencia ?? null,
            fecha_fin_vigencia: req.body?.fecha_fin_vigencia ?? existing.fecha_fin_vigencia ?? null,
        };
        const merged = normalizeHorarioRows([mergedRaw]);
        if (merged.length !== 1) {
            return res.status(400).json({ message: 'horario inválido' });
        }
        const candidate = merged[0];

        const validationError = await validateSingleHorarioCandidate({
            targetUserId,
            clinicaId,
            candidateHorario: candidate,
            excludeHorarioIds: [horarioId],
        });
        if (validationError) {
            return res.status(validationError.status).json(validationError.body);
        }

        existing.dia_semana = candidate.dia_semana;
        existing.hora_inicio = candidate.hora_inicio;
        existing.hora_fin = candidate.hora_fin;
        existing.activo = candidate.activo !== false;
        existing.rrule = candidate.rrule;
        existing.fecha_inicio_vigencia = candidate.fecha_inicio_vigencia;
        existing.fecha_fin_vigencia = candidate.fecha_fin_vigencia;
        await withPersonalAvailabilityMutation(req, targetUserId, transaction => existing.save({ transaction }));

        return res.json(availabilityResponse(req, serializeHorarioRow(existing)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.patchHorarioClinica] Error:', error);
        return res.status(500).json({ message: 'Error patching horario', error: error.message });
    }
};

exports.deleteHorarioClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.deleteHorarioClinica(req, res);
};

exports.deleteHorarioClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId) || !Number.isFinite(horarioId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const existing = await DoctorHorario.findOne({
            where: { id: horarioId },
            include: [
                {
                    model: DoctorClinica,
                    as: 'doctorClinica',
                    where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                    required: true,
                },
            ],
        });
        if (!existing) {
            return res.status(404).json({ message: 'Horario not found' });
        }

        await withPersonalAvailabilityMutation(req, targetUserId, transaction => existing.destroy({ transaction }));

        return req.personalAvailabilityUndo ? res.json(availabilityResponse(req)) : res.status(204).end();
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.deleteHorarioClinica] Error:', error);
        return res.status(500).json({ message: 'Error deleting horario', error: error.message });
    }
};

exports.getHorarioExcepcionesForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.getHorarioExcepciones(req, res);
};

exports.getHorarioExcepciones = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        if (![actorId, targetUserId, clinicaId, horarioId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }
        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const horario = await DoctorHorario.findOne({
            where: { id: horarioId },
            include: [{
                model: DoctorClinica,
                as: 'doctorClinica',
                where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                required: true,
            }],
        });
        if (!horario) return res.status(404).json({ message: 'Horario not found' });

        const rows = await DoctorHorarioExcepcion.findAll({
            where: { doctor_horario_id: horarioId },
            order: [['fecha', 'ASC'], ['id', 'ASC']],
        });
        return res.json(rows.map((row) => serializeHorarioExceptionRow(row)));
    } catch (error) {
        console.error('[personal.getHorarioExcepciones] Error:', error);
        return res.status(500).json({ message: 'Error retrieving horario exceptions', error: error.message });
    }
};

exports.createHorarioExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.createHorarioExcepcion(req, res);
};

exports.createHorarioExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        if (![actorId, targetUserId, clinicaId, horarioId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }
        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const horario = await DoctorHorario.findOne({
            where: { id: horarioId },
            include: [{
                model: DoctorClinica,
                as: 'doctorClinica',
                where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                required: true,
            }],
        });
        if (!horario) return res.status(404).json({ message: 'Horario not found' });

        const payload = normalizeHorarioExceptionInput(req.body || {});
        if (payload.error) {
            return res.status(400).json({ message: payload.error });
        }
        if (!matchesHorarioOnDate(horario, payload.fecha)) {
            return res.status(422).json({ message: 'La excepción debe corresponder a una ocurrencia válida del horario.' });
        }

        const validationError = payload.cancelado
            ? null
            : await validateHorarioExceptionCandidate({
                targetUserId,
                clinicaId,
                horarioId,
                fecha: payload.fecha,
                hora_inicio: payload.hora_inicio_override || horario.hora_inicio,
                hora_fin: payload.hora_fin_override || horario.hora_fin,
            });
        if (validationError && !payload.cancelado) {
            return res.status(validationError.status).json(validationError.body);
        }

        const [row] = await withPersonalAvailabilityMutation(req, targetUserId, transaction => DoctorHorarioExcepcion.upsert({
            doctor_horario_id: horarioId,
            fecha: payload.fecha,
            cancelado: payload.cancelado,
            hora_inicio_override: payload.hora_inicio_override,
            hora_fin_override: payload.hora_fin_override,
            creado_por: actorId,
        }, { returning: true, transaction }));

        const persisted = row || await DoctorHorarioExcepcion.findOne({
            where: { doctor_horario_id: horarioId, fecha: payload.fecha },
        });
        return res.status(201).json(availabilityResponse(req, serializeHorarioExceptionRow(persisted)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.createHorarioExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error creating horario exception', error: error.message });
    }
};

exports.patchHorarioExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.patchHorarioExcepcion(req, res);
};

exports.patchHorarioExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        const exceptionId = Number(req.params.exceptionId);
        if (![actorId, targetUserId, clinicaId, horarioId, exceptionId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }
        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const horario = await DoctorHorario.findOne({
            where: { id: horarioId },
            include: [{
                model: DoctorClinica,
                as: 'doctorClinica',
                where: await ownedDoctorClinicaWhere(targetUserId, clinicaId),
                required: true,
            }],
        });
        if (!horario) return res.status(404).json({ message: 'Horario not found' });

        const exception = await DoctorHorarioExcepcion.findOne({
            where: { id: exceptionId, doctor_horario_id: horarioId },
        });
        if (!exception) return res.status(404).json({ message: 'Horario exception not found' });

        const payload = normalizeHorarioExceptionInput({
            fecha: req.body?.fecha ?? exception.fecha,
            cancelado: Object.prototype.hasOwnProperty.call(req.body || {}, 'cancelado') ? req.body.cancelado : exception.cancelado,
            hora_inicio_override: req.body?.hora_inicio_override ?? exception.hora_inicio_override,
            hora_fin_override: req.body?.hora_fin_override ?? exception.hora_fin_override,
        });
        if (payload.error) {
            return res.status(400).json({ message: payload.error });
        }
        if (!matchesHorarioOnDate(horario, payload.fecha)) {
            return res.status(422).json({ message: 'La excepción debe corresponder a una ocurrencia válida del horario.' });
        }

        const validationError = payload.cancelado
            ? null
            : await validateHorarioExceptionCandidate({
                targetUserId,
                clinicaId,
                horarioId,
                fecha: payload.fecha,
                hora_inicio: payload.hora_inicio_override || horario.hora_inicio,
                hora_fin: payload.hora_fin_override || horario.hora_fin,
            });
        if (validationError && !payload.cancelado) {
            return res.status(validationError.status).json(validationError.body);
        }

        await withPersonalAvailabilityMutation(req, targetUserId, transaction => exception.update({
            fecha: payload.fecha,
            cancelado: payload.cancelado,
            hora_inicio_override: payload.hora_inicio_override,
            hora_fin_override: payload.hora_fin_override,
        }, { transaction }));
        return res.json(availabilityResponse(req, serializeHorarioExceptionRow(exception)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.patchHorarioExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error updating horario exception', error: error.message });
    }
};

exports.deleteHorarioExcepcionForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.deleteHorarioExcepcion(req, res);
};

exports.deleteHorarioExcepcion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        const horarioId = Number(req.params.horarioId);
        const exceptionId = Number(req.params.exceptionId);
        if (![actorId, targetUserId, clinicaId, horarioId, exceptionId].every((v) => Number.isFinite(v))) {
            return res.status(400).json({ message: 'Invalid id' });
        }
        const canEdit = await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId);
        if (!canEdit) return res.status(403).json({ message: 'Forbidden' });

        const ownedHorario = await DoctorHorario.findOne({ where: { id: horarioId },
            include: [{ model: DoctorClinica, as: 'doctorClinica', required: true,
                where: await ownedDoctorClinicaWhere(targetUserId, clinicaId) }] });
        if (!ownedHorario) return res.status(404).json({ message: 'Horario not found' });
        const deleted = await withPersonalAvailabilityMutation(req, targetUserId, transaction => DoctorHorarioExcepcion.destroy({
            where: { id: exceptionId, doctor_horario_id: horarioId },
            transaction,
        }));
        if (!deleted) return res.status(404).json({ message: 'Horario exception not found' });
        return req.personalAvailabilityUndo ? res.json(availabilityResponse(req)) : res.status(204).end();
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.deleteHorarioExcepcion] Error:', error);
        return res.status(500).json({ message: 'Error deleting horario exception', error: error.message });
    }
};

exports.moveHorarioClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.moveHorarioClinica(req, res);
};

exports.copyHorarioClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.copyHorarioClinica(req, res);
};

function rejectPersonalScheduleTransfer(status, body) {
    throw Object.assign(new Error(body.message), { personalScheduleStatus: status, personalScheduleBody: body });
}

function sendPersonalScheduleTransferError(error, res) {
    if (/^personal_(?:schedule_sharing|block_scope)_/.test(error?.code || '')) {
        res.status(error.status || 409).json({ code: error.code, message: error.message });
        return true;
    }
    if (!error?.personalScheduleStatus) return false;
    res.status(error.personalScheduleStatus).json(error.personalScheduleBody);
    return true;
}

async function ownedHorarioInclude(doctorId, clinicaId, transaction = null) {
    return [{ model: DoctorClinica, as: 'doctorClinica',
        where: await ownedDoctorClinicaWhere(doctorId, clinicaId, transaction), attributes: ['id', 'clinica_id'], required: true },
        { model: DoctorHorarioExcepcion, as: 'excepciones' }];
}

function scheduleExceptionFields(exception) {
    const plain = exception.toJSON ? exception.toJSON() : exception;
    return { fecha: plain.fecha, cancelado: plain.cancelado, hora_inicio_override: plain.hora_inicio_override,
        hora_fin_override: plain.hora_fin_override };
}

exports.copyHorarioClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isSafeInteger(actorId) || actorId <= 0) return res.status(401).json({ message: 'Auth failed!' });
        const targetUserId = Number(req.params.id);
        const sourceDoctorId = Number(req.body?.source_doctor_id);
        const sourceClinicaId = Number(req.body?.source_clinica_id);
        const toClinicaId = Number(req.body?.to_clinica_id);
        const bulk = Object.prototype.hasOwnProperty.call(req.body || {}, 'source_horario_ids');
        const rawIds = bulk ? req.body.source_horario_ids : [req.body?.source_horario_id];
        if (![targetUserId, sourceDoctorId, sourceClinicaId, toClinicaId].every(id => Number.isSafeInteger(id) && id > 0)
            || !Array.isArray(rawIds) || !rawIds.length || rawIds.length > 31
            || rawIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)
            || new Set(rawIds.map(Number)).size !== rawIds.length
            || (bulk && ['dia_semana', 'hora_inicio', 'hora_fin', 'activo', 'rrule', 'fecha_inicio_vigencia', 'fecha_fin_vigencia']
                .some(key => Object.prototype.hasOwnProperty.call(req.body, key)))) {
            return res.status(400).json({ message: 'Invalid copy payload' });
        }
        const sourceIds = rawIds.map(Number);
        const [canReadSource, canEditTarget] = await Promise.all([
            pinSharedScheduleAccess(req, actorId, sourceDoctorId, sourceClinicaId), pinSharedScheduleAccess(req, actorId, targetUserId, toClinicaId),
        ]);
        if (!canReadSource || !canEditTarget) return res.status(403).json({ message: 'Forbidden' });

        const created = await withPersonalAvailabilityMutation(req, [sourceDoctorId, targetUserId], async transaction => {
                const sources = await DoctorHorario.findAll({ where: { id: { [Op.in]: sourceIds } },
                    include: await ownedHorarioInclude(sourceDoctorId, sourceClinicaId, transaction), order: [['id', 'ASC']],
                    transaction, lock: transaction.LOCK.UPDATE });
                if (sources.length !== sourceIds.length) rejectPersonalScheduleTransfer(404, { message: 'Horario not found' });
                const targetDc = await getOrCreateDoctorClinica(targetUserId, toClinicaId, { transaction });
                if (sourceDoctorId === targetUserId && sources.some(source => Number(source.doctor_clinica_id) === Number(targetDc.id))) {
                    rejectPersonalScheduleTransfer(409, { code: 'SAME_SHARED_SCHEDULE',
                        message: 'Estas clínicas ya comparten el mismo calendario. Elige otro destino para copiar.' });
                }
                const copies = [];
                for (const id of sourceIds) {
                    const source = sources.find(row => Number(row.id) === id);
                    if (!source) rejectPersonalScheduleTransfer(404, { message: 'Horario not found' });
                    const [candidate] = normalizeHorarioRows([horarioTransferFields(source, bulk ? {} : req.body)]);
                    if (!candidate) rejectPersonalScheduleTransfer(400, { message: 'horario inválido' });
                    const exceptions = (source.excepciones || []).map(scheduleExceptionFields);
                    const validationError = await validateSingleHorarioCandidate({ targetUserId, clinicaId: toClinicaId,
                        candidateHorario: { ...candidate, excepciones: exceptions }, transaction });
                    if (validationError) rejectPersonalScheduleTransfer(validationError.status, validationError.body);
                    const copy = await DoctorHorario.create({ ...candidate, doctor_clinica_id: targetDc.id }, { transaction });
                    copy.excepciones = exceptions.length ? await DoctorHorarioExcepcion.bulkCreate(exceptions.map(exception => ({
                        ...exception, doctor_horario_id: copy.id, creado_por: actorId,
                    })), { transaction }) : [];
                    copies.push(copy);
                }
                return copies;
            });
        return res.status(201).json(availabilityResponse(req, { message: bulk ? 'Fila copiada correctamente.' : 'Horario copiado correctamente.',
            copied: { source_doctor_id: sourceDoctorId, source_clinica_id: sourceClinicaId,
                target_doctor_id: targetUserId, target_clinica_id: toClinicaId,
                ...(bulk ? { source_horario_ids: sourceIds, horarios: created.map(serializeHorarioRow) }
                    : { source_horario_id: sourceIds[0], horario: serializeHorarioRow(created[0]) }) } }));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.copyHorarioClinica] Error:', error);
        return res.status(500).json({ message: 'Error copying horario', error: error.message });
    }
};

exports.moveHorarioClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isSafeInteger(actorId) || actorId <= 0) return res.status(401).json({ message: 'Auth failed!' });
        const sourceDoctorId = Number(req.params.id);
        const targetUserId = Number(req.body?.to_doctor_id ?? sourceDoctorId);
        const horarioId = Number(req.body?.horario_id);
        const fromClinicaId = Number(req.body?.from_clinica_id);
        const toClinicaId = Number(req.body?.to_clinica_id);
        const hasSourceDate = Object.prototype.hasOwnProperty.call(req.body || {}, 'source_fecha');
        const hasTargetDate = Object.prototype.hasOwnProperty.call(req.body || {}, 'target_fecha');
        const sourceDate = normalizeDateOnly(req.body?.source_fecha);
        const targetDate = normalizeDateOnly(req.body?.target_fecha);
        const occurrence = hasSourceDate || hasTargetDate;
        if (![sourceDoctorId, targetUserId, horarioId, fromClinicaId, toClinicaId]
            .every(id => Number.isSafeInteger(id) && id > 0)
            || (occurrence && (!sourceDate || !targetDate || !hasSourceDate || !hasTargetDate))) {
            return res.status(400).json({ message: 'Invalid move payload' });
        }
        if (sourceDoctorId === targetUserId && fromClinicaId === toClinicaId && (!occurrence || sourceDate === targetDate)) {
            return res.status(400).json({ message: occurrence ? 'El origen y destino no pueden ser la misma ocurrencia.'
                : 'La clínica origen y destino no pueden ser la misma.',
            code: occurrence ? 'SAME_SOURCE_AND_TARGET_OCCURRENCE' : 'SAME_SOURCE_AND_TARGET_CLINIC' });
        }
        const [canEditSource, canEditTarget] = await Promise.all([
            pinSharedScheduleAccess(req, actorId, sourceDoctorId, fromClinicaId), pinSharedScheduleAccess(req, actorId, targetUserId, toClinicaId),
        ]);
        if (!canEditSource || !canEditTarget) return res.status(403).json({ message: 'Forbidden' });

        const moved = await withPersonalAvailabilityMutation(req, [sourceDoctorId, targetUserId], async transaction => {
                const existing = await DoctorHorario.findOne({ where: { id: horarioId },
                    include: await ownedHorarioInclude(sourceDoctorId, fromClinicaId, transaction), transaction, lock: transaction.LOCK.UPDATE });
                if (!existing) rejectPersonalScheduleTransfer(404, { message: 'Horario not found' });
                let rawCandidate = horarioTransferFields(existing, req.body);
                if (occurrence) {
                    const [sourceOccurrence] = expandHorariosForDate([existing], sourceDate,
                        buildHorarioExceptionMap(existing.excepciones || []));
                    if (!sourceOccurrence) rejectPersonalScheduleTransfer(422, {
                        message: 'La fecha origen debe corresponder a una ocurrencia vigente del horario.',
                        code: 'INVALID_SOURCE_SCHEDULE_OCCURRENCE',
                    });
                    rawCandidate = { dia_semana: dayIndexFromDate(targetDate),
                        hora_inicio: req.body?.hora_inicio ?? sourceOccurrence.hora_inicio,
                        hora_fin: req.body?.hora_fin ?? sourceOccurrence.hora_fin,
                        activo: req.body?.activo ?? true, rrule: null,
                        fecha_inicio_vigencia: targetDate, fecha_fin_vigencia: targetDate };
                }
                const [candidate] = normalizeHorarioRows([rawCandidate]);
                if (!candidate) rejectPersonalScheduleTransfer(400, { message: 'horario inválido' });
                const targetDc = await getOrCreateDoctorClinica(targetUserId, toClinicaId, { transaction });
                if (sourceDoctorId === targetUserId && Number(existing.doctor_clinica_id) === Number(targetDc.id)
                    && (!occurrence || sourceDate === targetDate)) {
                    rejectPersonalScheduleTransfer(409, { code: 'SAME_SHARED_SCHEDULE',
                        message: 'Estas clínicas comparten el mismo calendario. Elige otra fecha para mover la ocurrencia.' });
                }
                if (occurrence) {
                    // Target validation reads this cancellation in the same
                    // transaction. A failed target write rolls it back as well.
                    await DoctorHorarioExcepcion.upsert({ doctor_horario_id: horarioId, fecha: sourceDate,
                        cancelado: true, hora_inicio_override: null, hora_fin_override: null, creado_por: actorId }, { transaction });
                }
                const validationError = await validateSingleHorarioCandidate({ targetUserId, clinicaId: toClinicaId,
                    candidateHorario: { ...candidate, excepciones: occurrence ? [] : (existing.excepciones || []).map(scheduleExceptionFields) },
                    excludeHorarioIds: occurrence ? [] : [horarioId], transaction });
                if (validationError) rejectPersonalScheduleTransfer(validationError.status, validationError.body);
                if (occurrence) {
                    const created = await DoctorHorario.create({ ...candidate, doctor_clinica_id: targetDc.id }, { transaction });
                    created.excepciones = [];
                    return created;
                }
                // Updating the same row preserves its ID, every exception and
                // any reference to that pattern. No copy-then-delete window.
                await existing.update({ ...candidate, doctor_clinica_id: targetDc.id }, { transaction });
                return existing;
            });
        return res.json(availabilityResponse(req, { message: 'Horario movido correctamente.', moved: {
            horario_id_origen: horarioId, clinica_id_origen: fromClinicaId, clinica_id_destino: toClinicaId,
            doctor_id_origen: sourceDoctorId, doctor_id_destino: targetUserId, scope: occurrence ? 'occurrence' : 'pattern',
            ...(occurrence ? { source_fecha: sourceDate, target_fecha: targetDate } : {}), horario: serializeHorarioRow(moved),
        } }));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.moveHorarioClinica] Error:', error);
        return res.status(500).json({ message: 'Error moving horario', error: error.message });
    }
};

exports.mergeHorariosClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.mergeHorariosClinica(req, res);
};

exports.mergeHorariosClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isSafeInteger(actorId) || actorId <= 0) return res.status(401).json({ message: 'Auth failed!' });
        const doctorId = Number(req.params.id), clinicaId = Number(req.body?.clinica_id);
        const keepId = Number(req.body?.keep_horario_id), deleteId = Number(req.body?.delete_horario_id);
        const hasDate = Object.prototype.hasOwnProperty.call(req.body || {}, 'fecha');
        const date = normalizeDateOnly(req.body?.fecha);
        const start = normalizeHm(req.body?.hora_inicio), end = normalizeHm(req.body?.hora_fin);
        if (![doctorId, clinicaId, keepId, deleteId].every(id => Number.isSafeInteger(id) && id > 0)
            || keepId === deleteId || (hasDate && !date) || !start || !end || start >= end) {
            return res.status(400).json({ message: 'Invalid merge payload' });
        }
        if (!await pinSharedScheduleAccess(req, actorId, doctorId, clinicaId)) return res.status(403).json({ message: 'Forbidden' });
        const merged = await withPersonalAvailabilityMutation(req, doctorId, async transaction => {
            const rows = await DoctorHorario.findAll({ where: { id: { [Op.in]: [keepId, deleteId] } },
                include: await ownedHorarioInclude(doctorId, clinicaId, transaction), order: [['id', 'ASC']],
                transaction, lock: transaction.LOCK.UPDATE });
            if (rows.length !== 2) rejectPersonalScheduleTransfer(404, { message: 'Horario not found' });
            const keep = rows.find(row => Number(row.id) === keepId), removed = rows.find(row => Number(row.id) === deleteId);
            const exceptions = row => (row.excepciones || []).map(scheduleExceptionFields)
                .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
            let effective = rows;
            if (hasDate) {
                effective = expandHorariosForDate(rows, date,
                    buildHorarioExceptionMap(rows.flatMap(row => row.excepciones || [])));
                if (effective.length !== 2) rejectPersonalScheduleTransfer(422, {
                    code: 'INVALID_SOURCE_SCHEDULE_OCCURRENCE', message: 'Ambos tramos deben tener una ocurrencia vigente en la fecha elegida.' });
            } else {
                const metadata = row => JSON.stringify([Number(row.dia_semana), row.activo !== false,
                    row.rrule || null, normalizeDateOnly(row.fecha_inicio_vigencia), normalizeDateOnly(row.fecha_fin_vigencia), exceptions(row)]);
                if (keep.activo === false || removed.activo === false || metadata(keep) !== metadata(removed)) {
                    rejectPersonalScheduleTransfer(422, { code: 'INCOMPATIBLE_SCHEDULE_MERGE_PATTERNS',
                        message: 'Para fusionar patrones deben coincidir el día, la recurrencia, la vigencia y las excepciones. Elige una fecha concreta.' });
                }
            }
            const ranges = effective.map(row => ({ start: normalizeHm(row.hora_inicio), end: normalizeHm(row.hora_fin) }))
                .sort((a, b) => String(a.start).localeCompare(String(b.start)));
            const unionEnd = ranges[0].end > ranges[1].end ? ranges[0].end : ranges[1].end;
            if (ranges.some(range => !range.start || !range.end || range.start >= range.end)
                || ranges[0].end < ranges[1].start || start !== ranges[0].start || end !== unionEnd) {
                rejectPersonalScheduleTransfer(422, { code: 'INVALID_SCHEDULE_MERGE_RANGE',
                    message: 'La fusión debe conservar la unión exacta de dos tramos contiguos, sin huecos ni recortes.' });
            }
            const rawCandidate = hasDate ? { dia_semana: dayIndexFromDate(date), hora_inicio: start, hora_fin: end,
                activo: true, rrule: null, fecha_inicio_vigencia: date, fecha_fin_vigencia: date, excepciones: [] }
                : { ...horarioTransferFields(keep), hora_inicio: start, hora_fin: end, excepciones: exceptions(keep) };
            const [normalized] = normalizeHorarioRows([rawCandidate]);
            if (!normalized) rejectPersonalScheduleTransfer(400, { message: 'horario inválido' });
            const candidate = { ...normalized, excepciones: rawCandidate.excepciones };
            const validationError = await validateSingleHorarioCandidate({ targetUserId: doctorId, clinicaId,
                candidateHorario: candidate, excludeHorarioIds: [keepId, deleteId], transaction });
            if (validationError) rejectPersonalScheduleTransfer(validationError.status, validationError.body);
            if (hasDate) {
                await DoctorHorarioExcepcion.upsert({ doctor_horario_id: keepId, fecha: date, cancelado: false,
                    hora_inicio_override: start, hora_fin_override: end, creado_por: actorId }, { transaction });
                await DoctorHorarioExcepcion.upsert({ doctor_horario_id: deleteId, fecha: date, cancelado: true,
                    hora_inicio_override: null, hora_fin_override: null, creado_por: actorId }, { transaction });
            } else {
                await keep.update({ hora_inicio: start, hora_fin: end }, { transaction });
                await DoctorHorario.destroy({ where: { id: deleteId, doctor_clinica_id: keep.doctor_clinica_id }, transaction });
            }
            return keep;
        });
        return res.json(availabilityResponse(req, { message: 'Horarios fusionados correctamente.', merged: {
            scope: hasDate ? 'occurrence' : 'pattern', ...(hasDate ? { fecha: date } : {}),
            horario_id_conservado: keepId, horario_id_eliminado: deleteId, horario: serializeHorarioRow(merged),
        } }));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.mergeHorariosClinica] Error:', error);
        return res.status(500).json({ message: 'Error merging horarios', error: error.message });
    }
};

exports.updateHorariosClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.updateHorariosClinica(req, res);
};

exports.appendHorariosClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.appendHorariosClinica(req, res);
};

exports.appendHorariosClinica = async (req, res) => {
    // A dedicated endpoint fails closed on older servers that cannot append.
    req.body = { ...(Array.isArray(req.body) ? { horarios: req.body } : req.body || {}), append_only: true };
    return exports.updateHorariosClinica(req, res);
};

exports.updateHorariosClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) return res.status(401).json({ message: 'Auth failed!' });
        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) return res.status(400).json({ message: 'Invalid id' });
        if (!await pinSharedScheduleAccess(req, actorId, targetUserId, clinicaId)) return res.status(403).json({ message: 'Forbidden' });
        const hasAppendOnly = !Array.isArray(req.body) && Object.prototype.hasOwnProperty.call(req.body || {}, 'append_only');
        if (hasAppendOnly && typeof req.body.append_only !== 'boolean') return res.status(400).json({ message: 'append_only debe ser verdadero o falso.' });
        const appendOnly = hasAppendOnly && req.body.append_only;
        const rawRows = Array.isArray(req.body) ? req.body : req.body?.horarios;
        if (!Array.isArray(rawRows) || rawRows.some(row => !row || typeof row !== 'object')) {
            return res.status(400).json({ message: 'horarios inválidos' });
        }
        if (appendOnly && (!rawRows.length || rawRows.some(row => Object.prototype.hasOwnProperty.call(row, 'id')))) {
            return res.status(400).json({ message: 'append_only requiere horarios nuevos sin id.' });
        }
        const suppliedIds = rawRows.filter(row => Object.prototype.hasOwnProperty.call(row, 'id')).map(row => Number(row.id));
        if (suppliedIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(suppliedIds).size !== suppliedIds.length) {
            return res.status(400).json({ message: 'Invalid horario ids' });
        }
        const rows = await withPersonalAvailabilityMutation(req, targetUserId, async transaction => {
            const dc = await getOrCreateDoctorClinica(targetUserId, clinicaId, { transaction });
            const existing = await DoctorHorario.findAll({ where: { doctor_clinica_id: dc.id },
                include: [{ model: DoctorHorarioExcepcion, as: 'excepciones' }], order: [['id', 'ASC']],
                transaction, lock: transaction.LOCK.UPDATE });
            if (suppliedIds.some(id => !existing.some(row => Number(row.id) === id))) {
                rejectPersonalScheduleTransfer(404, { message: 'Horario not found' });
            }
            const candidates = rawRows.map(raw => {
                const original = Object.prototype.hasOwnProperty.call(raw, 'id')
                    ? existing.find(row => Number(row.id) === Number(raw.id)) : null;
                const [candidate] = normalizeHorarioRows([original ? horarioTransferFields(original, raw) : raw]);
                if (!candidate) rejectPersonalScheduleTransfer(400, { message: 'horarios inválidos' });
                return { original, candidate };
            });
            const removedIds = appendOnly ? [] : existing.filter(row => !suppliedIds.includes(Number(row.id))).map(row => Number(row.id));
            if (removedIds.length) await DoctorHorario.destroy({ where: { doctor_clinica_id: dc.id,
                id: { [Op.in]: removedIds } }, transaction });
            const persisted = appendOnly ? [...existing] : [];
            const added = [];
            for (const { original, candidate } of candidates) {
                if (original) {
                    await original.update(candidate, { transaction });
                    persisted.push(original);
                } else {
                    const created = await DoctorHorario.create({ ...candidate, doctor_clinica_id: dc.id }, { transaction });
                    created.excepciones = [];
                    persisted.push(created);
                    added.push(created);
                }
            }
            // Validate the final set inside the transaction. Existing IDs and
            // exception rows survive, and a conflict rolls back every change.
            for (const row of appendOnly ? added : persisted) {
                const validationError = await validateSingleHorarioCandidate({ targetUserId, clinicaId,
                    candidateHorario: { ...horarioTransferFields(row), excepciones: (row.excepciones || []).map(scheduleExceptionFields) },
                    excludeHorarioIds: [Number(row.id)], transaction });
                if (validationError) rejectPersonalScheduleTransfer(validationError.status, validationError.body);
            }
            return persisted;
        });
        return res.json(availabilityResponse(req, rows.map(serializeHorarioRow)));
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.updateHorariosClinica] Error:', error);
        return res.status(500).json({ message: 'Error updating horarios', error: error.message });
    }
};

exports.updateDisponibilidadConfigClinicaForCurrent = async (req, res) => {
    req.params.id = String(req.userData?.userId || '');
    return exports.updateDisponibilidadConfigClinica(req, res);
};

exports.updateDisponibilidadConfigClinica = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const targetUserId = Number(req.params.id);
        const clinicaId = Number(req.params.clinicaId);
        if (!Number.isFinite(targetUserId) || !Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'Invalid id' });
        }

        const hasRecibeCitasInput = Object.prototype.hasOwnProperty.call(req.body || {}, 'recibe_citas');
        const hasOverlapInput = Object.prototype.hasOwnProperty.call(req.body || {}, 'allow_overlap_confirmation');
        if (!hasRecibeCitasInput && !hasOverlapInput) {
            return res.status(400).json({
                message: 'Indica recibe_citas o allow_overlap_confirmation',
            });
        }

        const recibeCitas = parseRecibeCitasInput(req.body?.recibe_citas);
        if (hasRecibeCitasInput && recibeCitas == null) {
            return res.status(400).json({
                message: 'recibe_citas inválido',
                allowed: [true, false],
            });
        }

        // Reglas MVP: same gate as horarios (self in clinic, or owner/admin for others).
        const canEdit = await canEditHorarios(actorId, targetUserId, clinicaId);
        const canEditOverlap = !hasOverlapInput || await canUserAccessFeature({ actorId, featureKey: 'clinic.settings.edit', clinicId: clinicaId });
        if (!canEdit || !canEditOverlap) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        if (hasOverlapInput && typeof req.body.allow_overlap_confirmation !== 'boolean') return res.status(400).json({ message: 'allow_overlap_confirmation debe ser verdadero o falso.' });

        // Configuration changes invalidate older availability receipts, but do
        // not offer Undo of receives-appointments or overlap settings themselves.
        const dc = await withDoctorCalendarMutation(targetUserId, async transaction => {
            const link = await getOrCreateDoctorClinica(targetUserId, clinicaId, { transaction, resolveShared: false });
            await link.update({ ...(hasRecibeCitasInput ? { recibe_citas: recibeCitas } : {}),
                ...(hasOverlapInput ? { allow_overlap_confirmation: req.body.allow_overlap_confirmation } : {}) }, { transaction });
            const audit = require('../services/platformAudit.clinicalActions');
            await audit.record({ db: scheduleDb(), transaction, actor: audit.requestActor(req),
                action: 'schedule.staff_booking_settings_changed', clinicId: clinicaId, resourceId: targetUserId });
            return link;
        });

        return res.json({
            id: dc.id,
            doctor_id: dc.doctor_id,
            clinica_id: dc.clinica_id,
            activo: !!dc.activo,
            recibe_citas: normalizeRecibeCitas(dc.recibe_citas, false),
            allow_overlap_confirmation: !!dc.allow_overlap_confirmation,
        });
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.updateDisponibilidadConfigClinica] Error:', error);
        return res.status(500).json({ message: 'Error updating disponibilidad config', error: error.message });
    }
};

// Wrapper: /api/personal/:id/horarios?clinica_id=...
exports.getHorarios = async (req, res) => {
    try {
        const clinicaId = parseIntOrNull(req.query?.clinica_id ?? req.query?.clinic_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id is required' });
        }
        req.params.clinicaId = String(clinicaId);
        return exports.getHorariosClinica(req, res);
    } catch (error) {
        console.error('[personal.getHorarios] Error:', error);
        return res.status(500).json({ message: 'Error retrieving horarios', error: error.message });
    }
};

exports.updateHorarios = async (req, res) => {
    try {
        const clinicaId = parseIntOrNull(req.query?.clinica_id ?? req.query?.clinic_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id is required' });
        }
        req.params.clinicaId = String(clinicaId);
        return exports.updateHorariosClinica(req, res);
    } catch (error) {
        console.error('[personal.updateHorarios] Error:', error);
        return res.status(500).json({ message: 'Error updating horarios', error: error.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// Bloque 6.1 — Onboarding / Invitación de personal
// ═══════════════════════════════════════════════════════════════

const crypto = require('crypto');

/**
 * POST /api/personal/buscar
 * Busca usuarios existentes por email exacto.
 * Devuelve coincidencias con su estado de vinculación a la clínica solicitada.
 *
 * Body: { query: string, clinica_id: number }
 */
exports.buscarPersonal = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const { query, clinica_id } = req.body;
        if (!query || typeof query !== 'string') {
            return res.status(400).json({ message: 'query es obligatorio' });
        }
        const email = normalizeEmail(query);
        if (!email) {
            return res.status(400).json({ message: 'Debes introducir un email completo' });
        }
        const clinicaId = parseIntOrNull(clinica_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id es obligatorio' });
        }

        // Invitar/buscar personal es una acción de gestión: admin global,
        // roles de administración o permiso explicito team.manage en la clínica.
        const canManageClinicPersonal = isAdmin(actorId)
            || await canManageTeamInClinic(actorId, clinicaId);
        if (!canManageClinicPersonal) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const escapedEmail = escapeJsonString(email);
        const users = await Usuario.findAll({
            attributes: ['id_usuario', 'nombre', 'apellidos', 'email_usuario', 'telefono', 'avatar', 'es_provisional'],
            where: {
                [Op.or]: [
                    { email_usuario: email },
                    { emails_alternativos: { [Op.like]: `%"${escapedEmail}"%` } },
                ],
            },
            include: [
                {
                    model: Clinica,
                    as: 'Clinicas',
                    attributes: ['id_clinica'],
                    required: false,
                    through: {
                        attributes: ['rol_clinica', 'subrol_clinica', 'estado_invitacion'],
                    },
                },
            ],
            order: [['nombre', 'ASC']],
            limit: 1,
        });

        // Enriquecer cada resultado con su estado respecto a la clínica solicitada
        const results = users.map((u) => {
            const json = u.toJSON();

            const clinicas = json.Clinicas || [];
            const pivot = clinicas.find(
                (c) => Number(c.id_clinica) === clinicaId,
            );

            return {
                id_usuario: json.id_usuario,
                nombre: json.nombre,
                apellidos: json.apellidos || '',
                email_usuario: json.email_usuario || '',
                telefono: json.telefono || '',
                avatar: json.avatar || null,
                es_provisional: !!json.es_provisional,
                vinculacion_clinica: pivot
                    ? {
                          ya_vinculado: true,
                          rol_clinica: pivot.UsuarioClinica?.rol_clinica || null,
                          subrol_clinica: pivot.UsuarioClinica?.subrol_clinica || null,
                          estado_invitacion: pivot.UsuarioClinica?.estado_invitacion || null,
                      }
                    : { ya_vinculado: false },
            };
        });

        return res.json(results);
    } catch (error) {
        console.error('[personal.buscarPersonal] Error:', error);
        return res.status(500).json({ message: 'Error en búsqueda', error: error.message });
    }
};

/**
 * POST /api/personal/invitar
 * Invita a un usuario existente o crea uno provisional y lo vincula a la clínica.
 *
 * Body: {
 *   clinica_id: number,
 *   rol_clinica: 'personaldeclinica' | 'propietario',
 *   subrol_clinica: string | null,
 *   // Si el usuario ya existe:
 *   id_usuario?: number,
 *   // Si es nuevo (provisional):
 *   nombre?: string,
 *   apellidos?: string,
 *   email_usuario?: string,
 *   telefono?: string,
 * }
 */
exports.invitarPersonal = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const {
            clinica_id,
            rol_clinica = 'personaldeclinica',
            subrol_clinica = null,
            id_usuario,
            nombre,
            apellidos,
            email_usuario,
            telefono,
            recibe_citas,
        } = req.body;

        const clinicaId = parseIntOrNull(clinica_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id es obligatorio' });
        }

        // Invitar personal es una acción de gestión: admin global,
        // roles de administración o permiso explicito team.manage en la clínica.
        if (String(subrol_clinica || '').trim() === 'Director de pacientes') {
            return res.status(400).json({
                message: 'Director de pacientes se asigna desde Usuarios, no desde Personal.',
                code: 'patient_direction_is_not_clinic_staff',
            });
        }
        const canManageClinicPersonal = isAdmin(actorId)
            || await canManageTeamInClinic(actorId, clinicaId);
        if (!canManageClinicPersonal) {
            return res.status(403).json({ message: 'Forbidden' });
        }
        // Verificar que la clínica existe
        const clinica = await Clinica.findByPk(clinicaId);
        if (!clinica) {
            return res.status(404).json({ message: 'Clínica no encontrada' });
        }

        if (!INVITABLE_ROLES.includes(rol_clinica)) {
            return res.status(400).json({ message: `rol_clinica debe ser uno de: ${INVITABLE_ROLES.join(', ')}` });
        }

        const canManageOwnerMembership = await canManageOwnerMembershipInClinic(actorId, clinicaId);
        if (rol_clinica === 'propietario' && !canManageOwnerMembership) {
            return res.status(403).json({
                message: 'No puedes asignar propietarios de clínica.',
                code: 'owner_membership_manage_forbidden',
            });
        }

        const hasRecibeCitasInput = Object.prototype.hasOwnProperty.call(req.body || {}, 'recibe_citas');
        const requestedRecibeCitas = hasRecibeCitasInput ? parseRecibeCitasInput(recibe_citas) : null;
        if (hasRecibeCitasInput && requestedRecibeCitas == null) {
            return res.status(400).json({
                message: 'recibe_citas inválido',
                allowed: [true, false],
            });
        }

        let targetUser;
        let isNewProvisional = false;
        if (id_usuario) {
            // ── Invitar usuario existente ──
            targetUser = await Usuario.findByPk(id_usuario, {
                attributes: { exclude: ['password_usuario'] },
            });
            if (!targetUser) {
                return res.status(404).json({ message: 'Usuario no encontrado' });
            }

            // Verificar si ya está vinculado a esta clínica
            const existingPivot = await UsuarioClinica.findOne({
                where: { id_usuario: targetUser.id_usuario, id_clinica: clinicaId },
            });
            if (existingPivot) {
                const existingEstado = normalizeEstadoInvitacion(existingPivot.estado_invitacion, 'aceptada') || 'aceptada';
                const touchesOwnerMembership = existingPivot.rol_clinica === 'propietario' || rol_clinica === 'propietario';
                if (touchesOwnerMembership && !canManageOwnerMembership) {
                    return res.status(403).json({
                        message: 'No puedes modificar propietarios de clínica.',
                        code: 'owner_membership_manage_forbidden',
                    });
                }

                // Si está pendiente/rechazada, se permite reenviar la invitación.
                if (existingEstado === 'pendiente' || existingEstado === 'rechazada') {
                    const cooldownRemainingMs = getInviteResendRemainingMs(existingPivot.invited_at);
                    if (cooldownRemainingMs > 0) {
                        const retryAfterSeconds = Math.ceil(cooldownRemainingMs / 1000);
                        const waitLabel = formatCooldownWindowLabel(cooldownRemainingMs);
                        res.set('Retry-After', String(retryAfterSeconds));
                        return res.status(429).json({
                            message: `Debes esperar ${waitLabel} para reenviar esta invitación.`,
                            code: 'invite_resend_cooldown',
                            retry_after_seconds: retryAfterSeconds,
                            retry_after_ms: cooldownRemainingMs,
                        });
                    }

                    const resentToken = crypto.randomBytes(32).toString('hex');
                    const now = new Date();
                    const nextSubrol = (subrol_clinica !== undefined)
                        ? (subrol_clinica || null)
                        : existingPivot.subrol_clinica;

                    existingPivot.rol_clinica = rol_clinica || existingPivot.rol_clinica;
                    existingPivot.subrol_clinica = nextSubrol;
                    existingPivot.estado_invitacion = 'pendiente';
                    existingPivot.invite_token = resentToken;
                    existingPivot.invited_at = now;
                    existingPivot.responded_at = null;
                    existingPivot.invitado_por = actorId;
                    existingPivot.fecha_invitacion = now;
                    await existingPivot.save({
                        fields: [
                            'rol_clinica',
                            'subrol_clinica',
                            'estado_invitacion',
                            'invite_token',
                            'invited_at',
                            'responded_at',
                            'invitado_por',
                            'fecha_invitacion',
                            'updated_at',
                        ],
                    });

                    if (hasRecibeCitasInput || targetUser.es_provisional) {
                        await ensureDoctorClinicaRow({
                            userId: targetUser.id_usuario,
                            clinicaId,
                            subrolClinica: nextSubrol,
                            activo: targetUser.es_provisional ? true : undefined,
                            recibeCitas: requestedRecibeCitas,
                        });
                    }

                    const userJson = targetUser.toJSON ? targetUser.toJSON() : { ...targetUser };
                    delete userJson.password_usuario;

                    return res.status(200).json({
                        message: 'Invitación reenviada',
                        usuario: userJson,
                        clinica_id: clinicaId,
                        estado_invitacion: 'pendiente',
                        invite_token: resentToken,
                        es_provisional: !!targetUser.es_provisional,
                        recibe_citas: requestedRecibeCitas ?? defaultDisponibilidadConfigFromSubrol(nextSubrol).recibe_citas,
                        resent: true,
                    });
                }

                return res.status(409).json({
                    message: 'El usuario ya está vinculado a esta clínica',
                    estado_invitacion: existingEstado,
                });
            }
        } else {
            // ── Crear usuario provisional ──
            if (!nombre || typeof nombre !== 'string' || !nombre.trim()) {
                return res.status(400).json({ message: 'nombre es obligatorio para crear usuario provisional' });
            }

            // Verificar email único si se proporciona
            if (email_usuario) {
                const existingByEmail = await Usuario.findOne({
                    where: { email_usuario: email_usuario.trim().toLowerCase() },
                });
                if (existingByEmail) {
                    return res.status(409).json({
                        message: 'Ya existe un usuario con ese email. Usa id_usuario para invitarlo.',
                        id_usuario_existente: existingByEmail.id_usuario,
                    });
                }
            }

            // Crear usuario provisional (sin password real)
            const placeholderPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 8);
            targetUser = await Usuario.create({
                nombre: nombre.trim(),
                apellidos: (apellidos || '').trim(),
                email_usuario: email_usuario ? email_usuario.trim().toLowerCase() : '',
                telefono: (telefono || '').trim(),
                password_usuario: placeholderPassword,
                es_provisional: true,
                isProfesional: subrol_clinica === 'Doctores',
                fecha_creacion: new Date(),
            });
            isNewProvisional = true;
        }

        // Generar token de invitación
        const inviteToken = crypto.randomBytes(32).toString('hex');

        // Crear la vinculación con estado 'pendiente'
        await UsuarioClinica.create({
            id_usuario: targetUser.id_usuario,
            id_clinica: clinicaId,
            rol_clinica,
            subrol_clinica: subrol_clinica || null,
            estado_invitacion: 'pendiente',
            invite_token: inviteToken,
            invitado_por: actorId,
            fecha_invitacion: new Date(),
            invited_at: new Date(),
        });

        if (hasRecibeCitasInput || isNewProvisional || targetUser.es_provisional) {
            await ensureDoctorClinicaRow({
                userId: targetUser.id_usuario,
                clinicaId,
                subrolClinica: subrol_clinica || null,
                activo: (isNewProvisional || targetUser.es_provisional) ? true : undefined,
                recibeCitas: requestedRecibeCitas,
            });
        }

        // Devolver respuesta
        const userJson = targetUser.toJSON ? targetUser.toJSON() : { ...targetUser };
        delete userJson.password_usuario;

        return res.status(201).json({
            message: (isNewProvisional || !!targetUser.es_provisional)
                ? 'Usuario provisional creado e invitación enviada'
                : 'Invitación enviada al usuario existente',
            usuario: userJson,
            clinica_id: clinicaId,
            estado_invitacion: 'pendiente',
            invite_token: inviteToken,
            es_provisional: isNewProvisional || !!targetUser.es_provisional,
            recibe_citas: requestedRecibeCitas ?? defaultDisponibilidadConfigFromSubrol(subrol_clinica || null).recibe_citas,
        });
    } catch (error) {
        console.error('[personal.invitarPersonal] Error:', error);
        return res.status(500).json({ message: 'Error al invitar personal', error: error.message });
    }
};

/**
 * GET /api/personal/invitaciones?clinica_id=...
 * Lista las invitaciones pendientes/recientes de una clínica.
 */
exports.getInvitaciones = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        if (!Number.isFinite(actorId)) {
            return res.status(401).json({ message: 'Auth failed!' });
        }

        const clinicaId = parseIntOrNull(req.query?.clinica_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id es obligatorio' });
        }

        const canManageClinicPersonal = isAdmin(actorId) || await canManageTeamInClinic(actorId, clinicaId);
        if (!canManageClinicPersonal) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const pivots = await UsuarioClinica.findAll({
            where: {
                id_clinica: clinicaId,
                estado_invitacion: { [Op.ne]: null },
            },
            include: [
                {
                    model: Usuario,
                    as: 'Usuario',
                    attributes: { exclude: ['password_usuario'] },
                },
            ],
            order: [['invited_at', 'DESC']],
        });

        const results = pivots.map((p) => {
            const json = p.toJSON();
            return {
                id_usuario: json.id_usuario,
                id_clinica: json.id_clinica,
                rol_clinica: json.rol_clinica,
                subrol_clinica: json.subrol_clinica,
                estado_invitacion: json.estado_invitacion,
                invited_at: json.invited_at,
                responded_at: json.responded_at,
                usuario: json.Usuario || null,
            };
        });

        return res.json(results);
    } catch (error) {
        console.error('[personal.getInvitaciones] Error:', error);
        return res.status(500).json({ message: 'Error al obtener invitaciones', error: error.message });
    }
};

/**
 * POST /api/personal/:id/invitacion/responder
 * Acepta o rechaza una invitación pendiente.
 *
 * Body: { clinica_id: number, accion: 'aceptar' | 'rechazar' }
 */
exports.responderInvitacion = async (req, res) => {
    try {
        const actorId = Number(req.userData?.userId);
        const targetId = Number(req.params.id);
        if (!Number.isFinite(actorId) || !Number.isFinite(targetId)) {
            return res.status(400).json({ message: 'IDs inválidos' });
        }

        // Solo el propio usuario o un admin puede responder
        if (actorId !== targetId && !isAdmin(actorId)) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const { clinica_id, accion } = req.body;
        const clinicaId = parseIntOrNull(clinica_id);
        if (!Number.isFinite(clinicaId)) {
            return res.status(400).json({ message: 'clinica_id es obligatorio' });
        }
        if (!['aceptar', 'rechazar'].includes(accion)) {
            return res.status(400).json({ message: "accion debe ser 'aceptar' o 'rechazar'" });
        }

        const pivot = await UsuarioClinica.findOne({
            where: {
                id_usuario: targetId,
                id_clinica: clinicaId,
                estado_invitacion: 'pendiente',
            },
        });

        if (!pivot) {
            return res.status(404).json({ message: 'No hay invitación pendiente para esta clínica' });
        }

        pivot.estado_invitacion = accion === 'aceptar' ? 'aceptada' : 'rechazada';
        pivot.responded_at = new Date();
        pivot.invite_token = null; // Invalidar token
        await pivot.save();

        return res.json({
            message: `Invitación ${pivot.estado_invitacion}`,
            estado_invitacion: pivot.estado_invitacion,
        });
    } catch (error) {
        console.error('[personal.responderInvitacion] Error:', error);
        return res.status(500).json({ message: 'Error al responder invitación', error: error.message });
    }
};

/**
 * POST /api/auth/claim-invite  (público, sin JWT)
 * Permite a un usuario provisional reclamar su cuenta estableciendo email y contraseña.
 *
 * Body: { invite_token: string, email_usuario: string, password: string, nombre?: string, apellidos?: string }
 */
exports.reclamarCuenta = async (req, res) => {
    const sessions = require('../services/accessSession.service');
    const reject = (status, message) => { throw Object.assign(new Error(message), { claimStatus: status }); };
    try {
        const { invite_token, email_usuario, password, nombre, apellidos } = req.body || {};
        if (!invite_token || typeof invite_token !== 'string') reject(400, 'invite_token es obligatorio');
        if (!email_usuario || typeof email_usuario !== 'string') reject(400, 'email_usuario es obligatorio');
        if (!password || typeof password !== 'string' || password.length < 6) reject(400, 'password debe tener al menos 6 caracteres');
        const cfg = sessions.settings();
        const initial = await UsuarioClinica.findOne({ where: { invite_token: invite_token.trim() } });
        if (!initial) reject(404, 'Token de invitación inválido o expirado');
        const emailNormalized = email_usuario.trim().toLowerCase();
        if (require('../lib/blocked-auth-emails').isBlockedAuthEmail(emailNormalized)) reject(400, 'Email no disponible');
        const hashedPassword = await bcrypt.hash(password, 8);
        const claim = async (transaction) => {
            const options = transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {};
            const user = await Usuario.findByPk(initial.id_usuario, options);
            if (!user) reject(404, 'Usuario no encontrado');
            const pivot = await UsuarioClinica.findOne({ where: { invite_token: invite_token.trim(), id_usuario: user.id_usuario }, ...options });
            if (!pivot) reject(404, 'Token de invitación inválido o expirado');
            if (!user.es_provisional) reject(409, 'Esta cuenta ya fue reclamada');
            const existing = await Usuario.findOne({ where: { email_usuario: emailNormalized, id_usuario: { [Op.ne]: user.id_usuario } }, transaction });
            if (existing) reject(409, 'Ya existe otro usuario con ese email');
            user.email_usuario = emailNormalized;
            user.password_usuario = hashedPassword;
            user.es_provisional = false;
            if (typeof nombre === 'string') user.nombre = nombre.trim();
            if (typeof apellidos === 'string') user.apellidos = apellidos.trim();
            await user.save({ transaction });
            pivot.estado_invitacion = 'aceptada';
            pivot.responded_at = new Date();
            pivot.invite_token = null;
            await pivot.save({ transaction });
            if (cfg.emailMfaMode === 'enforce') return { message: 'Cuenta reclamada. Inicia sesión para verificar tu correo.',
                user: sessions.projectUser(user), signInRequired: true };
            const issued = await sessions.issue(user, { transaction, reason: 'invite_claimed', ttl: 86400 });
            return { message: 'Cuenta reclamada exitosamente', user: sessions.projectUser(user), token: issued.token, expiresIn: issued.expiresIn };
        };
        const result = cfg.mode === 'enforce' ? await Usuario.sequelize.transaction(claim) : await claim();
        return res.json(result);
    } catch (error) {
        return res.status(error.claimStatus || 503).json({ message: error.claimStatus ? error.message : 'Error al reclamar cuenta' });
    }
};

// Contrato puro para regresiones de seguridad. No se monta como endpoint.
exports.__personalSecurityContract = {
    pickBetterRole,
    canAccessTargetPersonal,
    canEditHorarios,
    canEditBloqueos,
    canManageOwnScheduleInClinic,
    getAllowedClinicIdsForActorTarget,
    getOperationalStaffClinicIdsForUser,
};

exports.undoPersonalAvailability = async (req, res) => {
    try {
        const result = await personalCalendarUndo.undoAvailability({ db: require('../../models'),
            actorId: Number(req.userData?.userId), auditActor: require('../services/platformAudit.clinicalActions').requestActor(req),
            token: req.body?.token,
            assertPermissions: async scopes => {
                for (const scope of scopes) {
                    const canEdit = scope.kind === 'bloqueo'
                        ? await canEditBloqueos(Number(req.userData?.userId), scope.doctorId, scope.clinicId)
                        : await canEditSharedHorarios(Number(req.userData?.userId), scope.doctorId, scope.clinicId);
                    if (!canEdit) return false;
                }
                return true;
            },
            validateRestored: async ({ before, changes, transaction }) => {
                const restoredIds = new Set(changes.DoctorHorario.filter(change => change.before).map(change => change.id));
                for (const change of changes.DoctorHorarioExcepcion) {
                    const exception = change.before || change.after;
                    if (exception) restoredIds.add(Number(exception.doctor_horario_id));
                }
                for (const id of restoredIds) {
                    const original = before.DoctorHorario.find(row => Number(row.id) === id);
                    const link = original && before.DoctorClinica.find(row => Number(row.id) === Number(original.doctor_clinica_id));
                    if (!link) continue;
                    // Restoring an archived member calendar does not expose it
                    // while that member still reads the common source.
                    if (Number(link.shared_schedule_source_id) > 0
                        && Number(link.shared_schedule_source_id) !== Number(link.id)) continue;
                    const row = await DoctorHorario.findOne({ where: { id },
                        include: await ownedHorarioInclude(link.doctor_id, link.clinica_id, transaction), transaction });
                    if (!row) rejectPersonalScheduleTransfer(409, { code: 'availability_undo_conflict', message: 'El horario original ya no se puede restaurar.' });
                    const validationError = await validateSingleHorarioCandidate({ targetUserId: link.doctor_id, clinicaId: link.clinica_id,
                        candidateHorario: { ...horarioTransferFields(row), excepciones: (row.excepciones || []).map(scheduleExceptionFields) },
                        excludeHorarioIds: [id], transaction });
                    if (validationError) rejectPersonalScheduleTransfer(validationError.status, validationError.body);
                }
            },
        });
        return res.json(result);
    } catch (error) {
        if (personalCalendarUndo.sendUndoError(error, res) || sendPersonalScheduleTransferError(error, res) || sendCalendarMutationError(error, res)) return;
        console.error('[personal.undoPersonalAvailability] failed');
        return res.status(500).json({ message: 'No se pudo deshacer el cambio. La disponibilidad se conserva.' });
    }
};
