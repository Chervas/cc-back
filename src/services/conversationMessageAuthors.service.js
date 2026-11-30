'use strict';

function staffSender(message) {
  const id = Number(message.sender_id);
  if (!Number.isSafeInteger(id) || id <= 0 || message.direction !== 'outbound'
    || !['text', 'image', 'template'].includes(message.message_type)) return null;
  const meta = message.metadata || {};
  if (meta.execution_id || meta.flow_execution_id || meta.leadAssistantReply || meta.is_automated
    || meta.coexistence || meta.social?.echo || meta.ai_generated
    || /automation|auto_reply|^ai_|^marketing_bulk/.test(meta.source || '')
    || /^(mass_campaign_|review_google_|review_private_|flow_send_)/.test(meta.kind || '')) return null;
  return id;
}

async function withAuthors(models, messages, transaction) {
  const ids = [...new Set(messages.map(staffSender).filter(Boolean))];
  if (!ids.length) return messages;
  const rows = await models.Usuario.findAll({
    where: { id_usuario: ids }, attributes: ['id_usuario', 'nombre', 'apellidos'], raw: true, transaction,
  });
  const names = new Map(rows.map(row => [Number(row.id_usuario), [row.nombre, row.apellidos]
    .map(part => String(part || '').trim()).filter(Boolean).join(' ')]));
  return messages.map(message => {
    const name = names.get(staffSender(message));
    return name ? { ...message, sender_name: name } : message;
  });
}

async function withAuthor(models, message, transaction) {
  const [result] = await withAuthors(models, [message.toJSON ? message.toJSON() : message], transaction);
  return result;
}

module.exports = { withAuthors, withAuthor };
