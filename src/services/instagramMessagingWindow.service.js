'use strict';

const { graphId } = require('../../services/integrations-broker/src/meta-marketing-contract');
const DAY = 86400000;

// Only the first actual inbound message of an ad-started conversation opens the
// extended window. A public comment, ad impression, echo or import cannot do so.
async function dmDeadline(db, thread, now, transaction) {
  if (thread.channel !== 'instagram' || !thread.last_inbound_at) return 0;
  const standard = new Date(thread.last_inbound_at).getTime() + DAY;
  if (!Number.isFinite(standard) || standard + 6 * DAY <= now) return standard;
  const anchor = await db.Message.findOne({
    where: { conversation_id: thread.id, direction: 'inbound',
      sent_at: { [db.Sequelize.Op.gt]: new Date(now - 7 * DAY) },
      'metadata.social.startedFromDirectAd': true },
    attributes: ['metadata'], order: [['sent_at','DESC'],['id','DESC']], raw: true, transaction,
  });
  const e = anchor?.metadata?.social;
  if (e?.startedFromDirectAd !== true || e.channel !== 'instagram' || e.type !== 'dm' ||
      e.source !== 'new' || e.echo || e.accountId !== thread.social_account_id || e.senderId !== thread.contact_id ||
      !graphId(e.directAdId) || !Number.isFinite(Date.parse(e.at))) return standard;
  return Math.max(standard, Date.parse(e.at) + 7 * DAY);
}

async function startsFromDirectAd(db, thread, event, transaction) {
  if (event.channel !== 'instagram' || event.source !== 'new' || event.type !== 'dm' || event.echo || !graphId(event.directAdId)) return false;
  const at = Date.parse(event.at);
  return Number.isFinite(at) && at >= await dmDeadline(db, thread, at, transaction);
}
module.exports = { dmDeadline, startsFromDirectAd };
