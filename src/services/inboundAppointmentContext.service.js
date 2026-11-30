'use strict';

const { possibleAppointmentChange } = require('../lib/inbound-commercial-language');

// A proposed day can be a change to an existing visit or a reply to Cleo's
// current offer. Resolve this locally before capture or a commercial response.
async function concernsExistingVisit(db, thread, entry, transaction) {
  if (!thread.patient_id || thread.channel !== 'whatsapp' || !possibleAppointmentChange(entry.text)) return false;
  const {Op} = db.Sequelize;
  const appointment = await db.CitaPaciente.findOne({
    where: {clinica_id:thread.clinic_id, paciente_id:thread.patient_id, inicio:{[Op.gte]:new Date(entry.at)},
      [Op.or]:[{es_provisional:false},{es_provisional:null}],
      estado:{[Op.in]:['pendiente','info_enviada','info_confirmada','recordatorio_enviado','recordatorio_confirmado','cambio_solicitado']}},
    attributes:['id_cita'], raw:true, transaction,
  });
  if (!appointment) return false;
  const session = await db.LeadAssistantSession.findOne({
    where:{conversation_id:thread.id,clinic_id:thread.clinic_id,state:'active',origin_message_id:{[Op.lt]:entry.messageId}},
    attributes:['template_id','publication_version','origin_message_id'],raw:true,transaction,
  });
  if (!session) return true;
  const booking = await require('./leadAssistantBooking.service').previous(db, {
    conversationId:thread.id, messageId:entry.messageId, templateId:session.template_id,
    version:session.publication_version, originMessageId:session.origin_message_id,
  }, transaction);
  return !['service','offered','contact','confirm'].includes(booking?.stage);
}

module.exports = { concernsExistingVisit };
