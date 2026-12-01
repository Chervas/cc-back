const asyncHandler = require('express-async-handler');
const { Op } = require('sequelize');
const db = require('../../models');
const crypto = require('crypto');

const CitaPaciente = db.CitaPaciente;
const LeadIntake = db.LeadIntake;
const { findCanonicalWhatsappConversation } = require('../lib/canonical-conversation');
const Paciente = db.Paciente;
const Clinica = db.Clinica;
const Campana = db.Campana;
const Instalacion = db.Instalacion;
const InstalacionHorario = db.InstalacionHorario;
const InstalacionBloqueo = db.InstalacionBloqueo;
const DoctorClinica = db.DoctorClinica;
const DoctorHorario = db.DoctorHorario;
const DoctorBloqueo = db.DoctorBloqueo;
const Tratamiento = db.Tratamiento;
const PatientNutritionMeasurement = db.PatientNutritionMeasurement;
const FlowExecutionV2 = db.FlowExecutionV2;
const AutomationFlowTemplateV2 = db.AutomationFlowTemplateV2;
const Conversation = db.Conversation;
const Message = db.Message;
const { appointmentConversationUnreadCounts } = require('../lib/appointment-conversation-unread');
const appointmentAutomationV2Runtime = require('../services/appointmentAutomationV2Runtime.service');
const { bookingCapabilities, loadScopedTreatment, requireOperationalProfile, bookingErrorPayload, assertTreatmentBookingVisibility } = require('../services/treatmentBookingProfile.service');
const { mutateAppointmentBooking } = require('../services/appointmentBookingCommand.service');
const promotionContract = require('../lib/treatment-promotion-contract');
const { treatmentAppointmentPrice } = require('../lib/appointment-type-pricing');

// Canonical compatibility branch when the booking-profile writer is closed.
// A visit already enrolled cannot keep obsolete dispatch rights after moving
// or changing lifecycle. This is a server-owned, same-transaction proof; it
// never enrolls historical rows or enables communications for a closed lane.
async function updateLockedAppointmentWithVisit(locked, changes, transaction) {
    require('../lib/appointment-care').assertCareStatusChange(locked, { ...locked.toJSON(), ...changes });
    const managed = db.AppointmentVisitMember && db.AppointmentVisit
        ? require('../services/appointmentVisitManaged.service').current() : null;
    const proof = managed ? await managed.prepareMutation({ appointmentId: Number(locked.id_cita),
        clinicId: Number(locked.clinica_id), actorId: changes.updated_by == null ? null : Number(changes.updated_by), transaction }) : null;
    const updated = await locked.update(changes, { transaction });
    if (proof) await managed.persistMutation(proof, { appointment: updated, transaction });
    return updated;
}
const { normalizeAdditionalStaff, additionalStaffPayload } = require('../lib/appointment-additional-staff');
const { bookingSegments } = require('../lib/appointment-booking-segments');
const { attachAppointmentProgramContexts } = require('../services/appointmentProgramRead.service');
const { appointmentImportReview } = require('../lib/appointment-import-review');
const { CITA_STATUS_VALUES } = require('../lib/status-catalog');
const emitAppointmentSocketEvent = (...args) => require('../services/appointmentCreatedEvents.service').emitAppointmentSocketEvent(...args);
const { normalizePhoneDigits, getPhoneLookupCandidates } = require('../lib/phone');
const { normalizeHumanName } = require('../lib/name');
const { normalizeAppointmentClinicId, withAppointmentPatientIdentity } = require('../lib/appointment-patient-identity');
const {
    createAppointmentWithPatientLanguage,
    applyExplicitPatientLanguage,
    normalizePatientLanguage,
    preferredLanguagePayload,
} = require('../lib/patient-language');
const consentimientosService = require('../services/consentimientos.service');
const appointmentNotificationCleanup = require('../services/appointmentNotificationCleanup.service');
const patientEconomics = require('../services/patientEconomics.service');
const patientDirectionService = require('../services/patientDirection.service');
const conversationAutomationState = require('../services/conversationAutomationState.service');
const { recordAppointmentStatusChange } = require('../services/appointmentActivity.service');
const {
    processAppointmentLeadMilestones,
    syncLeadStatusFromAppointments,
} = require('../services/appointmentLeadMilestone.service');
const {
    ensureQualifiedLeadConversion,
    uploadScheduleForLinkedAppointment,
} = require('../services/leadQualificationMilestone.service');
const { enqueueCreatedAppointmentCrmSignals } = require('../services/leadCrmSignalPersistence.service');
const { findUniqueAppointmentLead, recordCreatedAppointmentLead, assertAppointmentLeadPatientConsistency } = require('../services/appointmentLeadLink.service');
const {
    assertUserCanAccessFeature,
    canUserAccessFeature,
    getAccessibleClinicIdsForFeature,
} = require('../lib/access-policy');

const CITA_ESTADOS_VALIDOS = new Set(CITA_STATUS_VALUES);
const ACTIVE_APPOINTMENT_WHERE = { estado: { [Op.ne]: 'cancelada' } };
const CITA_ESTADOS_TERMINALES_AUTOMATION = new Set([
    'cambio_solicitado',
    'cancelada',
    'reprogramada',
    'ha_acudido',
    'en_atencion',
    'completada',
    'no_asistio',
]);
const CITA_ESTADOS_RESUELVEN_NOTIFICACIONES = new Set([
    'info_confirmada',
    'recordatorio_confirmado',
    'cancelada',
    'reprogramada',
    'ha_acudido',
    'en_atencion',
    'completada',
    'no_asistio'
]);
const generatePacientePublicId = () => `pac_${crypto.randomBytes(10).toString('hex')}`;

async function completeAppointmentAutomationReviews(appointmentId, appointmentStatus = undefined) {
    const normalizedAppointmentId = Number(appointmentId);
    if (
        !db.ConversationAutomationState
        || !Number.isInteger(normalizedAppointmentId)
        || normalizedAppointmentId <= 0
    ) {
        return 0;
    }

    const states = await db.ConversationAutomationState.findAll({
        where: {
            appointment_id: normalizedAppointmentId,
            status: { [Op.in]: ['review', 'failed'] },
        },
    });
    await Promise.all(states.map((state) => conversationAutomationState.completeState({
        clinicId: state.clinic_id,
        conversationId: state.conversation_id,
        appointmentStatus,
    })));
    return states.length;
}

function appointmentPatientPseudonym(patientLike) {
    const plain = patientLike?.toJSON ? patientLike.toJSON() : (patientLike || {});
    return crypto
        .createHash('sha256')
        .update(`appointment-patient:${plain.public_id || plain.id_paciente || 'unknown'}`)
        .digest('hex')
        .slice(0, 6)
        .toUpperCase();
}

function redactAppointmentPatient(patientLike) {
    if (!patientLike) return null;
    const plain = patientLike?.toJSON ? patientLike.toJSON() : { ...patientLike };
    return {
        id_paciente: plain.id_paciente || null,
        public_id: plain.public_id || null,
        nombre: 'Paciente',
        apellidos: `#${appointmentPatientPseudonym(plain)}`,
        privacy_redacted: true,
    };
}

function redactAppointmentLead(leadLike) {
    if (!leadLike) return null;
    const plain = leadLike?.toJSON ? leadLike.toJSON() : { ...leadLike };
    return {
        id: plain.id || null,
        clinica_id: plain.clinica_id || null,
        grupo_clinica_id: plain.grupo_clinica_id || null,
        campana_id: plain.campana_id || null,
        channel: plain.channel || null,
        source: plain.source || null,
        source_detail: plain.source_detail || null,
        utm_source: plain.utm_source || null,
        utm_medium: plain.utm_medium || null,
        utm_campaign: plain.utm_campaign || null,
        status_lead: plain.status_lead || null,
        created_at: plain.created_at || null,
        privacy_redacted: true,
        privacy_access: 'attribution_only',
    };
}

async function appointmentPrivacyCapabilities(req, clinicIds) {
    const actorId = Number(req.userData?.userId);
    const ids = Array.from(new Set((clinicIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)));
    const entries = await Promise.all(ids.map(async (clinicId) => {
        const [patientSensitive, leadSensitive, consentView] = await Promise.all([
            canUserAccessFeature({ actorId, featureKey: 'patients.sensitive.view', clinicId }).catch(() => false),
            canUserAccessFeature({ actorId, featureKey: 'leads.sensitive.view', clinicId }).catch(() => false),
            canUserAccessFeature({ actorId, featureKey: 'consents.view', clinicId }).catch(() => false),
        ]);
        return [clinicId, { patientSensitive, leadSensitive, consentView }];
    }));
    return new Map(entries);
}

function protectAppointmentPayload(citaLike, capabilities = {}, timeZone) {
    if (!citaLike) return citaLike;
    const plain = citaLike?.toJSON ? citaLike.toJSON() : { ...citaLike };
    const protectedPayload = { ...plain };
    protectedPayload.time_zone = plain.time_zone || timeZone || resolveClinicTimezone(plain.clinica);
    protectedPayload.care = plain.care || require('../lib/appointment-care').careState(plain, new Date(), { timeZone });
    protectedPayload.import_review = plain.import_review || appointmentImportReview(plain);
    if (bookingCapabilities().simple) {
        protectedPayload.additional_staff = plain.additional_staff || additionalStaffPayload(plain);
        protectedPayload.booking_segments = (plain.booking_segments || bookingSegments(plain)).map((segment) => ({
            ...segment, label: capabilities.patientSensitive ? segment.label : '',
        }));
    }
    if (!capabilities.patientSensitive) {
        protectedPayload.paciente = redactAppointmentPatient(plain.paciente);
        protectedPayload.titulo = null;
        protectedPayload.nota = null;
        protectedPayload.motivo = null;
        protectedPayload.import_metadata = null;
        protectedPayload.import_review = null;
        protectedPayload.clinical_component_context = null;
        protectedPayload.program_link_revision = null;
        protectedPayload.tratamiento_id = null;
        protectedPayload.tratamiento = null;
        protectedPayload.program_context = null;
        protectedPayload.voucher_public_id = null;
        protectedPayload.precio_cita_resuelto = null;
        protectedPayload.conversation_id = null;
        protectedPayload.unread_count = 0;
        protectedPayload.appointment_flow = null;
        protectedPayload.nutrition_latest_measurement = null;
        protectedPayload.consent_summary = null;
        protectedPayload.payment_summary = null;
        protectedPayload.privacy_redacted = true;
    }
    if (capabilities.foreignLeadHidden) {
        protectedPayload.lead = null;
        protectedPayload.lead_intake_id = null;
    } else if (!capabilities.leadSensitive) {
        protectedPayload.lead = redactAppointmentLead(plain.lead);
    }
    if (!capabilities.consentView) {
        protectedPayload.consent_summary = null;
    }
    return protectedPayload;
}

