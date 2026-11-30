'use strict';

const { Op } = require('sequelize');
const { canUserAccessFeature } = require('../lib/access-policy');
const { createLeadCampaignResponsibilityService } = require('./leadCampaignResponsibility.service');
const { normalizePhoneE164 } = require('../lib/phone');

const positive = value => (typeof value === 'number' || typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) &&
  Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const campaignSources = new Set(['meta_ads', 'google_ads', 'tiktok_ads', 'local_services']);
const campaignImports = new Set(['meta_leadgen', 'google_lead_form', 'marketing_email_whatsapp', 'bulk_whatsapp_reply']);
const clinicAttributes = ['id_clinica', 'grupoClinicaId', 'estado_clinica', 'nombre_clinica'];
function eligibleLead(lead) {
  return !!positive(lead?.clinica_id) && !lead.archived_at &&
    !['descartado', 'acudio_cita', 'convertido'].includes(lead.status_lead) &&
    !lead.campana_id && !lead.utm_campaign && !lead.google_ads_campaign_id &&
    ![lead.gclid, lead.gbraid, lead.wbraid, lead.ttclid].some(Boolean) &&
    lead.channel !== 'paid' && !campaignSources.has(lead.source) && !campaignImports.has(lead.external_source);
}

function unavailable() {
  throw Object.assign(new Error('Esta solicitud no se puede agendar en esa clínica.'), {code:'group_booking_unavailable',status:404});
}

async function permissions(actorId, clinicId, keys, transaction, canAccess) {
  if (!positive(actorId) || !positive(clinicId)) return false;
  return (await Promise.all(keys.map(featureKey => canAccess({actorId, clinicId, featureKey, transaction})))).every(Boolean);
}

// The same policy authorizes the picker and the write. Only native clinic
// membership supplies the group, including for old leads with no stored group.
async function destinations({db, lead, actorId, targetId = null, transaction, canAccess = canUserAccessFeature}) {
  if (!eligibleLead(lead) || !await permissions(actorId, lead.clinica_id, ['leads.manage','leads.sensitive.view'], transaction, canAccess)) return [];
  const lock = transaction ? {transaction, lock:transaction.LOCK.SHARE} : {};
  const source = await db.Clinica.findByPk(lead.clinica_id, {attributes:clinicAttributes, raw:true, ...lock});
  const group = positive(source?.grupoClinicaId);
  if (!group || (source.estado_clinica != null && !source.estado_clinica) || (lead.grupo_clinica_id != null && Number(lead.grupo_clinica_id) !== group)) return [];
  if ((await createLeadCampaignResponsibilityService(db).forLeads([lead], {transaction})).get(Number(lead.id))) return [];
  if (targetId != null && (!positive(targetId) || Number(targetId) === Number(source.id_clinica))) return [];
  const clinics = await db.Clinica.findAll({where:{grupoClinicaId:group,
    id_clinica:targetId == null ? {[Op.ne]:source.id_clinica} : Number(targetId),
    [Op.or]:[{estado_clinica:true},{estado_clinica:null}]}, attributes:clinicAttributes, order:[['nombre_clinica','ASC'],['id_clinica','ASC']], raw:true, ...lock});
  const allowed = await Promise.all(clinics.map(c => permissions(actorId, c.id_clinica,
    ['appointments.view','appointments.manage'], transaction, canAccess)));
  return clinics.filter((c,i) => allowed[i]).map(c => ({id:Number(c.id_clinica), name:c.nombre_clinica}));
}

async function authorize({db, lead, actorId, originId, targetId, transaction, canAccess}) {
  if (!positive(originId) || !positive(targetId) || !positive(lead?.id) || Number(lead.clinica_id) !== Number(originId) ||
      !(await destinations({db,lead,actorId,targetId,transaction,canAccess})).length) unavailable();
  return {leadId:Number(lead.id),actorId:Number(actorId),sourceClinicId:Number(originId),targetClinicId:Number(targetId)};
}

async function assertClinicResources(db, appointment, transaction) {
  const clinicId = appointment.clinica_id;
  if (appointment.doctor_id && !await db.DoctorClinica.findOne({where:{clinica_id:clinicId,
    doctor_id:appointment.doctor_id,activo:true,recibe_citas:true},attributes:['doctor_id'],transaction})) unavailable();
  if (appointment.instalacion_id && !await db.Instalacion.findOne({where:{id:appointment.instalacion_id,
    clinica_id:clinicId,activo:true},attributes:['id'],transaction})) unavailable();
  if (appointment.tratamiento_id) {
    const clinic = await db.Clinica.findByPk(clinicId,{attributes:['id_clinica','grupoClinicaId'],transaction});
    await require('./treatmentBookingProfile.service').loadScopedTreatment({db,treatmentId:appointment.tratamiento_id,clinic,transaction});
  }
}

function sameContact(lead, patient) {
  const number = normalizePhoneE164(lead.telefono);
  if (number && [patient.telefono_movil, patient.telefono_secundario].some(value => normalizePhoneE164(value) === number)) return true;
  const email = String(lead.email || '').trim().toLowerCase();
  return !!email && email === String(patient.email || '').trim().toLowerCase();
}

async function protectLinkedAppointments(rows, actorId, canAccess = canUserAccessFeature) {
  const foreignClinics = new Set();
  for (const row of rows) for (const item of [row.linked_appointment, row.recent_appointment])
    if (positive(item?.clinica_id) && Number(item.clinica_id) !== Number(row.clinica_id)) foreignClinics.add(Number(item.clinica_id));
  if (!foreignClinics.size) return rows;
  const allowed = new Set();
  await Promise.all([...foreignClinics].map(async id => {
    if (await permissions(actorId, id, ['appointments.view','patients.sensitive.view'], undefined, canAccess)) allowed.add(id);
  }));
  return rows.map(row => {
    const visible = item => !item || Number(item.clinica_id) === Number(row.clinica_id) || allowed.has(Number(item.clinica_id));
    return {...row, linked_appointment:visible(row.linked_appointment) ? row.linked_appointment : null,
      recent_appointment:visible(row.recent_appointment) ? row.recent_appointment : null,
      ...(!visible(row.linked_appointment) && Number(row.call_outcome_appointment_id) === Number(row.linked_appointment.id) ? {call_outcome_appointment_id:null} : {})};
  });
}

module.exports = { eligibleLead, destinations, authorize, assertClinicResources, sameContact, protectLinkedAppointments, unavailable };
