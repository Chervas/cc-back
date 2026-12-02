'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataTypes } = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedBookingDurationFixture } = require('./helpers/owned-booking-duration-fixture');
const { attend } = require('../../services/leadAssistantTurn.service');
const { reserve } = require('../../services/leadAssistantReservation.service');

withIsolatedCampaignMysql(async ({ sql, models: db, report }) => {
  const f = await createOwnedBookingDurationFixture({
    sql,
    models: db,
    includePatientScope: true,
    nativePatientModel: true,
    nativeCatalogModel: true,
  });
  for (const name of [
    'JobRequest',
    'LeadIntake',
    'LeadAttributionAudit',
    'Conversation',
    'Message',
    'LeadAssistantSession',
    'LeadAssistantPublication',
    'LeadAssistantDraft',
  ]) {
    db[name] = require('../../../models/' + name.toLowerCase())(sql, DataTypes);
    await db[name].sync();
  }
  const treatment = await db.Tratamiento.create({
    id_tratamiento: 61,
    nombre: 'Valoración de prueba',
    codigo: 'VAL',
    disciplina: 'Ficticia',
    origen: 'clinica',
    activo: true,
    clinica_id: 100,
    clinical_config: {
      catalog_status: 'active',
      booking_profile: f.profile(1, [f.phase('visita', { duration_minutes: 30 })]),
    },
  });
  await db.LeadAssistantPublication.create({
    clinic_id: 100,
    version: 3,
    approved_by: 1,
    approved_at: new Date(),
    fields: {
      tone: 'Cercano',
      context: 'Información comercial',
      guardrails: 'Derivación al equipo',
      booking: 'Servicio de agenda: VAL\nLa valoración es gratuita.',
      promotions: '',
    },
  });
  const reads = [];
  sql.options.logging = (stmt) => {
    if (/\bSELECT\b/i.test(stmt)) reads.push(stmt);
  };
  let sequence = 10;
  const questions = [];
  async function thread(channel, contact) {
    const lead = await db.LeadIntake.create({
      clinica_id: 100,
      nombre: 'Nombre de prueba',
      telefono: channel === 'whatsapp' ? contact : null,
      status_lead: 'nuevo',
    });
    return db.Conversation.create({
      clinic_id: 100,
      channel,
      contact_id: contact,
      last_inbound_at: new Date(),
      lead_id: lead.id,
      ...(channel === 'instagram' ? { social_account_id: 'qa-clinic' } : {}),
    });
  }
  async function enter(
    c,
    text,
    { open = true, send = true, canManage = true, audience = 'leads', version = 3, beforeCheck, expiresAt, ad, campaign, analyze, imageDelivery,
      bookingNow = new Date('2030-01-06T12:00:00Z'), inputTime } = {}
  ) {
    const execution = { id: ++sequence, template_version_id: 51, group_id: 50, created_by: 1 };
    const initial = await db.Message.create({
      conversation_id: c.id,
      direction: 'inbound',
      content: text,
      status: 'sent',
      sent_at: new Date(),
      metadata: {
        [c.channel === 'whatsapp' ? 'assistantInbound' : 'socialLead']: { executionId: execution.id },
      },
    });
    const saved = { decision: { kind: 'interest' }, attemptId: randomUUID() };
    const payload = {
      db,
      execution,
      thread: c,
      entry: {
        messageId: initial.id,
        ...(ad ? {ad} : {}),
        ...(campaign ? {campaign} : {}),
        senderId: c.contact_id,
        accountId: c.social_account_id,
        type: 'dm',
        channel: c.channel,
        ...(inputTime ? {at:inputTime} : {}),
        expiresAt: expiresAt ?? new Date(Date.now() + 3600000).toISOString(),
        text,
      },
      initial,
      saved,
      rule: { version, audience },
      analyze: analyze || (() => assert.fail('A booking turn must not send identities or calendar records to a model.')),
      recordHandoff: async (scope, prepareReply) => {
        const destination = { recorded: false, destination: 'unassigned' };
        const reply = prepareReply?.(destination);
        if (!reply) return destination;
        await db.LeadAssistantSession.update({ state: 'unassigned' }, { where: { conversation_id: scope.conversationId } });
        return { ...destination, reply: { ...reply, state: 'unassigned' } };
      },
      blockReason: async () => null,
      bookingOptions: {
        mayBook: async () => {
          if (beforeCheck) await beforeCheck();
          return canManage;
        },
        capabilities: f.capabilities,
        now: bookingNow,
        book: (args) =>
          reserve({
            ...args,
            visitManager: { prepareBirth: async () => null },
            enqueueSignals: async () => {},
          }),
      },
      social: {
        replyWithPromotionImage:imageDelivery,
        availability: async () => ({ dm: { available: open } }),
        reply: async (current, cmd) => {
          if (
            send &&
            !(await db.Message.count({
              where: { conversation_id: current.id, automation_delivery_key: cmd.attemptId },
            }))
          ) {
            await db.Message.create({
              conversation_id: current.id,
              automation_delivery_key: cmd.attemptId,
              direction: 'outbound',
              content: cmd.text,
              status: 'sent',
              metadata: { source: 'automations_v2', execution_id: execution.id },
            });
            questions.push(cmd.text);
          }
          return { outcome: send ? 'sent' : 'blocked' };
        },
      },
    };
    const run = () => attend(payload);
    const result = await run();
    return { result, initial, run, booking: async () => (await initial.reload()).metadata.assistantBooking };
  }
  const previewState = {};
  const balances = () => Promise.all([db.CitaPaciente, db.Paciente, db.LeadIntake, db.Conversation, db.Message, db.JobRequest].map(model => model.count()));
  const beforePreview = await balances();
  const previewFields = {booking:'Servicio de agenda: VAL\nPide el correo electrónico.', promotions:'', context:'Valoraciones', guardrails:'',tone:'Cercano'};
  async function previewBooking(text, messageId) {
    return require('../../services/leadAssistantBooking.service').processTurn({
      db,thread:{clinic_id:100,channel:'instagram'},scope:{originMessageId:1,messageId,version:3},entry:{type:'dm',text,messageId},
      fields:previewFields,offer:null,previousAnswer:previewState.booking?.reply,execution:{created_by:1},preview:previewState,availability:async()=>true,
      mayBook:async()=>true,blockReason:async()=>null,capabilities:f.capabilities,now:new Date('2030-01-06T12:00:00Z'),
      book:()=>assert.fail('preview must not enter reservation'),
    });
  }
  await previewBooking('Quiero reservar para el 2030-01-07',1);assert.equal(previewState.booking.stage,'offered');
  await previewBooking('La primera',2);assert.equal(previewState.booking.stage,'contact');
  await previewBooking('Ana Prueba, +34600000001, ana@example.invalid',3);assert.equal(previewState.booking.stage,'confirm');
  const simulated=await previewBooking('Confirmo',4);assert.match(simulated.reply,/Tu cita ha quedado reservada/);
  assert.equal(previewState.booking.stage,'booked');assert.deepEqual(await balances(),beforePreview);
  const a = await thread('whatsapp', '+34600123451'),
    b = await thread('whatsapp', '+34600123452');
  const first = await enter(a, 'Quiero reservar para el 2030-01-07');
  const start = await first.booking();
  assert.equal(start.stage, 'offered');
  assert.equal(start.slots.length, 3);
  assert.equal(await db.CitaPaciente.count(), 0);
  const same = await enter(b, '¿Tienes huecos el 2030-01-07?');
  assert.equal((await same.booking()).slots[0].start, start.slots[0].start);
  const pick = await enter(a, 'La primera');
  assert.equal((await pick.booking()).stage, 'confirm');
  assert.equal(await db.CitaPaciente.count(), 0);
  const fee = await enter(a, 'tiene precio?');
  const waiting = await fee.booking();
  assert.equal(waiting.stage, 'confirm');
  assert.equal(waiting.selected, (await pick.booking()).selected);
  assert.match(waiting.reply, /valoración es gratuita/);
  const clarified = await enter(a, 'no, la cita digo');
  assert.match((await clarified.booking()).reply, /cita de valoración es gratuita/);
  assert.equal(await db.CitaPaciente.count(), 0);
  const yes = await enter(a, 'Sí, confirmo');
  const confirmed = await yes.booking();
  assert.equal(confirmed.stage, 'booked', JSON.stringify(yes.result));
  await yes.run();
  assert.equal((await a.reload()).patient_id, confirmed.patientId);
  const again = await enter(a, 'Confirmo la 1');
  assert.equal(again.result.reason, 'assistant_audience_excluded');
  const appointment = await db.CitaPaciente.findByPk(confirmed.appointmentId);
  assert.equal(appointment.source_system, 'quickchat_assistant');
  assert.equal(appointment.lead_intake_id, a.lead_id);
  assert.equal(+appointment.inicio, Date.parse(start.slots[0].start));
  assert.equal(appointment.tratamiento_id, treatment.id_tratamiento);
  assert.equal((await db.LeadIntake.findByPk(a.lead_id)).status_lead, 'citado');
  const late = await enter(b, 'Confirmo la 1');
  const alternatives = await late.booking();
  assert.equal(alternatives.stage, 'offered');
  assert.match(alternatives.reply, /ocupar/);
  assert(!alternatives.slots.some((s) => s.start === start.slots[0].start));
  assert.equal(await db.CitaPaciente.count(), 1);
  const c = await thread('instagram', 'qa-social-person');
  await enter(c, '¿Tenéis disponibilidad el 2030-01-08?');
  await enter(c, 'La segunda');
  const number = await enter(c, '+34 600123453');
  assert.equal((await number.booking()).stage, 'confirm');
  assert.equal(await db.CitaPaciente.count(), 1);
  const closed = await enter(c, 'Sí', { open: false });
  assert.equal(closed.result.reason, 'reply_unavailable');
  assert.equal(await db.CitaPaciente.count(), 1);
  const ig = await enter(c, 'Confirmo la 2');
  assert.equal((await ig.booking()).stage, 'booked');
  assert.equal(await db.CitaPaciente.count(), 2);
  assert.equal((await db.LeadIntake.findByPk(c.lead_id)).status_lead, 'citado');
  assert(questions.slice(0, 1)[0].includes('asistente de IA'));
  assert(questions.some((q) => q.includes('09:00')));
  const d = await thread('whatsapp', '+34600123454');
  const denied = await enter(await thread('whatsapp', '+34600200181'), '¿Me puedes dar una cita para el 2030-01-09?', {
    canManage: false,
    audience: 'all',
  });
  assert.match(denied.result.reason, /handoff/);
  const offered = await enter(d, 'Quiero reservar el 2030-01-09', { audience: 'all' });
  assert.equal((await offered.booking()).stage, 'offered');
  const expired = await enter(d, 'Confirmo la 1', { audience: 'all', expiresAt: 'invalido' });
  assert.equal(expired.result.reason, 'reply_unavailable');
  let arrivals = 0,
    release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const beforeCheck = async () => {
    if (++arrivals === 2) release();
    await ready;
  };
  const simultaneous = await Promise.all(
    ['Confirmo la 1', 'Confirmo la 2'].map((text) => enter(d, text, { audience: 'all', beforeCheck }))
  );
  const receipts = await Promise.all(simultaneous.map((x) => x.booking()));
  assert.equal(receipts[0].stage, 'booked');
  assert.equal(receipts[1].stage, 'booked');
  assert.equal(receipts[0].appointmentId, receipts[1].appointmentId);
  assert.equal(receipts[0].selected, receipts[1].selected);
  assert.equal(await db.CitaPaciente.count(), 3);
  assert.equal(await db.JobRequest.count({ where: { type: 'lead_assistant_appointment_created' } }), 3);
  // Both contacts see the exact same slot before either confirms.
  const contenders = await Promise.all(
    ['+34600123457', '+34600123458'].map(phone => thread('whatsapp', phone))
  );
  const proposals = await Promise.all(
    contenders.map(contact => enter(contact, 'Quiero reservar el 2030-01-10 a las 09:00'))
  );
  const [left, right] = await Promise.all(proposals.map(proposal => proposal.booking()));
  assert.equal(left.slots.length, 1);
  const chosen = left.slots[0];
  assert.equal(chosen.start, right.slots[0].start);
  let readyCount = 0;
  let bothReady;
  const confirming = new Promise(resolve => { bothReady = resolve; });
  const meet = async () => {
    if (++readyCount === 2) bothReady();
    await confirming;
  };
  const contest = await Promise.all(
    contenders.map(contact => enter(contact, 'Confirmo la primera', { beforeCheck: meet }))
  );
  const outcomes = await Promise.all(contest.map(item => item.booking()));
  assert.deepEqual(outcomes.map(item => item.stage).sort(), ['booked', 'offered']);
  const replacement = outcomes.find(item => item.stage === 'offered');
  assert.match(replacement.reply, /otro día|otros días/);
  assert(replacement.slots.length > 0);
  for (const slot of replacement.slots) {
    assert(slot.local.slice(0, 10) > '2030-01-10');
    assert.equal(slot.local.slice(11, 16), '09:00');
    assert.equal(slot.doctorId, chosen.doctorId);
  }
  assert.equal(await db.CitaPaciente.count(), 4);
  assert.equal(await db.CitaPaciente.count({
    where: { inicio: new Date(chosen.start), doctor_id: chosen.doctorId },
  }), 1);
  assert.equal(await db.JobRequest.count({ where: { type: 'lead_assistant_appointment_created' } }), 4);
  const hooks = [];
  const worker = require('../../services/leadAssistantAppointmentEvents.service');
  const event = (
    await db.JobRequest.findOne({
      where: { type: 'lead_assistant_appointment_created' },
      order: [['id', 'ASC']],
    })
  ).payload;
  const dependencies = {
    events: {
      emitAppointmentSocketEvent: () => hooks.push('agenda'),
      prepareConsent: () => hooks.push('consent'),
    },
    refresh: () => hooks.push('chat'),
    runtime: {
      enqueueExecutionForCita: (_, x) => hooks.push(x.event_name),
      syncScheduledTriggersForCita: () => hooks.push('scheduled'),
    },
    managed: { managedVisit: () => null },
    direction: { handleAppointmentChange: () => hooks.push('direction') },
  };
  assert.deepEqual(await worker.dispatch(db, { ...event, clinicId: 200 }, dependencies), {
    skipped: 'source_changed',
  });
  assert.equal(hooks.length, 0);
  assert.deepEqual(await worker.dispatch(db, event, dependencies), { processed: true });
  assert.deepEqual(hooks, ['agenda', 'chat', 'appointment_created', 'scheduled', 'consent', 'direction']);
  const impostor = await thread('instagram', 'test-other-social');
  await enter(impostor, 'Me gustaría una cita el 2030-01-10');
  await enter(impostor, 'La primera');
  await enter(impostor, '+34 600123451');
  const review = await enter(impostor, 'Sí');
  assert.match(review.result.reason, /handoff/);
  assert.equal((await impostor.reload()).patient_id, null);
  assert.equal(await db.CitaPaciente.count(), 4);
  const policy = 'Mucha gente falla, por lo que a los leads, los citamos doblandolso a la misma hora siempre y cuando no haya una cita ya agendada a esa que no sea un lead. (Doblando es 2 a la vez como mucho)';
  const { allowsLeadPair } = require('../../services/leadAssistantOverlap.service');
  assert(allowsLeadPair(policy));
  assert(allowsLeadPair('Se permite montar dos leads a la misma hora. Si hay una cita de paciente, se respeta.'));
  for (const text of ['', '¿Podemos doblar los leads?', 'Nunca se permite doblar leads.', 'No se puede montar otra cita con un lead.', 'Explica a los leads que buscaremos hora.']) assert.equal(allowsLeadPair(text), false, text);
  const originalPub = await db.LeadAssistantPublication.findOne({ where: { clinic_id: 100, version: 3 } });
  await db.LeadAssistantPublication.create({ clinic_id: 100, version: 4, approved_by: 1, approved_at: new Date(),
    fields: { ...originalPub.fields, allowLeadAppointmentOverlap: true } });
  const pairDay = '2030-01-11', testDate = '2030-01-14', patientDate = '2030-01-15', blockedDate = '2030-01-16', movedDate = '2030-01-17';
  const clockDays = ['2030-01-10', '2030-01-10', '2030-01-10', '2030-01-12', '2030-01-12', '2030-01-12',
    '2030-01-14', '2030-01-14', '2030-01-15', '2030-01-15', '2030-01-15', '2030-01-16'];
  const extra = await Promise.all(clockDays.map((_, i) => thread('whatsapp', '+346001235' + String(i).padStart(2, '0'))));
  const withPair = (c, text, options) => enter(c, text, { version: 4,
    bookingNow: new Date(clockDays[extra.indexOf(c)] + 'T12:00:00Z'), ...options });
  const ask = date => 'Quiero reservar el ' + date + ' a las 09:00';
  const save = c => withPair(c, 'Confirmo la primera');
  const freeProposals = await Promise.all(extra.slice(0, 2).map(c => withPair(c, ask(pairDay))));
  const freeSlot = (await freeProposals[0].booking()).slots[0];
  assert.equal((await freeProposals[1].booking()).slots[0].start, freeSlot.start);
  assert.equal((await (await save(extra[0])).booking()).stage, 'booked');
  const firstPeer = await db.CitaPaciente.findOne({where:{lead_intake_id:extra[0].lead_id}});
  for (const estado of ['pendiente', 'info_enviada', 'recordatorio_confirmado']) {
    await firstPeer.update({estado});
    assert.equal((await (await withPair(extra[2], ask(pairDay))).booking()).stage, 'service');
  }
  await firstPeer.update({estado:'recordatorio_enviado'});
  assert.equal((await (await save(extra[1])).booking()).stage, 'booked', 'Tomorrow can be shared after the reminder is sent');
  assert.equal(await db.CitaPaciente.count({ where: { inicio: new Date(freeSlot.start) } }), 2);
  assert.equal((await (await withPair(extra[2], ask(pairDay))).booking()).stage, 'service');
  // A first visit scheduled outside Cleo is also a lead appointment.
  const manualOffer = await (await withPair(extra[3], ask(testDate))).booking();
  const requested = manualOffer.slots[0];
  const leadAppointment = await db.CitaPaciente.create({
    clinica_id: 100, paciente_id: confirmed.patientId, tratamiento_id: treatment.id_tratamiento,
    doctor_id: requested.doctorId, instalacion_id: requested.roomId, inicio: new Date(requested.start),
    fin: new Date(requested.end), estado: 'info_confirmada', tipo_cita: 'primera_sin_trat', lead_intake_id: extra[4].lead_id,
  });
  await db.LeadIntake.update({ call_outcome_appointment_id: leadAppointment.id_cita }, { where: { id: extra[4].lead_id } });
  assert.equal((await (await withPair(extra[5], ask(testDate))).booking()).stage, 'service');
  await leadAppointment.update({estado:'info_enviada'});
  assert.equal((await (await withPair(extra[5], ask(testDate))).booking()).slots[0].start, requested.start,
    'The day after tomorrow can be shared after appointment details are sent');
  await leadAppointment.update({estado:'info_confirmada'});
  assert.equal((await (await save(extra[5])).booking()).stage, 'offered', 'A confirmation after the offer rules out sharing');
  assert.equal(await db.CitaPaciente.count({ where: { inicio: new Date(requested.start) } }), 1);
  await leadAppointment.update({estado:'info_enviada'});
  await withPair(extra[5], ask(testDate));
  const results = await Promise.all([extra[3], extra[5]].map(save));
  assert.deepEqual((await Promise.all(results.map(item => item.booking()))).map(item => item.stage).sort(), ['booked', 'offered']);
  assert.equal(await db.CitaPaciente.count({ where: { inicio: new Date(requested.start) } }), 2);
  // A subsequent non-lead appointment can block part of the requested visit.
  const before = (await (await withPair(extra[6], ask(patientDate))).booking()).slots[0];
  const normal = await db.CitaPaciente.create({
    clinica_id: 100, paciente_id: confirmed.patientId, tratamiento_id: treatment.id_tratamiento,
    doctor_id: before.doctorId, instalacion_id: before.roomId, inicio: new Date(+new Date(before.start) + 15 * 60000),
    fin: new Date(before.end), estado: 'pendiente', tipo_cita: 'continuacion', lead_intake_id: extra[4].lead_id,
  });
  assert.equal((await (await save(extra[6])).booking()).stage, 'offered');
  await normal.update({ inicio: new Date(before.start), tipo_cita: 'primera_con_trat', lead_intake_id: null });
  assert.equal((await (await withPair(extra[7], ask(patientDate))).booking()).stage, 'service');
  const availableBeforeBlock = (await (await withPair(extra[8], ask(blockedDate))).booking()).slots[0];
  const manualValues = { clinica_id: 100, paciente_id: confirmed.patientId, tratamiento_id: treatment.id_tratamiento,
    doctor_id: availableBeforeBlock.doctorId, instalacion_id: availableBeforeBlock.roomId,
    inicio: new Date(availableBeforeBlock.start), fin: new Date(availableBeforeBlock.end), estado: 'recordatorio_enviado',
    tipo_cita: 'primera_sin_trat', lead_intake_id: extra[9].lead_id };
  const manualLead = await db.CitaPaciente.create(manualValues);
  const roomBlock = await db.InstalacionBloqueo.create({ instalacion_id: manualValues.instalacion_id,
    fecha_inicio: manualValues.inicio, fecha_fin: manualValues.fin, motivo: 'Bloqueo de prueba' });
  assert.equal((await (await withPair(extra[10], ask(blockedDate))).booking()).stage, 'service');
  await roomBlock.destroy();
  const conflictingPatient = await db.CitaPaciente.create({ ...manualValues, lead_intake_id: null,
    inicio: new Date(+manualValues.inicio + 15 * 60000), tipo_cita: 'continuacion' });
  assert.equal((await (await save(extra[8])).booking()).stage, 'offered');
  await conflictingPatient.destroy();
  await db.LeadAttributionAudit.create({ lead_intake_id: extra[9].lead_id, attribution_steps: {
    type: 'lead_patient_context_v1', lead_patient_context_v1: { relationship: 'existing_patient' } } });
  assert.equal((await (await withPair(extra[10], ask(blockedDate))).booking()).stage, 'service');
  await manualLead.update({estado:'reprogramada',inicio:new Date(+manualValues.inicio+86400000),fin:new Date(+manualValues.fin+86400000)});
  assert.equal((await (await withPair(extra[10], ask(blockedDate))).booking()).stage, 'offered');
  assert.equal((await (await withPair(extra[11], ask(movedDate))).booking()).stage, 'service');
  await manualLead.update({ estado: 'cancelada' });
  assert.equal((await (await withPair(extra[11], ask(movedDate))).booking()).stage, 'offered');
  const secondInPair = await db.CitaPaciente.findOne({ where: { lead_intake_id: extra[1].lead_id } });
  assert.equal(secondInPair.import_metadata.source_quickchat_assistant.shared_lead_slot, true);
  assert(
    !reads.some((s) =>
      /\b(?:HistoriasClinicas|DocumentsPaciente|DocumentosPaciente|ClinicalDocuments|ClinicalHistoryEntries)\b/i.test(
        s
      )
    )
  );
  const patientReads = reads.filter((s) => /FROM\s+`Pacientes`/i.test(s));
  assert(patientReads.length > 0);
  for (const s of patientReads)
    assert(
      !/\b(?:dni|fecha_nacimiento|foto_perfil|historia_clinica|observaciones|peso|email)\b/i.test(
        s.split(/\bFROM\s/i)[0]
      ),
      'La comprobación de identidad debe leer únicamente los identificadores administrativos permitidos.'
    );
  await db.LeadAssistantPublication.create({clinic_id:100,version:6,approved_by:1,approved_at:new Date(),
    fields:{...originalPub.fields,booking:'Servicio de agenda: VAL\nPide correo electrónico para el recordatorio.'}});
  const known = await thread('instagram','contacto-qa-con-datos');
  await db.LeadIntake.update({email:'anterior@example.org',telefono:'+34600223995'},{where:{id:known.lead_id}});
  const oneOption = await enter(known,'Quiero reservar el 2030-01-18 a las 09:00',{version:6});
  assert.equal((await oneOption.booking()).slots.length,1);
  assert.match(questions.at(-1),/¿Te viene bien/);
  const acceptedTime = await enter(known,'Sí',{version:6});
  const knownDetails = await acceptedTime.booking();
  assert.equal(knownDetails.stage,'confirm');
  assert.equal(knownDetails.contact.email,'anterior@example.org');
  assert.doesNotMatch(questions.at(-1),/correo|móvil|Valoración de prueba/);
  const expiredCatalogue = [
    '## Vigencia', 'Ficha revisada el **01/02/2001**.',
    '- **Bono de ejemplo.** La compra promocional termina el **28/02/2001**. Los bonos comprados se pueden canjear hasta el **31/12/2099** con valoración previa.',
    '### Bonos', '| Tratamiento | Precio | Imagen |','|---|---|---|',
    '| Bono de ejemplo | 29 € | [Foto](https://media.example.com/vieja.jpg) |',
  ].join('\n');
  await db.LeadAssistantPublication.create({ clinic_id:100,version:5,approved_by:1,approved_at:new Date(),
    fields:{...originalPub.fields,promotions:expiredCatalogue} });
  const saleThread=await thread('whatsapp','+34600223993');
  const beforeSale=await db.CitaPaciente.count();
  const expiredReply=await enter(saleThread,'Quiero reservar el Bono de ejemplo',{version:5});
  assert.equal(expiredReply.result.reason,'sale_ended');
  assert.match(questions.at(-1),/28 de febrero de 2001/);
  assert.doesNotMatch(questions.at(-1),/29 €|https:/);
  assert.equal(await expiredReply.booking(),undefined);
  const redeemReply=await enter(await thread('whatsapp','+34600223994'),'Ya compré el Bono de ejemplo, ¿puedo canjearlo?',{version:5});
  assert.equal(redeemReply.result.reason,'sale_ended');
  assert.match(questions.at(-1),/31\/12\/2099.*valoración previa/);
  assert.equal(await db.CitaPaciente.count(),beforeSale);
  // Exercise the public simulation service and the actual QuickChat worker entry point.
  // They see the same configuration, appointment catalogue, free slots and contact facts.
  const fields = {...originalPub.fields, booking:'Servicio de agenda: VAL\nOfrece dos alternativas. Pide correo electrónico para el recordatorio.',
    promotions:'C01-01 · Cuidado de rostro y cuello\nPrecio: 35 €.\nObjetivo del tratamiento: Cuidar el aspecto de la piel.\nQué se hace: Se limpia la zona.\nImagen: https://media.example.com/rostro.jpg'};
  await db.LeadAssistantPublication.create({clinic_id:100,version:7,approved_by:1,approved_at:new Date(),fields});
  await db.LeadAssistantDraft.create({clinic_id:100,version:7,updated_by:1,updated_at:new Date(),fields});
  const liveInputs = [], trialInputs = [];
  function model(inputs) {
    return async request => {
      const data = JSON.parse(request.inputText);
      inputs.push({data,prompt:request.prompt,systemPrompt:request.systemPrompt,group:request.groupId,clinic:request.clinicId});
      if (data.userText === 'INFO') return {reply:'La promoción cuesta 35 €.',imageId:data.promotion.images[0].id};
      if (/contestando/i.test(data.userText)) return {reply:'La promoción no describe una reducción del cuello. ¿Quieres que te mire horarios?'};
      return {reply:'La información de la promoción no indica que reduzca el volumen del cuello.'};
    };
  }
  const simulator = require('../../services/leadAssistantSimulator.service').create({
    db,analyze:model(trialInputs),recipients:async () => ({destination:'unassigned'}),
    booking:args => require('../../services/leadAssistantBooking.service').processTurn({...args,mayBook:async () => true,
      now:new Date('2030-01-06T12:00:00Z'),capabilities:f.capabilities,book:() => assert.fail('simulation attempted a write')}),
  });
  const sample = await simulator.start(100,1);
  assert.equal(sample.approved,true);
  const promotion = sample.promotions[0].key;
  const steps = ['INFO','me va bien para reducir cuello?','no me estás contestando','ok','ok','La segunda','ok','ok','ok',
    'Ana Prueba, +34600223996, ana@example.invalid','Antes de confirmar, ¿para qué sirve?','Sí','Confirmo la cita'];
  const inspect = () => Promise.all([db.CitaPaciente,db.Paciente,db.LeadIntake,db.Conversation,db.Message,
    db.JobRequest,db.LeadAssistantSession].map(m=>m.count()));
  const beforeTrial = await inspect();
  const trial = [];
  for (const message of steps) trial.push(await simulator.turn(100,1,sample.id,{
    id:randomUUID(),channel:'instagram',calendar:'clinic',message,promotion,
  }));
  assert.equal(trial.at(-1).event,'booked');
  assert.match(trial.at(-3).reply,/aspecto de la piel/);
  assert.match(trial.at(-2).reply,/limpia la zona/);
  assert.equal(trial.at(-2).event,'reply');
  assert.equal(trial[0].trace.source,'catalog');
  assert.equal(trial[0].trace.calls.length,0);
  assert.match(trial[0].reply,/35 €/);
  const firstModelAnswer=trial.find(r=>r.trace.calls.length);
  assert.equal(firstModelAnswer.trace.calls[0].prompt,trialInputs[0].prompt);
  assert.equal(trial[3].trace.source,'calendar');
  assert.match(trial[4].reply,/primera hora/);
  assert.match(trial[5].reply,/recordatorio/);
  assert.deepEqual(await inspect(),beforeTrial,'simulation wrote to business data');
  const liveThread = await thread('instagram','qa-parity-instagram');
  await db.LeadIntake.update({external_source:'quickchat_social',nombre:'qa-parity-instagram'},{where:{id:liveThread.lead_id}});
  await liveThread.update({social_alias:'qa-parity-instagram'});
  const photos = [];
  const parityModel = model(liveInputs);
  for (const [index, message] of steps.entries()) {
    const delivered = await enter(liveThread,message,{version:7,analyze:parityModel,ad:index === 0 ? {title:promotion} : null,
      imageDelivery:async (_,command) => {photos.push(command.selection);return {outcome:'sent'};}});
    if (index === steps.length-2) {
      assert.equal(await db.CitaPaciente.count(),beforeTrial[0],'a yes about the treatment must not book the selected slot');
      assert.equal(await delivered.booking(),undefined);
    }
    if (index === 8) {
      assert.notEqual(delivered.result.outcome,'sent');
      assert.equal(trial[index].reply,'');
      continue;
    }
    assert.equal(delivered.result.outcome,'sent',message);
    assert.equal(questions.at(-1),trial[index].reply,'QuickChat differs from the simulator at: ' + message);
    if (index === 3) assert.equal(trial[index].slots.length,(await delivered.booking()).slots.length);
  }
  assert.deepEqual(liveInputs,trialInputs,'model instructions, offer and conversational memory must be identical');
  assert.equal(photos.length,1);assert.equal(trial[0].image.url,'https://media.example.com/rostro.jpg');
  assert(trial.slice(1).every(r=>!r.image));
  assert.equal(await db.CitaPaciente.count(),beforeTrial[0]+1);
  const returning=await thread('whatsapp','+34600223995');
  await enter(returning,'Hola',{version:7,analyze:async()=>({reply:'¿Qué tratamiento te interesa?',imageId:null})});
  const control=require('../../services/leadAssistantHandoff.service');
  await control.takeConversation(db,returning,1);
  const operatorReply=await db.Message.create({conversation_id:returning.id,direction:'outbound',message_type:'text',sender_id:1,
    content:'El anuncio es de Cuidado de rostro y cuello. ¿Quieres que mire horarios?',status:'delivered',sent_at:new Date()});
  await control.resumeAfterManualReply(db,{clinicId:100,conversationId:returning.id,messageId:operatorReply.id,actorId:1},{canAccess:async()=>true});
  const acceptedInvite=await enter(returning,'Sí',{version:7});
  assert.equal((await acceptedInvite.booking()).stage,'offered');
  // Compare the actual message received by a lead and the public simulator.
  // A colloquial assent only searches the calendar, without creating a visit.
  {
    const relaxed=await simulator.start(100,1);
    const visitor=await thread('instagram','qa-breve-asentimiento');
    const before=await db.CitaPaciente.count();
    for(const [index,message] of ['info','baja el volumen?','bueno'].entries()){
      const trial=await simulator.turn(100,1,relaxed.id,{id:randomUUID(),channel:'instagram',calendar:'clinic',message,promotion});
      const live=await enter(visitor,message,{version:7,ad:index===0?{title:promotion}:null,imageDelivery:async()=>({outcome:'sent'})});
      assert.equal(live.result.outcome,'sent');
      assert.equal(questions.at(-1),trial.reply);
      assert.equal(trial.trace.calls.length,0);
      if(index===1)assert.match(trial.reply,/garantizar.*horarios/);
      if(index===2){
        assert.equal(trial.trace.source,'calendar');assert.equal(trial.slots.length,2);
        assert.equal((await live.booking()).stage,'offered');
      }
    }
    assert.equal(await db.CitaPaciente.count(),before);
  }
  {
    const bundleFields = {...fields, booking:'Servicio de agenda: VAL\nOfrece dos alternativas.',prioritizeEarliestBooking:true,
      promotions:'## Contorno 10\n299 € por 10 citas.\n## Bienestar 4\n120 € por 4 sesiones.'};
    await db.LeadAssistantPublication.create({clinic_id:100,version:9,approved_by:1,approved_at:new Date(),fields:bundleFields});
    const campaign = {campaignId:17,messageId:7001,followsSend:true,options:['rostro','cuerpo'],
      offerText:'Nuestro Programa BS 10 para reducir volumen localizado incluye 10 citas por 299 € en total. ¿Quieres ver las promos de rostro y cuerpo?'};
    const scoped = {version:9,campaign,audience:'all'};
    const caller = await thread('whatsapp','+34600223991');
    await enter(caller,'El programa BS 10 para reducir volumen por 299€',scoped);
    assert.match(questions.at(-1),/299 €.*horarios/);
    const firstTimes=await enter(caller,'Si gracias',scoped);
    assert.equal((await firstTimes.booking()).stage,'offered');
    const friday=await enter(caller,'Sería para grasa localizada en el abdomen y solo puedo viernes por la tarde debido a mis horarios de trabajo',scoped);
    const proposal=await friday.booking();
    assert.equal(proposal?.stage,'offered',questions.at(-1));
    assert.equal(proposal.slots.length,2);
    assert(proposal.slots.every(slot=>slot.local.startsWith('2030-01-11') && slot.local.slice(11,13)>='14'));
    const time=proposal.slots[1].local.slice(11,16);
    const beforeChoice=await db.CitaPaciente.count();
    const chosen=await enter(caller,'A las '+time+' sería perfecto',scoped);
    assert.equal((await chosen.booking())?.stage,'booked',questions.at(-1));
    assert.equal((await chosen.booking()).selected,1);
    await chosen.run();
    assert.equal(await db.CitaPaciente.count(),beforeChoice+1);
    const newcomer=await thread('whatsapp','+34600223993');
    await db.LeadIntake.update({nombre:null},{where:{id:newcomer.lead_id}});
    const initialOffer=await enter(newcomer,'Quiero cita para el programa BS 10',scoped);
    const initialSlots=(await initialOffer.booking()).slots;
    const timeAccepted=await enter(newcomer,'Me quedo con la de las '+initialSlots[0].local.slice(11,16),scoped);
    assert.equal((await timeAccepted.booking()).stage,'contact');
    const contactSupplied=await enter(newcomer,'Lola Ejemplo',scoped);
    assert.equal((await contactSupplied.booking()).stage,'booked',questions.at(-1));
    assert.equal((await contactSupplied.booking()).selected,0);
    // Supervised offers operate on the same persisted slots. Only the delivered
    // text of the verified operator can resume automatic selection.
    const supervised=await thread('whatsapp','+34600223992');
    await enter(supervised,'BS 10',scoped);
    const unsent=await enter(supervised,'Sí, gracias',{...scoped,send:false});
    const pending=await unsent.booking();assert.equal(pending.stage,'offered');
    await control.takeConversation(db,supervised,1);
    const localTimes=require('../../services/leadAssistantCalendar.service').displayOptions(pending.slots,'Europe/Madrid');
    const manualOffer=await db.Message.create({conversation_id:supervised.id,direction:'outbound',message_type:'text',sender_id:1,status:'delivered',
      content:'Para la valoración de Contorno 10 tengo hueco '+localTimes+'. ¿Qué hora te viene mejor?',sent_at:new Date()});
    await control.resumeAfterManualReply(db,{clinicId:100,conversationId:supervised.id,messageId:manualOffer.id,actorId:1},{canAccess:async()=>true});
    const resumedChoice=await enter(supervised,'A las '+pending.slots[0].local.slice(11,16)+' sería perfecto',scoped);
    assert.equal((await resumedChoice.booking())?.stage,'booked',questions.at(-1));
  }
  const handoffTrial = await simulator.start(100,1);
  const handoffText = 'Quiero hablar con una persona';
  const route = await simulator.turn(100,1,handoffTrial.id,{id:randomUUID(),message:handoffText,promotion:''});
  await enter(await thread('instagram','qa-parity-handoff'),handoffText,{version:7});
  assert.equal(route.event,'handoff');assert.equal(route.reply,questions.at(-1));
  const statusThread = await thread('instagram','qa-no-booking-yet');
  const beforeStatus = await db.CitaPaciente.count();
  const noDate = await enter(statusThread,'¿Cuándo has dicho que era mi cita?',{version:7});
  assert.match(questions.at(-1),/todavía no hemos confirmado/);
  assert.equal((await noDate.booking()).stage,'status');
  const choicesAfterStatus = await enter(statusThread,'Sí, por favor',{version:7});
  assert.equal((await choicesAfterStatus.booking()).stage,'offered');
  const repeat = await enter(statusThread,'vale dímelos',{version:7});
  assert.deepEqual((await repeat.booking()).slots,(await choicesAfterStatus.booking()).slots);
  assert.equal(await db.CitaPaciente.count(),beforeStatus);
  // A side question can change the wording of the invitation. The confirmed
  // slot must still use the professional and reason from the offered assessment.
  const eyeFields = {
    ...fields,
    context:[
      '| Tratamiento | Casos | Servicio de primera cita | Profesional |',
      '| --- | --- | --- | --- |',
      '| Neuromoduladores · Líneas de expresión | Valoración de las líneas de expresión | Valoración de prueba | Irene |',
    ].join('\n'),
    booking:fields.booking+'\nServicio de agenda: Tratamiento sintético 4\nPide nombre y un apellido.',
    promotions:'C01-01 · Contorno de ejemplo\n40 €\n\nC01-02 · Higiene facial de ejemplo\n80 €',
  };
  await db.Usuario.update({nombre:'Irene'},{where:{id_usuario:1}});
  await db.LeadAssistantPublication.create({clinic_id:100,version:8,approved_by:1,approved_at:new Date(),fields:eyeFields});
  const expressionThread = await thread('instagram','qa-valoracion-expresion');
  await db.LeadIntake.update({external_source:'quickchat_social',nombre:expressionThread.contact_id},{where:{id:expressionThread.lead_id}});
  await expressionThread.update({social_alias:expressionThread.contact_id});
  const expression = (message, options = {}) => enter(expressionThread,message,{version:8,...options});
  await expression('hola',{ad:{title:'C01-01'}});
  await expression('algo para el cutis?');
  await expression('vale para patas de gallo?');
  await expression('pero tenéis alguna promo?');
  const aside = await expression('vale, pero espera, usais botox?',{analyze:async () => ({
    reply:'En la clínica se valoran neuromoduladores. Si quieres, te busco una primera valoración para patas de gallo.',
  })});
  assert.equal(await aside.booking(),undefined,'a question is not an acceptance');
  const proposed = await expression('si');
  const eyeOffer = await proposed.booking();
  assert.equal(eyeOffer?.stage,'offered',JSON.stringify(proposed.result));
  assert.equal(eyeOffer.professionalId,1);
  assert(eyeOffer.slots.length && eyeOffer.slots.every(slot=>slot.doctorId===1));
  assert.match(eyeOffer.reply,/valorar las patas de gallo con Irene/);
  const firstContact=await expression('La primera');
  assert.match((await firstContact.booking()).reply,/nombre y un apellido/);
  assert.doesNotMatch((await firstContact.booking()).reply,/móvil|correo/);
  assert.match((await (await expression('Ana')).booking()).reply,/también un apellido/);
  const asksPhone=await expression('Prueba');
  assert.match((await asksPhone.booking()).reply,/número de móvil/);
  assert.doesNotMatch((await asksPhone.booking()).reply,/correo/);
  for (const invalid of ['32343423','Mi móvil es +34 612 345 67','12345678901234567']) {
    const attempt=await expression(invalid);
    const state=await attempt.booking();
    assert.equal(state.stage,'contact');
    assert.equal(state.requestedContact,'phone');
    assert.equal(state.contact.name,'Ana Prueba');
    assert.equal(state.contact.phone,null);
    assert.equal(state.slots[state.selected].receipt,eyeOffer.slots[0].receipt);
    assert.match(state.reply,/mal escrito.*9 cifras/);
    await attempt.run();
    assert.equal(await db.CitaPaciente.count(),beforeStatus);
  }
  assert.match((await (await expression('+34600223997')).booking()).reply,/Confirmas.*Ana Prueba/);
  assert.equal(await db.CitaPaciente.count(),beforeStatus,'offering a slot and providing details do not make a booking');
  const eyeConfirmed = await expression('Confirmo la cita');
  const eyeReceipt = await eyeConfirmed.booking();
  assert.equal(eyeReceipt.stage,'booked');
  assert.equal(eyeReceipt.awaitingBackupEmail,true);
  assert.match(eyeReceipt.reply,/queda confirmada.*Si quieres.*correo/);
  await eyeConfirmed.run();
  const eyeAppointment = await db.CitaPaciente.findByPk(eyeReceipt.appointmentId);
  assert.equal(eyeAppointment.doctor_id,1);
  assert.equal(eyeAppointment.tratamiento_id,treatment.id_tratamiento);
  assert.equal(eyeAppointment.nota,'Valorar las patas de gallo.');
  assert.equal(await db.CitaPaciente.count(),beforeStatus+1);
  await expressionThread.reload();
  assert.equal((await db.Paciente.findByPk(eyeReceipt.patientId)).email,null);
  const bookingJobs=await db.JobRequest.count({where:{type:'lead_assistant_appointment_created'}});
  const misspelled=await expression('Mi correo es ojos@.example');
  assert.equal(misspelled.result.outcome,'sent');
  assert.match(questions.at(-1),/correo parece estar mal escrito.*cita sigue confirmada/);
  assert.equal(await misspelled.booking(),undefined);
  assert.equal((await db.Paciente.findByPk(eyeReceipt.patientId)).email,null);
  const backup=await expression('Mi correo es ojos@example.invalid');
  assert.equal((await backup.booking()).stage,'backup_email_done');
  assert.match(questions.at(-1),/guardado tu correo/);
  const appointmentTime=require('../../services/leadAssistantCalendar.service').display({start:eyeAppointment.inicio},'Europe/Madrid');
  assert(questions.at(-1).endsWith('¡Nos vemos el '+appointmentTime+'!'));
  await backup.run();
  assert.equal((await db.Paciente.findByPk(eyeReceipt.patientId)).email,'ojos@example.invalid');
  assert.equal((await db.LeadIntake.findByPk(expressionThread.lead_id)).email,'ojos@example.invalid');
  assert.equal((await expression('otro@example.invalid')).result.reason,'assistant_audience_excluded');
  assert.equal(await db.CitaPaciente.count(),beforeStatus+1);
  assert.equal(await db.JobRequest.count({where:{type:'lead_assistant_appointment_created'}}),bookingJobs);
  {
    const bodyFields = {...fields, promotions:'', context:[
      '| Tratamiento | Casos | Servicio de primera cita | Profesional |','|---|---|---|---|',
      '| Cuidado corporal | Volumen localizado en abdomen. | Valoración de prueba | Irene |',
    ].join('\n')};
    await db.LeadAssistantPublication.create({clinic_id:100,version:10,approved_by:1,approved_at:new Date(),fields:bodyFields});
    await db.LeadAssistantDraft.update({version:10,fields:bodyFields},{where:{clinic_id:100}});
    const contact = await thread('instagram','qa-abdomen-sin-anuncio');
    const simulation = await simulator.start(100,1);
    let realOffer;
    for (const message of ['hola quería una cita','algo para reucir volumne','abdomen']) {
      const trial = await simulator.turn(100,1,simulation.id,{id:randomUUID(),message,channel:'instagram',calendar:'clinic',promotion:''});
      const actual = await enter(contact,message,{version:10});
      assert.equal(actual.result.outcome,'sent');assert.equal(trial.trace.source,'calendar');
      assert.equal(trial.reply,questions.at(-1));
      realOffer = await actual.booking();
    }
    assert.equal(realOffer.stage,'offered');assert.equal(realOffer.area,'abdomen');assert.equal(realOffer.professionalId,1);
    assert.equal(realOffer.treatment.id,treatment.id_tratamiento);assert.equal(realOffer.slots.length,2);
    const before = await db.CitaPaciente.count();
    await enter(contact,'Me quedo con la de las '+realOffer.slots[0].local.slice(11,16),{version:10});
    const confirmed = await enter(contact,'+34600999886',{version:10});
    assert.equal((await confirmed.booking()).stage,'booked',questions.at(-1));
    await confirmed.run();
    assert.equal(await db.CitaPaciente.count(),before+1);
    // An open conversation from the older release has the request in its
    // commercial history, even though there is no booking state yet.
    async function legacy(prior) {
      const preview = {calendar:'demo',booking:null};
      const result = await require('../../services/leadAssistantBooking.service').processTurn({
        db, thread:{clinic_id:100,channel:'instagram'}, entry:{type:'dm',text:'abdomen',messageId:3},
        scope:{originMessageId:1,messageId:3},execution:{created_by:1},fields:bodyFields,preview,
        previousAnswer:'¿En qué zona del cuerpo te gustaría trabajarlo?',
        readHistory:async()=>[prior,'algo para reucir volumne'].map(text=>({role:'user',text})),
        blockReason:async()=>null,availability:async()=>true,mayBook:async()=>true,now:new Date('2030-01-06T12:00:00Z'),
      });
      return {result,state:preview.booking};
    }
    assert.equal((await legacy('hola quería una cita')).state?.stage,'offered');
    assert.equal((await legacy('Solo quiero información')).result,null);
  }
  {
    const combined={...fields,promotions:'',booking:fields.booking+
      '\n| Promoción | Servicio | Profesional |\n|---|---|---|\n| Surcos | Valoración de prueba | Irene |\n| Pómulos | Valoración de prueba | Irene |'};
    await db.LeadAssistantPublication.create({clinic_id:100,version:11,approved_by:1,approved_at:new Date(),fields:combined});
    await db.LeadAssistantDraft.update({version:11,fields:combined},{where:{clinic_id:100}});
    const contact=await thread('instagram','qa-dos-zonas');
    const simulation=await simulator.start(100,1);
    let state;
    for(const message of ['Me preocupan los surcos y los pómulos','Quiero q me vean']){
      const trial=await simulator.turn(100,1,simulation.id,{id:randomUUID(),message,channel:'instagram',calendar:'clinic',promotion:''});
      const actual=await enter(contact,message,{version:11});
      assert.equal(questions.at(-1),trial.reply);assert.equal(trial.trace.calls.length,0);
      state=await actual.booking();
    }
    assert.equal(state.stage,'offered');assert.equal(state.professionalId,1);
    assert.match(state.reply,/surcos y los pómulos con Irene/);
    await enter(contact,'La primera',{version:11});
    const confirmed=await enter(contact,'+34600999887',{version:11});
    const appointment=await confirmed.booking();
    if(appointment.stage==='confirm')await enter(contact,'Confirmo la cita',{version:11});
    const booked=await db.CitaPaciente.findOne({where:{lead_intake_id:contact.lead_id}});
    assert.equal(booked.nota,'Valorar los surcos y los pómulos.');
    const visit=await simulator.start(100,1);
    for (const message of ['Hola, querría cita','Me preocupan los surcos y los pómulos']) {
      const turn=await simulator.turn(100,1,visit.id,{id:randomUUID(),message,channel:'instagram',calendar:'clinic',promotion:''});
      if (message.startsWith('Me preocupan')) {
        assert.equal(turn.slots.length,2);assert.match(turn.reply,/surcos y los pómulos con Irene/);
      }
    }
  }
  {
    const packs = {...fields, promotions:[
      'C02-04 · Brisa corporal · Tratamiento para reducir volumen localizado',
      'Precio: 119 € por 4 citas · 1 zona.',
      'C02-05 · Doble contorno · Hasta dos zonas',
      'Precio: 249 € por 8 citas · hasta 2 zonas.',
      'Otra opción de una zona es Brisa corporal.',
    ].join('\n')};
    await db.LeadAssistantPublication.create({clinic_id:100,version:12,approved_by:1,approved_at:new Date(),fields:packs});
    await db.LeadAssistantDraft.update({version:12,fields:packs},{where:{clinic_id:100}});
    const contact = await thread('instagram','qa-comparacion-de-bonos');
    await db.LeadIntake.update({external_source:'quickchat_social',nombre:contact.contact_id},{where:{id:contact.lead_id}});
    await contact.update({social_alias:contact.contact_id});
    const sample = await simulator.start(100,1);
    let firstId;
    let originalRoom;
    const before = await db.CitaPaciente.count();
    for (const [index,message] of ['info','algo para volumen tenéis?','1','abdomen','sí','La primera'].entries()) {
      const simulation = await simulator.turn(100,1,sample.id,{id:randomUUID(),promotion:'C02-05',channel:'instagram',calendar:'clinic',message});
      const actual = await enter(contact,message,{version:12,ad:index===0 ? {id:'origen-doble',title:'Doble contorno'} : null});
      assert.equal(actual.result.outcome,'sent');
      assert.equal(simulation.reply,questions.at(-1));
      assert.equal(simulation.trace.calls.length,0);
      const turn = (await actual.initial.reload()).metadata.leadAssistantTurn;
      firstId ??= actual.initial.id;
      assert.equal(turn.dialogueStartId,firstId);
      assert.equal(turn.originPromotionKey,'C02-05');
      if (index===1) {
        assert.match(questions.at(-1),/Brisa corporal.*119 €.*Doble contorno.*249 €/);
      }
      if (index>=2) {
        assert.equal(turn.promotionKey,'C02-04');
        assert.equal(turn.packageChoice.count,1);
        assert.equal(turn.packageChoice.goal,'volume');
      }
      if (index===3) {
        assert.deepEqual(turn.packageChoice.areas,['abdomen']);
        assert.match(simulation.reply,/volumen en el abdomen.*Brisa corporal.*horarios/);
      }
      if (index===4) {
        originalRoom = await actual.booking();
        assert.equal(originalRoom.stage,'offered');
        assert.deepEqual(originalRoom.assessmentAreas,['abdomen']);
        assert.equal(simulation.slots.length,2);
        const calendar = require('../../services/leadAssistantCalendar.service');
        assert.deepEqual(simulation.slots.map(s=>s.label),originalRoom.slots.map(s=>calendar.display(s,'Europe/Madrid')));
      }
      if (index===5) assert.match(simulation.reply,/móvil|teléfono|nombre/i);
    }
    assert.equal(await db.CitaPaciente.count(),before);
    const probe = [];
    const askModel = async request => {
      probe.push(JSON.parse(request.inputText));
      return {reply:'Puedes comentar en la primera visita qué esperas del programa.'};
    };
    const other = await enter(contact,'¿Cómo me preparo para Doble contorno?',{version:12,analyze:askModel});
    const switched = (await other.initial.reload()).metadata.leadAssistantTurn;
    assert.equal(switched.contextStartId,other.initial.id);
    assert.equal(switched.dialogueStartId,firstId);
    assert.equal(switched.promotionKey,'C02-05');
    assert.equal(switched.packageChoice,null);
    assert(probe.at(-1).commercialHistory.some(m=>m.role==='user' && m.text==='abdomen'));
    assert(probe.at(-1).commercialHistory.some(m=>m.role==='assistant' && m.text.includes('119 €')));
    const ad = {id:'otro-anuncio',title:'Doble contorno'};
    const reset = await enter(contact,'¿Hay algo que deba llevar a mi primera visita?',{version:12,ad,analyze:askModel});
    const next = (await reset.initial.reload()).metadata.leadAssistantTurn;
    assert.equal(next.dialogueStartId,reset.initial.id);
    assert.equal(next.contextStartId,reset.initial.id);
    assert.deepEqual(probe.at(-1).commercialHistory,[]);
    assert.equal(await db.CitaPaciente.count(),before);
  }
  {
    const version = 13;
    await db.LeadAssistantPublication.create({clinic_id:100,version,approved_by:1,approved_at:new Date(),fields:eyeFields});
    await db.LeadAssistantDraft.update({version,fields:eyeFields},{where:{clinic_id:100}});
    const before = await db.CitaPaciente.count();
    const contact = await thread('instagram','qa-respuesta-corta-facial');
    await db.LeadIntake.update({external_source:'quickchat_social',nombre:contact.contact_id},{where:{id:contact.lead_id}});
    await contact.update({social_alias:contact.contact_id});
    const trial = await simulator.start(100,1);
    let offered;
    for (const message of ['algo para las arrugas de expresión','vale','La primera']) {
      const preview = await simulator.turn(100,1,trial.id,{id:randomUUID(),channel:'instagram',calendar:'clinic',message,promotion:''});
      const actual = await enter(contact,message,{version});
      assert.equal(actual.result.outcome,'sent');
      assert.equal(questions.at(-1),preview.reply);
      assert.equal(preview.trace.calls.length,0);
      if (message.startsWith('algo')) {
        const data=(await actual.initial.reload()).metadata.leadAssistantTurn;
        assert.equal(data.subjectArea,'expression_lines');
        assert.deepEqual(data.answer.assessmentProposal,{
          name:'Neuromoduladores · Líneas de expresión',service:'Valoración de prueba',person:'Irene',area:'expression_lines',
        });
      } else if (message==='vale') {
        offered=await actual.booking();
        assert.equal(offered.stage,'offered');
        assert.equal(offered.professionalId,1);
        assert.match(preview.reply,/líneas de expresión con Irene/);
        assert.equal(preview.slots.length,2);
        assert.deepEqual(preview.slots.map(s=>s.label),offered.slots.map(s=>
          require('../../services/leadAssistantCalendar.service').display(s,'Europe/Madrid')));
      } else assert.match(preview.reply,/nombre/);
    }
    // A contact who received the old, free-form offer can answer after deployment.
    const earlier = await thread('instagram','qa-invitacion-anterior');
    const sent = await enter(earlier,'algo para las arrugas de expresión',{version});
    const original = (await sent.initial.reload()).metadata;
    const previousReply = 'Las líneas de expresión son las que aparecen al gesticular. Para valorarlas se usan neuromoduladores tras una primera consulta. ¿Quieres que mire horarios para una valoración?';
    const legacyTurn = {...original.leadAssistantTurn,subjectArea:'rostro',commercialQuestion:'expresion',
      answer:{reply:previousReply,imageId:null,source:'model'}};
    await sent.initial.update({metadata:{...original,leadAssistantTurn:legacyTurn}});
    await db.Message.update({content:previousReply},{where:{conversation_id:earlier.id,direction:'outbound'}});
    const accepted = await enter(earlier,'vale',{version});
    const oldOffer = await accepted.booking();
    assert.equal(oldOffer.stage,'offered');
    assert.equal(oldOffer.area,'expression_lines');
    assert.equal(oldOffer.professionalId,offered.professionalId);
    assert.match(oldOffer.reply,/líneas de expresión con Irene/);
    await accepted.run();
    const selection = await enter(earlier,'La primera',{version});
    const continued=(await selection.initial.reload()).metadata;
    assert.equal(continued.leadAssistantTurn.subjectArea,'expression_lines');
    assert.equal(continued.assistantBooking.area,'expression_lines');
    assert.equal(await db.CitaPaciente.count(),before);
  }
  {
    const version=14;
    await db.Usuario.update({nombre:'Marina'},{where:{id_usuario:2}});
    await db.Tratamiento.create({id_tratamiento:62,nombre:'Consulta de valoración médica',codigo:'MED',disciplina:'Prueba',
      origen:'clinica',activo:true,clinica_id:100,clinical_config:{catalog_status:'active',
        booking_profile:f.profile(1,[f.phase('visita',{duration_minutes:30,professionals:{mode:'any',ids:[2],preferred_id:2}})])}});
    const both={...fields,
      context:'## Medicina estética facial\n| Tratamiento | Descripción |\n|---|---|\n| Luz suave facial | Un servicio facial que explica el centro. |\n'+
        '| Tratamiento | Casos | Servicio de primera cita | Profesional |\n|---|---|---|---|\n| Técnica de ejemplo | Valoración facial | Consulta de valoración médica | Marina |',
      booking:'Servicio de agenda: VAL\nServicio de agenda: MED\nOfrece dos alternativas.\n| Promoción | Servicio | Profesional |\n|---|---|---|\n| Higiene Ámbar facial | Valoración de prueba | Irene |\n| Ámbar corporal | Valoración de prueba | Irene |',
      promotions:'## Higiene Ámbar facial\n50 € por una sesión.\n## Ámbar corporal\n90 € por dos sesiones.'};
    await db.LeadAssistantPublication.create({clinic_id:100,version,approved_by:1,approved_at:new Date(),fields:both});
    await db.LeadAssistantDraft.update({version,fields:both},{where:{clinic_id:100}});
    const contact=await thread('instagram','qa-cita-cambio-de-agenda');
    const trial=await simulator.start(100,1);
    const promo=trial.promotions.find(p=>p.title==='Higiene Ámbar facial').key;
    const before=await db.CitaPaciente.count();
    for (const [i,message] of ['info','luz suave','vale','no mejor dame para una de ámbar','mediodía','mañana'].entries()) {
      const preview=await simulator.turn(100,1,trial.id,{id:randomUUID(),channel:'instagram',calendar:'clinic',message,promotion:promo});
      const actual=await enter(contact,message,{version,ad:i===0?{id:'ad-facial',title:'Higiene Ámbar facial'}:null});
      assert.equal(questions.at(-1),preview.reply);
      if (i>=2) {
        const b=await actual.booking();
        assert.equal(b.stage,'offered',preview.reply);
        assert.equal(b.treatment.id,i===2?62:61);
        assert.equal(b.professionalId,i===2?2:1);
        assert(b.slots.every(s=>s.doctorId===b.professionalId));
        assert.equal(preview.slots.length,b.slots.length);
        if (i>=4) assert(b.slots.every(s=>s.local.slice(11,16)>='12:00' && s.local.slice(11,16)<'15:00'));
        if (i===5) assert(b.slots.every(s=>s.local.startsWith('2030-01-07')));
      }
    }
    assert.equal(before,await db.CitaPaciente.count());
    const older=await thread('instagram','qa-contexto-comercial-largo');
    const first=await enter(older,'Vendría en tren. ¿Cómo es la visita?',{version,analyze:async()=>({reply:'Podemos explicarte la primera visita.'})});
    const template=(await first.initial.reload()).metadata.leadAssistantTurn;
    assert(template.commercialQuestion.includes('en tren'));
    await db.Message.bulkCreate(Array.from({length:140},(_,i)=>({
      conversation_id:older.id,direction:'inbound',status:'sent',content:'raw-contact-canary',sent_at:new Date(),
      metadata:{privateNote:'unrelated-canary',leadAssistantTurn:{...template,
        commercialQuestion:i===91?'Cambio de idea, prefiero venir en autobús.':'Consulta del programa '+i,
        answer:{reply:'Respuesta de prueba '+i,source:'model',imageId:null}}}
    })));
    let payload;
    await enter(older,'¿Qué recuerdas que prefería para esta visita?',{version,analyze:async request=>{
      payload=JSON.parse(request.inputText);
      assert(!/raw-contact-canary|unrelated-canary/.test(request.inputText));
      return {reply:'Dijiste que preferías venir en autobús.'};
    }});
    assert(payload.commercialHistory.some(m=>m.text.includes('en tren')));
    assert(payload.commercialHistory.some(m=>m.text.includes('en autobús')));
    assert(payload.commercialHistory.at(-1).text.includes('139'));
    assert.equal(payload.commercialHistory.length,282);
  }
  {
    const version=15;
    const fieldsForTest={...fields,promotions:[
      '## Higiene facial de prueba','50 € por una sesión.',
      '## Aumento de pecho','Presupuesto tras valoración. El cirujano explica las opciones.',
      '## Bono de ondas acústicas','65 € por dos sesiones.','- **Qué se hace.** Se aplican pulsos mecánicos en la zona.',
      '## Programa Azul','49 € por dos sesiones.',
      '## Bono retirado','99 €. Sin vigencia.'
    ].join('\n')};
    await db.LeadAssistantPublication.create({clinic_id:100,version,approved_by:1,approved_at:new Date(),fields:fieldsForTest});
    await db.LeadAssistantDraft.update({version,fields:fieldsForTest},{where:{clinic_id:100}});
    const origin='Higiene facial de prueba';
    for (const channel of ['instagram','whatsapp']) {
      const t=await thread(channel,channel==='instagram'?'qa-rotacion-promos':'+34600001192');
      const session=await simulator.start(100,1);
      const promo=session.promotions.find(p=>p.title===origin).key;
      async function say(message) {
        const preview=await simulator.turn(100,1,session.id,{id:randomUUID(),channel,calendar:'clinic',message,promotion:promo});
        const live=await enter(t,message,{version,ad:{id:'anuncio-estable',title:origin}});
        assert.equal(preview.event,'reply',message);
        assert.equal(preview.reply,questions.at(-1),message);
        return {text:preview.reply,turn:(await live.initial.reload()).metadata.leadAssistantTurn};
      }
      await say('info');
      const other=await say('busno alguna otra promo');
      assert.doesNotMatch(other.text,/Higiene|retirado|99 €/);
      assert.deepEqual(other.turn.offerBrowser.keys,['aumento-de-pecho','bono-de-ondas-acusticas','programa-azul']);
      assert.equal(other.turn.promotionKey,null);
      assert.match((await say('cuánto vale?')).text,/Cuál de estas promociones/);
      assert.match((await say('la segunda')).text,/ondas acústicas.*65 €/);
      assert.match((await say('que son als ondas acusticas')).text,/pulsos mecánicos/);
      assert.match((await say('para pecho qué teneis?')).text,/Aumento de pecho.*presupuesto/i);
      for (const question of ['precio','¿y cuánto cuesta la operación?']) {
        const answer=await say(question);
        assert.equal(answer.turn.promotionKey,'aumento-de-pecho');
        assert.match(answer.text,/presupuesto.*(?:después de la|en la) valoración/i);
        assert.doesNotMatch(answer.text,/€|sin coste|gratuita/);
      }
      const recalled=await say('la del anuncio');
      assert.equal(recalled.turn.promotionKey,promo);
      assert.match(recalled.text,/Higiene facial de prueba|50 €/);
    }
  }
  const grouped = await thread('instagram','qa-mensajes-consecutivos');
  const verified = {source:'new',echo:false,type:'dm',channel:'instagram',accountId:grouped.social_account_id,senderId:grouped.contact_id};
  async function part(text, social = verified) {
    return db.Message.create({conversation_id:grouped.id,direction:'inbound',status:'delivered',message_type:'text',
      sent_at:new Date(),content:text,metadata:{social}});
  }
  await part('Quiero reservar para el 2030-01-07');
  await part('BAJA',{...verified,accountId:'cuenta-distinta'});
  const splitRequest = await enter(grouped,'Gracias, si es posible',{inputTime:new Date().toISOString()});
  const groupedOffer = await splitRequest.booking();
  assert.equal(groupedOffer.stage,'offered');
  assert(groupedOffer.slots.every(row=>row.local.startsWith('2030-01-07')));
  const persistedGroup = (await splitRequest.initial.reload()).metadata.assistantBooking.historyQuestion;
  assert.match(persistedGroup,/Quiero reservar/);
  assert.doesNotMatch(persistedGroup,/BAJA/);
  await part('La primera');
  await part('Me llamo Mía Prueba');
  const splitContact = await enter(grouped,'600000062',{inputTime:new Date().toISOString()});
  const groupedConfirmation = await splitContact.booking();
  assert.equal(groupedConfirmation.stage,'confirm');
  assert.equal(groupedConfirmation.contact.name,'Mía Prueba');
  assert.equal(groupedConfirmation.historyQuestion,null);
  assert.equal(groupedConfirmation.slots[groupedConfirmation.selected].receipt,groupedOffer.slots[0].receipt);
  assert.equal((await (await enter(grouped,'Sí, confirmo la cita')).booking()).stage,'booked');
  report.assertions = [
    'Los mensajes consecutivos del mismo canal se leen juntos. Otra cuenta no altera el turno y un contacto enviado en partes confirma un único hueco.',
    'El cambio de promoción, el presupuesto tras valoración y el móvil incompleto se resuelven en QuickChat y el simulador con el anuncio de origen conservado.',
    'Un hilo de 142 intercambios recupera su inicio y la última preferencia. Al cambiar de tratamiento, QuickChat y el simulador cambian de profesional y combinan mañana con mediodía.',
    'Una invitación libre conserva el motivo y la profesional de la clínica. QuickChat, el simulador y los hilos abiertos antes de publicar ofrecen los huecos correctos.',
    'La selección del programa y la zona persisten en QuickChat y en el simulador. Un cambio de oferta conserva la conversación comercial y otro anuncio inicia un contexto independiente.',
    'Un asentimiento coloquial tras preguntar por el resultado muestra los mismos dos huecos en QuickChat y en el simulador, sin reservar ni llamar al modelo.',
    'Una solicitud de cita sin anuncio conserva el objetivo y la zona hasta una reserva única. QuickChat y el simulador ofrecen los mismos huecos.',
    'Un bono del envío se reconoce con el tarifario. Un sí abre la agenda, se respeta el viernes por la tarde y una hora aceptada reserva una sola cita, incluso tras una propuesta supervisada.',
    'Identidad y móvil en turnos separados. El correo opcional se guarda tras la reserva en el contacto vinculado, sin duplicar la cita ni su automatización.',
    'La aceptación tras una pregunta sobre la técnica conserva la agenda profesional y la nota de la valoración hasta la confirmación única.',
    'El simulador y el worker de QuickChat ofrecen los mismos mensajes, imagen, huecos, recogida de contacto, confirmación y traspaso para el mismo lead ficticio.',
    'Una compra fuera de promoción no ofrece la tarifa, la foto ni la cita. El canje de un bono ya adquirido conserva sus propias condiciones.',
    'Dos leads por hora solo con autorización publicada, incluidas citas manuales y confirmaciones concurrentes. Un paciente bloquea todo el intervalo.',
    'Oferta sin escritura y confirmación local con profesional, sala y recibo del plan real',
    'Mismo mensaje repetido y segundo mensaje de aceptación conservan la misma cita',
    'Hueco ocupado por otro lead devuelve alternativas vigentes sin otra cita',
    'Dos leads que confirman a la vez el último hueco de una hora concreta reciben una reserva y alternativas a la misma hora en otros días.',
    'Instagram solicita el contacto necesario en el DM, espera confirmación y respeta el cierre de ventana',
    'Dos confirmaciones simultáneas que eligen horarios distintos consumen una sola oferta y generan un único evento de agenda.',
    'Un número de teléfono escrito en Instagram no permite enlazar a otro paciente. Permisos y plazos inválidos bloquean la reserva.',
    'Ambos leads se vinculan a la cita y pasan a citado. Cero invocaciones al modelo o proveedores externos.',
  ];
});