async function protectAppointmentsForRequest(req, citas) {
    const list = Array.isArray(citas) ? citas : (citas ? [citas] : []);
    await require('../services/appointmentPatientLinks.service').decorate(db, list);
    // Precomputed calendar summaries are already server-owned. Full records
    // validate reciprocal clinical-component relations with bounded bulk reads.
    const full = list.filter(row => row?.import_metadata);
    if (full.length) {
        await require('../services/appointmentClinicalComponents.service').attachClinicalComponentContexts({ db, appointments: full });
        for (const row of full) {
            const context = row.getDataValue ? row.getDataValue('clinical_component_context') : row.clinical_component_context;
            const review = appointmentImportReview(plainCita(row), { clinicalComponentContext: context });
            setCitaDataValue(row, 'import_review', review);
        }
    }
    const capabilities = await appointmentPrivacyCapabilities(
        req,
        list.flatMap(cita => [cita?.clinica_id ?? cita?.clinic_id, cita?.lead?.clinica_id]),
    );
    // Detail/list paths do not all include the clinic relation. Resolve missing
    // care capabilities in one bounded clinic read, also for a group view.
    const careClinicIds = [...new Set(list.filter(cita => !plainCita(cita)?.care)
        .map(cita => Number(cita?.clinica_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
    const careClinics = careClinicIds.length ? await Clinica.findAll({ where: { id_clinica: { [Op.in]: careClinicIds } },
        attributes: ['id_clinica', 'configuracion'] }) : [];
    const careTimeZones = new Map(careClinics.map(clinic => [Number(clinic.id_clinica), resolveClinicTimezone(clinic)]));
    await require('../services/appointmentPaymentSummary.service').attach(list.filter(cita =>
        capabilities.get(Number(cita?.clinica_id ?? cita?.clinic_id))?.patientSensitive));
    const protectedList = list.map((cita) => protectAppointmentPayload(
        cita,
        {
            ...capabilities.get(Number(cita?.clinica_id ?? cita?.clinic_id)),
            foreignLeadHidden: !!cita?.lead?.clinica_id && Number(cita.lead.clinica_id) !== Number(cita.clinica_id) &&
                !capabilities.get(Number(cita.lead.clinica_id))?.leadSensitive,
        },
        careTimeZones.get(Number(cita?.clinica_id)),
    ));
    return Array.isArray(citas) ? protectedList : (protectedList[0] || null);
}

async function assertAppointmentManageAccess(req, clinicId) {
    const actorId = Number(req.userData?.userId);
    const normalizedClinicId = Number(clinicId);

    if (!Number.isFinite(actorId)) {
        const error = new Error('auth_failed');
        error.status = 401;
        throw error;
    }

    if (!Number.isFinite(normalizedClinicId)) {
        const error = new Error('clinic_id_required');
        error.status = 400;
        throw error;
    }

    await assertUserCanAccessFeature({
        actorId,
        featureKey: 'appointments.manage',
        clinicId: normalizedClinicId,
    });
}

async function assertAppointmentViewAccess(req, clinicId) {
    const actorId = Number(req.userData?.userId);
    const normalizedClinicId = Number(clinicId);
    if (!Number.isFinite(actorId)) {
        const error = new Error('auth_failed');
        error.status = 401;
        throw error;
    }
    if (!Number.isFinite(normalizedClinicId)) {
        const error = new Error('clinic_id_required');
        error.status = 400;
        throw error;
    }
    await assertUserCanAccessFeature({
        actorId,
        featureKey: 'appointments.view',
        clinicId: normalizedClinicId,
    });
}

function parseClinicIds(value) {
    return Array.from(new Set(String(value || '')
        .split(',')
        .map((item) => Number.parseInt(item, 10))
        .filter((item) => Number.isInteger(item) && item > 0)));
}

async function resolveAppointmentReadClinicIds(req, value) {
    const actorId = Number(req.userData?.userId);
    if (!Number.isFinite(actorId)) {
        const error = new Error('auth_failed');
        error.status = 401;
        throw error;
    }
    const requested = parseClinicIds(value);
    const allowed = await getAccessibleClinicIdsForFeature({
        actorId,
        featureKey: 'appointments.view',
        clinicIds: requested.length ? requested : null,
    });
    if ((requested.length && allowed.length !== requested.length) || !allowed.length) {
        const error = new Error('access_policy_forbidden');
        error.status = 403;
        error.details = { feature_key: 'appointments.view', clinic_ids: requested };
        throw error;
    }
    return allowed;
}

function sendAppointmentAccessPolicyError(error, res) {
    if (error.status === 401 || error.message === 'auth_failed') {
        return res.status(401).json({ message: 'Auth failed!' });
    }
    if (error.status === 403 || error.message === 'access_policy_forbidden') {
        return res.status(403).json({
            message: error.details?.feature_key === 'appointments.view'
                ? 'No tienes permiso para ver esta agenda'
                : 'No tienes permiso para gestionar la agenda',
            details: error.details || null,
        });
    }
    if (error.status === 400 && error.message === 'clinic_id_required') {
        return res.status(400).json({ message: 'clinica_id es obligatorio' });
    }
    return null;
}

async function denyAppointmentManageAccessIfNeeded(req, res, clinicId) {
    try {
        await assertAppointmentManageAccess(req, clinicId);
        return false;
    } catch (error) {
        const handled = sendAppointmentAccessPolicyError(error, res);
        if (handled) return true;
        throw error;
    }
}

async function denyAppointmentViewAccessIfNeeded(req, res, clinicId) {
    try {
        await assertAppointmentViewAccess(req, clinicId);
        return false;
    } catch (error) {
        const handled = sendAppointmentAccessPolicyError(error, res);
        if (handled) return true;
        throw error;
    }
}

async function resolveAppointmentReadClinicIdsOrRespond(req, res, value) {
    try {
        return await resolveAppointmentReadClinicIds(req, value);
    } catch (error) {
        const handled = sendAppointmentAccessPolicyError(error, res);
        if (handled) return null;
        throw error;
    }
}

function resolveCitaAppointmentPrice(cita) {
    const plain = plainCita(cita);
    if (plain?.source_system === 'treatment_program' || plain?.program_context?.kind === 'program') return null;
    const promotion = promotionContract.appointmentTerms(plain);
    if (promotion && Number(promotion.treatment_id) === Number(plain.tratamiento_id)) return promotion.appointment_price;
    const tratamiento = plain?.tratamiento;
    if (!tratamiento) {
        return null;
    }
    if (require('../lib/treatment-commercial-policy').saleMode(tratamiento) === 'program_component_only') return null;

    return treatmentAppointmentPrice(tratamiento, plain.tipo_cita);
}

function attachResolvedAppointmentPricesToCitas(citas) {
    const list = Array.isArray(citas) ? citas : (citas ? [citas] : []);
    list.forEach((cita) => {
        const resolvedPrice = resolveCitaAppointmentPrice(cita);
        setCitaDataValue(cita, 'precio_cita_resuelto', resolvedPrice);
    });
    return citas;
}

async function generateUniquePacientePublicId(transaction = null) {
    for (let i = 0; i < 8; i++) {
        const publicId = generatePacientePublicId();
        const existing = await Paciente.findOne({ where: { public_id: publicId }, attributes: ['id_paciente'], ...(transaction ? { transaction } : {}) });
        if (!existing) return publicId;
    }
    throw new Error('paciente_public_id_generation_failed');
}

async function findPacienteByIdentifier(id, transaction = null) {
    const value = String(id || '').trim();
    if (!value) return null;
    if (/^\d+$/.test(value)) {
        return Paciente.findByPk(Number(value), {
            ...(transaction ? { transaction } : {}),
            include: [{ model: db.PacienteClinica, as: 'clinicasVinculadas', required: false }]
        });
    }
    const publicIds = value.startsWith('pat_') ? [value, `pac_${value.slice(4)}`] : [value];
    return Paciente.findOne({
        ...(transaction ? { transaction } : {}),
        where: { public_id: { [Op.in]: publicIds } },
        include: [{ model: db.PacienteClinica, as: 'clinicasVinculadas', required: false }]
    });
}

function patientClinicIds(paciente) {
    return Array.from(new Set([
        Number(paciente?.clinica_id),
        ...(paciente?.clinicasVinculadas || []).map((link) => Number(link?.clinica_id)),
    ].filter((id) => Number.isInteger(id) && id > 0)));
}

function patientBelongsToClinic(paciente, clinicId) {
    const normalizedClinicId = Number(clinicId);
    return Number.isInteger(normalizedClinicId)
        && patientClinicIds(paciente).includes(normalizedClinicId);
}

async function actorCanReadPatientSensitive(req, paciente) {
    const actorId = Number(req.userData?.userId);
    const clinicIds = patientClinicIds(paciente);
    if (!Number.isFinite(actorId) || !clinicIds.length) return false;
    const allowed = await getAccessibleClinicIdsForFeature({
        actorId,
        featureKey: 'patients.sensitive.view',
        clinicIds,
    });
    return allowed.length > 0;
}

async function ensureConsentPackageAndAutomation(cita, req, triggerSource = 'appointment') {
    try {
        return await require('../services/appointmentCreatedEvents.service').prepareConsent(cita, {
            user_id: req.userData?.userId || null,
            user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
            user_role: req.userData?.role || req.userData?.rol || 'admin',
        }, triggerSource);
    } catch (error) {
        console.warn('⚠️ [Citas] No se pudo preparar paquete de consentimientos:', error.message || error);
        return null;
    }
}

const LEAD_SOURCE_LABELS = {
    meta_ads: 'Meta Ads',
    google_ads: 'Google Ads',
    tiktok_ads: 'TikTok Ads',
    web: 'Web',
    whatsapp: 'WhatsApp',
    call_click: 'Llamada web',
    seo: 'SEO',
    direct: 'Directo',
    local_services: 'Servicios locales',
};

const LEAD_SOURCE_DETAIL_LABELS = {
    tel_modal: 'Popup de llamada web',
    tel_modal_call: 'Popup de llamada web',
};

function mapEstadoToAutomationV2Event(estado) {
    if (estado === 'pendiente') return 'appointment_created';
    if (estado === 'info_enviada') return 'appointment_created';
    if (estado === 'info_confirmada') return 'appointment_confirmed';
    if (estado === 'recordatorio_confirmado') return 'appointment_confirmed';
    if (estado === 'reprogramada') return 'appointment_rescheduled';
    if (estado === 'no_asistio') return 'appointment_no_show';
    if (estado === 'cancelada') return 'appointment_cancelled';
    if (estado === 'completada') return 'appointment_completed';
    return null;
}

function mapFlowSummary(flow) {
    if (!flow) return null;
    return {
        flow_instance_id: flow.id,
        flow_status: flow.status,
        current_step_index: flow.current_step_index,
        current_step_type: flow.current_step_type,
        current_step_label: flow.current_step_label,
        current_state: flow.current_state,
        agenda_icon: flow.agenda_icon,
        next_action_at: flow.next_action_at,
        last_transition_at: flow.last_transition_at,
        error_message: flow.last_error || null,
        template_id: flow.template_id,
        template_version: flow.template_version || null
    };
}

function mapFlowSummaryV2(execution) {
    if (!execution) return null;
    const item = execution?.toJSON ? execution.toJSON() : execution;
    const template = item?.templateVersion || null;
    const nodes = Array.isArray(template?.nodes) ? template.nodes : [];
    const currentNodeId = item.current_node_id || null;
    const currentNode = currentNodeId ? nodes.find((node) => String(node?.id || '') === String(currentNodeId)) : null;
    const waitUntil = item.wait_until || item.waiting_meta?.wait_until || null;

    return {
        flow_instance_id: item.id,
        flow_status: item.status,
        current_step_index: null,
        current_step_type: currentNode?.type || null,
        current_step_label: currentNode?.label || currentNodeId || null,
        current_state: item.status,
        agenda_icon: null,
        next_action_at: waitUntil,
        last_transition_at: item.updated_at || item.created_at || null,
        error_message: item.last_error || null,
        template_id: item.template_version_id || null,
        template_version: template?.version || null,
        template_name: template?.name || null,
    };
}

function parsePositiveInt(value) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizePhone(value) {
    return normalizePhoneDigits(value);
}


async function findHistoricalAttributedLeadForPatient({ clinica_id, telefono, email }) {
    const clinicId = parsePositiveInt(clinica_id);
    const normalizedPhone = normalizePhone(telefono);
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!clinicId || (!normalizedPhone && !normalizedEmail)) return null;

    const localPhone = normalizedPhone && normalizedPhone.length > 9
        ? normalizedPhone.slice(-9)
        : normalizedPhone;
    const orWhere = [];

    if (normalizedPhone) {
        orWhere.push({ telefono: normalizedPhone });
        orWhere.push({ telefono: { [Op.like]: `%${normalizedPhone}` } });
        if (localPhone && localPhone !== normalizedPhone) {
            orWhere.push({ telefono: localPhone });
            orWhere.push({ telefono: { [Op.like]: `%${localPhone}` } });
        }
    }

    if (normalizedEmail) {
        orWhere.push({ email: normalizedEmail });
    }

    const candidates = await LeadIntake.findAll({
        where: {
            clinica_id: clinicId,
            [Op.or]: orWhere,
        },
        include: [
            {
                model: Campana,
                as: 'campana',
                attributes: ['id', 'nombre'],
                required: false,
            },
        ],
        order: [['created_at', 'ASC'], ['id', 'ASC']],
        limit: 50,
    });

    return candidates.find((lead) => {
        const candidatePhone = normalizePhone(lead?.telefono);
        const candidateEmail = String(lead?.email || '').trim().toLowerCase();
        const phoneMatches = normalizedPhone
            ? !!candidatePhone && (candidatePhone === normalizedPhone || (!!localPhone && candidatePhone.endsWith(localPhone)))
            : false;
        const emailMatches = normalizedEmail
            ? candidateEmail === normalizedEmail
            : false;
        if (!phoneMatches && !emailMatches) {
            return false;
        }
        return !!(
            lead?.source
            || lead?.source_detail
            || lead?.campana_id
            || lead?.page_url
            || lead?.landing_url
            || lead?.call_initiated
        );
    }) || null;
}

function buildLeadMeasurementPreview(lead, kind, { autoLinkOnSave = false } = {}) {
    if (!lead) return null;
    const plain = lead?.toJSON ? lead.toJSON() : lead;
    const source = String(plain?.source || '').trim() || null;
    const sourceDetail = String(plain?.source_detail || '').trim() || null;
    return {
        kind,
        auto_link_on_save: !!autoLinkOnSave,
        lead_id: parsePositiveInt(plain?.id),
        source,
        source_label: source ? (LEAD_SOURCE_LABELS[source] || source) : null,
        source_detail: sourceDetail,
        source_detail_label: sourceDetail ? (LEAD_SOURCE_DETAIL_LABELS[sourceDetail] || sourceDetail) : null,
        campaign_id: parsePositiveInt(plain?.campana_id),
        campaign_name: String(plain?.campana?.nombre || '').trim() || null,
        page_url: String(plain?.page_url || '').trim() || null,
        landing_url: String(plain?.landing_url || '').trim() || null,
        call_initiated_at: plain?.call_initiated_at || null,
        phone: String(plain?.telefono || '').trim() || null,
    };
}

exports.getManualAttributionPreview = asyncHandler(async (req, res) => {
    const clinicaId = parsePositiveInt(req.query?.clinica_id);
    const patientId = parsePositiveInt(req.query?.patient_id);
    const tipoCita = String(req.query?.tipo_cita || '').trim().toLowerCase();
    if (!clinicaId) {
        return res.status(400).json({ success: false, message: 'clinica_id inválida' });
    }
    if (await denyAppointmentManageAccessIfNeeded(req, res, clinicaId)) return;
    const canReadLead = await canUserAccessFeature({
        actorId: Number(req.userData?.userId),
        featureKey: 'leads.sensitive.view',
        clinicId: clinicaId,
    }).catch(() => false);
    if (!canReadLead) {
        return res.status(403).json({ success: false, error: 'lead_sensitive_forbidden' });
    }

    let telefono = String(req.query?.telefono || '').trim();
    let email = String(req.query?.email || '').trim();

    if (patientId) {
        const patient = await findPacienteByIdentifier(patientId);
        const visibleInClinic = patient && patientBelongsToClinic(patient, clinicaId);
        const canReadSensitive = visibleInClinic
            ? await actorCanReadPatientSensitive(req, patient)
            : false;
        if (!canReadSensitive) {
            return res.status(404).json({ success: false, message: 'Paciente no encontrado' });
        }
        telefono = telefono || String(patient.telefono_movil || '').trim();
        email = email || String(patient.email || '').trim();
    }

    if (tipoCita === 'continuacion') {
        return res.json({
            success: true,
            data: {
                kind: 'continuation',
                auto_link_on_save: false,
                source: null,
                source_label: null,
                source_detail: null,
                source_detail_label: null,
                campaign_id: null,
                campaign_name: null,
                page_url: null,
                landing_url: null,
                call_initiated_at: null,
                phone: normalizePhone(telefono),
            },
        });
    }

    const pendingLead = await findUniqueAppointmentLead({
        models: db, clinicId: clinicaId, phone: telefono, patientId,
    });
    if (pendingLead) {
        const hydratedLead = await LeadIntake.findByPk(pendingLead.id, {
            include: [
                {
                    model: Campana,
                    as: 'campana',
                    attributes: ['id', 'nombre'],
                    required: false,
                },
            ],
        });
        return res.json({
            success: true,
            data: buildLeadMeasurementPreview(hydratedLead || pendingLead, 'pending_call_auto_link', { autoLinkOnSave: true }),
        });
    }

    const historicalLead = await findHistoricalAttributedLeadForPatient({
        clinica_id: clinicaId,
        telefono,
        email,
    });
    if (historicalLead) {
        return res.json({
            success: true,
            data: buildLeadMeasurementPreview(historicalLead, 'patient_origin'),
        });
    }

    return res.json({
        success: true,
        data: {
            kind: 'manual_no_attribution',
            auto_link_on_save: false,
            source: null,
            source_label: null,
            source_detail: null,
            source_detail_label: null,
            campaign_id: null,
            campaign_name: null,
            page_url: null,
            landing_url: null,
            call_initiated_at: null,
            phone: normalizePhone(telefono),
        },
    });
});

async function attachFlowSummaryToCitas(citas) {
    const list = Array.isArray(citas) ? citas : (citas ? [citas] : []);
    if (!list.length) return citas;

    const citaIds = list
        .map((cita) => Number(cita?.id_cita))
        .filter((id) => Number.isFinite(id) && id > 0);
    if (!citaIds.length) return citas;

    const v2Promise = FlowExecutionV2.findAll({
        where: {
            trigger_entity_type: 'appointment',
            trigger_entity_id: {
                [db.Sequelize.Op.in]: citaIds
            }
        },
        include: [
            {
                model: AutomationFlowTemplateV2,
                as: 'templateVersion',
                attributes: ['id', 'version', 'name', 'nodes'],
                required: false,
            },
        ],
        order: [['updated_at', 'DESC']],
        limit: Math.max(50, citaIds.length * 3),
    });

    const v2Rows = await v2Promise;
    const byCitaIdV2 = new Map();
    for (const row of v2Rows) {
        const citaId = Number(row.trigger_entity_id);
        if (!Number.isFinite(citaId) || citaId <= 0) continue;
        if (!byCitaIdV2.has(citaId)) {
            byCitaIdV2.set(citaId, row);
            continue;
        }
        const current = byCitaIdV2.get(citaId);
        const currentIsActive = ['running', 'waiting', 'paused'].includes(String(current?.status || '').toLowerCase());
        const rowIsActive = ['running', 'waiting', 'paused'].includes(String(row?.status || '').toLowerCase());
        if (!currentIsActive && rowIsActive) {
            byCitaIdV2.set(citaId, row);
        }
    }

    list.forEach((cita) => {
        const key = Number(cita?.id_cita);
        const flowV2 = byCitaIdV2.get(key) || null;
        const summary = flowV2 ? mapFlowSummaryV2(flowV2) : null;
        if (typeof cita?.setDataValue === 'function') {
            cita.setDataValue('appointment_flow', summary);
        } else if (cita && typeof cita === 'object') {
            cita.appointment_flow = summary;
        }
    });

    return citas;
}

async function attachUnreadCountsToCitas(citas, userId) {
    // The canonical resolver also repairs/merges existing contacts. A GET card
    // projection must never mutate those identities or personal read receipts.
    // Use the same scoped, read-only mapping and personal counts as the agenda.
    return attachCalendarUnreadCountsToCitas(citas, userId);
}

function setCitaDataValue(cita, key, value) {
    if (typeof cita?.setDataValue === 'function') {
        cita.setDataValue(key, value);
        return;
    }
    if (cita && typeof cita === 'object') {
        cita[key] = value;
    }
}

function plainCita(cita) {
    return typeof cita?.toJSON === 'function' ? cita.toJSON() : cita;
}

function scoreCalendarConversation(conversation, citaLike, phoneCandidatesByPatient) {
    // Phone aliases must not attach a chat already owned by another patient.
    // This is the same identity boundary enforced by the canonical resolver.
    if (Number(conversation.patient_id) > 0 && Number(citaLike.paciente_id) > 0
        && Number(conversation.patient_id) !== Number(citaLike.paciente_id)) return 0;
    let score = 0;
    if (Number(conversation.patient_id) === Number(citaLike.paciente_id)) score += 100;
    if (citaLike.lead_intake_id && Number(conversation.lead_id) === Number(citaLike.lead_intake_id)) score += 50;
    const phoneCandidates = phoneCandidatesByPatient.get(Number(citaLike.paciente_id)) || new Set();
    if (conversation.contact_id && phoneCandidates.has(String(conversation.contact_id))) score += 30;
    // Recency is only a tie-breaker for an actual identity match. Otherwise a
    // recent conversation of another patient in this batch becomes their chat.
    if (!score) return 0;
    if (conversation.last_inbound_at) score += 8;
    if (conversation.last_message_at) score += 4;
    return score;
}

async function attachCalendarUnreadCountsToCitas(citas, userId) {
    const list = Array.isArray(citas) ? citas : (citas ? [citas] : []);
    if (!list.length || !Conversation || !Message) return citas;

    const plainList = list.map(plainCita).filter(Boolean);
    const actorId = Number(userId);
    const patientIds = Array.from(new Set(
        plainList
            .map((cita) => Number(cita?.paciente_id))
            .filter((id) => Number.isInteger(id) && id > 0)
    ));
    if (!patientIds.length || !Number.isSafeInteger(actorId) || actorId <= 0) {
        list.forEach(cita => {
            setCitaDataValue(cita, 'conversation_id', null);
            setCitaDataValue(cita, 'unread_count', 0);
        });
        return citas;
    }

    const clinicIds = Array.from(new Set(plainList.map(cita => Number(cita?.clinica_id))
        .filter(id => Number.isSafeInteger(id) && id > 0)));
    const readAccess = await Promise.all(clinicIds.map(async clinicId => {
        const [patients, leads] = await Promise.all([
            canUserAccessFeature({ actorId, featureKey: 'quickchat.read_patients', clinicId }).catch(() => false),
            canUserAccessFeature({ actorId, featureKey: 'quickchat.read_leads', clinicId }).catch(() => false),
        ]);
        return { clinicId, patients, leads };
    }));
    const readCategoryConditions = [];
    const patientClinics = readAccess.filter(access => access.patients).map(access => access.clinicId);
    const leadClinics = readAccess.filter(access => access.leads).map(access => access.clinicId);
    if (patientClinics.length) readCategoryConditions.push({ clinic_id: { [Op.in]: patientClinics }, patient_id: { [Op.ne]: null } });
    if (leadClinics.length) readCategoryConditions.push({ clinic_id: { [Op.in]: leadClinics }, patient_id: null });
    if (!readCategoryConditions.length) {
        list.forEach(cita => {
            setCitaDataValue(cita, 'conversation_id', null);
            setCitaDataValue(cita, 'unread_count', 0);
        });
        return citas;
    }

    const leadIds = Array.from(new Set(
        plainList
            .map((cita) => Number(cita?.lead_intake_id))
            .filter((id) => Number.isInteger(id) && id > 0)
    ));

    const phoneCandidatesByPatient = new Map();
    const allPhoneCandidates = new Set();
    plainList.forEach((cita) => {
        const patientId = Number(cita?.paciente_id);
        const candidates = getPhoneLookupCandidates(cita?.paciente?.telefono_movil || null);
        if (!Number.isInteger(patientId) || patientId <= 0 || !candidates.length) return;
        const bucket = phoneCandidatesByPatient.get(patientId) || new Set();
        candidates.forEach((candidate) => {
            const value = String(candidate || '').trim();
            if (!value) return;
            bucket.add(value);
            allPhoneCandidates.add(value);
        });
        phoneCandidatesByPatient.set(patientId, bucket);
    });

    const orConditions = [
        { patient_id: { [Op.in]: patientIds } },
    ];
    if (leadIds.length) {
        orConditions.push({ lead_id: { [Op.in]: leadIds } });
    }
    if (allPhoneCandidates.size) {
        orConditions.push({ contact_id: { [Op.in]: Array.from(allPhoneCandidates) } });
    }

    const conversations = await Conversation.findAll({
        where: {
            clinic_id: { [Op.in]: clinicIds },
            channel: 'whatsapp',
            [Op.and]: [{ [Op.or]: orConditions }, { [Op.or]: readCategoryConditions }],
        },
        attributes: ['id', 'clinic_id', 'contact_id', 'patient_id', 'lead_id', 'last_message_at', 'last_inbound_at', 'updatedAt'],
        raw: true,
    });

    if (!conversations.length) {
        list.forEach((cita) => {
            setCitaDataValue(cita, 'conversation_id', null);
            setCitaDataValue(cita, 'unread_count', 0);
        });
        return citas;
    }

    const conversationIds = conversations
        .map((conversation) => Number(conversation.id))
        .filter((id) => Number.isInteger(id) && id > 0);

    const unreadByConversation = await appointmentConversationUnreadCounts({ db, conversationIds, userId,
        clinicIds: plainList.map(cita => cita?.clinica_id) });

    list.forEach((cita) => {
        const plain = plainCita(cita);
        if (!Number.isSafeInteger(Number(plain?.paciente_id)) || Number(plain.paciente_id) <= 0) {
            setCitaDataValue(cita, 'conversation_id', null);
            setCitaDataValue(cita, 'unread_count', 0);
            return;
        }
        let best = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        conversations.forEach((conversation) => {
            if (Number(conversation.clinic_id) !== Number(plain?.clinica_id)) return;
            const score = scoreCalendarConversation(conversation, plain, phoneCandidatesByPatient);
            if (score > bestScore) {
                best = conversation;
                bestScore = score;
            }
        });
        if (!best || bestScore <= 0) {
            setCitaDataValue(cita, 'conversation_id', null);
            setCitaDataValue(cita, 'unread_count', 0);
            return;
        }
        setCitaDataValue(cita, 'conversation_id', best.id);
        setCitaDataValue(cita, 'unread_count', unreadByConversation.get(Number(best.id)) || 0);
    });

    return citas;
}

function isNutritionMeasurementEnabled(citaLike) {
    const treatment = citaLike?.tratamiento || null;
    const clinicalConfig = treatment?.clinical_config || null;
    const nutrition = clinicalConfig?.nutrition || null;
    const profileCode = String(nutrition?.measurement_profile_code || '').trim();
    const discipline = String(treatment?.disciplina || '').trim().toLowerCase();
    return (discipline === 'nutricion' || !!nutrition)
        && ['quick', 'express_isak'].includes(profileCode);
}

function measurementSummaryForAgenda(row, citaLike) {
    if (!row) return null;
    const plain = plainCita(row);
    const measuredAt = plain?.measured_at || null;
    const appointmentDate = citaLike?.inicio || citaLike?.fin || null;
    const measuredTs = measuredAt ? new Date(measuredAt).getTime() : NaN;
    const appointmentTs = appointmentDate ? new Date(appointmentDate).getTime() : NaN;
    const daysBetween = Number.isFinite(measuredTs) && Number.isFinite(appointmentTs)
        ? Math.max(0, Math.round((appointmentTs - measuredTs) / (1000 * 60 * 60 * 24)))
        : null;

    return {
        id: plain.id,
        profile_code: plain.profile_code || null,
        measured_at: measuredAt,
        appointment_id: plain.appointment_id || null,
        formula_version: plain.formula_version || null,
        days_between_appointment: daysBetween,
    };
}

async function attachNutritionLatestMeasurementsToCitas(citas) {
    const list = Array.isArray(citas) ? citas : (citas ? [citas] : []);
    if (!list.length || !PatientNutritionMeasurement) return citas;

    const nutritionCitas = list
        .map((cita) => ({ cita, plain: plainCita(cita) }))
        .filter(({ plain }) => plain?.paciente_id && plain?.clinica_id && isNutritionMeasurementEnabled(plain));

    if (!nutritionCitas.length) {
        list.forEach((cita) => setCitaDataValue(cita, 'nutrition_latest_measurement', null));
        return citas;
    }

    const patientClinicPairs = Array.from(new Map(
        nutritionCitas
            .map(({ plain }) => ({
                patientId: Number(plain.paciente_id),
                clinicId: Number(plain.clinica_id),
            }))
            .filter(({ patientId, clinicId }) => (
                Number.isInteger(patientId) && patientId > 0
                && Number.isInteger(clinicId) && clinicId > 0
            ))
            .map((pair) => [`${pair.patientId}:${pair.clinicId}`, pair])
    ).values());

    if (!patientClinicPairs.length) return citas;

    const rows = await PatientNutritionMeasurement.findAll({
        where: {
            [Op.or]: patientClinicPairs.map(({ patientId, clinicId }) => ({
                patient_id: patientId,
                clinic_id: clinicId,
            })),
        },
        attributes: ['id', 'patient_id', 'clinic_id', 'appointment_id', 'profile_code', 'measured_at', 'formula_version'],
        order: [['patient_id', 'ASC'], ['clinic_id', 'ASC'], ['measured_at', 'DESC'], ['id', 'DESC']],
        limit: Math.max(100, patientClinicPairs.length * 20),
    });

    const measurementsByPatientClinic = new Map();
    rows.forEach((row) => {
        const plain = plainCita(row);
        const patientId = Number(plain?.patient_id);
        const clinicId = Number(plain?.clinic_id);
        if (!Number.isInteger(patientId) || patientId <= 0
            || !Number.isInteger(clinicId) || clinicId <= 0) return;
        const key = `${patientId}:${clinicId}`;
        const bucket = measurementsByPatientClinic.get(key) || [];
        bucket.push(row);
        measurementsByPatientClinic.set(key, bucket);
    });

    nutritionCitas.forEach(({ cita, plain }) => {
        const patientId = Number(plain.paciente_id);
        const clinicId = Number(plain.clinica_id);
        const appointmentId = Number(plain.id_cita || plain.id || 0) || null;
        const referenceTs = plain.inicio ? new Date(plain.inicio).getTime() : NaN;
        const candidates = measurementsByPatientClinic.get(`${patientId}:${clinicId}`) || [];
        const previous = candidates.find((row) => {
            const measurement = plainCita(row);
            if (appointmentId && Number(measurement.appointment_id || 0) === appointmentId) return false;
            if (!Number.isFinite(referenceTs)) return true;
            const measuredTs = measurement.measured_at ? new Date(measurement.measured_at).getTime() : NaN;
            return Number.isFinite(measuredTs) && measuredTs <= referenceTs;
        }) || null;
        setCitaDataValue(cita, 'nutrition_latest_measurement', measurementSummaryForAgenda(previous, plain));
    });

    return citas;
}

function mapCalendarCitaRow(cita, timeZone = DEFAULT_TIMEZONE) {
    const plain = plainCita(cita);
    if (!plain) return null;
    return {
        care: require('../lib/appointment-care').careState(plain, new Date(), { timeZone }),
        id_cita: plain.id_cita,
        created_by: plain.created_by || null,
        clinica_id: plain.clinica_id,
        paciente_id: plain.paciente_id,
        lead_intake_id: plain.lead_intake_id,
        doctor_id: plain.doctor_id,
        instalacion_id: plain.instalacion_id,
        tratamiento_id: plain.tratamiento_id,
        voucher_id: plain.voucher_id || null,
        titulo: plain.titulo,
        nota: plain.nota,
        motivo: plain.motivo,
        tipo_cita: plain.tipo_cita,
        estado: plain.estado,
        inicio: plain.inicio,
        fin: plain.fin,
        inicio_local: formatDateTimeLocal(plain.inicio, timeZone),
        fin_local: formatDateTimeLocal(plain.fin, timeZone),
        time_zone: timeZone,
        import_review: plain.import_review || appointmentImportReview(plain),
        clinical_component_context: plain.clinical_component_context || null,
        program_context: plain.program_context || null,
        ...(bookingCapabilities().simple ? { additional_staff: additionalStaffPayload(plain) } : {}),
        ...(bookingCapabilities().simple ? { booking_segments: bookingSegments(plain).map((segment) => ({ ...segment,
            start_local: formatDateTimeLocal(segment.start_at, timeZone), end_local: formatDateTimeLocal(segment.end_at, timeZone) })) } : {}),
        precio_cita_resuelto: resolveCitaAppointmentPrice(plain),
        conversation_id: plain.conversation_id || null,
        unread_count: Number(plain.unread_count || 0) || 0,
        consent_summary: plain.consent_summary || null,
        nutrition_latest_measurement: plain.nutrition_latest_measurement || null,
        paciente: plain.paciente ? {
            id_paciente: plain.paciente.id_paciente,
            public_id: plain.paciente.public_id,
            nombre: plain.paciente.nombre,
            apellidos: plain.paciente.apellidos,
            numero_historia: plain.paciente.numero_historia || null,
            telefono_movil: plain.paciente.telefono_movil,
            foto: plain.paciente.foto,
            ...preferredLanguagePayload(plain.paciente.idioma_preferido),
        } : null,
        instalacion: plain.instalacion ? {
            id: plain.instalacion.id,
            nombre: plain.instalacion.nombre,
            color: plain.instalacion.color,
        } : null,
        tratamiento: plain.tratamiento ? {
            id_tratamiento: plain.tratamiento.id_tratamiento,
            nombre: plain.tratamiento.nombre,
            disciplina: plain.tratamiento.disciplina || null,
            categoria: plain.tratamiento.categoria || null,
            duracion_min: plain.tratamiento.duracion_min,
            precio_base: plain.tratamiento.precio_base,
            color: plain.tratamiento.color,
            clinical_config: plain.tratamiento.clinical_config || null,
        } : null,
        doctor: plain.doctor ? {
            id_usuario: plain.doctor.id_usuario,
            nombre: plain.doctor.nombre,
            apellidos: plain.doctor.apellidos,
            avatar: plain.doctor.avatar,
        } : null,
    };
}
const { buildHorarioExceptionMap, expandHorariosForDate } = require('../lib/personal-schedule-recurring');
const DEFAULT_TIMEZONE = 'Europe/Madrid';


/**
 * Helper: asegurar vínculo paciente-clínica sin romper por duplicados
 */
async function ensurePacienteClinica({ paciente_id, clinica_id, es_principal, transaction = null }) {
    try {
        const [vinculo] = await db.PacienteClinica.findOrCreate({
            ...(transaction ? { transaction } : {}),
            where: { paciente_id, clinica_id },
            defaults: { es_principal }
        });
        return vinculo;
    } catch (err) {
        if (err && err.name === 'SequelizeUniqueConstraintError') {
            return db.PacienteClinica.findOne({ where: { paciente_id, clinica_id }, ...(transaction ? { transaction } : {}) });
        }
        throw err;
    }
}

/**
 * Helper: encontrar o crear paciente por teléfono/email en una clínica
 */
async function findOrCreatePaciente({ clinica_id: requestedClinicId, nombre, apellidos, telefono, email, id_paciente, transaction = null }) {
    const clinica_id = normalizeAppointmentClinicId(requestedClinicId);
    if (!telefono && !email && !id_paciente) {
        throw new Error('Se requiere teléfono o email para crear el paciente');
    }

    // Si viene un id_paciente, vincularlo si hace falta y devolverlo
    if (id_paciente) {
        const existente = await findPacienteByIdentifier(id_paciente, transaction);
        if (!existente) {
            throw new Error('Paciente no encontrado');
        }
        const yaVinculado = Number(existente.clinica_id) === clinica_id ||
            (existente.clinicasVinculadas || []).some(vc => Number(vc.clinica_id) === clinica_id);
        if (!yaVinculado) {
            await ensurePacienteClinica({
                paciente_id: existente.id_paciente,
                clinica_id,
                es_principal: false,
                transaction,
            });
        }
        return { patient: existente, created: false };
    }

    const whereContacto = [];
    const normalizedPhone = normalizePhoneDigits(telefono);
    const localPhone = normalizedPhone && normalizedPhone.length > 9 ? normalizedPhone.slice(-9) : normalizedPhone;

    if (telefono) {
        whereContacto.push({ telefono_movil: telefono });
    }
    if (normalizedPhone) {
        whereContacto.push({ telefono_movil: normalizedPhone });
        whereContacto.push({ telefono_movil: { [Op.like]: `%${normalizedPhone}` } });
    }
    if (localPhone) {
        whereContacto.push({ telefono_movil: localPhone });
        whereContacto.push({ telefono_movil: { [Op.like]: `%${localPhone}` } });
    }
    if (email) {
        whereContacto.push({ email });
    }

    const candidatos = await Paciente.findAll({
        ...(transaction ? { transaction } : {}),
        where: { [Op.and]: [
            { [Op.or]: whereContacto },
            { [Op.or]: [{ clinica_id }, { '$clinicasVinculadas.clinica_id$': clinica_id }] },
        ] },
        include: [
            {
                model: db.PacienteClinica,
                as: 'clinicasVinculadas',
                required: false
            }
        ],
        // Scope the joined row before LIMIT; otherwise many foreign contact
        // matches can hide the existing local/linked patient from resolution.
        subQuery: false,
        // Keep an existing identity stable even if earlier failed attempts
        // left several contact matches. This does not merge or delete them.
        order: [['id_paciente', 'ASC']],
        limit: 20
    });
    const paciente = candidatos.find((row) => {
        const candidatePhone = normalizePhone(row.telefono_movil);
        const phoneMatches = !normalizedPhone || !candidatePhone
            ? true
            : candidatePhone === normalizedPhone || candidatePhone.endsWith(localPhone || normalizedPhone);
        if (!phoneMatches && email && row.email && String(row.email).trim().toLowerCase() !== String(email).trim().toLowerCase()) {
            return false;
        }
        return (
        Number(row.clinica_id) === clinica_id ||
        (row.clinicasVinculadas || []).some((vc) => Number(vc.clinica_id) === clinica_id)
        );
    }) || null;
    if (paciente) {
        // Asegurar vínculo explícito
        const yaVinculado = (paciente.clinicasVinculadas || []).some(vc => Number(vc.clinica_id) === clinica_id);
        if (!yaVinculado) {
            await ensurePacienteClinica({
                paciente_id: paciente.id_paciente,
                clinica_id,
                es_principal: false,
                transaction,
            });
        }
        return { patient: paciente, created: false };
    }

    const nuevoPaciente = await Paciente.create({
        public_id: await generateUniquePacientePublicId(transaction),
        nombre: normalizeHumanName(nombre || 'Sin nombre') || 'Sin nombre',
        apellidos: normalizeHumanName(apellidos || ''),
        telefono_movil: normalizedPhone || telefono || '',
        email: email || null,
        // La preferencia explícita se aplica únicamente cuando la cita ya existe.
        // Así un fallo al crear la cita no deja un cambio de idioma persistido.
        idioma_preferido: 'es',
        clinica_id: clinica_id
    }, transaction ? { transaction } : undefined);

    await ensurePacienteClinica({
        paciente_id: nuevoPaciente.id_paciente,
        clinica_id,
        es_principal: true,
        transaction,
    });

    return { patient: nuevoPaciente, created: true };
}

const parseBool = (v) => v === true || v === 'true' || v === '1';
const cleanOptionalString = (value, maxLength = null) => {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    if (!normalized) return null;
    return maxLength && normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
};
const parsePlainObject = (value) => {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string') return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_error) {
        return {};
    }
};
const normalizeAppointmentNotificationSuppression = (value, { historicalRegistration = false } = {}) => {
    const raw = parsePlainObject(value);
    const appointmentDetails = historicalRegistration
        || parseBool(raw.appointment_details)
        || parseBool(raw.appointmentDetails)
        || parseBool(raw.appointment_created);
    const dayBefore = historicalRegistration || parseBool(raw.day_before) || parseBool(raw.dayBefore);
    const sameDay = historicalRegistration || parseBool(raw.same_day) || parseBool(raw.sameDay);
    if (!appointmentDetails && !dayBefore && !sameDay && !historicalRegistration) return null;
    return {
        appointment_details: appointmentDetails,
        day_before: dayBefore,
        same_day: sameDay,
        locked: historicalRegistration || parseBool(raw.locked),
        reason: historicalRegistration
            ? 'lead_resolution_historical'
            : (cleanOptionalString(raw.reason, 80) || 'manual_selection'),
        manual_confirmation_required: appointmentDetails || dayBefore || sameDay,
    };
};
const overlap = (startA, endA, startB, endB) => startA < endB && startB < endA;
const dayIndexFromLocalDate = (fechaLocal) => new Date(`${fechaLocal}T12:00:00Z`).getUTCDay();

const parseClinicConfig = (value) => {
    if (!value) return null;
    if (typeof value === 'object') return value;
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (err) {
            return null;
        }
    }
    return null;
};

const isValidTimeZone = (value) => {
    if (!value || typeof value !== 'string') return false;
    try {
        Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
        return true;
    } catch (err) {
        return false;
    }
};

const resolveClinicTimezone = (clinica) => {
    const cfg = parseClinicConfig(clinica && clinica.configuracion);
    const candidates = [
        cfg && (cfg.timezone || cfg.timeZone || cfg.tz),
        clinica && (clinica.timezone || clinica.time_zone || clinica.tz)
    ];

    for (const candidate of candidates) {
        if (isValidTimeZone(candidate)) return candidate;
    }
    return DEFAULT_TIMEZONE;
};

const formatPartsInTimeZone = (date, timeZone) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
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
        second: Number(bag.second)
    };
};

