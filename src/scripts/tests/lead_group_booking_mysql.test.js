'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DataTypes: D } = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');

test('referring a direct lead books one native appointment in the authorized group clinic', {timeout:120000}, async () => {
  await withIsolatedCampaignMysql(async ({ sql, models:db }) => {
    db.Clinica = sql.define('Clinica',{id_clinica:{type:D.INTEGER,primaryKey:true},grupoClinicaId:D.INTEGER,
      nombre_clinica:D.STRING, estado_clinica:D.BOOLEAN},{tableName:'Clinicas',timestamps:false});
    db.Paciente = sql.define('Paciente',{id_paciente:{type:D.INTEGER,primaryKey:true},telefono_movil:D.STRING,
      telefono_secundario:D.STRING,email:D.STRING},{tableName:'Pacientes',timestamps:false});
    for (const file of ['campana','leadintake','leadattributionaudit','conversation','citapaciente',
      'externalcampaigninventory','externalcampaignassignment','clinicgoogleadsaccount','googleadsadinventory','marketingpatientlist']) {
      const model=require('../../../models/'+file)(sql,D); db[model.name]=model;
    }
    await sql.sync();
    const policy=require('../../services/leadGroupBooking.service');
    const {assertAppointmentLeadPatientConsistency,recordCreatedAppointmentLead}=require('../../services/appointmentLeadLink.service');
    const {createAppointmentWithPatientLanguage}=require('../../lib/patient-language');
    await db.Clinica.bulkCreate([[71,11,true],[72,11,true],[73,12,true],[74,11,false]].map(([id_clinica,grupoClinicaId,estado_clinica]) =>
      ({id_clinica,grupoClinicaId,estado_clinica,nombre_clinica:'Clinic '+id_clinica})));
    const lead=await db.LeadIntake.create({clinica_id:71,grupo_clinica_id:11,nombre:'Synthetic',telefono:'31600000101',
      source:'whatsapp',source_detail:'whatsapp_dm',external_source:'quickchat_whatsapp',asignado_a:44});
    const thread=await db.Conversation.create({clinic_id:71,channel:'whatsapp',lead_id:lead.id,contact_id:'+31600000101'});
    const patient=await db.Paciente.create({id_paciente:51,telefono_movil:'+31600000101'});
    const other=await db.Paciente.create({id_paciente:52,telefono_movil:'+32600000101'});
    const req={db,lead,actorId:1,originId:71,targetId:72};
    assert.deepEqual(await policy.destinations(req),[{id:72,name:'Clinic 72'}]);
    for (const override of [{targetId:73},{targetId:74},{targetId:71},{originId:72},
      {canAccess:async ({clinicId})=>clinicId!==72},{canAccess:async ({clinicId})=>clinicId!==71}]) {
      await assert.rejects(policy.authorize({...req,...override}),{code:'group_booking_unavailable'});
    }
    const groupBooking=await policy.authorize(req);
    for (const field of [{source:'meta_ads'},{campana_id:47},{channel:'paid'},{utm_campaign:'clinic-promo'},{external_source:'bulk_whatsapp_reply'}]) {
      assert.equal(policy.eligibleLead({...lead.toJSON(),...field}),false);
    }
    const time=new Date(Date.now()+7*86400000);
    const save=(person,scope=groupBooking)=>createAppointmentWithPatientLanguage({sequelize:sql,AppointmentModel:db.CitaPaciente,
      patient:person,appointmentValues:{clinica_id:72,lead_intake_id:lead.id,paciente_id:person.id_paciente,
        estado:'pendiente',inicio:time,fin:new Date(+time+1800000),tipo_cita:'primera_sin_trat'},
      afterPersist:async(appointment,transaction)=>{
        const input={models:db,lead,appointment,transaction,groupBooking:scope};
        await assertAppointmentLeadPatientConsistency(input);
        await recordCreatedAppointmentLead({...input,explicitLeadIntakeId:lead.id,actorId:1});
      }});
    await assert.rejects(save(other),{code:'appointment_lead_link_changed'});
    await assert.rejects(save(patient,null),{code:'appointment_lead_link_changed'});
    await lead.update({utm_campaign:'changed-after-picker'});
    await assert.rejects(save(patient),{code:'group_booking_unavailable'});
    assert.equal(await db.CitaPaciente.count(),0);
    await lead.update({utm_campaign:null});
    const appointment=await save(patient);
    assert.equal(appointment.clinica_id,72); assert.equal(appointment.lead_intake_id,lead.id);
    assert.equal(appointment.source_system ?? null,null);
    await lead.reload();
    assert.equal(lead.clinica_id,71); assert.equal(lead.asignado_a,44); assert.equal(lead.status_lead,'citado');
    assert.equal(lead.call_outcome_appointment_id,appointment.id_cita); assert.equal(lead.campana_id,null);
    assert.equal((await thread.reload()).lead_id,lead.id);
    await assert.rejects(save(patient),{code:'appointment_lead_link_changed'});
    assert.equal(await db.CitaPaciente.count(),1); assert.equal(await db.LeadIntake.count(),1);
    const audit=await db.LeadAttributionAudit.findOne({where:{lead_intake_id:lead.id,'attribution_steps.action':'group_clinic_appointment'}});
    assert.deepEqual(audit.attribution_steps,{action:'group_clinic_appointment',userId:1,source_clinic_id:71,destination_clinic_id:72});
    const summary={id:appointment.id_cita,clinica_id:72}, row={...lead.toJSON(),recent_appointment:summary,linked_appointment:summary};
    const [hidden]=await policy.protectLinkedAppointments([row],7,async()=>false);
    assert.equal(hidden.linked_appointment,null); assert.equal(hidden.call_outcome_appointment_id,null);
    const [visible]=await policy.protectLinkedAppointments([row],1,async()=>true);
    assert.equal(visible.linked_appointment.id,appointment.id_cita);
  });
});
