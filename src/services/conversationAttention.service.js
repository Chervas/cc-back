'use strict';

const { canUserAccessFeature } = require('../lib/access-policy');
const { isGlobalAdmin } = require('../lib/role-helpers');
const { refreshAfterCommit } = require('./leadAssistantHandoff.service');
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };
const openStates = ['active', 'human', 'unassigned', 'operator'];

function holderUserId(state, operator, destination, firstRecipient) {
  if (state === 'operator') return Number(operator) || null;
  if (state === 'human' && ['patient_director','designated_staff'].includes(destination)) return Number(firstRecipient) || null;
  return null;
}

// Only routing fields leave the database. One indexed lookup per page also
// covers old sessions whose owner lives in the original inbound message.
async function listSessions(db, conversationIds, clinicIds) {
  return db.sequelize.query(`SELECT s.conversation_id, s.clinic_id, s.state,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.assistantOperator.actorId')) AS operatorId,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.conversationAttention.destination')) AS destination,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.conversationAttention.recipientIds[0]')) AS recipientId
    FROM LeadAssistantSessions s
    LEFT JOIN Messages m ON s.state IN ('operator','human') AND m.id=s.origin_message_id
      AND m.conversation_id=s.conversation_id AND m.direction='inbound'
    WHERE s.conversation_id IN (:conversationIds) AND s.clinic_id IN (:clinicIds) AND s.state IN (:states)`,
    { replacements: { conversationIds, clinicIds, states: openStates }, type:db.Sequelize.QueryTypes.SELECT });
}

function directorBadge(session, nativeDirectorId) {
  const owner = holderUserId(session.state, session.operatorId, session.destination, session.recipientId);
  return !!owner && owner === Number(nativeDirectorId);
}

async function directory(db, clinicId, transaction) {
  const activeUser = alias => ({ model: db.Usuario, as: alias, required: true,
    where: { estado_cuenta: 'activo' }, attributes: [] });
  const [setting, clinic, reception] = await Promise.all([
    db.PatientDirectionSetting.findOne({ where: { clinic_id: clinicId }, include: [activeUser('director')],
      attributes: ['director_user_id'], raw: true, transaction }),
    db.Clinica.findByPk(clinicId, { attributes: ['configuracion'], raw: true, transaction }),
    db.UsuarioClinica.findAll({ where: { id_clinica: clinicId, rol_clinica: 'personaldeclinica',
      estado_invitacion: 'aceptada', subrol_clinica: 'Recepción / Comercial ventas' },
      include: [activeUser('Usuario')], attributes: ['id_usuario'], raw: true, transaction }),
  ]);
  const native = setting && await db.PatientDirectionProfile.findOne({ where: {
    user_id: setting.director_user_id, is_active: true }, attributes: ['user_id'], raw: true, transaction });
  return { director: Number(native?.user_id) || null, reception: reception.map(row => Number(row.id_usuario)),
    designated: Number(clinic?.configuracion?.leadAssistantHandoffUserId) || null };
}

// Use the clinic role to distinguish namesakes. Staff with the same name and
// role also need a surname (or their account number if the full names match).
function attentionParticipants(rows, people) {
  const groups = new Map();
  for (const row of rows) {
    const id = Number(row.id_usuario);
    const role = id === people.director ? 'director'
      : people.reception.includes(id) ? 'reception' : isGlobalAdmin(id) ? 'admin' : 'team';
    const name = row.nombre.trim();
    const key = name.toLocaleLowerCase('es');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id, name, fullName: [name, row.apellidos?.trim()].filter(Boolean).join(' '), role });
  }
  const participants = new Map();
  for (const group of groups.values()) {
    for (const person of group) {
      const peers = group.filter(other => other.id !== person.id && other.role === person.role);
      let name = person.name;
      if (peers.length) {
        name = person.fullName;
        if (peers.some(other => other.fullName.localeCompare(name, 'es', { sensitivity: 'base' }) === 0)) name += ' #' + person.id;
      }
      participants.set(person.id, { name, role: person.role, qualifier: group.length > 1 ? person.role : null });
    }
  }
  return participants;
}

function present(session, data, people, participants, actor, canManage) {
  const assigned = session.state === 'operator' ? Number(data.assistantOperator?.actorId) || null : null;
  const attention = data.conversationAttention || {};
  const director = people.director || (!people.reception.length && participants.has(people.designated) ? people.designated : null);
  const directed = (attention.destination || (people.director ? 'patient_director' :
    people.reception.length ? 'reception' : director ? 'designated_staff' : 'unassigned'));
  const pending = ['human','unassigned'].includes(session.state);
  const holder = session.state === 'active' ? 'assistant' : pending ? 'pending' :
    assigned ? 'person' : 'reception';
  const isMine = !!assigned && assigned === actor;
  const label = id => participants.get(id)?.name || null;
  const namedRecipient = ['patient_director','designated_staff'].includes(directed);
  const ownerId = holderUserId(session.state, assigned, attention.destination, attention.recipientIds?.[0]);
  const actions = [];
  if (canManage) {
    if (!isMine) actions.push('take');
    else {
      if (assigned !== director && director) actions.push('director');
      else if (people.reception.some(id => id !== actor)) actions.push('reception');
    }
  }
  return { state: session.state, holder, mine: isMine, director: participants.get(ownerId)?.role === 'director',
    ...(directed === 'clinic_team' ? {clinicTeam:true} : {}),
    name: label(ownerId), nameRole: participants.get(ownerId)?.qualifier || null,
    directorName: label(director), directorNameRole: participants.get(director)?.qualifier || null,
    unassigned: pending && (session.state === 'unassigned' || directed === 'unassigned' || (namedRecipient && !label(ownerId))),
    reason: pending ? attention.reason || 'help' : null, actions,
    revision: [session.origin_message_id, session.state, attention.revision || 0].join('.') };
}