const offsetMinutesForTimeZone = (date, timeZone) => {
    const p = formatPartsInTimeZone(date, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((asUtc - date.getTime()) / 60000);
};

const normalizeHms = (value, fallback = '00:00:00') => {
    const raw = String(value || fallback).trim();
    const m = raw.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    return `${m[1]}:${m[2]}:${m[3] || '00'}`;
};

const localDateTimeToUtc = (fechaLocal, timeValue, timeZone) => {
    if (!fechaLocal || typeof fechaLocal !== 'string') return null;
    const d = fechaLocal.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!d) return null;

    const hms = normalizeHms(timeValue);
    if (!hms) return null;
    const t = hms.match(/^(\d{2}):(\d{2}):(\d{2})$/);
    if (!t) return null;

    const year = Number(d[1]);
    const month = Number(d[2]);
    const day = Number(d[3]);
    const hour = Number(t[1]);
    const minute = Number(t[2]);
    const second = Number(t[3]);

    const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    let ts = naiveUtc;
    for (let i = 0; i < 2; i++) {
        const offsetMin = offsetMinutesForTimeZone(new Date(ts), timeZone);
        ts = naiveUtc - offsetMin * 60000;
    }
    return new Date(ts);
};

const formatDateLocal = (date, timeZone) => {
    const p = formatPartsInTimeZone(date, timeZone);
    const pad = (n) => String(n).padStart(2, '0');
    return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};

const formatDateTimeLocal = (value, timeZone) => {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    const p = formatPartsInTimeZone(date, timeZone);
    const pad = (n) => String(n).padStart(2, '0');
    return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
};

const calendarBoundaryInTimeZone = (value, timeZone, endBoundary = false) => {
    if (!value) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    if (/Z$|[+-]\d{2}:?\d{2}$/.test(raw)) {
        const instant = new Date(raw);
        return Number.isFinite(instant.getTime()) ? instant : null;
    }

    const normalized = raw.replace(' ', 'T');
    const match = normalized.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/);
    if (!match) return null;
    const time = match[2]
        ? `${match[2]}:${match[3]}:${match[4] || '00'}`
        : (endBoundary ? '23:59:59' : '00:00:00');
    const instant = localDateTimeToUtc(match[1], time, timeZone);
    if (!instant) return null;
    if (endBoundary && (!match[2] || (match[2] === '23' && match[3] === '59' && (match[4] || '00') === '59'))) {
        instant.setUTCMilliseconds(999);
    } else if (match[5]) {
        instant.setUTCMilliseconds(Number(match[5].padEnd(3, '0')));
    }
    return instant;
};

const buildCalendarRangeForTimeZone = (startDate, endDate, timeZone) => {
    if (!startDate || !endDate) return null;
    const start = calendarBoundaryInTimeZone(startDate, timeZone, false);
    const end = calendarBoundaryInTimeZone(endDate, timeZone, true);
    if (!start || !end || end < start) return null;
    return { start, end };
};

async function buildClinicCalendarScope(clinicIds, startDate, endDate) {
    const normalizedIds = Array.from(new Set((clinicIds || [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0)));
    const clinics = normalizedIds.length
        ? await Clinica.findAll({
            where: { id_clinica: { [Op.in]: normalizedIds } },
            attributes: ['id_clinica', 'configuracion'],
        })
        : [];
    const timeZones = new Map(clinics.map((clinic) => [
        Number(clinic.id_clinica),
        resolveClinicTimezone(clinic),
    ]));
    normalizedIds.forEach((clinicId) => {
        if (!timeZones.has(clinicId)) timeZones.set(clinicId, DEFAULT_TIMEZONE);
    });

    const groups = normalizedIds.map((clinicId) => {
        const range = buildCalendarRangeForTimeZone(
            startDate,
            endDate,
            timeZones.get(clinicId) || DEFAULT_TIMEZONE,
        );
        return {
            clinica_id: clinicId,
            ...(range ? { inicio: { [Op.between]: [range.start, range.end] } } : {}),
        };
    });
    return { groups, timeZones };
}

const buildWindowsFromHorarios = (horarios, dow, fechaIso, timeZone) => {
    const exceptionMap = buildHorarioExceptionMap(
        (horarios || []).flatMap((h) => Array.isArray(h?.excepciones) ? h.excepciones : [])
    );
    return expandHorariosForDate(horarios || [], fechaIso, exceptionMap)
        .filter((h) => h.dia_semana === dow && h.activo)
        .map((h) => ({
            start: localDateTimeToUtc(fechaIso, h.hora_inicio, timeZone),
            end: localDateTimeToUtc(fechaIso, h.hora_fin, timeZone)
        }))
        .filter((w) => w.start && w.end && Number.isFinite(w.start.getTime()) && Number.isFinite(w.end.getTime()) && w.start < w.end);
};

const buildBlockWindowsFromBloqueos = (bloqueos, fechaIso, timeZone) =>
    require('../lib/availability-calendar').buildDoctorBloqueoRowsForDate(bloqueos, fechaIso, timeZone)
        .map(row => ({ start: new Date(row.fecha_inicio), end: new Date(row.fecha_fin) }));

const inAnyWindow = (windows, start, end) => {
    if (!Array.isArray(windows) || windows.length === 0) return false;
    return windows.some((w) => start >= w.start && end <= w.end);
};

const normalizeRecibeCitas = (value) => {
    if (typeof value === 'boolean') return value;
    const normalized = String(value || '').trim().toLowerCase();
    if (['1', 'true', 'si', 'sí', 'yes'].includes(normalized)) return true;
    if (['0', 'false', 'no'].includes(normalized)) return false;
    return false;
};

const mergeWindows = (windows) => {
    const sorted = (windows || [])
        .filter((w) => w?.start && w?.end && w.start < w.end)
        .sort((a, b) => a.start - b.start);
    if (!sorted.length) return [];

    const merged = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
        const curr = sorted[i];
        const last = merged[merged.length - 1];
        if (curr.start <= last.end) {
            last.end = new Date(Math.max(last.end.getTime(), curr.end.getTime()));
            continue;
        }
        merged.push({ start: curr.start, end: curr.end });
    }
    return merged;
};

const intersectWindows = (a, b) => {
    if (!a.length || !b.length) return [];
    return a
        .flatMap((w) =>
            b.map((d) => ({
                start: new Date(Math.max(w.start, d.start)),
                end: new Date(Math.min(w.end, d.end))
            }))
        )
        .filter((w) => w.start < w.end);
};

function buildDoctorAvailabilityContext({
    doctorId,
    dc,
    dow,
    fechaIso,
    clinicTimezone
}) {
    if (!doctorId) {
        return {
            docWins: [],
            dcMissing: false,
            outOfHoursMessage: 'Doctor fuera de horario'
        };
    }

    if (!dc) {
        return {
            docWins: [],
            dcMissing: true,
            outOfHoursMessage: 'Doctor no asignado a la clínica'
        };
    }

    const receiveAppointments = normalizeRecibeCitas(dc.recibe_citas);
    const clinicWins = buildWindowsFromHorarios(dc.horarios || [], dow, fechaIso, clinicTimezone);

    if (!receiveAppointments) {
        return {
            docWins: [],
            dcMissing: false,
            outOfHoursMessage: 'Profesional en modo sin citas (no aparece en agenda de citas)'
        };
    }

    const outOfHoursMessage = clinicWins.length
        ? 'Profesional fuera de su horario en esta clínica'
        : 'Profesional sin horario configurado en esta clínica';

    return {
        docWins: mergeWindows(clinicWins),
        dcMissing: false,
        outOfHoursMessage
    };
}

async function checkDisponibilidad({ clinica_id, inicio, fin, doctor_id, instalacion_id, clinicTimezone = DEFAULT_TIMEZONE }) {
    const conflicts = [];
    const start = new Date(inicio);
    const end = new Date(fin);
    const fechaIso = formatDateLocal(start, clinicTimezone);
    const dow = dayIndexFromLocalDate(fechaIso);

    if (instalacion_id) {
        const inst = await Instalacion.findByPk(instalacion_id, { include: [{ model: InstalacionHorario, as: 'horarios' }, { model: InstalacionBloqueo, as: 'bloqueos' }] });
        if (!inst || !inst.activo) conflicts.push({ type: 'not_found', message: 'Instalación no encontrada o inactiva' });
        else {
            if (inst.clinica_id !== clinica_id) conflicts.push({ type: 'not_in_clinic', message: 'Instalación fuera de la clínica' });
            const instWins = buildWindowsFromHorarios(inst.horarios || [], dow, fechaIso, clinicTimezone);
            const inRange = inAnyWindow(instWins, start, end);
            if (!inRange) conflicts.push({ type: 'out_of_hours', message: 'Instalación fuera de horario' });
            (inst.bloqueos || []).forEach(b => {
                if (overlap(start, end, b.fecha_inicio, b.fecha_fin)) conflicts.push({ type: 'blocked', message: b.motivo || 'Bloqueo instalación' });
            });
            const citasInst = await CitaPaciente.findAll({ where: { ...ACTIVE_APPOINTMENT_WHERE, instalacion_id, inicio: { [db.Sequelize.Op.lt]: end }, fin: { [db.Sequelize.Op.gt]: start } }, attributes: ['id_cita'] });
            if (citasInst.length) conflicts.push({ type: 'overlap', message: 'Instalación ocupada' });
        }
    }

    if (doctor_id) {
        const dc = await DoctorClinica.findOne({
            where: { doctor_id, clinica_id, activo: true },
            include: [{ model: DoctorHorario, as: 'horarios', include: [{ model: db.DoctorHorarioExcepcion, as: 'excepciones' }] }]
        });
        const doctorCtx = buildDoctorAvailabilityContext({
            doctorId: doctor_id,
            dc: dc || null,
            dow,
            fechaIso,
            clinicTimezone,
        });
        if (doctorCtx.dcMissing) {
            conflicts.push({ type: 'doctor_unavailable', message: 'Doctor no asignado a la clínica' });
        } else {
            const inRange = inAnyWindow(doctorCtx.docWins, start, end);
            if (!inRange) conflicts.push({ type: 'doctor_unavailable', message: doctorCtx.outOfHoursMessage });
        }
        const bloqueos = await DoctorBloqueo.findAll({
            where: {
                doctor_id,
                [Op.or]: [
                    { recurrente: 'none', fecha_inicio: { [db.Sequelize.Op.lt]: end }, fecha_fin: { [db.Sequelize.Op.gt]: start } },
                    { recurrente: { [Op.ne]: 'none' }, fecha_inicio: { [db.Sequelize.Op.lte]: end } },
                ],
            },
            include: [{ model: db.DoctorBloqueoExcepcion, as: 'excepciones' }],
        });
        const scopedBloqueos = await require('../lib/personal-block-scope').filterPersonalBlocksForClinic({ db, definitions: bloqueos, clinicId: clinica_id });
        const bloqueoWindows = buildBlockWindowsFromBloqueos(scopedBloqueos, fechaIso, clinicTimezone);
        if (bloqueoWindows.some((w) => overlap(start, end, w.start, w.end))) {
            conflicts.push({ type: 'doctor_unavailable', message: (scopedBloqueos[0] && (scopedBloqueos[0].clinica_id == null || Number(scopedBloqueos[0].clinica_id) === Number(clinica_id)) && scopedBloqueos[0].motivo) || 'Bloqueo doctor' });
        }
        const citasDoc = await CitaPaciente.findAll({
            where: { ...ACTIVE_APPOINTMENT_WHERE, doctor_id, inicio: { [db.Sequelize.Op.lt]: end }, fin: { [db.Sequelize.Op.gt]: start } },
            attributes: ['id_cita', 'clinica_id']
        });
        if (citasDoc.some((c) => Number(c.clinica_id) !== Number(clinica_id))) {
            conflicts.push({ type: 'doctor_unavailable', message: 'Doctor ocupado en otra clínica' });
        }
        if (citasDoc.some((c) => Number(c.clinica_id) === Number(clinica_id))) {
            conflicts.push({ type: 'overlap', message: 'Doctor ocupado' });
        }
    }
    return conflicts;
}

/**
 * Helper: conflictos canónicos (17.6) + compatibilidad legacy para el 409 de POST /citas.
 * Fuente de verdad: `force=true` solo actúa cuando todos los conflictos son forzables.
 */
