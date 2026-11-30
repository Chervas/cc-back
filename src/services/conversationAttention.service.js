'use strict';

const { canUserAccessFeature } = require('../lib/access-policy');
const { refreshAfterCommit } = require('./leadAssistantHandoff.service');
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };
const openStates = ['active', 'human', 'unassigned', 'operator'];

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

function present(session, data, people, names, actor, canManage) {
  const assigned = session.state === 'operator' ? Number(data.assistantOperator?.actorId) || null : null;
  const attention = data.conversationAttention || {};
  const director = people.director || (!people.reception.length && names.has(people.designated) ? people.designated : null);
  const directed = (attention.destination || (people.director ? 'patient_director' :
    people.reception.length ? 'reception' : director ? 'designated_staff' : 'unassigned'));
  const pending = ['human','unassigned'].includes(session.state);
  const isDirector = !!director && (pending ? ['patient_director','designated_staff'].includes(directed) : assigned === director);
  const holder = session.state === 'active' ? 'assistant' : pending ? 'pending' :
    assigned ? 'person' : 'reception';
  const isMine = assigned === actor;
  const requester = session.state === 'operator' && Number(attention.requester) || null;
  const label = id => names.get(id) || null;
  const recipient = pending && attention.recipientIds?.length ? Number(attention.recipientIds[0]) : director;
  const targetName = isDirector ? label(recipient) : null;
  const acceptor = isDirector ? recipient === actor :
    (directed === 'unassigned' || people.reception.includes(actor) || !people.reception.length);
  const actions = [];
  if (canManage) {
    if (holder === 'assistant' || (holder === 'pending' && acceptor) ||
        (holder === 'reception' && (!people.reception.length || people.reception.includes(actor)))) actions.push('take');
    else if (isMine) {
      if (requester && label(requester)) actions.push('accept');
      else if (assigned !== director && director) actions.push('director');
      else if (people.reception.some(id => id !== actor)) actions.push('reception');
    } else if (assigned && !requester) actions.push('request');
  }
  return { state: session.state, holder, mine: isMine, director: isDirector,
    name: pending ? targetName : label(assigned), directorName: label(director),
    unassigned: pending && directed === 'unassigned', reason: pending ? attention.reason || 'help' : null, requestedBy: label(requester),
    requestMine: !!requester && requester === actor, actions,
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
  const ids = [people.director, people.designated, data.assistantOperator?.actorId, data.conversationAttention?.requester, ...(data.conversationAttention?.recipientIds || [])]
    .map(Number).filter(id=>id>0);
  const rows = ids.length ? await db.Usuario.findAll({ where: { id_usuario: [...new Set(ids)], estado_cuenta: 'activo' },
    attributes: ['id_usuario','nombre'], raw: true, transaction }) : [];
  const names = new Map(rows.map(r=>[Number(r.id_usuario),r.nombre]));
  return { view: present(session,data,people,names,actor,manager || people.director === actor || people.reception.includes(actor) || (!people.director && !people.reception.length && names.has(people.designated) && people.designated === actor)), session, origin, data, people };
}

async function view(db, thread, actor) {
  if (!thread.lead_assistant_state) return null;
  return (await inspect(db,thread,Number(actor)))?.view || null;
}

async function act(db, thread, actor, action, revision, canAccess = canUserAccessFeature) {
  return db.sequelize.transaction(async transaction => {
    const row = await db.Conversation.findOne({ where: { id: thread.id, clinic_id: thread.clinic_id },
      attributes: ['id','clinic_id','patient_id'], transaction, lock: transaction.LOCK.UPDATE });
    const item = row && await inspect(db,row,actor,transaction,true,canAccess);
    if (!item || (revision !== undefined && revision !== item.view.revision)) fail('attention_changed',409);
    if (revision === undefined && action === 'take' && item.view.mine) return item.view;
    if (!item.view.actions.includes(action)) fail('attention_action_unavailable',409);
    const now = new Date();
    const { data, people, origin, session } = item;
    const old = data.conversationAttention || {};
    const next = { ...old, revision: (old.revision || 0) + 1, updatedBy: actor, updatedAt: now.toISOString() };
    let owner = data.assistantOperator || null;
    if (action === 'request') next.requester = actor;
    else {
      const recipient = action === 'take' ? actor : action === 'accept' ? Number(old.requester) :
        action === 'director' ? people.director || people.designated : null;
      if (recipient && recipient !== actor) {
        const read = row.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
        for (const featureKey of [read, ...([people.director, people.designated, ...people.reception].includes(recipient) ? [] : ['leads.manage'])]) {
          if (!await canAccess({actorId:recipient,clinicId:row.clinic_id,featureKey,transaction}))
            fail('attention_recipient_unavailable',409);
        }
      }
      owner = recipient ? { actorId:recipient, at:now.toISOString() } : null;
      Object.assign(next,{ requester:null, destination:recipient ? null : 'reception', reason:null });
      await session.update({state:'operator',updated_at:now},{transaction});
    }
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
module.exports = { view, act, present, assertManualSender };