async function inspect(db, thread, actor, transaction, lock = false, canAccess = canUserAccessFeature) {
  const options = { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) };
  const session = await db.LeadAssistantSession.findOne({ where: { clinic_id: thread.clinic_id,
    conversation_id: thread.id }, ...options });
  if (!session || !openStates.includes(session.state)) return null;
  const origin = await db.Message.findOne({ where: { id: session.origin_message_id, conversation_id: thread.id,
    direction: 'inbound' }, attributes: ['id','metadata'], ...options });
  if (!origin) return null;
  const data = origin.metadata || {};
  const [people, manager] = await Promise.all([directory(db, thread.clinic_id, transaction),
    canAccess({ actorId: actor, clinicId: thread.clinic_id, featureKey: 'leads.manage', transaction })]);
  const ids = [actor, people.director, people.designated, data.assistantOperator?.actorId, ...(data.conversationAttention?.recipientIds || [])]
    .map(Number).filter(id=>id>0);
  const rows = ids.length ? await db.Usuario.findAll({ where: { id_usuario: [...new Set(ids)], estado_cuenta: 'activo' },
    attributes: ['id_usuario','nombre','apellidos'], raw: true, transaction }) : [];
  const participants = attentionParticipants(rows, people);
  return { view: present(session,data,people,participants,actor,manager || people.director === actor || people.reception.includes(actor) || (!people.director && !people.reception.length && participants.has(people.designated) && people.designated === actor)), session, origin, data, people };
}

async function view(db, thread, actor) {
  return (await inspect(db,thread,Number(actor)))?.view || null;
}

async function act(db, thread, actor, action, revision, canAccess = canUserAccessFeature) {
  return db.sequelize.transaction(async transaction => {
    const row = await db.Conversation.findOne({ where: { id: thread.id, clinic_id: thread.clinic_id },
      attributes: ['id','clinic_id','patient_id'], transaction, lock: transaction.LOCK.UPDATE });
    const item = row && await inspect(db,row,actor,transaction,true,canAccess);
    if (!item || (revision !== undefined && revision !== item.view.revision)) fail('attention_changed',409);
    // Previously open clients can submit their old transfer request. A cached
    // acceptance can never take the conversation back from its new holder.
    if (action === 'request') action = 'take';
    if (action === 'accept') fail('attention_changed',409);
    if (revision === undefined && action === 'take' && item.view.mine) return item.view;
    if (revision === undefined && item.view.holder === 'person') fail('attention_changed',409);
    if (!item.view.actions.includes(action)) fail('attention_action_unavailable',409);
    const now = new Date();
    const { data, people, origin, session } = item;
    const old = data.conversationAttention || {};
    const recipient = action === 'take' ? actor : action === 'director' ? people.director || people.designated : null;
    if (recipient && recipient !== actor) {
      const read = row.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
      if (!await canAccess({actorId:recipient,clinicId:row.clinic_id,featureKey:read,transaction}))
        fail('attention_recipient_unavailable',409);
    }
    const owner = recipient ? { actorId:recipient, at:now.toISOString() } : null;
    const next = { ...old, revision:Number(old.revision || 0)+1, updatedBy:actor, updatedAt:now.toISOString(),
      requester:null, recipientIds:[], destination:recipient ? null : 'reception', reason:null };
    await session.update({state:'operator',updated_at:now},{transaction});
    await origin.update({metadata:{...data, assistantOperator:owner, conversationAttention:next}},{transaction});
    refreshAfterCommit(transaction,thread.clinic_id,thread.id,origin.id);
    return (await inspect(db,row,actor,transaction,false,canAccess)).view;
  });
}
// Automatic reminders use their own delivery path. This check is for an
// operator composing a message in QuickChat or Leads.
async function assertManualSender(db, thread, actor, transaction) {
  if (!['whatsapp','instagram','messenger'].includes(thread.channel)) return;
  await db.Conversation.findOne({where:{id:thread.id,clinic_id:thread.clinic_id},attributes:['id'],
    transaction,lock:transaction.LOCK.UPDATE});
  const session = await db.LeadAssistantSession.findOne({ where:{
    clinic_id:thread.clinic_id,conversation_id:thread.id,state:openStates }, attributes:['origin_message_id','state'],
    transaction, lock:transaction.LOCK.UPDATE });
  if (!session) return;
  if (session.state !== 'operator') fail('attention_take_first',409);
  const origin = await db.Message.findOne({where:{id:session.origin_message_id,conversation_id:thread.id},
    attributes:['metadata'],raw:true,transaction,lock:transaction.LOCK.UPDATE });
  if (Number(origin?.metadata?.assistantOperator?.actorId) !== Number(actor)) fail('attention_take_first',409);
}
module.exports = { view, act, present, attentionParticipants, listSessions, directorBadge, assertManualSender };