async function checkDisponibilidadCanonica({ clinica_id, inicio, fin, doctor_id, instalacion_id, ignore_cita_id = null, clinicTimezone = DEFAULT_TIMEZONE }) {
    const clinicaId = Number(clinica_id);
    const start = new Date(inicio);
    const end = new Date(fin);
    const fechaIso = formatDateLocal(start, clinicTimezone);
    const dow = dayIndexFromLocalDate(fechaIso);

    const resourceConflicts = [];
    const legacyConflicts = [];
    let agendaFlexible = false;

    const addLegacy = (type, message) => legacyConflicts.push({ type, message });
    const addResource = (conflict) => resourceConflicts.push(conflict);

    // Instalación
    if (instalacion_id) {
        const inst = await Instalacion.findByPk(instalacion_id, {
            include: [
                { model: InstalacionHorario, as: 'horarios' },
                { model: InstalacionBloqueo, as: 'bloqueos' }
            ]
        });

        if (!inst || !inst.activo) {
            addLegacy('not_found', 'Instalación no encontrada o inactiva');
            addResource({
                resource_type: 'installation',
                resource_id: Number(instalacion_id),
                clinica_id: clinicaId,
                code: 'INSTALLATION_BLOCKED',
                can_force: false,
                details: { message: 'Instalación no encontrada o inactiva' }
            });
        } else if (inst.clinica_id !== clinicaId) {
            addLegacy('not_in_clinic', 'Instalación fuera de la clínica');
            addResource({
                resource_type: 'installation',
                resource_id: Number(instalacion_id),
                clinica_id: clinicaId,
                code: 'INSTALLATION_BLOCKED',
                can_force: false,
                details: { message: 'Instalación fuera de la clínica' }
            });
        } else {
            const instWins = buildWindowsFromHorarios(inst.horarios || [], dow, fechaIso, clinicTimezone);
            const inRange = inAnyWindow(instWins, start, end);
            if (!inRange) {
                addLegacy('out_of_hours', 'Instalación fuera de horario');
                addResource({
                    resource_type: 'installation',
                    resource_id: Number(instalacion_id),
                    clinica_id: clinicaId,
                    code: 'INSTALLATION_OUT_OF_HOURS',
                    can_force: false,
                    details: { message: 'Instalación fuera de horario' }
                });
            }

            (inst.bloqueos || []).forEach(b => {
                if (overlap(start, end, b.fecha_inicio, b.fecha_fin)) {
                    addLegacy('blocked', b.motivo || 'Bloqueo instalación');
                    addResource({
                        resource_type: 'installation',
                        resource_id: Number(instalacion_id),
                        clinica_id: clinicaId,
                        code: 'INSTALLATION_BLOCKED',
                        can_force: false,
                        details: { bloqueo_id: b.id, message: b.motivo || 'Bloqueo instalación' }
                    });
                }
            });

            const citasInstWhere = {
                ...ACTIVE_APPOINTMENT_WHERE,
                instalacion_id,
                inicio: { [db.Sequelize.Op.lt]: end },
                fin: { [db.Sequelize.Op.gt]: start }
            };
            if (ignore_cita_id) citasInstWhere.id_cita = { [db.Sequelize.Op.ne]: ignore_cita_id };
            const citasInst = await CitaPaciente.findAll({ where: citasInstWhere, attributes: ['id_cita'] });
            if (citasInst.length) {
                addLegacy('overlap', 'Instalación ocupada');
                addResource({
                    resource_type: 'installation',
                    resource_id: Number(instalacion_id),
                    clinica_id: clinicaId,
                    code: 'INSTALLATION_OVERLAP',
                    can_force: true,
                    details: { cita_ids: citasInst.map(c => c.id_cita), message: 'Instalación ocupada' }
                });
            }
        }
    }

    // Staff (doctor)
    if (doctor_id) {
        const dc = await DoctorClinica.findOne({
            where: { doctor_id, clinica_id: clinicaId, activo: true },
            include: [{ model: DoctorHorario, as: 'horarios', include: [{ model: db.DoctorHorarioExcepcion, as: 'excepciones' }] }]
        });
        agendaFlexible = require('../lib/flexible-agenda').isFlexibleDoctor(dc);
        const doctorCtx = buildDoctorAvailabilityContext({
            doctorId: doctor_id,
            dc: dc || null,
            dow,
            fechaIso,
            clinicTimezone,
        });

        if (doctorCtx.dcMissing) {
            addLegacy('doctor_unavailable', 'Doctor no asignado a la clínica');
            addResource({
                resource_type: 'staff',
                resource_role: 'doctor',
                resource_id: Number(doctor_id),
                clinica_id: clinicaId,
                code: 'STAFF_OUT_OF_HOURS',
                can_force: false,
                details: { message: 'Doctor no asignado a la clínica' }
            });
        } else {
            const inRange = inAnyWindow(doctorCtx.docWins, start, end);
            if (!inRange) {
                addLegacy('doctor_unavailable', doctorCtx.outOfHoursMessage);
                addResource({
                    resource_type: 'staff',
                    resource_role: 'doctor',
                    resource_id: Number(doctor_id),
                    clinica_id: clinicaId,
                    code: 'STAFF_OUT_OF_HOURS',
                    can_force: false,
                    details: { message: doctorCtx.outOfHoursMessage }
                });
            }
        }

        const bloqueos = await DoctorBloqueo.findAll({
            where: {
                doctor_id,
                [Op.or]: [
                    { recurrente: 'none', fecha_inicio: { [db.Sequelize.Op.lt]: end }, fecha_fin: { [db.Sequelize.Op.gt]: start } },
                    { recurrente: { [Op.ne]: 'none' }, fecha_inicio: { [db.Sequelize.Op.lte]: end } },
                ],
            },
            include: [{ model: db.DoctorBloqueoExcepcion, as: 'excepciones' }],
        });
        const scopedBloqueos = await require('../lib/personal-block-scope').filterPersonalBlocksForClinic({ db, definitions: bloqueos, clinicId: clinicaId });
        const bloqueoWindows = buildBlockWindowsFromBloqueos(scopedBloqueos, fechaIso, clinicTimezone);
        if (bloqueoWindows.some((w) => overlap(start, end, w.start, w.end))) {
            addLegacy('doctor_unavailable', (scopedBloqueos[0] && (scopedBloqueos[0].clinica_id == null || Number(scopedBloqueos[0].clinica_id) === Number(clinicaId)) && scopedBloqueos[0].motivo) || 'Bloqueo doctor');
            addResource({
                resource_type: 'staff',
                resource_role: 'doctor',
                resource_id: Number(doctor_id),
                clinica_id: clinicaId,
                code: 'STAFF_BLOCKED',
                can_force: false,
                details: { bloqueo_id: scopedBloqueos[0].id, message: (scopedBloqueos[0] && (scopedBloqueos[0].clinica_id == null || Number(scopedBloqueos[0].clinica_id) === Number(clinicaId)) && scopedBloqueos[0].motivo) || 'Bloqueo doctor' }
            });
        }

        const citasDocWhere = { ...ACTIVE_APPOINTMENT_WHERE, doctor_id, inicio: { [db.Sequelize.Op.lt]: end }, fin: { [db.Sequelize.Op.gt]: start } };
        if (ignore_cita_id) citasDocWhere.id_cita = { [db.Sequelize.Op.ne]: ignore_cita_id };
        const citasDoc = await CitaPaciente.findAll({ where: citasDocWhere, attributes: ['id_cita', 'clinica_id'] });
        const citasDocOtherClinics = citasDoc.filter((c) => Number(c.clinica_id) !== Number(clinicaId));
        const citasDocSameClinic = citasDoc.filter((c) => Number(c.clinica_id) === Number(clinicaId));

        if (citasDocOtherClinics.length) {
            addLegacy('doctor_unavailable', 'Doctor ocupado en otra clínica');
            addResource({
                resource_type: 'staff',
                resource_role: 'doctor',
                resource_id: Number(doctor_id),
                clinica_id: clinicaId,
                code: 'STAFF_OVERLAP',
                can_force: false,
                // La colisión global debe bloquear la doble reserva, pero no
                // revelar IDs de citas ni de clínicas fuera del scope actual.
                details: { message: 'Doctor ocupado en otra clínica' }
            });
        }

        if (citasDocSameClinic.length) {
            addLegacy('overlap', 'Doctor ocupado');
            addResource({
                resource_type: 'staff',
                resource_role: 'doctor',
                resource_id: Number(doctor_id),
                clinica_id: clinicaId,
                code: 'STAFF_OVERLAP',
                can_force: true,
                details: { cita_ids: citasDocSameClinic.map(c => c.id_cita), message: 'Doctor ocupado' }
            });
        }
    }

    require('../lib/flexible-agenda').allowFlexibleConflicts(resourceConflicts, agendaFlexible);
    const canForce = resourceConflicts.length > 0 && resourceConflicts.every((c) => !!c.can_force);

    return { resourceConflicts, legacyConflicts, canForce };
}

/**
 * Crear cita para paciente (y lead opcional)
 */
exports.getAttendanceIncident = asyncHandler(async (req, res) => {
    const clinicId = normalizeAppointmentClinicId(req.query.clinica_id);
    await assertAppointmentManageAccess(req, clinicId);
    const actorId = Number(req.userData?.userId);
    let patientId = null;
    const leadId = parsePositiveInt(req.query.lead_id);
    if (req.query.paciente_id) {
        const patient = await require('../services/patientPrivacyStatus.service').patientForPrivacyClinic({
            db, identifier: req.query.paciente_id, clinicId,
        });
        if (!await actorCanReadPatientSensitive(req, patient)) return res.status(404).json({ message: 'Paciente no encontrado' });
        patientId = Number(patient.id_paciente);
    }
    if (leadId) {
        const allowed = await canUserAccessFeature({ actorId, featureKey: 'leads.sensitive.view', clinicId });
        const lead = allowed ? await LeadIntake.findOne({ where: { id: leadId, clinica_id: clinicId },
            attributes: ['id', 'clinica_id', 'grupo_clinica_id', 'telefono', 'email', 'nombre', 'created_at'], raw: true }) : null;
        if (!lead) return res.status(404).json({ message: 'Lead no encontrado' });
        if (!patientId) {
            const context = await require('../services/leadPatientContext.service').get(lead);
            if (context?.relationship === 'existing_patient' && Number(context.clinic_id) === clinicId) {
                patientId = parsePositiveInt(context.patient_id);
            }
        }
    }
    const incident = await require('../services/patientIncidents.service').bookingIncident({ db, clinicIds: [clinicId], patientId, leadId });
    return res.json({ incident, attendance: incident?.kind === 'attendance' ? incident : null });
});

exports.getBookingEntry = asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const clinicId = normalizeAppointmentClinicId(req.query.clinica_id);
        await assertAppointmentManageAccess(req, clinicId);
        const clinic = await Clinica.findByPk(clinicId);
        if (!clinic) throw require('../services/treatmentBookingProfile.service').bookingError(
            'clinic_not_found', 'Clínica no encontrada.', null, 404);
        const { program_id, treatment_id, promotion_id, patient_id } = req.query;
        if ([program_id, treatment_id, promotion_id].filter(Boolean).length !== 1
            || program_id && (typeof program_id !== 'string' || program_id.length > 36)) {
            return res.status(400).json({ message: 'Selecciona un servicio, bono, programa o promoción.' });
        }
        let target, assessmentId, promotion;
        if (promotion_id) {
            promotion = await require('../services/treatmentPromotions.service').quote({
                clinic, ...promotionContract.reference(req.query),
            });
            target = { id: promotion.id, name: promotion.name, kind: 'promotion' };
            assessmentId = promotion.base.assessment_id;
        } else if (program_id) {
            const program = await db.TreatmentProgram.findOne({ where: { clinic_id: clinicId, public_id: program_id, status: 'active' },
                attributes: ['public_id', 'name', 'kind', 'assessment_treatment_id'] });
            if (!program) return res.status(404).json({ message: 'Este programa o bono no está activo en esta clínica.' });
            target = { id: program.public_id, name: program.name, kind: program.kind };
            assessmentId = program.assessment_treatment_id;
        } else {
            const treatment = await loadScopedTreatment({ db, clinic, treatmentId: treatment_id });
            const entry = require('../lib/booking-entry').bookingEntry(treatment);
            target = { id: Number(treatment.id_tratamiento), name: treatment.nombre, kind: entry?.kind || null };
            assessmentId = entry?.assessment_treatment_id;
        }
        let patientId = null;
        if (assessmentId && patient_id) {
            for (const featureKey of ['patients.view', 'patients.sensitive.view']) {
                await assertUserCanAccessFeature({ actorId: Number(req.userData?.userId), featureKey, clinicId });
            }
            const patient = await require('../services/patientPrivacyStatus.service').patientForPrivacyClinic({
                db, identifier: patient_id, clinicId,
            });
            if (!await actorCanReadPatientSensitive(req, patient)) return res.status(404).json({ message: 'Paciente no encontrado.' });
            patientId = patient.id_paciente;
        }
        const entry = await require('../services/bookingEntry.service').proposeEntry({ db, clinic, assessmentId, patientId });
        const standalone = promotion?.base.assessment_is_base;
        res.json({
            ...(standalone && entry.state === 'assessment_required' ? { state: 'direct' } : entry), target,
            ...(promotion ? { promotion } : {}),
        });
    } catch (error) {
        const status = Number(error.statusCode || error.status);
        if (!(status >= 400 && status < 500) && error.code !== 'promotion_schema_pending') throw error;
        const message = status === 403 ? 'No tienes permiso para consultar la primera cita en esta clínica.' : error.message;
        return res.status(status).json({ message, code: error.code || 'booking_entry_request_rejected' });
    }
});

