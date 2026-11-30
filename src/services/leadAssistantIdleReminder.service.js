'use strict';

const {randomUUID} = require('node:crypto');
const {delayMs} = require('./leadAssistantBookingInvitation.service');

const wait = dueAt => ({reason:'assistant_booking_invitation_pending',remindAt:dueAt});

// Keep the reminder on its originating inbound turn. The same V2 action wakes
// once at dueAt, with its original channel, publication and provider attempt.
async function record(db,thread,scope,update) {
  return db.sequelize.transaction({isolationLevel:'READ COMMITTED'},async transaction => {
    const locked = {transaction,lock:transaction.LOCK.UPDATE};
    await db.Conversation.findByPk(thread.id,locked);
    const m = await db.Message.findOne({where:{id:scope.messageId,conversation_id:thread.id},...locked});
    const turn = m?.metadata?.leadAssistantTurn;
    if (!turn || turn.executionId !== scope.executionId) return null;
    const reminder = await update(turn.reminder,transaction);
    if (reminder && reminder !== turn.reminder) await m.update({
      metadata:{...m.metadata,leadAssistantTurn:{...turn,reminder}},
    },{transaction});
    return reminder;
  });
}

async function plan(db,thread,scope,text) {
  const marker = await record(db,thread,scope,async (existing,transaction) => {
    if (existing) return existing;
    const older = await db.Message.findOne({where:{conversation_id:thread.id,direction:'inbound',
      id:{[db.Sequelize.Op.gte]:scope.originMessageId,[db.Sequelize.Op.lt]:scope.messageId},
      'metadata.leadAssistantTurn.reminder.state':{[db.Sequelize.Op.in]:['dispatching','sent','unconfirmed']}},
      attributes:['id'],transaction});
    if (older) return null;
    const booked = await db.Message.findOne({where:{conversation_id:thread.id,direction:'inbound',
      id:{[db.Sequelize.Op.gte]:scope.originMessageId,[db.Sequelize.Op.lte]:scope.messageId},
      [db.Sequelize.Op.and]:db.sequelize.where(db.sequelize.fn('JSON_CONTAINS_PATH',db.sequelize.col('metadata'),'one',
        db.sequelize.literal("'$.assistantBooking.stage'")),1)},attributes:['metadata'],order:[['id','DESC']],transaction});
    if (['contact','confirm','booked','deferred'].includes(booked?.metadata?.assistantBooking?.stage)) return null;
    return {state:'pending',attemptId:randomUUID(),text,dueAt:new Date(Date.now()+delayMs).toISOString()};
  });
  return marker?.state === 'pending' ? wait(marker.dueAt) : {};
}

async function bookingExists(db,thread,transaction) {
  const keys = [];
  if (thread.lead_id) {
    const lead = await db.LeadIntake.findOne({where:{id:thread.lead_id,clinica_id:thread.clinic_id},
      attributes:['archived_at','status_lead','call_outcome_appointment_id'],raw:true,transaction});
    if (!lead || lead.archived_at || lead.call_outcome_appointment_id || ['citado','acudio_cita','convertido','descartado'].includes(lead.status_lead)) return true;
    keys.push({lead_intake_id:thread.lead_id});
  }
  if (thread.patient_id) keys.push({paciente_id:thread.patient_id});
  return !!keys.length && !!await db.CitaPaciente.findOne({where:{clinica_id:thread.clinic_id,
    [db.Sequelize.Op.or]:keys,inicio:{[db.Sequelize.Op.gte]:new Date()},
    estado:{[db.Sequelize.Op.notIn]:['cancelada','reprogramada','no_asistio']}},
    attributes:['id_cita'],raw:true,transaction});
}

async function resume({db,thread,scope,marker,social,blockReason,actorId}) {
  if (!['pending','dispatching'].includes(marker.state)) return {reason:'assistant_booking_invitation_finished'};
  const due = Date.parse(marker.dueAt);
  if (Date.now()<due) return wait(marker.dueAt);
  async function guard(transaction) {
    if (!Number.isFinite(due) || Date.now()>due+delayMs) return 'assistant_booking_invitation_expired';
    if (thread.channel === 'whatsapp' && !(await require('./leadAutoReplySendHours.service').evaluate({db,clinicId:thread.clinic_id})).allowed)
      return 'assistant_outside_reply_hours';
    const blocked = await blockReason(transaction);
    if (blocked) return blocked;
    const current = await db.Conversation.findByPk(thread.id,{transaction});
    return !current || await bookingExists(db,current,transaction) ? 'assistant_booking_no_longer_pending' : null;
  }
  const denied = await guard();
  if (denied) return {reason:denied};
  if (!(await social.availability(thread,[])).dm?.available) return {reason:'dm_window_closed'};
  const claimed = await record(db,thread,scope,async current =>
    current?.attemptId !== marker.attemptId ? null : current.state === 'pending' ? {...current,state:'dispatching'} : current);
  if (claimed?.state !== 'dispatching') return {reason:'assistant_booking_invitation_finished'};
  const result = await social.reply(thread,{actorId,attemptId:marker.attemptId,text:marker.text,bookingInvitation:true},
    {executionId:scope.executionId,assistant:true,blockReason:guard});
  await record(db,thread,scope,async current => current?.state !== 'dispatching' ? current :
    {...current,state:result.outcome==='sent' ? 'sent' : 'unconfirmed'});
  return {reason:result.reason || 'assistant_booking_invitation',outcome:result.outcome,attention:result.outcome!=='sent'};
}

module.exports = {plan,resume};
