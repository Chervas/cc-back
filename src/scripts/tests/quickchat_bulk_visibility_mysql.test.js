'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DataTypes: D, Sequelize } = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { filteredMessageSql, quickChatActivitySql, quickChatHasLeadSql, isBulkOutbound, parseChangedConversationIds } = require('../../lib/quickchat-bulk-visibility');

test('classifies outgoing mass messages and review requests without suppressing their incoming replies', () => {
  assert.equal(isBulkOutbound({ direction: 'outbound', metadata: { source: 'marketing_bulk_sends' } }), true);
  assert.equal(isBulkOutbound({ direction: 'outbound', metadata: { communication_purpose: 'review_request' } }), true);
  assert.equal(isBulkOutbound({ direction: 'inbound', metadata: { communication_purpose: 'review_request' } }), false);
  assert.equal(isBulkOutbound({ direction: 'outbound' }), false);
});

test('socket batches accept at most 50 distinct positive integer inputs and never widen malformed reads', () => {
  assert.equal(parseChangedConversationIds(undefined), undefined);
  for (const value of ['', null, [], '0', 'a', '1,,2', '1e5', '9007199254740992', Array(51).fill('1').join(',')]) {
    assert.equal(parseChangedConversationIds(value), null);
  }
  assert.deepEqual(parseChangedConversationIds('1,67,1'), [1,67]);
});