exports.createCita = asyncHandler(async (req, res) => {
    try {
        const {
            clinica_id: requestedClinicId,
            inicio,
            fin,
            duracion_min = null,
            estado = 'pendiente',
            nota,
            motivo,
            tipo_cita = 'continuacion',
            lead_intake_id = null,
            doctor_id = null,
            instalacion_id = null,
            tratamiento_id = null,
            campana_id = null,
            historical_registration = false,
            source_system = null,
            source_reference = null,
            import_metadata = null,
            notification_suppression = null,
            force = false,
            paciente: datosPaciente
        } = req.body || {};

        const hasExplicitDurationChoice = Object.hasOwn(req.body || {}, 'duration_minutes') || Object.hasOwn(req.body || {}, 'phase_durations');
        if (!requestedClinicId || !inicio || (!fin && !duracion_min && !(tratamiento_id && hasExplicitDurationChoice)) || !datosPaciente) {
            return res.status(400).json({ message: 'clinica_id, inicio, (fin o duracion_min) y paciente son obligatorios' });
        }
        const clinica_id = normalizeAppointmentClinicId(requestedClinicId);

        // Validar antes de reservar recursos o modificar el paciente. El campo
        // ausente es deliberadamente distinto de enviar `es` explícitamente.
        normalizePatientLanguage(datosPaciente.idioma_preferido, { optional: true });

        const estadoRaw = String(estado || '').trim().toLowerCase();
        if (!CITA_ESTADOS_VALIDOS.has(estadoRaw)) {
            return res.status(400).json({
                message: 'estado inválido',
                allowed: Array.from(CITA_ESTADOS_VALIDOS),
            });
        }

        // Validar clínica
        const clinica = await Clinica.findOne({ where: { id_clinica: clinica_id } });
        if (!clinica) {
            return res.status(400).json({ message: 'Clínica no encontrada' });
        }
        await assertAppointmentManageAccess(req, clinica_id);
        require('../lib/appointment-source-provenance').assertGenericSourceIdentity(null, { source_system });
        const promotion = req.body?.promotion_id != null || req.body?.promotion_version != null
            ? promotionContract.reference(req.body) : null;
        const clinicTimezone = resolveClinicTimezone(clinica);

        // Resolver lead si viene
        let lead = null;
        const explicitLeadIntakeId = parsePositiveInt(lead_intake_id);
        let groupBooking = null;
        const groupRequest = Object.hasOwn(req.body || {}, 'lead_booking_origin_clinic_id');
        if (groupRequest && (!explicitLeadIntakeId || !['number','string'].includes(typeof req.body.lead_booking_origin_clinic_id) || historical_registration || source_system || source_reference))
            return res.status(400).json({message:'La reserva de grupo requiere una cita nueva y un lead.'});
        let resolvedLeadIntakeId = explicitLeadIntakeId;
        if (explicitLeadIntakeId) {
            if (groupRequest) {
                lead = await LeadIntake.findOne({where:{id:explicitLeadIntakeId,clinica_id:parsePositiveInt(req.body.lead_booking_origin_clinic_id) || null}});
                groupBooking = await require('../services/leadGroupBooking.service').authorize({db, lead,
                    actorId:req.userData?.userId, originId:req.body.lead_booking_origin_clinic_id, targetId:clinica_id});
            } else {
                const [canManageLead, canReadLead] = await Promise.all([
                    canUserAccessFeature({
                        actorId: Number(req.userData?.userId),
                        featureKey: 'leads.manage',
                        clinicId: Number(clinica_id),
                    }).catch(() => false),
                    canUserAccessFeature({
                        actorId: Number(req.userData?.userId),
                        featureKey: 'leads.sensitive.view',
                        clinicId: Number(clinica_id),
                    }).catch(() => false),
                ]);
                if (!canManageLead || !canReadLead) {
                    return res.status(403).json({ message: 'No tienes permiso para vincular este lead' });
                }
                lead = await LeadIntake.findByPk(explicitLeadIntakeId);
                if (!lead) {
                    return res.status(404).json({ message: 'Lead no encontrado' });
                }
                const leadClinicId = parsePositiveInt(lead.clinica_id);
                const leadGroupId = parsePositiveInt(lead.grupo_clinica_id);
                const clinicGroupId = parsePositiveInt(clinica.grupoClinicaId);
                const leadBelongsToClinic = leadClinicId === Number(clinica_id);
                const unassignedLeadBelongsToGroup = !leadClinicId
                    && !!leadGroupId
                    && leadGroupId === clinicGroupId;
                if (!leadBelongsToClinic && !unassignedLeadBelongsToGroup) {
                    // Respuesta indistinguible de un ID inexistente para no filtrar
                    // la existencia de leads de otra clínica o grupo.
                    return res.status(404).json({ message: 'Lead no encontrado' });
                }
            }
        }

        let explicitPatientIdentifier = datosPaciente.id_paciente || datosPaciente.id;
        if (groupBooking && !explicitPatientIdentifier) {
            const sourceThread = await db.Conversation.findOne({where:{clinic_id:groupBooking.sourceClinicId,
                lead_id:groupBooking.leadId,patient_id:{[Op.ne]:null}},attributes:['patient_id'], raw:true});
            explicitPatientIdentifier = sourceThread?.patient_id || await require('../services/appointmentLeadLink.service')
                .persistedLeadPatientId({models:db,leadId:groupBooking.leadId});
        }
        let explicitPatient = null;
        if (explicitPatientIdentifier) {
            explicitPatient = await findPacienteByIdentifier(explicitPatientIdentifier);
            const canReadPatient = explicitPatient
                ? await actorCanReadPatientSensitive(req, explicitPatient)
                : false;
            if (!canReadPatient) {
                // No se distingue entre un paciente inexistente y uno que solo
                // está vinculado a clínicas fuera del scope del actor.
                return res.status(404).json({ message: 'Paciente no encontrado' });
            }
        }

        // Explicit physical duration is resolved before any legacy defaults.
        // The old unprofiled route keeps its existing duration behavior.
        let durationSelection, bookingTreatment, selectedDurationProfile;
        if (hasExplicitDurationChoice) {
            if (!tratamiento_id) throw Object.assign(new Error('Elige un tratamiento con perfil físico antes de indicar la duración.'),
                { code: 'booking_profile_missing', statusCode: 422 });
            bookingTreatment = await loadScopedTreatment({ db, treatmentId: tratamiento_id, clinic: clinica });
            durationSelection = require('../lib/booking-profile-duration').durationSelectionForRequest(bookingTreatment, req.body);
            selectedDurationProfile = requireOperationalProfile(bookingTreatment, { durationSelection });
        }

        // Calcular fin si falta: elección física o comportamiento legacy original.
        const inicioDate = new Date(inicio);
        let finDate = fin ? new Date(fin) : null;
        if (!Number.isFinite(+inicioDate) || (finDate && !Number.isFinite(+finDate))) {
            return res.status(400).json({ message: 'inicio/fin inválidos' });
        }
        let duracionEfectiva = selectedDurationProfile ? require('../lib/booking-profile').bookingProfileDurationMinutes(selectedDurationProfile)
            : duracion_min ? parseInt(duracion_min, 10) : null;

        if (!duracionEfectiva && tratamiento_id) {
            const trat = await Tratamiento.findByPk(tratamiento_id, { attributes: ['duracion_min'] });
            if (trat?.duracion_min) duracionEfectiva = trat.duracion_min;
        }
        if (!duracionEfectiva && instalacion_id) {
            const inst = await Instalacion.findByPk(instalacion_id, { attributes: ['default_duracion_minutos'] });
            if (inst?.default_duracion_minutos) duracionEfectiva = inst.default_duracion_minutos;
        }
        if (!duracionEfectiva) duracionEfectiva = 30;
        if (!finDate) finDate = new Date(inicioDate.getTime() + duracionEfectiva * 60000);

        const isHistoricalRegistration = parseBool(historical_registration)
            || cleanOptionalString(source_system, 40)?.toLowerCase() === 'lead_resolution_historical';
        const bookingEnabled = bookingCapabilities().simple;
        // A historical label alone cannot bypass the booking gate for future work.
        const now = new Date();
        const pastHistoryOnly = isHistoricalRegistration && finDate <= now;
        const calendar = require('../lib/availability-calendar');
        const pastBookingDay = !pastHistoryOnly && inicioDate < now
            && calendar.formatDateLocal(inicioDate, clinicTimezone) < calendar.formatDateLocal(now, clinicTimezone);
        const hasBookingRequestKey = bookingEnabled && !pastHistoryOnly && req.body?.booking_request_key !== undefined;
        if (promotion && (pastHistoryOnly || !tratamiento_id)) {
            throw promotionContract.invalid('promotion_wrong_appointment', 'Elige una cita nueva del catálogo para aplicar la promoción.');
        }
        if (pastBookingDay && !hasBookingRequestKey) {
            return res.status(422).json({ code: 'booking_date_in_past', message: 'La cita es anterior a la fecha de hoy y no se puede citar.' });
        }
        if (hasExplicitDurationChoice && (!tratamiento_id || pastHistoryOnly)) {
            throw Object.assign(new Error('La duración por pasos requiere un tratamiento con perfil físico y una reserva activa.'),
                { code: 'booking_duration_unsupported', statusCode: 422 });
        }
        const additionalStaffIds = normalizeAdditionalStaff(req.body?.additional_staff_ids);
        if (additionalStaffIds?.length && (!bookingCapabilities().multi || pastHistoryOnly)) {
            return res.status(409).json({ code: 'booking_profile_runtime_unavailable', can_force: false,
                message: 'La reserva con personal de apoyo no está disponible en este recorrido.' });
        }
        if (!pastHistoryOnly && tratamiento_id) {
            bookingTreatment = bookingTreatment || await loadScopedTreatment({ db, treatmentId: tratamiento_id, clinic: clinica });
            durationSelection = require('../lib/booking-profile-duration').durationSelectionForRequest(bookingTreatment, req.body);
            const profile = selectedDurationProfile || requireOperationalProfile(bookingTreatment, { durationSelection });
            if (profile && durationSelection !== undefined) {
                const span = require('../lib/booking-profile').bookingProfileDurationMinutes(profile);
                if (!fin) finDate = new Date(+inicioDate + span * 60000);
                else if (+finDate - +inicioDate !== span * 60000) throw Object.assign(new Error('El final de la cita no coincide con la duración elegida para sus pasos.'),
                    { code: 'booking_duration_locked', statusCode: 422 });
            }
            await assertTreatmentBookingVisibility({ db, treatment: bookingTreatment,
                appointmentValues: { clinica_id, paciente_id: explicitPatient?.id_paciente,
                    tratamiento_id, inicio: inicioDate, fin: finDate } });
        }
        const notificationSuppression = normalizeAppointmentNotificationSuppression(notification_suppression, {
            historicalRegistration: isHistoricalRegistration,
        });
        const baseImportMetadata = require('../lib/appointment-source-provenance').mergeAppointmentSourceMetadata(null, parsePlainObject(import_metadata));
        // HTTP callers cannot author a reservation snapshot, even while the new
        // booking runtime is disabled or when recording past clinical activity.
        delete baseImportMetadata.booking;
        delete baseImportMetadata.program_session;
        delete baseImportMetadata.additional_staff;
        delete baseImportMetadata.import_treatment_resolution;
        delete baseImportMetadata.import_resource_resolution;
        delete baseImportMetadata.clinical_component_parent;
        delete baseImportMetadata.clinical_component_children;
        delete baseImportMetadata.patient_overlap_confirmation;
        delete baseImportMetadata.booking_restriction_confirmation;
        const appointmentImportMetadata = {
            ...baseImportMetadata,
            ...(isHistoricalRegistration ? {
                kind: baseImportMetadata.kind || 'lead_resolution_historical',
                historical_registration: true,
            } : {}),
            ...(notificationSuppression ? {
                notification_suppression: notificationSuppression,
            } : {}),
        };

        // Chequear disponibilidad si hay doctor/instalación (canónico + legacy)
        const { resourceConflicts, legacyConflicts, canForce } = bookingEnabled && !pastHistoryOnly
            ? { resourceConflicts: [], legacyConflicts: [], canForce: false }
            : await checkDisponibilidadCanonica({
            clinica_id,
            inicio: inicioDate,
            fin: finDate,
            doctor_id,
            instalacion_id,
            clinicTimezone
        });

        const firstLegacy = legacyConflicts[0];
        const legacyConflict = resourceConflicts.length && (!parseBool(force) || !canForce) ? {
            reason: ['overlap', 'blocked', 'out_of_hours', 'doctor_unavailable'].includes(firstLegacy?.type) ? firstLegacy.type : 'blocked',
            message: 'No hay disponibilidad para el rango solicitado.',
            can_force: canForce,
            resource_conflicts: resourceConflicts,
            conflicts: legacyConflicts,
        } : null;
        if (legacyConflict && !canForce) return res.status(409).json(legacyConflict);

        // Patient identity, history number, links and booking either commit
        // together or leave no patient behind after a warning/error/cancel.
        const { cita, visitBirth } = await withAppointmentPatientIdentity({
            db, clinic: clinica, patient: datosPaciente, leadId: explicitLeadIntakeId,
            resolve: transaction => findOrCreatePaciente({
                clinica_id,
                nombre: datosPaciente.nombre,
                apellidos: datosPaciente.apellidos,
                telefono: datosPaciente.telefono,
                email: datosPaciente.email,
                id_paciente: explicitPatientIdentifier,
                transaction,
            }),
            work: async ({ patient: paciente, prospectivePatientIdentity, transaction }) => {
                const shouldAutoLinkLead = !lead
                    && String(tipo_cita || '').trim().toLowerCase() !== 'continuacion';
                const autoLinkPhone = datosPaciente.telefono || paciente?.telefono_movil || null;
                if (shouldAutoLinkLead) {
                    lead = await findUniqueAppointmentLead({
                        models: db, clinicId: clinica_id, phone: autoLinkPhone, patientId: paciente.id_paciente,
                        transaction,
                    });
                    resolvedLeadIntakeId = parsePositiveInt(lead?.id) || null;
                }

                const incident = isHistoricalRegistration ? null : await require('../services/patientIncidents.service').bookingIncident({
                    db, clinicIds: [clinica_id], patientId: paciente.id_paciente,
                    leadId: resolvedLeadIntakeId, transaction,
                });
                const pendingIncident = incident && req.body?.attendance_incident_ack !== incident.revision ? incident : null;
                const requireIncidentConfirmation = () => {
                    if (!pendingIncident) return;
                    throw Object.assign(new Error('Revisa la incidencia del paciente antes de dar la cita.'), {
                        code: 'patient_attendance_confirmation_required', bookingIncident: pendingIncident,
                    });
                };
                if (legacyConflict) {
                    throw Object.assign(new Error(legacyConflict.message), { legacyConflict, bookingIncident: pendingIncident });
                }
                if (!bookingEnabled || pastHistoryOnly) requireIncidentConfirmation();

                // La cita y un cambio explícito de idioma forman una única unidad. Si
                // falla la actualización del paciente, la transacción elimina también
                // la cita y ningún flujo puede arrancar con el idioma anterior.
                const createOptions = {
                    sequelize: db.sequelize,
                    transaction,
                    AppointmentModel: { create: async (values, { transaction }) => {
                        // The legacy writer is still live while profile flags are off.
                        // Recheck within its transaction before inserting a new row;
                        // a self-authored completed appointment cannot prove its care.
                        if (!pastHistoryOnly && values.tratamiento_id) {
                            const treatment = await loadScopedTreatment({ db, treatmentId: values.tratamiento_id, clinic: clinica, transaction });
                            requireOperationalProfile(treatment, { durationSelection });
                            await assertTreatmentBookingVisibility({ db, treatment, appointmentValues: values, transaction });
                            await require('../services/bookingEntry.service').assertTreatmentEntry({
                                db, clinic: clinica, treatment, patientId: values.paciente_id, transaction,
                            });
                        }
                        if (promotion) values.import_metadata = { ...values.import_metadata, source_catalog_promotion:
                            await require('../services/treatmentPromotions.service').bookingQuote({
                                clinic: clinica, patientId: values.paciente_id, treatmentId: values.tratamiento_id,
                                startsAt: values.inicio, selection: promotion, transaction,
                            }) };
                        return CitaPaciente.create(values, { transaction });
                    } },
                    appointmentValues: {
                        clinica_id,
                        paciente_id: paciente.id_paciente,
                        lead_intake_id: resolvedLeadIntakeId || null,
                        doctor_id,
                        instalacion_id,
                        tratamiento_id,
                        campana_id: campana_id || lead?.campana_id || null,
                        created_by: req.userData?.userId || null,
                        updated_by: req.userData?.userId || null,
                        titulo: datosPaciente.titulo || null,
                        nota: nota || null,
                        motivo: motivo || (isHistoricalRegistration ? 'Cita pasada registrada manualmente desde Leads' : null),
                        tipo_cita,
                        estado: estadoRaw,
                        inicio: inicioDate,
                        fin: finDate,
                        source_system: isHistoricalRegistration
                            ? 'lead_resolution_historical'
                            : cleanOptionalString(source_system, 40),
                        source_reference: cleanOptionalString(source_reference, 120),
                        import_metadata: Object.keys(appointmentImportMetadata).length ? appointmentImportMetadata : null,
                    },
                    patient: paciente,
                    requestedLanguage: datosPaciente.idioma_preferido,
                    afterPersist: async (appointment, transaction) => {
                        await assertAppointmentLeadPatientConsistency({ models: db, lead, appointment, transaction, groupBooking });
                        await require('../services/newPatientWhatsappConversation.service').link({
                            db, patient: paciente, clinicId: clinica_id, transaction, appointment,
                        });
                        if (!bookingEnabled || pastHistoryOnly) {
                            await require('../services/appointmentConsentEligibility.service').assertClinicalCompletion({ db, appointment, transaction });
                        }
                        lead = await recordCreatedAppointmentLead({ models: db, lead, appointment, transaction,
                            autoLinkPhone: !explicitLeadIntakeId && lead ? autoLinkPhone : null,
                            explicitLeadIntakeId, groupBooking,
                            actorId: req.userData?.userId,
                        });
                        if (!groupBooking) await enqueueCreatedAppointmentCrmSignals({ lead, appointment, transaction });
                    },
                };
                const visitBirth = hasBookingRequestKey
                    ? await require('../services/appointmentVisitManaged.service').current().prepareBirth({
                        requestKey: req.body.booking_request_key, values: createOptions.appointmentValues, clinic: clinica,
                        actorId: req.userData?.userId, promotion,
                        profile: selectedDurationProfile || (bookingTreatment ? requireOperationalProfile(bookingTreatment, { durationSelection }) : null),
                    }) : null;
                if (bookingEnabled && !pastHistoryOnly) await require('../services/appointmentPatientLinks.service').choiceRequired(
                    db, { ...createOptions.appointmentValues, patient_link_combined: (selectedDurationProfile?.phases?.length
                        || bookingTreatment?.clinical_config?.booking_profile?.phases?.length || 0) > 1 }, clinica, req.body?.same_day_choice, transaction);
                const cita = bookingEnabled && !pastHistoryOnly
                    ? await mutateAppointmentBooking({
                        db,
                        transaction,
                        appointmentValues: createOptions.appointmentValues,
                        durationSelection,
                        additionalStaffIds,
                        force: parseBool(force),
                        restrictionConfirmation: { actorId: Number(req.userData?.userId), acknowledgement: req.body?.booking_restriction_acknowledgement,
                            prospectivePatientIdentity },
                        selections: req.body?.booking_selection || {},
                        priorityAcknowledged: req.body?.booking_priority_acknowledged === true,
                        expectedPlanSha256: req.body?.booking_plan_sha256,
                        promotion,
                        visitBirth,
                        replayOnly: pastBookingDay,
                        persist: async ({ values, existing, transaction, sealedBirth }) => {
                            requireIncidentConfirmation();
                            // Recheck while holding the canonical patient/resource locks:
                            // two concurrent bookings must not bypass the same-day choice.
                            if (!sealedBirth) await require('../services/appointmentPatientLinks.service').choiceRequired(db,
                                { ...values, patient_link_combined: (selectedDurationProfile?.phases?.length
                                    || bookingTreatment?.clinical_config?.booking_profile?.phases?.length || 0) > 1 },
                                clinica, req.body?.same_day_choice, transaction);
                            const created = sealedBirth ? existing : await CitaPaciente.create(values, { transaction });
                            await applyExplicitPatientLanguage(paciente, datosPaciente.idioma_preferido, { transaction });
                            await createOptions.afterPersist(created, transaction);
                            await require('../services/appointmentPatientLinks.service').linkAtBirth(db, created,
                                req.body?.same_day_choice, Number(req.userData?.userId), transaction);
                            return created;
                        },
                    }).catch(error => {
                        if (pendingIncident && (error.code === 'booking_restriction_confirmation_required'
                            || error.code === 'booking_unavailable' && error.details?.can_force === true)) {
                            error.bookingIncident = pendingIncident;
                        }
                        throw error;
                    })
                    : await createAppointmentWithPatientLanguage(createOptions);
                return { cita, visitBirth };
            },
        });

        // Disparar motor v2 de automatizaciones de cita (si el tratamiento tiene plantilla v2 asignada).
        try {
            await appointmentAutomationV2Runtime.enqueueExecutionForCita(cita, {
                event_name: 'appointment_created',
                user_id: req.userData?.userId || null,
                user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
                user_role: req.userData?.role || req.userData?.rol || 'admin',
            });
            if (!visitBirth) await appointmentAutomationV2Runtime.syncScheduledTriggersForCita(cita, {
                user_id: req.userData?.userId || null,
                user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
                user_role: req.userData?.role || req.userData?.rol || 'admin',
            });
        } catch (automationErr) {
            console.error('⚠️ [createCita] Error disparando automation v2:', automationErr.message);
        }

        const visitReceipt = visitBirth ? require('../services/appointmentVisitManaged.service').current().birthResult(cita) : null;
        const birthReplay = visitReceipt?.created === false;
        // Keep clinical package preparation. Runtime's durable enrollment branch
        // holds unsupported consent communications instead of launching legacy.
        if (!birthReplay) await ensureConsentPackageAndAutomation(cita, req, 'appointment_created');

        // La cita y el estado del lead ya están confirmados juntos; publicar sus hitos.
        if (lead && !birthReplay) {
            // Una cita real implica que el contacto ya era un Lead válido. Este
            // hito se envía antes de Schedule y comparte un eventId estable con
            // la cualificación manual para no duplicar conversiones.
            await ensureQualifiedLeadConversion({
                lead,
                occurredAt: cita.created_at || new Date(),
                logger: console,
            });

            await uploadScheduleForLinkedAppointment({
                lead,
                appointment: cita,
                logger: console,
            });
        }

        if (estadoRaw === 'completada' && !birthReplay) {
            await processAppointmentLeadMilestones({
                cita,
                previousStatus: null,
            });
        }
        if (!birthReplay) await patientDirectionService.handleAppointmentChange({
            appointment: cita,
            previousStatus: null,
            actorUserId: req.userData?.userId || null,
        }).catch((error) => {
            console.warn('[patient-direction] No se pudo vincular la cita creada:', error.message || error);
        });

        const citaCreada = await CitaPaciente.findByPk(cita.id_cita, {
            include: [
                { model: Paciente, as: 'paciente' },
                { model: LeadIntake, as: 'lead' },
                { model: Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica', ['grupoClinicaId', 'grupo_clinica_id']] },
                Campana ? { model: Campana, as: 'campana' } : null,
                { model: Instalacion, as: 'instalacion', required: false },
                { model: Tratamiento, as: 'tratamiento', required: false },
                db.Usuario ? { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null
            ].filter(Boolean)
        });

        await attachFlowSummaryToCitas(citaCreada);
        await attachUnreadCountsToCitas(citaCreada, req.userData?.userId || null);
        await consentimientosService.attachConsentSummaryToCitas(citaCreada);
        await attachAppointmentProgramContexts(db, citaCreada);
        attachResolvedAppointmentPricesToCitas(citaCreada);
        if (!birthReplay) emitAppointmentSocketEvent('appointment:created', citaCreada?.toJSON ? citaCreada.toJSON() : citaCreada);

        const payload = await protectAppointmentsForRequest(req, citaCreada);
        if (visitBirth) {
            payload.booking_request_replay_supported = true;
            payload.booking_request_key = req.body.booking_request_key;
            payload.booking_request_replayed = birthReplay;
        }
        return res.status(201).json(payload);
    } catch (err) {
        const bookingIncident = err?.bookingIncident ? { booking_incident: err.bookingIncident } : {};
        if (err?.legacyConflict) return res.status(409).json({ ...err.legacyConflict, ...bookingIncident });
        if (err?.code === 'patient_attendance_confirmation_required') {
            return res.status(409).json({ code: err.code, message: err.message, ...bookingIncident,
                attendance: err.bookingIncident.kind === 'attendance' ? err.bookingIncident : null });
        }
        if (err?.code === 'group_booking_unavailable') return res.status(404).json({code:err.code, message:err.message});
        if (['appointment_lead_link_changed', 'appointment_lead_patient_mismatch'].includes(err?.code)) {
            return res.status(409).json({ code: err.code, message: err.message });
        }
        if (/^(care_|booking_|promotion_|appointment_visit_|appointment_consent_|appointment_link_|appointment_same_day_|treatment_not_)/.test(String(err?.code || ''))) {
            return res.status(err.statusCode || 409).json({ ...bookingErrorPayload(err), ...bookingIncident });
        }
        if (err.status === 400 && err.message === 'unsupported_patient_language') {
            return res.status(400).json({
                message: 'idioma_preferido inválido',
                allowed: err.details?.allowed || ['es', 'ca', 'en'],
            });
        }
        const handled = sendAppointmentAccessPolicyError(err, res);
        if (handled) return handled;
        console.error('❌ [createCita] Error:', err.message, err.original?.sqlMessage || '', err);
        return res.status(500).json({
            message: 'error_creating_cita',
            detail: err.original?.sqlMessage || err.message
        });
    }
});

/**
 * Listar citas (simplificado para calendario)
 */
exports.getAppointmentHubList = asyncHandler(async (req, res) => {
    const q = require('../lib/appointment-hub-query').parseAppointmentHubQuery(req.query);
    if (await denyAppointmentViewAccessIfNeeded(req, res, q.clinicId)) return;
    let patientId = Number(q.patient) || null;
    if (q.patient && !patientId) {
        const publicId = q.patient.replace(/^pat_/, 'pac_');
        const patient = await Paciente.findOne({ where: { public_id: publicId }, attributes: ['id_paciente'] });
        patientId = Number(patient?.id_paciente) || null;
        if (!patientId) return res.json({ items: [], page: q.page, has_more: false });
    }
    const where = { clinica_id: q.clinicId,
        ...(patientId ? { paciente_id: patientId } : { lead_intake_id: q.leadId }),
        inicio: { [q.past ? Op.lt : Op.gte]: new Date() },
    };
    const rows = await CitaPaciente.findAll({ where,
        attributes: ['id_cita', 'clinica_id', 'paciente_id', 'lead_intake_id', 'inicio', 'fin', 'estado', 'nota', 'motivo', 'tipo_cita', 'tratamiento_id', 'doctor_id', 'instalacion_id', 'arrived_at', 'care_started_at', 'care_completed_at', 'care_legacy_attendance', 'care_schedule_start', 'es_provisional', 'source_system', 'source_reference', 'import_metadata', 'voucher_id', 'hold_expires_at', 'updated_at'],
        include: [
            // Only card identity; contact/clinical data still belongs to detail.
            { model: Paciente, as: 'paciente', required: false, attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'numero_historia'] },
            { model: LeadIntake, as: 'lead', required: false, attributes: ['id', 'nombre', 'clinica_id'] },
            { model: Tratamiento, as: 'tratamiento', required: false, attributes: ['id_tratamiento', 'nombre', 'clinical_config'] },
            { model: Instalacion, as: 'instalacion', required: false, attributes: ['id', 'nombre'] },
            ...(db.Usuario ? [{ model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos'] }] : []),
        ],
        order: [['inicio', q.past ? 'DESC' : 'ASC'], ['id_cita', q.past ? 'DESC' : 'ASC']],
        offset: (q.page - 1) * q.limit, limit: q.limit + 1,
    });
    const scope = await buildClinicCalendarScope([q.clinicId]);
    const timeZone = scope.timeZones.get(q.clinicId) || DEFAULT_TIMEZONE;
    const items = rows.slice(0, q.limit).map(row => ({ ...plainCita(row), inicio_local: formatDateTimeLocal(row.inicio, timeZone), time_zone: timeZone }));
    const canManage = await canUserAccessFeature({ actorId: Number(req.userData?.userId), featureKey: 'appointments.manage', clinicId: q.clinicId });
    res.json({ items: await protectAppointmentsForRequest(req, items), can_manage: canManage, page: q.page, has_more: rows.length > q.limit });
});

// Direct appointment cards: five rows, explicit authorized clinic/group scope.
// No patient selection, N+1 history lookup, calendar mutation or messaging.
exports.searchCalendarAppointments = asyncHandler(async (req, res) => {
    const search = require('../lib/appointment-calendar-search');
    const q = search.parseAppointmentCalendarSearch(req.query);
    const clinicIds = q.clinicIds || [q.clinicId];
    if (q.clinicIds) {
        if (!await resolveAppointmentReadClinicIdsOrRespond(req, res, clinicIds.join(','))) return;
    } else if (await denyAppointmentViewAccessIfNeeded(req, res, q.clinicId)) return;
    const actorId = Number(req.userData?.userId);
    // Searching a name must not become an oracle for redacted patient records.
    const sensitiveAllowed = q.clinicIds
        ? await getAccessibleClinicIdsForFeature({ actorId, featureKey: 'patients.sensitive.view', clinicIds })
        : await canUserAccessFeature({ actorId, featureKey: 'patients.sensitive.view', clinicId: q.clinicId }) ? clinicIds : [];
    if (clinicIds.some(id => !sensitiveAllowed.map(Number).includes(id))) {
        return res.status(403).json({ message: 'No tienes permiso para buscar citas por paciente.' });
    }
    let clinics;
    let timeZone;
    if (q.clinicIds) {
        const rows = await Clinica.findAll({ where: { id_clinica: { [Op.in]: clinicIds } },
            attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId', 'configuracion'] });
        const groupId = Number(rows[0]?.grupoClinicaId);
        if (!Number.isSafeInteger(groupId) || groupId <= 0 || rows.length !== clinicIds.length
            || rows.some(row => Number(row.grupoClinicaId) !== groupId)) {
            return res.status(403).json({ message: 'La búsqueda debe pertenecer a un único grupo de clínicas.' });
        }
        const now = new Date();
        clinics = clinicIds.map(id => {
            const row = rows.find(clinic => Number(clinic.id_clinica) === id);
            const zone = resolveClinicTimezone(row);
            return { clinic_id: id, clinic_day: formatDateLocal(now, zone), time_zone: zone };
        });
        timeZone = clinics[0].time_zone;
    } else {
        const scope = await buildClinicCalendarScope(clinicIds);
        timeZone = scope.timeZones.get(q.clinicId) || DEFAULT_TIMEZONE;
    }
    const key = process.env.JWT_SECRET;
    const plan = search.appointmentSearchPlan(q, { actorId, timeZone, clinics, key,
        currentDay: formatDateLocal(new Date(), timeZone),
        boundsForDay: (day, zone) => buildCalendarRangeForTimeZone(day, day, zone) });
    const rows = await CitaPaciente.findAll({
        where: search.appointmentSearchWhere(plan, Op),
        attributes: ['id_cita', 'created_by', 'clinica_id', 'paciente_id', 'lead_intake_id', 'doctor_id',
            'instalacion_id', 'tratamiento_id', 'titulo', 'nota', 'motivo', 'tipo_cita', 'estado', 'inicio', 'fin',
            'arrived_at', 'care_started_at', 'care_completed_at', 'care_legacy_attendance', 'care_schedule_start',
            'es_provisional', 'source_system', 'source_reference', 'hold_expires_at', 'voucher_id', 'import_metadata',
            'created_at', 'updated_at'],
        include: [
            { model: Clinica, as: 'clinica', required: false, attributes: ['id_clinica', 'nombre_clinica'] },
            { model: Paciente, as: 'paciente', required: true,
                attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'numero_historia'],
                where: search.patientSearchWhere(q.query, require('sequelize')) },
            { model: Instalacion, as: 'instalacion', required: false, attributes: ['id', 'nombre', 'color'] },
            { model: Tratamiento, as: 'tratamiento', required: false,
                attributes: ['id_tratamiento', 'nombre', 'disciplina', 'categoria', 'duracion_min', 'precio_base', 'color', 'clinical_config'] },
            ...(db.Usuario ? [{ model: db.Usuario, as: 'doctor', required: false,
                attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] }] : []),
        ],
        order: [['inicio', plan.direction], ['id_cita', plan.direction]], limit: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    // All enrichments are bounded bulk reads over this page, never its history.
    await attachAppointmentProgramContexts(db, page);
    await require('../services/appointmentCardIndicators.service').attach(db, page);
    const items = await protectAppointmentsForRequest(req, page.map(row => ({
        ...mapCalendarCitaRow(row, clinics?.find(clinic => clinic.clinic_id === Number(row.clinica_id))?.time_zone || timeZone),
        clinica_nombre: plainCita(row).clinica?.nombre_clinica || null,
    })));
    const hasMore = rows.length > q.limit;
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Agenda-Endpoint', 'calendar-search');
    res.json({ items, has_more: hasMore, next_cursor: hasMore
        ? search.appointmentSearchCursor(plan, plainCita(page[page.length - 1]), key) : null,
        clinic_day: plan.day, time_zone: timeZone,
        ...(plan.clinics ? { clinics: plan.clinics.map(({ clinic_id, clinic_day, time_zone }) => ({ clinic_id, clinic_day, time_zone })) } : {}) });
});

exports.unlinkPatientAppointments = asyncHandler(async (req, res) => {
    const row = await CitaPaciente.findByPk(Number(req.params.id));
    if (!row) return res.status(404).json({ message: 'Cita no encontrada.' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, row.clinica_id)) return;
    const rows = await require('../services/appointmentPatientLinks.service').unlink(db, row.id_cita, Number(req.userData?.userId));
    for (const member of rows) {
        await appointmentAutomationV2Runtime.syncScheduledTriggersForCita(member, { future_only: true });
        emitAppointmentSocketEvent('appointment:updated', member.toJSON());
    }
    return res.json({ unlinked: true, appointment_ids: rows.map(member => member.id_cita) });
});

exports.getCitas = asyncHandler(async (req, res) => {
    const { clinica_id, startDate, endDate, paciente_id, patient_id } = req.query;

    const readableClinicIds = await resolveAppointmentReadClinicIdsOrRespond(req, res, clinica_id);
    if (!readableClinicIds) return;
    const calendarScope = await buildClinicCalendarScope(readableClinicIds, startDate, endDate);
    const where = calendarScope.groups.length === 1
        ? { ...calendarScope.groups[0] }
        : { [Op.or]: calendarScope.groups };
    const pacienteIdRaw = paciente_id || patient_id;
    if (pacienteIdRaw) {
        let pacienteId = Number(pacienteIdRaw);
        if ((!Number.isFinite(pacienteId) || pacienteId <= 0) && Paciente) {
            const pacientePublicId = String(pacienteIdRaw).trim();
            const publicIds = pacientePublicId.startsWith('pat_') ? [pacientePublicId, `pac_${pacientePublicId.slice(4)}`] : [pacientePublicId];
            const paciente = await Paciente.findOne({
                where: { public_id: { [Op.in]: publicIds } },
                attributes: ['id_paciente'],
            });
            pacienteId = Number(paciente?.id_paciente);
        }
        if (!Number.isFinite(pacienteId) || pacienteId <= 0) {
            return res.status(400).json({ message: 'paciente_id inválido' });
        }
        where.paciente_id = pacienteId;
    }
    const citas = await CitaPaciente.findAll({
        where,
        order: [['inicio', 'ASC']],
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null
        ]
        .filter(Boolean)
    });

    await attachFlowSummaryToCitas(citas);
    await attachUnreadCountsToCitas(citas, req.userData?.userId || null);
    await consentimientosService.attachConsentSummaryToCitas(citas);
    await attachAppointmentProgramContexts(db, citas);
    await require('../services/appointmentVoucherRead.service').attachAppointmentVoucherIdentities(db, citas);
    attachResolvedAppointmentPricesToCitas(citas);
    res.json(await protectAppointmentsForRequest(req, citas));
});

/**
 * Listado ligero para agenda.
 * Evita cargar detalle de flujos/consentimientos en el primer render; el drawer usa getCitaById.
 */
exports.getCitasCalendar = asyncHandler(async (req, res) => {
    const { clinica_id, startDate, endDate, paciente_id, patient_id, summary } = req.query;

    const { agendaClinicIds, agendaPeerClinicIds, agendaInstallationAliases } = require('../lib/agenda-read-scope');
    try { agendaClinicIds(clinica_id); }
    catch { return res.status(400).json({ code: 'clinic_scope_invalid', message: 'La clínica o el grupo indicado no es válido.' }); }
    let readableClinicIds = await resolveAppointmentReadClinicIdsOrRespond(req, res, clinica_id);
    if (!readableClinicIds) return;
    readableClinicIds = await agendaPeerClinicIds({ db, actorId: Number(req.userData?.userId), clinicIds: readableClinicIds,
        includePeers: ['1', 'true'].includes(String(req.query.include_group_conflicts)) && parseClinicIds(clinica_id).length === 1,
        authorize: getAccessibleClinicIdsForFeature });
    const calendarScope = await buildClinicCalendarScope(readableClinicIds, startDate, endDate);
    const where = calendarScope.groups.length === 1
        ? { ...calendarScope.groups[0] }
        : { [Op.or]: calendarScope.groups };

    const pacienteIdRaw = paciente_id || patient_id;
    if (pacienteIdRaw) {
        let pacienteId = Number(pacienteIdRaw);
        if ((!Number.isFinite(pacienteId) || pacienteId <= 0) && Paciente) {
            const pacientePublicId = String(pacienteIdRaw).trim();
            const publicIds = pacientePublicId.startsWith('pat_') ? [pacientePublicId, `pac_${pacientePublicId.slice(4)}`] : [pacientePublicId];
            const paciente = await Paciente.findOne({
                where: { public_id: { [Op.in]: publicIds } },
                attributes: ['id_paciente'],
            });
            pacienteId = Number(paciente?.id_paciente);
        }
        if (!Number.isFinite(pacienteId) || pacienteId <= 0) {
            return res.status(400).json({ message: 'paciente_id inválido' });
        }
        where.paciente_id = pacienteId;
    }

    const summaryOnly = ['1', 'true'].includes(String(summary || '').trim().toLowerCase());
    if (summaryOnly) {
        const citas = await CitaPaciente.findAll({
            where,
            attributes: ['clinica_id', 'doctor_id', 'instalacion_id', 'inicio',
                ...(bookingCapabilities().simple ? ['id_cita', 'fin', 'import_metadata'] : [])],
            order: [['inicio', 'ASC']],
        });
        res.set('X-Agenda-Endpoint', 'calendar-summary');
        return res.json(citas.map((cita) => {
            const plain = plainCita(cita);
            const timeZone = calendarScope.timeZones.get(Number(plain.clinica_id)) || DEFAULT_TIMEZONE;
            const segments = bookingCapabilities().simple ? bookingSegments(plain) : [];
            const support = bookingCapabilities().simple ? additionalStaffPayload(plain) : [];
            return {
                clinica_id: plain.clinica_id,
                doctor_id: plain.doctor_id,
                instalacion_id: plain.instalacion_id,
                inicio: plain.inicio,
                inicio_local: formatDateTimeLocal(plain.inicio, timeZone),
                ...(segments.length || support.length ? { booking_resource_ids: {
                    doctor_ids: [...new Set([...(segments.length ? segments.flatMap(segment => segment.doctor_ids) : [plain.doctor_id]), ...support.map(person => person.id)].filter(Boolean))],
                    installation_ids: [...new Set((segments.length ? segments.map(segment => segment.installation_id) : [plain.instalacion_id]).filter(Boolean))],
                } } : {}),
            };
        }));
    }

    const citas = await CitaPaciente.findAll({
        where,
        attributes: [
            'id_cita',
            'created_by',
            'arrived_at', 'care_started_at', 'care_completed_at', 'care_legacy_attendance', 'care_schedule_start', 'es_provisional',
            'clinica_id',
            'paciente_id',
            'lead_intake_id',
            'doctor_id',
            'instalacion_id',
            'tratamiento_id',
            'titulo',
            'nota',
            'motivo',
            'tipo_cita',
            'estado',
            'inicio',
            'fin',
            'source_system',
            'source_reference',
            'hold_expires_at',
            'voucher_id',
            'import_metadata',
            'created_at',
            'updated_at',
        ],
        order: [['inicio', 'ASC']],
        include: [
            {
                model: Paciente,
                as: 'paciente',
                attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'numero_historia', 'telefono_movil', 'foto', 'idioma_preferido'],
            },
            {
                model: Instalacion,
                as: 'instalacion',
                required: false,
                attributes: ['id', 'nombre', 'color', 'activo'],
            },
            {
                model: Tratamiento,
                as: 'tratamiento',
                required: false,
                attributes: ['id_tratamiento', 'nombre', 'disciplina', 'categoria', 'duracion_min', 'precio_base', 'color', 'clinical_config'],
            },
            db.Usuario ? {
                model: db.Usuario,
                as: 'doctor',
                required: false,
                attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'],
            } : null,
        ].filter(Boolean),
    });

    await attachCalendarUnreadCountsToCitas(citas, req.userData?.userId || null);
    await attachAppointmentProgramContexts(db, citas);
    await require('../services/appointmentCardIndicators.service').attach(db, citas);
    await attachNutritionLatestMeasurementsToCitas(citas);

    await require('../services/appointmentClinicalComponents.service').attachClinicalComponentContexts({ db, appointments: citas });
    for (const row of citas) {
        const context = row.getDataValue('clinical_component_context');
        setCitaDataValue(row, 'import_review', appointmentImportReview(plainCita(row), { clinicalComponentContext: context }));
    }

    res.set('X-Agenda-Endpoint', 'calendar-lite');
    const calendarRows = citas
        .map((cita) => mapCalendarCitaRow(
            cita,
            calendarScope.timeZones.get(Number(cita.clinica_id)) || DEFAULT_TIMEZONE,
        ))
        .filter(Boolean);
    const clinics = await Clinica.findAll({ where: { id_clinica: { [Op.in]: readableClinicIds } },
        attributes: ['id_clinica', 'nombre_clinica', 'url_avatar'], raw: true });
    const rooms = await Instalacion.findAll({ where: { clinica_id: { [Op.in]: readableClinicIds }, activo: true }, attributes: ['id'], raw: true });
    const roomIds = rooms.map(room => Number(room.id));
    const aliasRows = db.InstallationPhysicalAlias && roomIds.length ? await db.InstallationPhysicalAlias.findAll({
        where: { installation_id: { [Op.in]: roomIds } }, raw: true }) : [];
    const aliases = agendaInstallationAliases(aliasRows, roomIds);
    // Display references only. Persisted resources, bookings and mutation authorization stay unchanged.
    for (const row of calendarRows) {
        const clinic = clinics.find(item => Number(item.id_clinica) === Number(row.clinica_id));
        row.agenda_clinic = clinic ? { id: clinic.id_clinica, name: clinic.nombre_clinica, avatar: clinic.url_avatar } : null;
        row.agenda_installation_aliases = aliases;
    }
    res.json(await protectAppointmentsForRequest(req, calendarRows));
});

exports.getAppointmentHubActivity = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: 'Cita inválida' });
    const cita = await CitaPaciente.findByPk(id);
    if (!cita) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentViewAccessIfNeeded(req, res, cita.clinica_id)) return;
    const caps = (await appointmentPrivacyCapabilities(req, [cita.clinica_id])).get(Number(cita.clinica_id));
    if (!(cita.paciente_id ? caps.patientSensitive : caps.leadSensitive)) return res.status(403).json({ message: 'No puedes consultar este historial.' });
    const page = Math.min(Math.max(Number.parseInt(req.query.page, 10) || 1, 1), 10000);
    const service = require('../services/appointmentActivity.service');
    const rows = await db.PatientOperationalEvent.findAll({
        where: { clinic_id: cita.clinica_id, patient_id: cita.paciente_id || null,
            event_type: { [Op.in]: [service.APPOINTMENT_STATUS_EVENT_TYPE, service.APPOINTMENT_STAFF_EVENT_TYPE, service.APPOINTMENT_IMPORT_EVENT_TYPE, service.APPOINTMENT_PROGRAM_EVENT_TYPE, service.APPOINTMENT_COMPONENT_EVENT_TYPE, 'appointment_care_changed'] },
            [Op.or]: [{ 'metadata.appointment_id': id },
                { event_type: service.APPOINTMENT_COMPONENT_EVENT_TYPE, 'metadata.parent_appointment_id': id }] },
        include: [{ model: db.Usuario, as: 'actor', required: false, attributes: ['nombre', 'apellidos'] }],
        order: [['occurred_at', 'DESC'], ['id', 'DESC']], limit: 31, offset: (page - 1) * 30,
    });
    const items = rows.slice(0, 30).map(row => {
        const event = row.toJSON();
        return service.serializeAppointmentStatusActivity(event, { patientId: cita.paciente_id, leadId: cita.lead_intake_id,
            actorName: [event.actor?.nombre, event.actor?.apellidos].filter(Boolean).join(' ') || 'Sistema' });
    });
    if (rows.length <= 30 && cita.created_at) items.push({ id: `appointment-created-${id}`, citaId: String(id), fecha: cita.created_at,
        titulo: 'Cita creada', icono: 'heroicons_outline:calendar-days', color: 'info' });
    res.json({ items, page, has_more: rows.length > 30 });
});

