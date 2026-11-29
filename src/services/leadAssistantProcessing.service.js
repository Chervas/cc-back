'use strict';

const PROCESSING_TIMEOUT_MS = 120_000;

function publish({ clinicId, conversationId, messageId }, until) {
  try {
    require('./socket.service').getIO()?.to(`clinic:${clinicId}`).emit('conversation:updated', {
      id: String(conversationId),
      lead_assistant_processing_message_id: Number(messageId),
      lead_assistant_processing_until: until,
    });
  } catch {
    console.warn('[lead-assistant] processing_notification_unavailable');
  }
}

async function finish(db, scope, processingUntil) {
  try {
    await db.sequelize.transaction(async (transaction) => {
      const message = await db.Message.findOne({
        where: { id: scope.messageId, conversation_id: scope.conversationId, direction: 'inbound' },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const turn = message?.metadata?.leadAssistantTurn;
      if (turn?.processingUntil !== processingUntil) return;
      const finished = { ...turn };
      delete finished.processingUntil;
      await message.update({ metadata: { ...message.metadata, leadAssistantTurn: finished } }, { transaction });
      transaction.afterCommit(() => publish(scope, 0));
    });
  } catch {
    // Cleanup is a presentation concern. A dead worker's marker expires too.
    console.warn('[lead-assistant] processing_cleanup_unavailable');
  }
}

function presentation(messages, now = Date.now()) {
  let sourceMessageId = 0;
  let deadline = 0;
  for (const message of messages || []) {
    const until = message.metadata?.leadAssistantTurn?.processingUntil;
    if (message.direction === 'inbound' && Number.isSafeInteger(until) && until > now
      && until <= now + PROCESSING_TIMEOUT_MS && Number(message.id) > sourceMessageId) {
      sourceMessageId = Number(message.id);
      deadline = until;
    }
  }
  return {
    lead_assistant_processing_message_id: sourceMessageId || null,
    lead_assistant_processing_until: deadline,
  };
}

module.exports = { PROCESSING_TIMEOUT_MS, publish, finish, presentation };