test('QuickChat filters and sorts before pagination while preserving direct searches and clinic-scoped replies', {
  skip: process.env.CAMPAIGN_OPTIMIZATION_MYSQL_TEST !== '1',
}, async () => withIsolatedCampaignMysql(async ({ sql }) => {
  const Conversation = sql.define('Conversation', {
    clinic_id: D.INTEGER, channel: D.STRING, last_message_at: D.DATE, lead_id: D.INTEGER, patient_id: D.INTEGER,
  });
  const Message = sql.define('Message', {
    conversation_id: D.INTEGER, direction: D.STRING, content: D.STRING, message_type: D.STRING, status: D.STRING,
    sent_at: D.DATE, metadata: D.JSON,
  }, { indexes: [{ fields: ['conversation_id', 'direction', 'createdAt'] }] });
  const Link = sql.define('WhatsappConversationLink', {
    clinic_id: D.INTEGER, canonical_id: D.INTEGER, conversation_id: D.INTEGER,
  }, { indexes: [{ fields: ['canonical_id', 'clinic_id'] }] });
  Conversation.hasMany(Message, { as: 'messages', foreignKey: 'conversation_id' });
  await sql.sync();
  const old = new Date('2026-11-25T09:00:00Z'), bulkAt = new Date('2026-11-25T10:00:00Z');
  const replyAt = new Date('2026-11-25T11:00:00Z');
  const bulk = { direction: 'outbound', message_type: 'template', sent_at: bulkAt,
    metadata: { source: 'marketing_bulk_sends' } };
  const incoming = { direction: 'inbound', message_type: 'text', sent_at: replyAt };
  await Conversation.bulkCreate(Array.from({ length: 1003 }, (_, i) => ({
    id: i + 1, clinic_id: 56, channel: 'whatsapp', last_message_at: bulkAt,
  })));
  await Message.bulkCreate(Array.from({ length: 1000 }, (_, i) => ({ conversation_id: i + 1, ...bulk })));
  await Message.bulkCreate(Array.from({ length: 30 }, (_, i) => ({ conversation_id: i + 1, ...incoming })));
  await Message.bulkCreate([
    { conversation_id: 1001, ...bulk },
    { conversation_id: 1001, direction: 'outbound', message_type: 'text', sent_at: old },
    { conversation_id: 1002, ...bulk },
    { conversation_id: 1002, direction: 'outbound', message_type: 'event', sent_at: replyAt },
    { conversation_id: 1003, ...incoming },
    ...Array.from({ length: 8 }, () => ({ conversation_id: 1001, ...bulk })),
  ]);
  await Link.bulkCreate([{ clinic_id: 56, canonical_id: 1002, conversation_id: 1003 }]);
  const makeQuery = linkedHistory => ({
    where: { clinic_id: 56 },
    attributes: { include: [[Sequelize.literal(quickChatActivitySql({ linkedHistory })), 'quickchat_activity_at']] },
    having: Sequelize.literal('`quickchat_activity_at` IS NOT NULL'),
    order: [[Sequelize.literal('`quickchat_activity_at`'), 'DESC'], ['id', 'ASC']],
    subQuery: false, raw: true,
  });
  const first = await Conversation.findAll({ ...makeQuery(false), limit: 20 });
  const next = await Conversation.findAll({ ...makeQuery(false), limit: 20, offset: 20 });
  assert.equal(first.length, 20);
  assert.deepEqual(next.map(row => row.id), [21,22,23,24,25,26,27,28,29,30,1003,1001]);
  assert.equal(new Date(next.at(-1).quickchat_activity_at).toISOString(), old.toISOString());
  const withPreviews = await Conversation.findAll({ ...makeQuery(true), raw: false,
    where: { id: [1, 1001], clinic_id: 56 },
    include: [{ model: Message, as: 'messages', separate: true, limit: 6,
      where: Sequelize.literal(`NOT ${filteredMessageSql('Message')}`) }],
  });
  assert.deepEqual(withPreviews.map(row => row.messages.map(message => message.direction)), [['inbound'], ['outbound']]);
  assert.ok(await Conversation.findOne({ where: { id: 99, clinic_id: 56 } }), 'a direct search can reach an unanswered campaign');
  const [canonical] = await Conversation.findAll({ ...makeQuery(true), where: { id: 1002, clinic_id: 56 } });
  assert.equal(new Date(canonical.quickchat_activity_at).toISOString(), replyAt.toISOString());
  const identity = require('../../services/whatsappContactIdentity.service');
  const resolve = (ids, clinics) => identity.canonicalListIds(ids, clinics,
    async (query, values) => (await sql.query(query, { replacements: values }))[0]);
  assert.deepEqual(await resolve([1003, 1002], [56]), [1002]);
  assert.deepEqual(await resolve([1003], [57]), []);
  const changed = () => Conversation.findAll({ ...makeQuery(true), where: { clinic_id: 56, id: [99, 100] } });
  assert.deepEqual(await changed(), [], 'no bulk-only rows are transmitted');
  await Conversation.update({ lead_id: 14, patient_id: 9 }, { where: { id: 1 } });
  await Conversation.update({ lead_id: 18 }, { where: { id: [99, 1003] } });
  const leadPage = (linkedHistory, offset) => Conversation.findAll({ ...makeQuery(linkedHistory), offset, limit: 1,
    where: { clinic_id: 56, id: [1, 2, 99, 1002], [Sequelize.Op.and]: Sequelize.literal(quickChatHasLeadSql({ linkedHistory })) } });
  assert.deepEqual((await leadPage(true, 0)).map(row => row.id), [1], 'a reactivated patient remains a lead');
  assert.deepEqual((await leadPage(true, 1)).map(row => row.id), [1002], 'a lead on a verified alias appears once on its canonical thread');
  assert.deepEqual(await leadPage(true, 2), [], 'a patient or contact without a lead and an unanswered mass send are hidden before pagination');
  assert.deepEqual(await leadPage(false, 1), [], 'works without the optional linked histories table');
  await Message.create({ ...incoming, conversation_id: 99 });
  assert.deepEqual((await changed()).map(row => row.id), [99], 'a reply admits only its conversation');
  await Link.update({ clinic_id: 57 }, { where: { canonical_id: 1002 } });
  assert.equal((await Conversation.findAll({ ...makeQuery(true), where: { id: 1002, clinic_id: 56 } })).length, 0);
  assert.deepEqual((await leadPage(true, 1)).map(row => row.id), [99], 'a reply admits a linked lead, a different clinic cannot supply its link');

  const withdrawal = await Message.create({ ...incoming, conversation_id: 100 });
  const notice = { direction: 'outbound', message_type: 'event', sent_at: replyAt, metadata: {
    source: 'marketing_opt_out', reason: 'marketing_opt_out', inbound_message_id: withdrawal.id,
  } };
  await Message.create({ ...notice, conversation_id: 100 });
  assert.deepEqual((await changed()).map(row => row.id), [99], 'a historical marked opt-out does not count as a reply');
  await Message.create({ ...incoming, conversation_id: 101, metadata: { bulk_whatsapp_opt_out: { applied: true } } });
  await Message.create({ ...incoming, conversation_id: 102, metadata: { bulk_whatsapp_opt_out: { applied: false } } });
  const actualReply = await Message.create({ ...incoming, conversation_id: 100, sent_at: new Date(+replyAt + 1000) });
  const list = await Conversation.findAll({ ...makeQuery(true), raw: false, where: { clinic_id: 56, id: [100, 101, 102] },
    include: [{ model: Message, as: 'messages', separate: true, limit: 6,
      where: Sequelize.literal(`NOT ${filteredMessageSql('Message')}`) }] });
  assert.deepEqual(list.map(row => row.id), [100, 102], 'only verified opt-outs disappear');
  assert.deepEqual(list[0].messages.map(message => message.id), [actualReply.id]);
  assert.equal(await Message.count({ where: { conversation_id: 100 } }), 4, 'the full chat retains both opt-out entries');
  await Message.create({ ...notice, conversation_id: 102 });
  assert.equal((await Conversation.findAll({ ...makeQuery(true), where: { id: 102, clinic_id: 56 } })).length, 1,
    'a notice cannot hide a reply from another chat');

  const query = async (statement, values) => (await sql.query(statement, { replacements: values }))[0];
  await Link.update({ clinic_id: 56 }, { where: { canonical_id: 1002 } });
  const roots = await Conversation.findAll({ where: { id: [100, 101, 102, 1002] }, raw: true });
  const groups = await identity.inboxHistoryGroups(roots, true, query);
  assert.deepEqual(groups.get(1002).ids, [1002, 1003]);
  const historicalOptOutIds = await identity.inboxHistoricalOptOutIds(groups, query);
  assert.deepEqual(historicalOptOutIds, [withdrawal.id], 'only the exact historical inbound is hidden');
  const previews = await identity.recentMessages(groups, { hideUnansweredBulk: true, historicalOptOutIds, query });
  assert.deepEqual(previews.get(100).map(message => message.id), [actualReply.id]);
  assert.equal(previews.has(101), false, 'a persisted opt-out needs no historical notice');
  assert.equal(previews.get(102)[0].direction, 'inbound', 'an unapplied request is still visible');
  assert.equal(previews.get(1002)[0].conversation_id, 1003, 'a linked reply supplies the preview');
  const unfiltered = await identity.recentMessages(groups, { query });
  assert.ok(unfiltered.get(100).some(message => message.id === withdrawal.id));
  assert.equal((await identity.inboxHistoryGroups(roots, false, query)).get(1002).ids.length, 1);
}));