exports.getCitaById = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const citaId = Number(id);

    if (!id || Number.isNaN(citaId)) {
        return res.status(400).json({ message: 'id_cita inválido' });
    }

    const cita = await CitaPaciente.findByPk(citaId, {
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', ['grupoClinicaId', 'grupo_clinica_id']] },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false } : null,
            Campana ? { model: Campana, as: 'campana' } : null
        ].filter(Boolean)
    });

    if (!cita) {
        return res.status(404).json({ message: 'cita_not_found' });
    }
    if (await denyAppointmentViewAccessIfNeeded(req, res, cita.clinica_id)) return;

    await attachFlowSummaryToCitas(cita);
    await attachUnreadCountsToCitas(cita, req.userData?.userId || null);
    await consentimientosService.attachConsentSummaryToCitas(cita);
    await attachNutritionLatestMeasurementsToCitas(cita);
    await attachAppointmentProgramContexts(db, cita);
    attachResolvedAppointmentPricesToCitas(cita);

    let conversation_id = null;
    try {
        if (db.Conversation && (cita.paciente_id || cita.lead_intake_id) && cita.clinica_id) {
            const conv = await findCanonicalWhatsappConversation({
                clinicId: cita.clinica_id,
                contactId: cita?.paciente?.telefono_movil || cita?.lead?.telefono || null,
                patientId: cita.paciente_id,
                leadId: cita.lead_intake_id || null,
                createIfMissing: false,
            });
            conversation_id = conv ? conv.id : null;
        }
    } catch (e) {
        conversation_id = null;
    }

    const canManage = await canUserAccessFeature({ actorId: Number(req.userData?.userId), featureKey: 'appointments.manage', clinicId: cita.clinica_id });
    const scope = await buildClinicCalendarScope([cita.clinica_id]);
    const timeZone = scope.timeZones.get(Number(cita.clinica_id)) || DEFAULT_TIMEZONE;
    return res.json(await protectAppointmentsForRequest(req, {
        ...cita.toJSON(),
        conversation_id,
        time_zone: timeZone,
        inicio_local: formatDateTimeLocal(cita.inicio, timeZone),
        fin_local: formatDateTimeLocal(cita.fin, timeZone),
        hub_permissions: { manage: canManage },
        program_link_revision: require('../lib/appointment-import-review').importReviewVersion(cita.toJSON()),
    }));
});

// Administrative recovery is deliberately separate from status/reschedule
// handlers: those handlers dispatch automations and must not run on undo.
exports.getAppointmentRestoration = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ code: 'booking_restore_invalid', message: 'Cita no válida.' });
    const appointment = await CitaPaciente.findByPk(id, { attributes: ['id_cita', 'clinica_id'] });
    if (!appointment) return res.status(404).json({ message: 'cita_not_found' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, appointment.clinica_id)) return;
    return res.json(await require('../services/appointmentRestoration.service').previewRestoration({ db,
        appointmentId: id, actorId: Number(req.userData.userId) }));
});
exports.restoreAppointment = asyncHandler(async (req, res) => {
    const id = Number(req.params.id), body = req.body;
    const allowed = ['restoration_acknowledgement', 'booking_restriction_acknowledgement', 'booking_plan_sha256'];
    if (!Number.isSafeInteger(id) || id <= 0 || !body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !allowed.includes(key))
        || !/^[a-f0-9]{64}$/.test(body.restoration_acknowledgement || '')
        || allowed.slice(1).some(key => body[key] !== undefined && (typeof body[key] !== 'string' || !/^[a-f0-9]{64}$/.test(body[key]))))
        return res.status(400).json({ code: 'booking_restore_invalid', message: 'Vuelve a abrir «Recuperar cita» y confirma la recuperación.' });
    const appointment = await CitaPaciente.findByPk(id, { attributes: ['id_cita', 'clinica_id'] });
    if (!appointment) return res.status(404).json({ message: 'cita_not_found' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, appointment.clinica_id)) return;
    const result = await require('../services/appointmentRestoration.service').restoreAppointment({ db,
        appointmentId: id, actorId: Number(req.userData.userId), acknowledgement: body.restoration_acknowledgement,
        restrictionAcknowledgement: body.booking_restriction_acknowledgement, expectedPlanSha256: body.booking_plan_sha256 });
    const restored = await CitaPaciente.findByPk(id, { include: [
        { model: Paciente, as: 'paciente' }, { model: LeadIntake, as: 'lead' },
        { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'] },
        { model: Instalacion, as: 'instalacion', required: false }, { model: Tratamiento, as: 'tratamiento', required: false },
        db.Usuario ? { model: db.Usuario, as: 'doctor', required: false } : null,
    ].filter(Boolean) });
    await attachFlowSummaryToCitas(restored);
    await attachUnreadCountsToCitas(restored, req.userData.userId);
    await attachAppointmentProgramContexts(db, restored);
    attachResolvedAppointmentPricesToCitas(restored);
    for (const row of result.rows) emitAppointmentSocketEvent('appointment:updated', row.toJSON ? row.toJSON() : row);
    return res.json({ ...await protectAppointmentsForRequest(req, restored), restoration: result.restoration });
});

