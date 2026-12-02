'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),Sequelize=require('sequelize');
const {createRequire}=require('node:module');
const {withIsolatedCampaignMysql}=require('./fixtures/isolated_campaign_mysql.fixture');

withIsolatedCampaignMysql(async({sql,models:db,report})=>{
  const D=Sequelize.DataTypes;
  const auditModule = require('../../services/platformAudit.appointmentDeletions');
  process.env.PLATFORM_AUDIT_APPOINTMENT_DELETION_ENABLED = 'true';
  const { unpack, keyFor, receiptFor } = require('../../../services/platform-audit/src/event');
  db.PlatformAuditEvent = require('../../../models/platformauditevent')(sql,D);
  db.CitaPaciente=sql.define('CitaPaciente',{id_cita:{type:D.INTEGER,primaryKey:true},clinica_id:D.INTEGER,
    paciente_id:D.INTEGER,estado:D.STRING,lead_intake_id:D.INTEGER,updated_by:D.INTEGER},{timestamps:false});
  for(const file of ['appointmentclinicalreport','appointmentclinicalreportrevision','clinicalepisodeappointment']){
    const model=require('../../../models/'+file)(sql,D);db[model.name]=model;
  }
  db.ConsentSignaturePackage=sql.define('ConsentSignaturePackage',{id:{type:D.INTEGER,primaryKey:true},cita_id:D.INTEGER},{timestamps:false});
  db.PatientConsentDocument=sql.define('PatientConsentDocument',{id:{type:D.INTEGER,primaryKey:true},cita_id:D.INTEGER},{timestamps:false});
  await sql.sync();
  // Reproduce the legacy destructive FK so the race would really cascade
  // without the reservation lock and history guard.
  await sql.getQueryInterface().addConstraint('AppointmentClinicalReports',{fields:['appointment_id'],type:'foreign key',
    name:'owned_report_appointment_fk',references:{table:db.CitaPaciente.getTableName(),field:'id_cita'},onDelete:'CASCADE'});
  await db.CitaPaciente.bulkCreate([1,2,3,4,5,6,7,8,9,10,11,12].map(id_cita=>({id_cita,clinica_id:id_cita===11?73:72,paciente_id:9,estado:'cancelada',updated_by:9})));
  const values=(public_id,appointment_id)=>({public_id,clinic_id:72,patient_id:9,appointment_id,status:'draft',summary:'Texto clínico ficticio'});
  await db.AppointmentClinicalReport.create(values('OWNED-PRIMARY',1));
  const independent=await db.AppointmentClinicalReport.create(values('OWNED-INDEPENDENT',null));
  await db.ClinicalEpisodeAppointment.create({appointment_id:2,report_id:independent.id,clinic_id:72,patient_id:9});
  await db.ConsentSignaturePackage.create({id:5,cita_id:5});await db.PatientConsentDocument.create({id:5,cita_id:5});
  const unlinked=await db.AppointmentClinicalReport.create(values('OWNED-UNLINKED',6));
  await db.ClinicalEpisodeAppointment.create({appointment_id:7,report_id:unlinked.id,clinic_id:72,patient_id:9});
  await db.AppointmentClinicalReportRevision.create({report_id:unlinked.id,version_number:1,status:'draft',change_type:'created',snapshot:{appointment_id:6,appointment_ids:[6,7]}});
  await unlinked.update({appointment_id:null});await db.ClinicalEpisodeAppointment.destroy({where:{appointment_id:7}});
  await db.AppointmentClinicalReportRevision.create({report_id:unlinked.id,version_number:2,status:'draft',change_type:'edited',snapshot:{appointment_id:null,appointment_ids:[80]}});
  const controllerFile=require.resolve('../../controllers/citas.controller'),nativeRequire=createRequire(controllerFile);
  const source=fs.readFileSync(controllerFile,'utf8'),method=source.slice(source.indexOf('exports.deleteCita ='),source.indexOf('exports.reagendarCita ='));
  const calls=[];const exports={};
  vm.runInNewContext(method,{exports,db,CitaPaciente:db.CitaPaciente,asyncHandler:fn=>fn,
    denyAppointmentManageAccessIfNeeded:async(_req,res,clinic)=>{if(Number(clinic)===72)return false;res.status(403).json({message:'Forbidden'});return true;},
    appointmentAutomationV2Runtime:{cancelActiveExecutionsForCita:async cita=>calls.push(['cancel',cita.id_cita])},
    appointmentNotificationCleanup:{markAutomationNotificationsReadForAppointment:async id=>calls.push(['read',id])},
    syncLeadStatusFromAppointments:async()=>{},emitAppointmentSocketEvent:(event,row)=>calls.push(['emit',row.id_cita]),
    require:name=>name==='../services/appointmentPatientLinks.service'?{membership:async()=>false}:
      name==='../lib/program-appointment-context'?{hasProgramAppointmentReference:()=>false}:nativeRequire(name),
  });
  const remove=async id=>{let status=200,body;const res={status:code=>{status=code;return res;},json:value=>{body=value;return res;}};
    await exports.deleteCita({params:{id:String(id)},userData:{userId:12},authSession:{id:'11111111-2222-4333-8444-555555555555'}},res);return{status,body};};
  for(const id of [1,2,6,7]){const result=await remove(id);assert.equal(result.status,409);assert.equal(result.body.code,'appointment_clinical_history_preserved');
    assert(await db.CitaPaciente.findByPk(id));assert(!calls.some(([,sourceId])=>sourceId===id));}

  const writer=await sql.transaction();await db.CitaPaciente.findByPk(3,{transaction:writer,lock:writer.LOCK.UPDATE});
  let announceAttempt;const attempted=new Promise(resolve=>{announceAttempt=resolve;});
  const originalFind=db.CitaPaciente.findByPk.bind(db.CitaPaciente);
  db.CitaPaciente.findByPk=async(id,options)=>{if(Number(id)===3&&options?.lock)announceAttempt();return originalFind(id,options);};
  const deleting=remove(3);await attempted;
  const saved=await db.AppointmentClinicalReport.create(values('OWNED-CONCURRENT',3),{transaction:writer});
  await writer.commit();const race=await deleting;db.CitaPaciente.findByPk=originalFind;
  assert.equal(race.status,409);assert.equal(race.body.code,'appointment_clinical_history_preserved');
  assert(await db.CitaPaciente.findByPk(3));assert.equal((await db.AppointmentClinicalReport.findByPk(saved.id)).summary,'Texto clínico ficticio');
  assert(!calls.some(([,id])=>id===3));

  // A first writer may leave only a revision reference, without a current link.
  const revisionWriter=await sql.transaction();await db.CitaPaciente.findByPk(9,{transaction:revisionWriter,lock:revisionWriter.LOCK.UPDATE});
  let announceRevisionAttempt;const revisionAttempted=new Promise(resolve=>{announceRevisionAttempt=resolve;});
  db.CitaPaciente.findByPk=async(id,options)=>{if(Number(id)===9&&options?.lock)announceRevisionAttempt();return originalFind(id,options);};
  const deletingRevision=remove(9);await revisionAttempted;
  await db.AppointmentClinicalReportRevision.create({report_id:unlinked.id,version_number:3,status:'draft',change_type:'edited',snapshot:{appointment_id:null,appointment_ids:[9]}},{transaction:revisionWriter});
  await revisionWriter.commit();const revisionRace=await deletingRevision;db.CitaPaciente.findByPk=originalFind;
  assert.equal(revisionRace.status,409);assert.equal(revisionRace.body.code,'appointment_clinical_history_preserved');assert(await db.CitaPaciente.findByPk(9));assert(!calls.some(([,id])=>id===9));
  const notSubstring=await remove(8);assert.equal(notSubstring.status,200);assert.equal(await db.CitaPaciente.findByPk(8),null);

  const clean=await remove(4);assert.equal(clean.status,200);assert.equal(await db.CitaPaciente.findByPk(4),null);
  const update=db.PatientConsentDocument.update;
  db.PatientConsentDocument.update=async()=>{throw Error('OWNED_DETACH_FAILURE');};
  await assert.rejects(remove(5),/OWNED_DETACH_FAILURE/);db.PatientConsentDocument.update=update;
  assert(await db.CitaPaciente.findByPk(5));assert.equal((await db.ConsentSignaturePackage.findByPk(5)).cita_id,5);
  assert.equal((await db.PatientConsentDocument.findByPk(5)).cita_id,5);assert(!calls.some(([,id])=>id===5));
  assert.equal((await remove(11)).status,403);
  assert(await db.CitaPaciente.findByPk(11));
  const createAudit=db.PlatformAuditEvent.create;
  db.PlatformAuditEvent.create=async()=>{throw Error('OWNED_AUDIT_WRITE_FAILURE');};
  await assert.rejects(remove(10),/OWNED_AUDIT_WRITE_FAILURE/);
  db.PlatformAuditEvent.create=createAudit;
  assert(await db.CitaPaciente.findByPk(10));
  assert(!calls.some(([,id])=>id===10));
  const competing=await Promise.all([remove(12),remove(12)]);
  assert.deepEqual(competing.map(out=>out.status).sort(),[200,404]);
  const audits=await db.PlatformAuditEvent.findAll({raw:true});
  const byAppointment=new Map(audits.map(row=>[unpack(row).event.resource.id,row]));
  assert.equal(audits.length,3);
  assert.deepEqual([...byAppointment.keys()].sort(),['12','4','8']);
  const persisted=byAppointment.get('4'), recorded=unpack(persisted).event;
  assert.equal(recorded.actor.id,'12');
  assert.equal(recorded.scope.id,'72');
  assert.equal(recorded.previousStatus,'cancelada');
  assert.equal(recorded.action,'appointment.deleted');
  assert.equal(recorded.sessionRef,'11111111-2222-4333-8444-555555555555');
  assert(!Object.hasOwn(recorded,'patientId'));
  const auditReceipt={key:keyFor(persisted),digest:persisted.digest,versionId:'owned-s3-version'};
  assert.deepEqual(receiptFor(persisted,auditReceipt),auditReceipt);
  const { refFor } = require('../../../services/platform-audit/src/reader-protocol');
  assert.deepEqual(refFor(auditReceipt,'confirmed'),auditReceipt);
  assert.equal(auditModule.enabled(),true);
  const { createRepository } = require('../../services/platformAudit.repository');
  const { createView } = require('../../services/platformAudit.view');
  const { cursorCodec } = require('../../../services/platform-audit/src/view-contract');
  const { randomBytes } = require('node:crypto');
  const stored=new Map();
  for(const row of audits){
    const receipt={key:keyFor(row),digest:row.digest,versionId:'owned-s3-version'};
    await db.PlatformAuditEvent.update({state:'delivered',receipt,delivered_at:new Date()}, {where:{event_id:row.event_id}});
    stored.set(receipt.key,{status:'verified',body:row.body,receipt});
  }
  const view=createView({model:db.PlatformAuditEvent,audit:createRepository(db.PlatformAuditEvent),codec:cursorCodec(randomBytes(32)),
    reader:{read:async input=>({results:input.refs.map(ref=>stored.get(ref.key))})}});
  const day=recorded.occurredAt.slice(0,10), sessionRef=recorded.sessionRef;
  const query={from:day,to:day,action:'appointment.deleted',clinicId:'72',appointmentId:'4',userId:'12'};
  const exact=await view.read({actorId:1,sessionRef,query});
  assert.equal(exact.appointmentFilters,true);
  assert.equal(exact.events.length,1);
  assert.deepEqual(exact.events[0].appointmentDeletion,{appointmentId:'4',clinicId:'72',previousStatus:'cancelada'});
  const wrongClinic=await view.read({actorId:1,sessionRef,query:{...query,clinicId:'73'}});
  assert.equal(wrongClinic.events.length,0);
  await assert.rejects(view.read({actorId:12,sessionRef,query}), {code:'technical_admin_required'});
  await assert.rejects(view.read({actorId:1,sessionRef,query:{...query,appointmentId:'4x'}}), {code:'audit_query_invalid'});
  report.checks.push('Actual delete controller and owned SQL with legacy CASCADE FK: primary/shared/revision-only history reject before flows after real unlink; numeric JSON IDs match exactly, never by substring; concurrent first report and revision-only writes win the reservation lock; empty cancelled reservation deletes; failed consent detach rolls back all SQL with no false deletion or cleanup. No DEV database, external storage or providers.');
}).catch(error=>{console.error(error);process.exitCode=1;});