exports.recordAppointmentCare = asyncHandler(async (req, res) => {
    const id = Number(req.params.id), action = req.params.action;
    if (!Number.isSafeInteger(id) || id <= 0 || !['arrive', 'start', 'finish'].includes(action)) return res.status(400).json({ message: 'Acción de cita no válida.' });
    const cita = await CitaPaciente.findByPk(id, { attributes: ['id_cita', 'clinica_id'] });
    if (!cita) return res.status(404).json({ message: 'Cita no encontrada.' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, cita.clinica_id)) return;
    if (['start', 'finish'].includes(action) && !await canUserAccessFeature({ actorId: Number(req.userData.userId), featureKey: 'clinical.reports.manage', clinicId: cita.clinica_id })) {
        return res.status(403).json({ message: 'No tienes permiso para iniciar o finalizar la atención clínica.' });
    }
    if (action === 'finish') {
        req.body = { estado: 'completada' };
        return exports.updateCitaEstado(req, res);
    }
    try {
        const result = await require('../services/appointmentCare.service').record({ appointmentId: id, clinicId: cita.clinica_id, actorId: Number(req.userData.userId), action });
        if (!result.replayed) {
            const effects = [
                ['cancel_flows', () => appointmentAutomationV2Runtime.cancelActiveExecutionsForCita(result.appointment, {
                    reason: `appointment_status_${result.appointment.estado}`,
                })],
                ['sync_timers', () => appointmentAutomationV2Runtime.syncScheduledTriggersForCita(result.appointment)],
                ['lead_milestones', () => processAppointmentLeadMilestones({ cita: result.appointment, previousStatus: result.previousStatus })],
                ['patient_direction', () => patientDirectionService.handleAppointmentChange({ appointment: result.appointment,
                    previousStatus: result.previousStatus, actorUserId: req.userData.userId })],
                ['close_notifications', () => appointmentNotificationCleanup.markAutomationNotificationsReadForAppointment(id, {
                    reason: `appointment_status_${result.appointment.estado}`,
                })],
            ];
            // The care transaction committed. Isolate optional consumers so one
            // failure does not report an unsaved action or skip every other effect.
            for (const [name, run] of effects) {
                try { await run(); }
                catch (error) { console.warn(`[appointment-care] ${name} pendiente para cita ${id}:`, error.code || error.name); }
            }
            // The native refresh must observe the committed lead milestone too.
            // Keep one event after the already-awaited optional consumers.
            emitAppointmentSocketEvent('appointment:updated', result.appointment);
        }
        return res.json({ ...await protectAppointmentsForRequest(req, result.appointment), care: result.care, replayed: result.replayed,
            ...(result.confirmation_undo ? { confirmation_undo: result.confirmation_undo } : {}) });
    } catch (error) {
        if ([400, 404, 409].includes(error.statusCode)) return res.status(error.statusCode).json({ code: error.code, message: error.message,
            ...(error.details ? { details: error.details } : {}) });
        throw error;
    }
});

// Short-lived inverse of the exact manual action, never a generic status PATCH.
// Keep it outside normal state/care handlers so undo cannot replay messaging.
exports.undoCitaConfirmation = asyncHandler(async (req, res) => {
    const id = Number(req.params.id), changeId = req.body?.change_id;
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(changeId) || changeId <= 0
        || Object.keys(req.body || {}).some(key => key !== 'change_id')) {
        return res.status(400).json({ code: 'appointment_confirmation_undo_invalid', message: 'El cambio que quieres deshacer no es válido.' });
    }
    const current = await CitaPaciente.findByPk(id, { attributes: ['id_cita', 'clinica_id'] });
    if (!current) return res.status(404).json({ message: 'Cita no encontrada.' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, current.clinica_id)) return;
    const result = await require('../services/appointmentConfirmationUndo.service').createAppointmentConfirmationUndoService({ db }).undo({
        appointmentId: id, changeId, clinicId: Number(current.clinica_id), actorId: Number(req.userData.userId) });
    const rows = [];
    for (const changed of result.rows) {
        const row = await CitaPaciente.findByPk(changed.id_cita, { include: [
            { model: Paciente, as: 'paciente' }, { model: LeadIntake, as: 'lead' }, { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false }, { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false,
                attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null,
        ].filter(Boolean) });
        await attachFlowSummaryToCitas(row);
        await attachUnreadCountsToCitas(row, req.userData.userId);
        await consentimientosService.attachConsentSummaryToCitas(row);
        emitAppointmentSocketEvent('appointment:updated', row.toJSON());
        rows.push(await protectAppointmentsForRequest(req, row));
    }
    return res.json({ appointment: rows.find(row => Number(row.id_cita) === id), appointments: rows, undone: true });
});

exports.updateCitaNota = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const citaId = Number(id);
    if (!Number.isFinite(citaId) || citaId <= 0) {
        return res.status(400).json({ message: 'id inválido' });
    }

    const cita = await CitaPaciente.findByPk(citaId);
    if (!cita) {
        return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (await denyAppointmentManageAccessIfNeeded(req, res, cita.clinica_id)) return;

    cita.nota = req.body?.nota == null ? null : String(req.body.nota).trim() || null;
    cita.updated_by = req.userData?.userId || null;
    await cita.save();

    const citaActualizada = await CitaPaciente.findByPk(citaId, {
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', ['grupoClinicaId', 'grupo_clinica_id']] },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false } : null,
            Campana ? { model: Campana, as: 'campana' } : null
        ].filter(Boolean)
    });

    await attachFlowSummaryToCitas(citaActualizada);
    await attachUnreadCountsToCitas(citaActualizada, req.userData?.userId || null);
    await consentimientosService.attachConsentSummaryToCitas(citaActualizada);
    emitAppointmentSocketEvent('appointment:updated', citaActualizada?.toJSON ? citaActualizada.toJSON() : citaActualizada);
    return res.json(await protectAppointmentsForRequest(req, citaActualizada));
});

/**
 * Obtener la próxima cita de un paciente en una clínica
 */
exports.getNextCita = asyncHandler(async (req, res) => {
    const { clinica_id, paciente_id } = req.query;
    const clinicaId = Number(clinica_id);
    const pacienteId = Number(paciente_id);

    if (!clinica_id || !paciente_id || Number.isNaN(clinicaId) || Number.isNaN(pacienteId)) {
        return res.status(400).json({ message: 'clinica_id y paciente_id son obligatorios' });
    }
    if (await denyAppointmentViewAccessIfNeeded(req, res, clinicaId)) return;

    const now = new Date();
    const where = {
        clinica_id: clinicaId,
        paciente_id: pacienteId,
        inicio: { [Op.gte]: now }
    };

    const cita = await CitaPaciente.findOne({
        where,
        order: [['inicio', 'ASC']],
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null
        ].filter(Boolean)
    });

    await attachFlowSummaryToCitas(cita);
    return res.json(await protectAppointmentsForRequest(req, cita || null));
});

/**
 * Actualizar estado de una cita y sincronizar su flujo asociado.
 */
exports.updateCitaEstado = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const citaId = Number(id);
    if (!Number.isFinite(citaId) || citaId <= 0) {
        return res.status(400).json({ message: 'id inválido' });
    }

    const estadoRaw = String(req.body?.estado || '').trim().toLowerCase();
    if (!CITA_ESTADOS_VALIDOS.has(estadoRaw)) {
        return res.status(400).json({
            message: 'estado inválido',
            allowed: Array.from(CITA_ESTADOS_VALIDOS)
        });
    }

    let cita = await CitaPaciente.findByPk(citaId);
    if (!cita) {
        return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (await denyAppointmentManageAccessIfNeeded(req, res, cita.clinica_id)) return;

    let previousStatus = cita.estado;
    if (['ha_acudido', 'en_atencion'].includes(estadoRaw)) {
        req.params.action = estadoRaw === 'ha_acudido' ? 'arrive' : 'start';
        return exports.recordAppointmentCare(req, res);
    }
    if (estadoRaw === 'completada' && !await canUserAccessFeature({ actorId: Number(req.userData.userId),
        featureKey: 'clinical.reports.manage', clinicId: cita.clinica_id })) {
        return res.status(403).json({ message: 'No tienes permiso para finalizar la atención clínica.' });
    }
    let linkedStateRows = [];
    if (require('../lib/program-appointment-context').hasProgramAppointmentReference(cita) && !require('../lib/program-booking').programBookingEnabled()) {
        return res.status(409).json({ code: 'program_booking_disabled', message: 'Esta cita requiere el entorno compatible con programas.' });
    }
    cita.updated_by = req.userData?.userId || null;
    if (bookingCapabilities().simple) {
        cita = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
          await require('../services/appointmentPatientLinks.service').load(db, citaId, transaction, true);
          const current = await CitaPaciente.findByPk(citaId, { transaction, lock: transaction.LOCK.UPDATE });
          if (!current) throw Object.assign(new Error('Cita no encontrada.'), { statusCode: 404 });
          previousStatus = current.estado;
          if (previousStatus === 'completada' && estadoRaw === 'completada') return current;
          const saved = await mutateAppointmentBooking({ db, transaction, existingAppointmentId: citaId,
            appointmentValues: { estado: estadoRaw, updated_by: cita.updated_by }, allowObsolete: true, stateOnly: true,
            priorityAcknowledged: req.body?.booking_priority_acknowledged === true,
            persist: async ({ values, existing, transaction }) => {
                previousStatus = existing.estado;
                const correction = await require('../services/appointmentCare.service').confirmedCorrection({ cita: existing,
                    nextStatus: estadoRaw, actorId: cita.updated_by, transaction });
                return existing.update({ ...values, ...correction }, { transaction });
            },
          });
          linkedStateRows = await require('../services/appointmentPatientLinks.service').confirmTogether(db, saved,
            estadoRaw, transaction, req.userData?.userId);
          return saved;
        });
    } else {
        cita = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
            const locked = await CitaPaciente.findByPk(citaId, { transaction, lock: transaction.LOCK.UPDATE });
            if (!locked) throw Object.assign(new Error('Cita no encontrada.'), { statusCode: 404 });
            previousStatus = locked.estado;
            if (previousStatus === 'completada' && estadoRaw === 'completada') return locked;
            if (previousStatus === 'cancelada' && estadoRaw !== 'cancelada' && locked.tratamiento_id) {
                const clinic = await Clinica.findByPk(locked.clinica_id, { transaction });
                const treatment = await loadScopedTreatment({ db, treatmentId: locked.tratamiento_id, clinic, transaction });
                requireOperationalProfile(treatment, { allowObsolete: true });
            }
            await require('../services/appointmentConsentEligibility.service').assertClinicalCompletion({ db, previous: locked,
                appointment: { ...locked.toJSON(), estado: estadoRaw }, transaction });
            const completionPatch = estadoRaw === 'completada' && previousStatus !== 'completada'
                ? require('../lib/appointment-care').careActionPatch(locked, 'finish', { actorId: req.userData.userId }) : {};
            const correction = await require('../services/appointmentCare.service').confirmedCorrection({ cita: locked,
                nextStatus: estadoRaw, actorId: req.userData?.userId || null, transaction });
            const saved = await updateLockedAppointmentWithVisit(locked,
                { estado: estadoRaw, updated_by: req.userData?.userId || null, ...correction, ...completionPatch }, transaction);
            if (completionPatch.care_completed_at) await require('../services/appointmentCare.service').recordCompletion({ models: db,
                appointment: saved, actorId: req.userData.userId, transaction });
            return saved;
        });
    }
    if (estadoRaw === 'completada' && previousStatus === 'completada') {
        return res.json({ ...await protectAppointmentsForRequest(req, cita), care: require('../lib/appointment-care').careState(cita), replayed: true });
    }
    try {
        await recordAppointmentStatusChange({
            appointment: cita,
            previousStatus,
            newStatus: estadoRaw,
            actorUserId: req.userData?.userId || null,
            source: 'agenda',
            metadata: { route: 'updateCitaEstado' },
        });
    } catch (activityError) {
        console.warn('⚠️ [updateCitaEstado] No se pudo registrar la transición:', activityError.message || activityError);
    }

    for (const row of linkedStateRows) emitAppointmentSocketEvent('appointment:updated', row.toJSON());
    await processAppointmentLeadMilestones({ cita, previousStatus });
    await patientDirectionService.handleAppointmentChange({
        appointment: cita,
        previousStatus,
        actorUserId: req.userData?.userId || null,
    }).catch((error) => {
        console.warn('[patient-direction] No se pudo aplicar el cambio de cita:', error.message || error);
    });
    let voucherConsumptionResult = null;
    if (estadoRaw === 'completada') {
        try {
            voucherConsumptionResult = await patientEconomics.consumeVoucherForCompletedAppointment({
                appointmentId: cita.id_cita,
                actorId: req.userData?.userId || null,
            });
        } catch (error) {
            voucherConsumptionResult = {
                consumed: false,
                reason: error.code || 'voucher_consumption_failed',
                message: error.message || 'No se pudo descontar el bono asociado.',
            };
            console.error('⚠️ [updateCitaEstado] Error descontando bono de la cita:', error.message || error);
        }
    }

    try {
        const automationEvent = mapEstadoToAutomationV2Event(estadoRaw);
        const stateRows = [cita, ...linkedStateRows];
        const noticeGroup = ['cancelada', 'cambio_solicitado'].includes(estadoRaw)
            ? await require('../services/appointmentPatientLinks.service').load(db, cita.id_cita) : null;
        const noticeAppointment = noticeGroup?.rows.find(row => Number(row.id_cita) === Number(noticeGroup.link.owner_appointment_id)) || cita;
        if (CITA_ESTADOS_TERMINALES_AUTOMATION.has(estadoRaw)) {
            for (const member of stateRows) await appointmentAutomationV2Runtime.cancelActiveExecutionsForCita(member, {
                reason: `appointment_status_${estadoRaw}_cancelled_active_flow`,
                exclude_trigger_types: automationEvent ? [automationEvent] : [],
            });
        }
        if (CITA_ESTADOS_RESUELVEN_NOTIFICACIONES.has(estadoRaw)) {
            for (const member of stateRows) await appointmentNotificationCleanup.markAutomationNotificationsReadForAppointment(member.id_cita, {
                reason: `appointment_status_${estadoRaw}`,
            });
        }
        if (automationEvent) {
            await appointmentAutomationV2Runtime.enqueueExecutionForCita(noticeAppointment, {
                event_name: automationEvent,
                user_id: req.userData?.userId || null,
                user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
                user_role: req.userData?.role || req.userData?.rol || 'admin',
            });
        }
        for (const member of stateRows) await appointmentAutomationV2Runtime.syncScheduledTriggersForCita(member, {
            user_id: req.userData?.userId || null,
            user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
            user_role: req.userData?.role || req.userData?.rol || 'admin',
        });
    } catch (automationErr) {
        console.error('⚠️ [updateCitaEstado] Error disparando automation v2:', automationErr.message);
    }

    if (estadoRaw !== 'cambio_solicitado') {
        await completeAppointmentAutomationReviews(citaId, estadoRaw).catch((error) => {
            console.warn('[updateCitaEstado] No se pudo cerrar la revisión de automatización:', error.message || error);
        });
    }

    const citaActualizada = await CitaPaciente.findByPk(citaId, {
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null
        ].filter(Boolean)
    });

    await attachFlowSummaryToCitas(citaActualizada);
    await attachUnreadCountsToCitas(citaActualizada, req.userData?.userId || null);
    await consentimientosService.attachConsentSummaryToCitas(citaActualizada);
    if (voucherConsumptionResult) {
        setCitaDataValue(citaActualizada, 'voucher_consumption', voucherConsumptionResult);
    }
    emitAppointmentSocketEvent('appointment:updated', citaActualizada?.toJSON ? citaActualizada.toJSON() : citaActualizada);
    return res.json(await protectAppointmentsForRequest(req, citaActualizada));
});

/**
 * Resuelve la acción pendiente creada por `cambio_solicitado` sin perder la
 * transición anterior que queda registrada en PatientOperationalEvents.
 */
exports.resolveRequestedAppointmentChange = asyncHandler(async (req, res) => {
    const citaId = Number(req.params?.id);
    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!Number.isInteger(citaId) || citaId <= 0) {
        return res.status(400).json({ message: 'id inválido' });
    }
    if (!['keep', 'cancel'].includes(action)) {
        return res.status(400).json({ message: 'action inválida', allowed: ['keep', 'cancel'] });
    }

    const current = await CitaPaciente.findByPk(citaId);
    if (!current) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, current.clinica_id)) return;
    if (require('../lib/program-appointment-context').hasProgramAppointmentReference(current) && !require('../lib/program-booking').programBookingEnabled()) {
        return res.status(409).json({ code: 'program_booking_disabled', message: 'Esta cita requiere el entorno compatible con programas.' });
    }
    if (String(current.estado || '').toLowerCase() !== 'cambio_solicitado') {
        return res.status(409).json({
            message: 'La cita ya no tiene un cambio pendiente.',
            current_status: current.estado,
        });
    }

    let previousStatus = 'pendiente';
    if (action === 'keep' && db.PatientOperationalEvent) {
        const events = await db.PatientOperationalEvent.findAll({
            where: {
                clinic_id: current.clinica_id,
                patient_id: current.paciente_id,
                event_type: 'appointment.status_changed',
            },
            order: [['occurred_at', 'DESC'], ['id', 'DESC']],
            limit: 100,
            raw: true,
        });
        const transition = events.find((event) => (
            Number(event?.metadata?.appointment_id) === citaId
            && String(event?.metadata?.new_status || '').toLowerCase() === 'cambio_solicitado'
        ));
        const candidate = String(transition?.metadata?.previous_status || '').toLowerCase();
        if (CITA_ESTADOS_VALIDOS.has(candidate) && candidate !== 'cambio_solicitado') {
            previousStatus = candidate;
        }
    }
    const nextStatus = action === 'cancel' ? 'cancelada' : previousStatus;
    const actorUserId = req.userData?.userId || null;
    let resolvedLinkRows = [];

    const cita = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
        await require('../services/appointmentPatientLinks.service').load(db, citaId, transaction, true);
        const locked = await CitaPaciente.findByPk(citaId, {
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!locked || String(locked.estado || '').toLowerCase() !== 'cambio_solicitado') {
            const error = new Error('appointment_change_already_resolved');
            error.statusCode = 409;
            throw error;
        }
        const oldStatus = locked.estado;
        if (bookingCapabilities().simple) {
            await mutateAppointmentBooking({ db, existingAppointmentId: citaId,
                appointmentValues: { estado: nextStatus, updated_by: actorUserId }, stateOnly: true, transaction,
                persist: ({ existing, transaction: tx }) => existing.update({ estado: nextStatus, updated_by: actorUserId }, { transaction: tx }),
            });
            await locked.reload({ transaction });
        } else {
            await require('../services/appointmentConsentEligibility.service').assertClinicalCompletion({ db, previous: locked,
                appointment: { ...locked.toJSON(), estado: nextStatus }, transaction });
            await updateLockedAppointmentWithVisit(locked, { estado: nextStatus, updated_by: actorUserId }, transaction);
        }
        resolvedLinkRows = await require('../services/appointmentPatientLinks.service').resolveRequestTogether(db,
            locked, action, nextStatus, transaction, actorUserId);
        await recordAppointmentStatusChange({
            appointment: locked,
            previousStatus: oldStatus,
            newStatus: nextStatus,
            actorUserId,
            source: 'agenda',
            metadata: {
                route: 'resolveRequestedAppointmentChange',
                resolution: action,
            },
            transaction,
        });
        return locked;
    }).catch((error) => {
        if (error?.message === 'appointment_change_already_resolved') return null;
        throw error;
    });
    if (!cita) {
        return res.status(409).json({ message: 'La cita ya no tiene un cambio pendiente.' });
    }

    await processAppointmentLeadMilestones({ cita, previousStatus: 'cambio_solicitado' });
    await patientDirectionService.handleAppointmentChange({
        appointment: cita,
        previousStatus: 'cambio_solicitado',
        actorUserId,
    }).catch(() => null);
    if (nextStatus === 'cancelada') {
        for (const member of [cita, ...resolvedLinkRows]) await appointmentAutomationV2Runtime.cancelActiveExecutionsForCita(member, {
            reason: 'appointment_change_request_cancelled',
        });
    }
    for (const member of [cita, ...resolvedLinkRows]) await appointmentAutomationV2Runtime.syncScheduledTriggersForCita(member, {
        user_id: actorUserId,
        user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
        user_role: req.userData?.role || req.userData?.rol || 'admin',
    });
    for (const member of resolvedLinkRows) emitAppointmentSocketEvent('appointment:updated', member.toJSON());
    await appointmentNotificationCleanup.markAutomationNotificationsReadForAppointment(cita.id_cita, {
        reason: `appointment_change_request_${action}`,
    });

    await completeAppointmentAutomationReviews(citaId, nextStatus);

    const updated = await CitaPaciente.findByPk(citaId, {
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
        ],
    });
    emitAppointmentSocketEvent('appointment:updated', updated?.toJSON ? updated.toJSON() : updated);
    return res.json(await protectAppointmentsForRequest(req, updated));
});

/**
 * Eliminar una cita ya cancelada de la agenda.
 */
exports.deleteCita = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const citaId = Number(id);
    if (!Number.isFinite(citaId) || citaId <= 0) {
        return res.status(400).json({ message: 'id inválido' });
    }

    const cita = await CitaPaciente.findByPk(citaId);
    if (!cita) {
        return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (await denyAppointmentManageAccessIfNeeded(req, res, cita.clinica_id)) return;
    const { hasAppointmentClinicalHistory, clinicalHistoryPreservedError, PRESERVED_CODE, PRESERVED_MESSAGE } = require('../lib/appointment-clinical-history');
    if (await hasAppointmentClinicalHistory(db, citaId)) return res.status(409).json({
        code: PRESERVED_CODE, message: PRESERVED_MESSAGE,
    });
    if (db.AppointmentVisitMember && db.AppointmentVisit
        && await require('../services/appointmentVisitManaged.service').current().managedVisit(cita)) {
        return res.status(409).json({ code: 'appointment_visit_history_preserved',
            message: 'Esta cita conserva el historial de una visita y sus avisos. Puedes mantenerla cancelada, pero no eliminar ese historial.' });
    }
    if (await require('../services/appointmentPatientLinks.service').membership(db, citaId)) return res.status(409).json({
        code: 'appointment_link_history_preserved', message: 'Las citas vinculadas se cancelan juntas; no se elimina una reserva del grupo.' });
    if (require('../lib/program-appointment-context').hasProgramAppointmentReference(cita) || cita.voucher_id && await db.PatientProgramSession.findOne({ where: { appointment_id: cita.id_cita } })) return res.status(409).json({ code: 'program_history_preserved', message: 'Las citas de un programa se cancelan; su historial no se elimina.' });

    if (String(cita.estado || '').trim().toLowerCase() !== 'cancelada') {
        return res.status(409).json({ message: 'Solo se pueden eliminar citas canceladas' });
    }

    const deletedPayload = cita.toJSON ? cita.toJSON() : { ...cita };

    try { await db.sequelize.transaction(async (transaction) => {
        // Report creation/association serializes on this same reservation.
        // Repeat the history check after locking so a concurrent first save
        // cannot be removed by the report's legacy ON DELETE CASCADE.
        const locked = await CitaPaciente.findByPk(citaId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!locked) throw Object.assign(new Error('Cita no encontrada'), { statusCode: 404 });
        if (String(locked.estado || '').trim().toLowerCase() !== 'cancelada') {
            throw Object.assign(new Error('Solo se pueden eliminar citas canceladas'), { statusCode: 409 });
        }
        if (await hasAppointmentClinicalHistory(db, citaId, transaction)) throw clinicalHistoryPreservedError();
        if (db.ConsentSignaturePackage) {
            await db.ConsentSignaturePackage.update(
                { cita_id: null },
                { where: { cita_id: citaId }, transaction }
            );
        }
        if (db.PatientConsentDocument) {
            await db.PatientConsentDocument.update(
                { cita_id: null },
                { where: { cita_id: citaId }, transaction }
            );
        }
        await CitaPaciente.destroy({ where: { id_cita: citaId }, transaction });
    }); } catch (error) {
        if (error.code === PRESERVED_CODE || error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ ...(error.code ? { code: error.code } : {}), message: error.message });
        }
        throw error;
    }

    // Cleanup uses the retained reservation identity only after deletion commits.
    // A rejected race or SQL rollback must not cancel otherwise preserved work.
    try {
        await appointmentAutomationV2Runtime.cancelActiveExecutionsForCita(cita, {
            reason: 'appointment_deleted_cancelled_active_flow',
            preserve_current_visit_revision: false,
        });
        await appointmentNotificationCleanup.markAutomationNotificationsReadForAppointment(cita.id_cita, {
            reason: 'appointment_deleted',
        });
    } catch (automationErr) {
        console.error('⚠️ [deleteCita] Error cerrando automation v2:', automationErr.message);
    }

    await syncLeadStatusFromAppointments(cita.lead_intake_id);
    emitAppointmentSocketEvent('appointment:deleted', deletedPayload);
    return res.json({ success: true, id_cita: citaId });
});

/**
 * Reagendar una cita (inicio/fin) y sincronizar su flujo asociado.
 */
exports.reagendarCita = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const citaId = Number(id);
    if (!Number.isFinite(citaId) || citaId <= 0) {
        return res.status(400).json({ message: 'id inválido' });
    }

    let cita = await CitaPaciente.findByPk(citaId);
    if (!cita) {
        return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (await denyAppointmentManageAccessIfNeeded(req, res, cita.clinica_id)) return;

    let previousStatus = cita.estado;
    let previousSchedule = { inicio: cita.inicio, fin: cita.fin, estado: cita.estado, reschedule_reason: cita.reschedule_reason };
    const rescheduleNotice = { actorId: Number(req.userData?.userId), decision: req.body?.notice_decision };
    const rescheduleReason = String(req.body?.reschedule_reason || 'clinic_schedule').trim().toLowerCase();
    if (require('../lib/program-appointment-context').hasProgramAppointmentReference(cita) && !require('../lib/program-booking').programBookingEnabled()) {
        return res.status(409).json({ code: 'program_booking_disabled', message: 'Esta cita requiere el entorno compatible con programas.' });
    }
    const { RESCHEDULE_REASONS, statusForReschedule, sameAppointmentTime, preserveUnchangedReservation } = require('../lib/appointment-reschedule-reason');
    if (!RESCHEDULE_REASONS.includes(rescheduleReason)) {
        return res.status(400).json({
            message: 'reschedule_reason inválido',
            allowed: RESCHEDULE_REASONS,
        });
    }

    const inicio = req.body?.inicio ? new Date(req.body.inicio) : null;
    const fin = req.body?.fin ? new Date(req.body.fin) : null;
    if (!inicio || !fin || !Number.isFinite(inicio.getTime()) || !Number.isFinite(fin.getTime()) || fin <= inicio) {
        return res.status(400).json({ message: 'inicio/fin inválidos' });
    }
    const now = new Date();
    if (inicio < now && +inicio !== +new Date(previousSchedule.inicio)) {
        const calendar = require('../lib/availability-calendar');
        const clinicTimezone = calendar.resolveClinicTimezone(await Clinica.findByPk(cita.clinica_id));
        if (calendar.formatDateLocal(inicio, clinicTimezone) < calendar.formatDateLocal(now, clinicTimezone)) {
            return res.status(422).json({ code: 'booking_date_in_past', message: 'La cita es anterior a la fecha de hoy y no se puede citar.' });
        }
    }

    const nextDoctorIdRaw = req.body?.doctor_id;
    const nextInstalacionIdRaw = req.body?.instalacion_id;
    const nextDoctorId = nextDoctorIdRaw !== undefined && nextDoctorIdRaw !== null && String(nextDoctorIdRaw).trim() !== ''
        ? Number(nextDoctorIdRaw)
        : cita.doctor_id;
    const nextInstalacionId = nextInstalacionIdRaw !== undefined && nextInstalacionIdRaw !== null && String(nextInstalacionIdRaw).trim() !== ''
        ? Number(nextInstalacionIdRaw)
        : cita.instalacion_id;

    if (nextDoctorIdRaw !== undefined && (!Number.isFinite(nextDoctorId) || nextDoctorId <= 0)) {
        return res.status(400).json({ message: 'doctor_id inválido' });
    }
    if (nextInstalacionIdRaw !== undefined && (!Number.isFinite(nextInstalacionId) || nextInstalacionId <= 0)) {
        return res.status(400).json({ message: 'instalacion_id inválido' });
    }

    const bookingEnabled = bookingCapabilities().simple;
    const additionalStaffIds = normalizeAdditionalStaff(req.body?.additional_staff_ids);
    if (!bookingCapabilities().multi && (additionalStaffIds?.length || additionalStaffPayload(cita).length)) {
        return res.status(409).json({ code: 'booking_profile_runtime_unavailable', can_force: false,
            message: 'Esta cita requiere reserva compatible con personal de apoyo.' });
    }
    if (!bookingEnabled && cita.tratamiento_id) {
        const clinic = await Clinica.findByPk(cita.clinica_id);
        const treatment = await loadScopedTreatment({ db, treatmentId: cita.tratamiento_id, clinic });
        requireOperationalProfile(treatment, { allowObsolete: true });
    }
    const { resourceConflicts, legacyConflicts, canForce } = bookingEnabled
        ? { resourceConflicts: [], legacyConflicts: [], canForce: false }
        : await checkDisponibilidadCanonica({
        clinica_id: cita.clinica_id,
        inicio,
        fin,
        doctor_id: nextDoctorId,
        instalacion_id: nextInstalacionId,
        ignore_cita_id: cita.id_cita
    });

    const wantsForce = parseBool(req.body?.force);
    if (resourceConflicts.length && (!wantsForce || !canForce)) {
        const firstLegacy = legacyConflicts[0];
        const reason = (firstLegacy && ['overlap', 'blocked', 'out_of_hours', 'doctor_unavailable'].includes(firstLegacy.type))
            ? firstLegacy.type
            : 'blocked';
        return res.status(409).json({
            reason,
            message: 'No hay disponibilidad para el rango solicitado.',
            can_force: canForce,
            resource_conflicts: resourceConflicts,
            conflicts: legacyConflicts
        });
    }

    cita.inicio = inicio;
    cita.fin = fin;
    cita.reschedule_reason = rescheduleReason;
    if (nextDoctorIdRaw !== undefined) {
        cita.doctor_id = nextDoctorId;
    }
    if (nextInstalacionIdRaw !== undefined) {
        cita.instalacion_id = nextInstalacionId;
    }
    const estadoRaw = String(req.body?.estado || '').trim().toLowerCase();
    if (estadoRaw) {
        if (!CITA_ESTADOS_VALIDOS.has(estadoRaw)) {
            return res.status(400).json({
                message: 'estado inválido',
                allowed: Array.from(CITA_ESTADOS_VALIDOS),
            });
        }
    }
    const proposed = preserveUnchangedReservation(previousSchedule, { inicio, fin, estado: statusForReschedule(rescheduleReason, estadoRaw, previousStatus),
        reschedule_reason: rescheduleReason });
    cita.estado = proposed.estado;
    cita.reschedule_reason = proposed.reschedule_reason;
    cita.updated_by = req.userData?.userId || null;
    let linkedMove = null;
    if (bookingEnabled) {
        linkedMove = await require('../services/appointmentPatientLinks.service').moveTogether(db, cita.id_cita, {
            inicio, fin, estado: cita.estado, reschedule_reason: rescheduleReason, updated_by: cita.updated_by,
            ...(nextDoctorIdRaw !== undefined ? { doctor_id: nextDoctorId } : {}),
            ...(nextInstalacionIdRaw !== undefined ? { instalacion_id: nextInstalacionId } : {}),
        }, { additionalStaffIds, selections: req.body?.booking_selection || {},
            rescheduleNotice,
            expectedPlanSha256: req.body?.booking_plan_sha256,
            priorityAcknowledged: req.body?.booking_priority_acknowledged === true, force: wantsForce,
            restrictionConfirmation: { actorId: Number(req.userData?.userId), acknowledgement: req.body?.booking_restriction_acknowledgement },
            reschedulePatientOverlap: { actorId: Number(req.userData?.userId), acknowledgement: req.body?.patient_overlap_acknowledgement } });
        cita = linkedMove?.selected || await mutateAppointmentBooking({
            db, existingAppointmentId: cita.id_cita,
            additionalStaffIds,
            appointmentValues: { inicio, fin,
                ...(nextDoctorIdRaw !== undefined ? { doctor_id: nextDoctorId } : {}),
                ...(nextInstalacionIdRaw !== undefined ? { instalacion_id: nextInstalacionId } : {}),
                estado: cita.estado, reschedule_reason: rescheduleReason, updated_by: cita.updated_by },
            selections: req.body?.booking_selection || {}, priorityAcknowledged: req.body?.booking_priority_acknowledged === true,
            allowObsolete: true,
            durationSelection: require('../lib/booking-profile-duration').durationSelectionForRequest(null, req.body),
            expectedPlanSha256: req.body?.booking_plan_sha256,
            force: wantsForce,
            restrictionConfirmation: { actorId: Number(req.userData?.userId), acknowledgement: req.body?.booking_restriction_acknowledgement },
            reschedulePatientOverlap: { actorId: Number(req.userData?.userId),
                acknowledgement: req.body?.patient_overlap_acknowledgement },
            rescheduleNotice,
            persist: async ({ values, existing, transaction }) => {
                previousStatus = existing.estado;
                previousSchedule = { inicio: existing.inicio, fin: existing.fin };
                Object.assign(values, preserveUnchangedReservation(existing, { ...values, reschedule_reason: rescheduleReason }));
                return existing.update(values, { transaction });
            },
        });
        if (linkedMove?.previousSchedule) {
            previousSchedule = linkedMove.previousSchedule;
            previousStatus = previousSchedule.estado;
        }
    } else {
        const changes = { inicio, fin, estado: cita.estado, reschedule_reason: rescheduleReason, updated_by: cita.updated_by,
            ...(nextDoctorIdRaw !== undefined ? { doctor_id: nextDoctorId } : {}),
            ...(nextInstalacionIdRaw !== undefined ? { instalacion_id: nextInstalacionId } : {}) };
        cita = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
            const locked = await CitaPaciente.findByPk(citaId, { transaction, lock: transaction.LOCK.UPDATE });
            if (!locked) throw Object.assign(new Error('Cita no encontrada.'), { statusCode: 404 });
            previousStatus = locked.estado;
            previousSchedule = { inicio: locked.inicio, fin: locked.fin };
            changes.estado = statusForReschedule(rescheduleReason, estadoRaw, previousStatus);
            Object.assign(changes, preserveUnchangedReservation(locked, changes));
            promotionContract.assertAppointmentChange(locked, { ...locked.toJSON(), ...changes });
            const clinic = await Clinica.findByPk(locked.clinica_id, { transaction });
            const receipt = await require('../lib/appointment-reschedule-notice').checkRescheduleNotice({
                db, previous: locked, values: { ...locked.toJSON(), ...changes }, clinic,
                actorId: rescheduleNotice.actorId, decision: rescheduleNotice.decision, transaction,
            });
            const metadata = { ...(locked.import_metadata || {}) }; delete metadata.reschedule_notice;
            if (receipt) metadata.reschedule_notice = receipt;
            changes.import_metadata = metadata;
            await require('../services/appointmentConsentEligibility.service').assertClinicalCompletion({ db, previous: locked,
                appointment: { ...locked.toJSON(), ...changes }, transaction });
            return updateLockedAppointmentWithVisit(locked, changes, transaction);
        });
    }
    try {
        await recordAppointmentStatusChange({
            appointment: cita,
            previousStatus,
            newStatus: cita.estado,
            actorUserId: req.userData?.userId || null,
            source: 'agenda',
            metadata: {
                route: 'reagendarCita',
                reschedule_reason: rescheduleReason || null,
            },
        });
    } catch (activityError) {
        console.warn('⚠️ [reagendarCita] No se pudo registrar la transición:', activityError.message || activityError);
    }

    await processAppointmentLeadMilestones({ cita, previousStatus });
    await patientDirectionService.handleAppointmentChange({
        appointment: cita,
        previousStatus,
        actorUserId: req.userData?.userId || null,
    }).catch((error) => {
        console.warn('[patient-direction] No se pudo aplicar la reprogramación:', error.message || error);
    });

    const scheduleChanged = !sameAppointmentTime(previousSchedule, cita);
    if (scheduleChanged) try {
        for (const member of linkedMove?.rows || [cita]) await appointmentAutomationV2Runtime.cancelActiveExecutionsForCita(member, {
            reason: 'appointment_rescheduled_cancelled_previous_active_flow',
        });
        await appointmentNotificationCleanup.markAutomationNotificationsReadForAppointment(cita.id_cita, {
            reason: 'appointment_rescheduled',
        });
        const noticeOwner = linkedMove ? linkedMove.rows.find(row => Number(row.id_cita) === linkedMove.ownerId) : cita;
        if (!require('../lib/appointment-reschedule-notice').suppressRescheduleNotice(cita)) await appointmentAutomationV2Runtime.enqueueExecutionForCita(noticeOwner, {
            event_name: 'appointment_rescheduled',
            trigger_data: { reschedule_reason: rescheduleReason },
            user_id: req.userData?.userId || null,
            user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
            user_role: req.userData?.role || req.userData?.rol || 'admin',
        });
        for (const member of linkedMove?.rows || [cita]) await appointmentAutomationV2Runtime.syncScheduledTriggersForCita(member, {
            user_id: req.userData?.userId || null,
            user_name: req.userData?.name || req.userData?.nombre || req.userData?.email || null,
            user_role: req.userData?.role || req.userData?.rol || 'admin',
        });
    } catch (automationErr) {
        console.error('⚠️ [reagendarCita] Error disparando automation v2:', automationErr.message);
    }

    if (scheduleChanged) await completeAppointmentAutomationReviews(citaId, cita.estado).catch((error) => {
        console.warn('[reagendarCita] No se pudo cerrar la revisión de automatización:', error.message || error);
    });

    if (scheduleChanged && rescheduleReason !== 'administrative_error') {
        await ensureConsentPackageAndAutomation(cita, req, 'appointment_rescheduled');
    }

    const citaActualizada = await CitaPaciente.findByPk(citaId, {
        include: [
            { model: Paciente, as: 'paciente' },
            { model: LeadIntake, as: 'lead' },
            { model: Clinica, as: 'clinica' },
            { model: Instalacion, as: 'instalacion', required: false },
            { model: Tratamiento, as: 'tratamiento', required: false },
            db.Usuario ? { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] } : null
        ]
        .filter(Boolean)
    });

    await attachFlowSummaryToCitas(citaActualizada);
    await attachUnreadCountsToCitas(citaActualizada, req.userData?.userId || null);
    await consentimientosService.attachConsentSummaryToCitas(citaActualizada);
    for (const row of linkedMove?.rows || []) emitAppointmentSocketEvent('appointment:updated', row.toJSON());
    emitAppointmentSocketEvent('appointment:updated', citaActualizada?.toJSON ? citaActualizada.toJSON() : citaActualizada);
    return res.json(await protectAppointmentsForRequest(req, citaActualizada));
});

exports.resolveImportedTreatment = asyncHandler(async (req, res) => {
    const citaId = Number(req.params.id);
    if (!Number.isSafeInteger(citaId) || citaId < 1) return res.status(400).json({ message: 'Cita inválida' });
    const existing = await CitaPaciente.findByPk(citaId);
    if (!existing) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, existing.clinica_id)) return;
    const actorId = Number(req.userData?.userId);
    if (!await canUserAccessFeature({ actorId, featureKey: 'patients.sensitive.view', clinicId: existing.clinica_id })) {
        return res.status(403).json({ message: 'No tienes acceso a los datos clínicos de esta cita.' });
    }
    const result = await require('../services/appointmentImportResolution.service').resolveImportedTreatment({ db,
        appointmentId: citaId, clinicId: Number(existing.clinica_id), actorId, input: req.body });
    const updated = await CitaPaciente.findByPk(citaId, { include: [
        { model: Paciente, as: 'paciente' }, { model: Clinica, as: 'clinica' },
        { model: Instalacion, as: 'instalacion', required: false },
        { model: Tratamiento, as: 'tratamiento', required: false },
        { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] },
    ] });
    if (!result.replayed) emitAppointmentSocketEvent('appointment:updated', updated.toJSON());
    return res.json(await protectAppointmentsForRequest(req, updated));
});

exports.updateCitaSupport = asyncHandler(async (req, res) => {
    const citaId = Number(req.params.id);
    if (!Number.isSafeInteger(citaId) || citaId < 1) return res.status(400).json({ message: 'Cita inválida' });
    const existing = await CitaPaciente.findByPk(citaId);
    if (!existing) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, existing.clinica_id)) return;
    await require('../services/appointmentSupport.service').changeAppointmentSupport({ db, appointmentId: citaId,
        actorId: req.userData?.userId || null, ids: req.body?.additional_staff_ids,
        restrictionConfirmation: { actorId: Number(req.userData?.userId), acknowledgement: req.body?.booking_restriction_acknowledgement },
        expectedPlanSha256: req.body?.booking_plan_sha256,
        expectedRange: { start: req.body?.expected_start, end: req.body?.expected_end } });
    const updated = await CitaPaciente.findByPk(citaId, { include: [
        { model: Paciente, as: 'paciente' }, { model: Clinica, as: 'clinica' },
        { model: Instalacion, as: 'instalacion', required: false },
        { model: Tratamiento, as: 'tratamiento', required: false },
        { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] },
    ] });
    emitAppointmentSocketEvent('appointment:updated', updated.toJSON());
    return res.json(await protectAppointmentsForRequest(req, updated));
});

exports.resolveHistoricalAppointment = asyncHandler(async (req, res) => {
    const citaId = Number(req.params.id);
    if (!Number.isSafeInteger(citaId) || citaId < 1) return res.status(400).json({ message: 'Cita inválida' });
    const existing = await CitaPaciente.findByPk(citaId);
    if (!existing) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, existing.clinica_id)) return;
    const actorId = Number(req.userData?.userId);
    if (!await canUserAccessFeature({ actorId, featureKey: 'patients.sensitive.view', clinicId: existing.clinica_id })) {
        return res.status(403).json({ message: 'No tienes acceso a los datos clínicos de esta cita.' });
    }
    const result = await require('../services/appointmentHistoricalImport.service').resolveHistoricalAppointment({ db,
        appointmentId: citaId, clinicId: Number(existing.clinica_id), actorId, input: req.body });
    const updated = await CitaPaciente.findByPk(citaId, { include: [
        { model: Paciente, as: 'paciente' }, { model: Instalacion, as: 'instalacion', required: false },
        { model: Tratamiento, as: 'tratamiento', required: false },
        { model: db.Usuario, as: 'doctor', required: false, attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'] },
    ] });
    if (!result.replayed) emitAppointmentSocketEvent('appointment:updated', updated.toJSON());
    return res.json(await protectAppointmentsForRequest(req, updated));
});

exports.linkClinicalComponent = asyncHandler(async (req, res) => {
    const citaId = Number(req.params.id);
    if (!Number.isSafeInteger(citaId) || citaId < 1) return res.status(400).json({ message: 'Cita inválida' });
    const existing = await CitaPaciente.findByPk(citaId);
    if (!existing) return res.status(404).json({ message: 'Cita no encontrada' });
    if (await denyAppointmentManageAccessIfNeeded(req, res, existing.clinica_id)) return;
    const actorId = Number(req.userData?.userId);
    if (!await canUserAccessFeature({ actorId, featureKey: 'patients.sensitive.view', clinicId: existing.clinica_id })) {
        return res.status(403).json({ message: 'No tienes acceso a los datos clínicos de esta cita.' });
    }
    const result = await require('../services/appointmentClinicalComponents.service').linkExistingComponent({ db,
        appointmentId: citaId, clinicId: Number(existing.clinica_id), actorId, input: req.body });
    if (!result.replayed) {
        emitAppointmentSocketEvent('appointment:updated', result.component.toJSON());
        emitAppointmentSocketEvent('appointment:updated', result.parent.toJSON());
    }
    return res.json({ replayed: result.replayed, relation: result.relation,
        appointments: await protectAppointmentsForRequest(req, [result.component, result.parent]) });
});

exports.__testing = Object.freeze({
    calendarBoundaryInTimeZone,
    buildCalendarRangeForTimeZone,
    formatDateTimeLocal,
});
