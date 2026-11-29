'use strict';

const { randomUUID, createHash } = require('node:crypto');
const cal = require('./leadAssistantCalendar.service');
const { addDays } = require('../lib/personal-schedule-recurring');
const { normalizePhoneE164 } = require('../lib/phone');
const { normalizeHumanName } = require('../lib/name');
const { assistantCommercialText, explicitOptOut } = require('./socialLeadInterestClassification.service');
const { areaByName, areaIn, goal } = require('./leadAssistantConversationPolicy.service');
const { reserve } = require('./leadAssistantReservation.service');

function readContact(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 300 || /[<>\n]/.test(value)) return null;
  const emailText = value.match(/(?:^|[\s,;])([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63})(?=$|[\s,;])/i);
  const email = emailText?.[1] || null;
  const withoutEmail = email ? value.replace(email, '') : value;
  if (withoutEmail.includes('@')) return null;
  const phoneText = withoutEmail.match(/(?:\+\d{1,3}[ -]?)?(?:\d[ -]?){8,14}\d/);
  const phone = phoneText ? normalizePhoneE164(phoneText[0].trim()) : null;
  const raw = withoutEmail
    .replace(phoneText?.[0] || '\u0000', '')
    .replace(/\b(?:mi )?(?:tel[eé]fono|m[oó]vil)(?: es)?\b\s*:?/gi, '')
    .replace(/^(?:me llamo|mi nombre es|a nombre de|soy)\s+/i, '')
    .replace(/\b(?:mi )?(?:correo(?: electr[oó]nico)?|e-?mail)(?: es)?\b\s*:?/gi, '')
    .replace(/(?:^|[,;\s])y(?=[,;\s]*$)/i, '')
    .replace(/^[,;\s-]+|[,.\s;-]+$/g, '')
    .trim();
  const name =
    raw &&
    !/^(?:ok(?:ay|ey)?|vale|si|que si(?: cone)?|de acuerdo|so|la que hemos dicho)$/.test(cal.normalize(raw)) &&
    !/^(?:(?:y|pero|entonces) )?(?:(?:de|con|para|a|en) )?(?:que|cuales?|cual|como|cuando|donde)\b/.test(cal.normalize(raw)) &&
    !/\b(?:confirmo|prefiero|gracias|quiero|tengo|tarde|manana|ninguno|no|dolor|equipo|recepcion|cuanto|precio|gratis|valoracion|tratamiento|cita)\b/.test(
      cal.normalize(raw)
    ) &&
    /^[\p{L}][\p{L}'’-]{1,35}(?: [\p{L}][\p{L}'’-]{0,35}){0,4}$/u.test(raw) &&
    assistantCommercialText('Nombre de reserva ' + raw)
      ? normalizeHumanName(raw)
      : null;
  return name || phone || email ? { name, phone, ...(email ? { email } : {}) } : null;
}

function wantsHumanInput(raw) {
  return /\b(?:dolor|urgente|sangr|enferm|medicaci[oó]n|alerg|embaraz|s[ií]ntoma)/i.test(raw);
}

async function previous(db, scope, transaction) {
  const path = db.sequelize.literal("'$.assistantBooking'");
  const row = await db.Message.findOne({
    where: {
      conversation_id: scope.conversationId,
      direction: 'inbound',
      id: { [db.Sequelize.Op.lt]: scope.messageId, [db.Sequelize.Op.gte]: scope.originMessageId },
      'metadata.leadAssistantTurn.templateId': scope.templateId,
      'metadata.leadAssistantTurn.publicationVersion': scope.version,
      [db.Sequelize.Op.and]: db.sequelize.where(
        db.sequelize.fn('JSON_CONTAINS_PATH', db.sequelize.col('metadata'), 'one', path),
        1
      ),
    },
    attributes: ['id', 'metadata'],
    order: [['id', 'DESC']],
    transaction,
  });
  return row?.metadata?.assistantBooking || null;
}

async function hasDelivered(db, thread, prior, transaction) {
  return !!(
    prior?.executionId &&
    (await db.Message.count({
      where: {
        conversation_id: thread.id,
        direction: 'outbound',
        status: { [db.Sequelize.Op.in]: ['sent', 'delivered', 'read'] },
        'metadata.execution_id': prior.executionId,
        'metadata.source': 'automations_v2',
      },
      transaction,
    }))
  );
}

async function localProfessional(db, clinicId, text) {
  const match = String(text).match(
    /\b(?:con (?:el |la )?(?:dr\.?|dra\.?|doctor|doctora|profesional)|(?:profesional|doctor[a]?) de agenda\s*:)\s+([\p{L}][\p{L} .'-]{1,65})/iu
  );
  if (!match) return { id: null };
  const rows = await db.DoctorClinica.findAll({
    where: { clinica_id: clinicId, activo: true, recibe_citas: true },
    attributes: ['doctor_id'],
    include: [{ model: db.Usuario, as: 'doctor', attributes: ['nombre', 'apellidos'], required: true }],
    raw: true,
    nest: true,
  });
  const request = ' ' + cal.normalize(match[1]) + ' ';
  const matches = rows.filter((r) =>
    [r.doctor.nombre, r.doctor.apellidos, [r.doctor.nombre, r.doctor.apellidos].join(' ')].some(
      (name) => name && request.includes(' ' + cal.normalize(name) + ' ')
    )
  );
  return matches.length === 1 ? { id: matches[0].doctor_id, name:matches[0].doctor.nombre } : { unclear: true };
}

// Only controlled topic and stage labels leave the booking state for the commercial
// model. Names, phone numbers, addresses, appointment identifiers and times stay local.
function bookingHistory(state) {
  if (!state) return [];
  const area = areaByName(state.area) || areaIn(state.area);
  const history = area ? [{role:'user',text:'Consulta sobre '+(state.volume ? 'volumen en ' : '')+area.label+'.'}] : [];
  if (state.stage === 'offered') history.push({role:'assistant',text:'Se ofrecieron horarios. Aún no se ha confirmado la cita.'});
  return history;
}

async function processTurn({
  db,
  thread,
  entry,
  scope,
  execution,
  fields,
  offer,
  blockReason,
  availability,
  mayBook,
  findSlots,
  book = reserve,
  now = new Date(),
  capabilities,
  previousAnswer,
  readHistory = async () => [],
  preview,
}) {
  if (entry.type !== 'dm' || explicitOptOut(entry.text)) return null;
  const raw = String(entry.text || '').trim();
  const statusRequest = cal.asksSessionAppointment(raw);
  if (scope.originMessageId === scope.messageId && !statusRequest && !cal.bookingRequest(raw)) return null;
  const searchSlots = preview?.calendar === 'demo'
    ? params => require('./leadAssistantSampleCalendar.service').sampleSlots(params)
    : findSlots || cal.available;
  const pending = preview ? preview.booking : await previous(db, scope);
  const replyWords = cal.normalize(raw);
  const discovery = require('./leadAssistantOfferDiscovery.service');
  const assessment = ['contact','confirm','offered'].includes(pending?.stage) &&
    /\b(?:valoracion|primera (?:visita|consulta)|evaluacion)\b/.test(cal.normalize(pending.treatment?.name));
  const comparesFees = assessment && discovery.visitComparedToTreatment.test(replyWords);
  const followupFee = pending?.answeredConsultationFee && /\bsi no (?:me (?:hago|lo hago)|contrato|hago|reserv[oae]) (?:el |ningun |ninguna )?(?:tratamiento|sesion)\b/.test(replyWords);
  const feeQuestion = assessment && !cal.bookingRequest(raw) &&
    (followupFee || discovery.asksConsultationFee(raw,[],true) || (comparesFees && /precio|cuesta|coste/.test(replyWords)));

  const postponed = pending && !['booked','deferred'].includes(pending.stage) &&
    (cal.defersBooking(raw) || /^(?:(?:p+f+|bueno|gracias) )?(?:mejor (?:para )?otro dia|lo dejamos para otro dia|ahora no|lo pensare|me lo (?:pienso|pensare)|prefiero pensarlo)(?: gracias)?$/.test(replyWords));
  // A pending slot can survive a side question. Only a reply to the actual
  // booking prompt can select or confirm it implicitly.
  const lastBooking = !!pending?.reply && (previousAnswer?.endsWith(pending.reply) ||
    (pending.stage === 'offered' && previousAnswer === require('./leadAssistantBookingInvitation.service').offeredSlotsReminder));
  const awaitingAnswer = lastBooking && /[?¿]/u.test(pending.reply);
  const affirmative = /^(?:si|ok(?:ay|ey)?|vale|de acuerdo|me viene bien|que si(?: cone)?)$/.test(replyWords);
  const waitingOnContact = pending?.stage === 'contact' && pending.waitingForDetails && (!previousAnswer || lastBooking);
  const resumeContact = waitingOnContact && /^(?:si|que si(?: cone)?|(?:si )?(?:quiero (?:la cita|reservar|seguir)|vamos a reservar|sigamos|continuemos|reservamela)|que (?:falta|datos (?:faltan|necesitas)))$/.test(replyWords);
  const unclear = resumeContact || affirmative || /^(?:so|la que hemos dicho)$/.test(replyWords) ||
    (replyWords.split(' ').length === 1 && offer && areaIn(raw)?.words.test(cal.normalize(offer.title)));
  if (waitingOnContact && unclear && !resumeContact) {
    return { stop:'assistant_waiting_for_contact' };
  }
  const details = pending?.stage === 'contact' && !/[?¿]/u.test(raw) ? readContact(raw) : null;
  const contactTurn = !postponed && pending?.stage === 'contact' && !wantsHumanInput(raw) &&
    ((awaitingAnswer && unclear) || resumeContact || (details && (lastBooking || waitingOnContact || details.phone || details.email)));
  const explicitlyConfirms = /^(?:si )?confirmo (?:la |mi )?cita$/.test(replyWords) || (lastBooking && /^(?:si confirmo|confirmo|confirmado)$/.test(replyWords));
  const choice =
    pending?.slots?.length &&
    (cal.selection(explicitlyConfirms ? 'confirmo' : raw, pending.slots, pending.stage === 'confirm' && (awaitingAnswer || explicitlyConfirms) ? pending.selected : null) ||
      (pending.stage === 'offered' && (pending.slots.length === 1 || pending.askedAboutFirst) && awaitingAnswer && affirmative
        ? { index: 0, confirmed: false } : null));
  const again = pending?.treatment && /^(?:(?:si|vale) )?(?:(?:y )?las al(?:t)?ernativas|(?:y )?las opciones|las de cita|las horas|dimel[oa]s|dime las horas|(?:me )?(?:recuerdas|repites) (?:las horas|los huecos|los horarios)(?: que me (?:diste|ofreciste))?)$/.test(cal.normalize(raw));
  const requestBooking = !!assistantCommercialText(raw) && (cal.bookingRequest(raw) || again);
  if (wantsHumanInput(raw)) return null;
  const statedTime = pending?.stage === 'offered' && lastBooking &&
    /^(?:a las? )?(?:[01]?\d|2[0-3])(?::[0-5]\d)?$/.test(replyWords);
  const revisesDate =
    !!pending &&
    ['service', 'offered', 'confirm'].includes(pending.stage) &&
    !!assistantCommercialText(raw) &&
    (requestBooking || (lastBooking && !/\b(?:efectos?|resultados?|notar\w*|sirv\w*|cuesta|precio|dura|incluye|venc\w*|caduc\w*)\b/.test(replyWords))) &&
    /\b(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|ma[ñn]ana|tarde|hoy|\d{1,4}[/-]\d{1,2})\b/i.test(
      raw
    );
  const unspecifiedYes =
    pending?.stage === 'offered' && awaitingAnswer && (unclear || replyWords === 'confirmo');
  if (
    !postponed && !feeQuestion && !statusRequest && !requestBooking &&
    !choice &&
    !contactTurn &&
    !statedTime && !revisesDate &&
    !unspecifiedYes &&
    !(pending?.stage === 'service' && lastBooking && assistantCommercialText(raw) && !/[?¿]/.test(raw) && !/\b(?:recomiend|prefiero esperar|mejor no|no lo se|no se)\w*/.test(cal.normalize(raw)))
  )
    return null;
  const blocked = await blockReason();
  if (blocked || !(await availability())) return { stop: blocked || 'reply_unavailable' };
  const allowed =
    mayBook ||
    ((actorId, clinicId) =>
      require('../lib/access-policy').canUserAccessFeature({
        actorId,
        clinicId,
        featureKey: 'appointments.manage',
      }));
  const clinic = await db.Clinica.findByPk(thread.clinic_id, {
    attributes: [
      'id_clinica',
      'nombre_clinica',
      'grupoClinicaId',
      'configuracion',
      'equipment_booking_enabled',
    ],
    raw: true,
  });
  const timezone = cal.resolveClinicTimezone(clinic);
  const historical = await readHistory();
  const earlier = bookingHistory(pending);
  const subject = goal([...earlier,...historical],raw);
  const activeArea = areaByName(entry.subjectArea);
  if (activeArea && activeArea !== subject.area) {
    subject.area = activeArea;
    subject.reducing = false;
  }
  async function materialize(build) {
    if (preview) {
      const state = await build({ current:thread });
      preview.booking = {...state, area:subject.area?.name || null, volume:subject.reducing};
      return { reply:state.reply };
    }
    return db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
      const current = await db.Conversation.findByPk(thread.id, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const m = await db.Message.findOne({
        where: { id: entry.messageId, conversation_id: current.id, direction: 'inbound' },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const turn = m?.metadata?.leadAssistantTurn;
      if (
        !turn ||
        turn.executionId !== execution.id ||
        turn.publicationVersion !== scope.version ||
        turn.templateId !== scope.templateId
      )
        throw Error('assistant_booking_scope');
      if (m.metadata.assistantBooking) return { reply: m.metadata.assistantBooking.reply };
      const unavailable = await blockReason(transaction);
      if (
        unavailable ||
        !(await db.LeadAssistantSession.count({
          where: {
            conversation_id: current.id,
            clinic_id: current.clinic_id,
            template_id: scope.templateId,
            publication_version: scope.version,
            state: 'active',
          },
          transaction,
        }))
      )
        return { stop: unavailable || 'assistant_turn_unavailable' };
      const state = await build({ current, transaction });
      if (!state || state.review || state.stop) return state;
      const complete = { ...state, area:subject.area?.name || null, volume:subject.reducing, executionId: execution.id, createdAt: now.toISOString() };
      const visible =
        complete.stage === 'booked'
          ? {
              assistantAppointment: {
                id: complete.appointmentId,
                clinicId: current.clinic_id,
                date: complete.slots[complete.selected].local.slice(0, 10),
                time: complete.slots[complete.selected].local.slice(11, 16),
              },
            }
          : {};
      await m.update(
        { metadata: { ...m.metadata, assistantBooking: complete, ...visible } },
        { transaction }
      );
      return { reply: state.reply };
    });
  }
  if (postponed) {
    const price = require('./leadAssistantOfferDiscovery.service').priceWhenDeferring(offer, raw);
    return materialize(async () => ({stage:'deferred', reply:price
      ? price + ' No hemos reservado ninguna hora.'
      : 'Claro, lo dejamos para otro día. No hemos reservado ninguna hora.'}));
  }
  if (feeQuestion) {
    const fee = (comparesFees && discovery.bookingPriceAnswer(fields,offer,raw)) || discovery.consultationFee(fields,followupFee ? '¿La valoración es gratis?' : raw,[],true) || 'El equipo tendría que confirmarte el coste de la valoración.';
    const clarifying = /\b(?:digo|decia|me refiero)\b/.test(replyWords);
    const reply = followupFee && fee.startsWith('La valoración es gratuita.')
      ? 'Sí, la cita de valoración es gratuita aunque después decidas no hacerte el tratamiento.'
      : clarifying && pending.slots?.[pending.selected]
      ? fee.replace(/^La valoración/, 'La cita de valoración')+' Aún no hemos confirmado la hora que elegiste.'
      : fee;
    return materialize(async () => ({...pending,answeredConsultationFee:true,reply}));
  }
  if (statusRequest) {
    if (pending?.stage === 'booked' && pending.slots?.[pending.selected])
      return {reply:'La cita que confirmamos en esta conversación era para el '+cal.display(pending.slots[pending.selected],timezone)+'.'};
    return materialize(async()=>({...pending,stage:pending?.stage || 'status',
      reply:'En esta conversación todavía no hemos confirmado ninguna cita. ¿Quieres que mire horarios?'}));
  }
  if (!(await allowed(execution.created_by, thread.clinic_id))) return { review: true };
  const mappings = require('../lib/lead-assistant-tables').tableRows(fields.booking, [
    /promocion|oferta/, /tratamiento|servicio/, /persona|profesional/,
  ]);
  const mapped = offer ? mappings.filter(([title]) => cal.normalize(title) === cal.normalize(offer.title)) : [];
  if (mapped.length > 1) return { review:true };
  let mapping = mapped[0];
  // A named non-promotional service may have its own booking instructions.
  // If the clinic has several agendas but no route for that known service, the
  // team can resolve it without asking the contact to repeat the treatment.
  if (!offer && requestBooking && (!pending || pending.stage === 'service')) {
    const sections = require('./leadAssistantPromotionImages.service').offerSections(fields.promotions);
    const lastSubject = [...historical].reverse().find(m => m.role === 'user')?.text || '';
    const namedOptions = discovery.treatmentFamily(sections,raw,{timezone});
    const options = namedOptions.length ? namedOptions : discovery.treatmentFamily(sections,lastSubject,{timezone});
    if (options.length > 1) return materialize(async () => ({stage:'service',
      reply:'¿Quieres la valoración para '+discovery.treatmentAlternatives(options.map(([,section])=>section),false)+'?'}));
  }
  const lastRequest = !offer && ((entry.offeredTreatment && discovery.namedClinicTreatment(fields,entry.offeredTreatment)) || (!subject.area && requestBooking && discovery.namedClinicTreatment(fields,raw)) ||
    [...historical].reverse().filter(m=>m.role === 'user').map(m=>discovery.namedTreatmentRequest(fields,m.text)).find(Boolean));
  if (!mapping && lastRequest) {
    const matches = mappings.filter(([title])=>cal.normalize(title) === cal.normalize(lastRequest.name));
    if (matches.length > 1) return {review:true};
    mapping = matches[0];
  }
  if (entry.offeredTreatment && lastRequest && !mapping && !entry.suggestedRoute) {
    const routes = require('./leadAssistantTreatmentOptions.service').catalogueRoutes(fields).filter(row=>cal.normalize(row.name)===cal.normalize(lastRequest.name));
    if (routes.length !== 1) return {review:true,routeFor:lastRequest.name};
    const route = routes[0];
    mapping = [route.name,route.service,route.person];
  }
  if (!mapping && !offer && subject.area) {
    // Route only a first assessment, based on an unambiguous service AND professional
    // in the clinic's mappings for this area. This does not attribute a promotion or price.
    const matching = mappings.filter(([title,service]) => subject.area.words.test(cal.normalize(title)) &&
      /\b(?:valoracion|primera visita|evaluacion)\b/.test(cal.normalize(service)));
    const routes = new Set(matching.map(([,service,professional]) => JSON.stringify([cal.normalize(service),cal.normalize(professional)])));
    if (routes.size === 1 && !/\b(?:servicio de agenda|profesional de agenda)\b/i.test(raw)) mapping = matching[0];
  }
  if (!mapping && !offer && (!subject.area || subject.area.name === 'rostro')) {
    const lastSubject = [...historical.filter(m => m.role === 'user').map(m => m.text),raw]
      .filter(text => discovery.asksFillerOffer(text) || discovery.fillerArea(text)).at(-1);
    const area = lastSubject && discovery.fillerArea(lastSubject);
    if (lastSubject && (!area || area.name === 'rostro') && discovery.asksFillerOffer(lastSubject)) {
      const {offerSections, isOfferActive} = require('./leadAssistantPromotionImages.service');
      const family = [...offerSections(fields.promotions).values()].filter(s =>
        isOfferActive(s,{timezone}) && discovery.isFillerOffer(s));
      const routes = mappings.filter(([title,service]) => family.some(s => cal.normalize(s.title) === cal.normalize(title)) &&
        /\b(?:valoracion|primera visita|evaluacion)\b/.test(cal.normalize(service)));
      const unique = new Set(routes.map(([,service,person]) => JSON.stringify([cal.normalize(service),cal.normalize(person)])));
      if (unique.size === 1) mapping = routes[0];
    }
  }
  const suggested = entry.suggestedRoute || pending?.suggestedRoute;
  if (suggested) mapping = [suggested.name,suggested.service,suggested.person];
  const catalog = await cal.services(db, clinic, fields, suggested ? null : offer);
  const choices = mapping ? catalog.filter(item => [item.name, item.code].some(name => cal.normalize(name) === cal.normalize(mapping[1]))) : catalog;
  if (mapping && choices.length !== 1) return { review: true };
  const assessmentOnly = !!(entry.assessmentOnly || pending?.assessmentOnly);
  if (assessmentOnly && choices.some(t => !/\b(?:valoracion|evaluacion|consulta inicial|primera consulta)\b/.test(cal.normalize(t.name)))) return {review:true,routeFor:'una primera valoración'};
  if (!choices.length) return { review: true };
  const treatment = cal.pickTreatment(choices, raw, offer, pending?.treatment?.id);
  if (!treatment && lastRequest) return {review:true, routeFor:lastRequest.name};
  if (!treatment && pending?.stage === 'service' && !requestBooking && !subject.area) return null;
  if (!treatment)
    return materialize(async () => ({
      stage: 'service',
      reply: cal.bookingCorrection(raw)
        ? 'Claro, una cita. ¿Qué te gustaría tratar?'
        : '¿Qué zona o tratamiento te gustaría valorar? Así puedo buscar la agenda adecuada.',
    }));
  const lead = preview ? { es_paciente:false } :
    thread.lead_id &&
    (await db.LeadIntake.findOne({
      where: { id: thread.lead_id, clinica_id: thread.clinic_id, archived_at: null },
      attributes: [
        'id',
        'clinica_id',
        'grupo_clinica_id',
        'campana_id',
        'nombre',
        'telefono',
        'email',
        'archived_at',
        'es_paciente',
        'external_source',
      ],
      raw: true,
    }));
  const allowLeadPair = !thread.patient_id && !lead?.es_paciente
    && (lead || thread.channel === 'whatsapp')
    && require('./leadAssistantOverlap.service').allowsLeadPair(fields.booking);
  const currentOffer =
    pending?.treatment?.id === treatment.id && (!pending.area || !subject.area || pending.area === subject.area.name) && pending.stage !== 'booked' && pending.slots?.length;
  const professional = await localProfessional(db, thread.clinic_id, raw);
  if (professional.unclear) return { review: true };
  const assigned = mapping ? await localProfessional(db, thread.clinic_id, 'Profesional de agenda: ' + mapping[2]) : null;
  if (mapping && (!assigned?.id || (professional.id && professional.id !== assigned.id))) return { review: true };
  const professionalId = assigned?.id || professional.id || (currentOffer ? pending.professionalId : null);
  const calendar = cal.requestedCalendar(statedTime ? 'a las '+replyWords.replace(/^a las? /,'') : raw, timezone, now);
  if (calendar && statedTime && pending.calendar) {
    calendar.date = pending.calendar.date;
    calendar.days = pending.calendar.days;
  }
  if (!calendar)
    return materialize(async () => ({
      stage: 'service',
      treatment,
      ...(assessmentOnly ? {assessmentOnly:true} : {}),
      ...(suggested ? {suggestedRoute:suggested} : {}),
      reply: '¿Qué día futuro te vendría bien para la cita?',
    }));
  async function propose({ range = calendar, prefix = '', afterConflict = false } = {}) {
    const search = requestedRange => searchSlots({
      db,
      clinic,
      treatment,
      calendar: requestedRange,
      patientId: thread.patient_id,
      pairLead: allowLeadPair ? { id: lead?.id || null } : null,
      professionalId,
      now,
      capabilities,
    });
    let available = await search(range);
    if (!available.length && (afterConflict || (range.days === 1 && !range.hourMinute))) {
      const next = { ...range, date: addDays(range.date, range.days), days: 7 };
      available = await search(next);
      if (available.length) {
        range = next;
        prefix += afterConflict ? 'Si te encaja otro día, tengo estas alternativas. ' : 'Ese día no quedan huecos. ';
      }
    }
    if (!available.length && (statedTime || entry.answersScheduleInvitation) && range.hourMinute?.kind === 'at') {
      const nearby = {...range, hourMinute:null};
      available = await search(nearby);
      if (available.length) {
        range = nearby;
        prefix += 'A esa hora no tengo disponibilidad. ';
      }
    }
    const slots = /\b(?:dos|2) (?:alternativas|opciones|huecos)\b/i.test(fields.booking) ? available.slice(0, 2) : available;
    const repeated = currentOffer && !afterConflict;
    const assessment = !offer && /\b(?:valoracion|primera visita)\b/.test(cal.normalize(treatment.name));
    const assessmentIntroduction = suggested && subject.area
      ? 'Para valorar '+subject.area.label+(assigned?.name ? ' con '+assigned.name : '')+' puedo ofrecerte '
      : 'Para una primera valoración puedo ofrecerte ';
    const introduction = assessmentOnly ? assessmentIntroduction : repeated ? 'Las horas que tengo disponibles son ' : assessment && subject.area
      ? 'Para una primera valoración puedo darte cita ' : 'Para tu tratamiento puedo darte cita ';
    return materialize(async () =>
      slots.length
        ? {
            stage: 'offered',
            ...(assessmentOnly ? {assessmentOnly:true} : {}),
            ...(suggested ? {suggestedRoute:suggested} : {}),
            offerMessageId: entry.messageId,
            treatment,
            professionalId,
            calendar: range,
            ...(afterConflict && pending.contact ? { contact: pending.contact } : {}),
            slots,
            requestKey: randomUUID(),
            reply: prefix + introduction + cal.displayOptions(slots, timezone) +
              (slots.length === 1 ? '. ¿Te viene bien?' : '. ¿Cuál te viene mejor?'),
          }
        : {
            stage: 'service',
            calendar: range,
            ...(assessmentOnly ? {assessmentOnly:true} : {}),
            ...(suggested ? {suggestedRoute:suggested} : {}),
            treatment,
            reply:
              prefix +
              'No tengo hueco para '+(assessmentOnly ? 'esa valoración' : 'tu tratamiento')+' en esas fechas. ¿Qué otro día te iría bien?',
          }
    );
  }
  if (pending?.stage === 'booked' && choice) {
    return materialize(async () => ({
      ...pending,
      reply:
        'Tu cita ya está reservada para el ' + cal.display(pending.slots[pending.selected], timezone) + '.',
    }));
  }
  if (unspecifiedYes && currentOffer && !choice) {
    return materialize(async () => ({
      ...pending,
      askedAboutFirst: true,
      reply: 'Te propongo la primera hora, el ' + cal.display(pending.slots[0], timezone) +
        '. ¿Te viene bien esa? Si prefieres otra, dime cuál.',
    }));
  }
  if (again && pending.calendar) return propose({range:pending.calendar});
  if (!currentOffer || (!choice && !contactTurn)) return propose();
  if (!preview && !(await hasDelivered(db, thread, pending))) return { review: true };
  const index = choice ? choice.index : pending.selected;
  const selected = pending.slots[index];
  if (!selected || +new Date(selected.start) <= +now) return propose({ prefix: 'Ese hueco ya ha pasado. ' });
  const common = {
    ...(assessmentOnly ? {assessmentOnly:true} : {}),
    ...(suggested ? {suggestedRoute:suggested} : {}),
    offerMessageId: pending.offerMessageId,
    slots: pending.slots,
    requestKey: pending.requestKey,
    treatment,
    professionalId,
    calendar: pending.calendar,
    selected: index,
  };
  const knownPhone = thread.channel === 'whatsapp' ? normalizePhoneE164(thread.contact_id) : null;
  const entered = contactTurn && !unclear && !choice ? details : null;
  const name =
    lead?.external_source === 'quickchat_social' && lead.nombre === thread.social_alias ? null : lead?.nombre;
  const contact = {
    name: entered?.name || pending.contact?.name || name || null,
    phone: knownPhone || entered?.phone || pending.contact?.phone || lead?.telefono || null,
  };
  const needsEmail = fields.booking.split(/\r?\n/).some(line =>
    /\b(?:pregunta|pide|solicita|recoge)\w*\b.{0,190}\b(?:correo electr[oó]nico|email|e-mail)\b/i.test(line) &&
    !/\bno\s+(?:(?:hace falta|debes?)\s+)?(?:pregunt|pid|solicit|recog)/i.test(line));
  if (needsEmail) contact.email = entered?.email || pending.contact?.email || lead?.email || null;
  const needsSurname = /\bnombre y (?:un )?apellido/i.test(fields.booking);
  const missing = [];
  if (!thread.patient_id && (!contact.name || (needsSurname && !contact.name.trim().includes(' ')))) missing.push(needsSurname ? 'tu nombre y un apellido' : 'tu nombre');
  if (!thread.patient_id && !contact.phone) missing.push('tu número de móvil');
  if (needsEmail && !contact.email) missing.push('tu correo electrónico');
  if (missing.length) {
    const need = new Intl.ListFormat('es').format(missing);
    const needsReminderDetails = (!thread.patient_id && !contact.phone) || (needsEmail && !contact.email);
    const question = needsReminderDetails
      ? (knownPhone && needsEmail && !contact.email
          ? 'Para el recordatorio ya tengo el móvil desde el que me escribes. ¿Me indicas ' + need + '?'
          : 'Para enviarte el recordatorio de la cita, ¿me indicas ' + need + '?')
      : '¿A qué nombre dejo la cita del ' + cal.display(selected, timezone) + '? ' +
        (needsSurname ? 'Con tu nombre y un apellido es suficiente.' : '');
    const clarification = contactTurn && unclear;
    const waitingForDetails = clarification && !!pending.askedForOneDetail;
    let reply = question.trim();
    if (choice && pending.stage === 'contact' && index !== pending.selected)
      reply = 'De acuerdo, la nueva hora es el ' + cal.display(selected, timezone) + '. ' + reply;
    if (resumeContact) {
      reply = 'Sí, elegiste el ' + cal.display(selected, timezone) + '. Para confirmarla, ¿me indicas ' + missing[0] + '?';
    } else if (waitingForDetails)
      reply = 'La cita sigue sin confirmar. Cuando quieras retomarla, puedes escribirme ' + missing[0] + '.';
    else if (clarification)
      reply = 'La hora que elegiste es el ' + cal.display(selected, timezone) + '. Vamos paso a paso. ¿Me indicas ' + missing[0] + '?';
    return materialize(async () => ({
      ...common,
      stage: 'contact',
      askedForOneDetail: !!clarification,
      waitingForDetails: !!waitingForDetails,
      contact,
      reply,
    }));
  }
  if (!choice?.confirmed)
    return materialize(async () => ({
      ...common,
      stage: 'confirm',
      contact,
      reply:
        '¿Confirmas tu cita para el ' +
        cal.display(selected, timezone) +
        (contact.name ? ' a nombre de ' + contact.name : '') +
        '?',
    }));
  const confirmation = () => 'Tu cita ha quedado reservada para el ' + cal.display(selected, timezone) + '. Gracias.';
  // A test can confirm only a slot offered in its own in-memory conversation.
  // Re-read availability, then finish the preview before entering the real reservation transaction.
  if (preview) {
    const fresh = await searchSlots({ db, clinic, treatment, calendar:pending.calendar, patientId:null,
      pairLead:allowLeadPair ? { id:null } : null, professionalId, now, capabilities });
    if (!fresh.some(slot => slot.start === selected.start && slot.doctorId === selected.doctorId && slot.receipt === selected.receipt))
      return propose({range:pending.calendar, prefix:'Ese hueco se acaba de ocupar. ', afterConflict:true});
    return materialize(async () => ({ ...common, stage:'booked',
      reply:confirmation() }));
  }
  try {
    return await materialize(async ({ current, transaction }) => {
      if (!(await hasDelivered(db, current, pending, transaction))) return { review: true };
      const ends =
        entry.channel === 'whatsapp'
          ? Date.parse(entry.expiresAt)
          : current.last_inbound_at
            ? new Date(current.last_inbound_at).getTime() + 86400000
            : NaN;
      if (
        !Number.isFinite(ends) ||
        ends <= Date.now() ||
        !(await allowed(execution.created_by, current.clinic_id))
      )
        return { stop: 'reply_unavailable' };
      const origin = await db.Message.findOne({
        where: { id: pending.offerMessageId, conversation_id: current.id, direction: 'inbound' },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const original = origin?.metadata?.assistantBooking;
      if (
        original?.stage !== 'offered' ||
        original.requestKey !== pending.requestKey ||
        original.treatment.id !== treatment.id ||
        origin.metadata.leadAssistantTurn?.publicationVersion !== scope.version ||
        original.slots[index]?.receipt !== selected.receipt
      )
        return { review: true };
      if (original.redemption) {
        const prior = original.redemption;
        return {
          ...common,
          stage: 'booked',
          selected: prior.index,
          appointmentId: prior.id,
          patientId: prior.patientId,
          reply:
            'Tu cita ya está reservada para el ' + cal.display(original.slots[prior.index], timezone) + '.',
        };
      }
      let bookingLead = lead;
      if (!current.lead_id && !current.patient_id && current.channel === 'whatsapp') {
        const externalId = createHash('sha256')
          .update(JSON.stringify([current.clinic_id, current.contact_id]))
          .digest('hex');
        [bookingLead] = await db.LeadIntake.findOrCreate({
          where: { external_source: 'quickchat_whatsapp', external_id: externalId },
          defaults: {
            clinica_id: current.clinic_id,
            grupo_clinica_id: clinic.grupoClinicaId,
            source: 'whatsapp',
            channel: 'organic',
            status_lead: 'nuevo',
            nombre: contact.name,
            telefono: contact.phone,
          },
          transaction,
        });
        if (bookingLead.clinica_id !== current.clinic_id || bookingLead.archived_at)
          throw Object.assign(Error(), { code: 'assistant_booking_review' });
        await current.update({ lead_id: bookingLead.id }, { transaction });
      }
      const booked = await book({
        db,
        clinic,
        thread: current,
        lead: bookingLead,
        treatment,
        scope,
        actorId: execution.created_by,
        chosen: selected,
        allowLeadPair: !!allowLeadPair,
        contact,
        assessmentArea: original.assessmentOnly ? original.area : null,
        requestKey: pending.requestKey,
        transaction,
        capabilities,
      });
      await current.update({ patient_id: booked.patientId }, { transaction });
      if (bookingLead)
        await db.LeadIntake.update(
          { es_paciente: true },
          { where: { id: bookingLead.id, clinica_id: current.clinic_id }, transaction }
        );
      await origin.update(
        {
          metadata: {
            ...origin.metadata,
            assistantBooking: {
              ...original,
              redemption: { id: booked.id, patientId: booked.patientId, index },
            },
          },
        },
        { transaction }
      );
      return {
        ...common,
        stage: 'booked',
        appointmentId: booked.id,
        patientId: booked.patientId,
        reply:confirmation(),
      };
    });
  } catch (error) {
    if (
      [
        'booking_conflict',
        'booking_unavailable',
        'booking_plan_changed',
        'booking_slot_unavailable',
        'booking_priority_confirmation_required',
      ].includes(error.code)
    ) {
      return propose({ range: pending.calendar, prefix: 'Ese hueco se acaba de ocupar. ', afterConflict: true });
    }
    if (error.code === 'assistant_booking_review' || error.status === 409 || error.statusCode === 409)
      return { review: true };
    throw error;
  }
}

// A lead-only rule may finish the receipt for the same turn that linked the patient.
async function excludedPatient(db, rule, thread, messageId, transaction) {
  if (rule.audience !== 'leads' || !thread.patient_id) return false;
  const row = await db.Message.findOne({
    where: { id: messageId, conversation_id: thread.id, direction: 'inbound' },
    attributes: ['metadata'],
    transaction,
    raw: true,
  });
  const receipt = row?.metadata?.assistantBooking;
  return !(
    receipt?.stage === 'booked' &&
    receipt.patientId === thread.patient_id &&
    receipt.appointmentId === row.metadata.assistantAppointment?.id &&
    row.metadata.leadAssistantTurn?.publicationVersion === rule.version
  );
}

module.exports = { processTurn, previous, readContact, excludedPatient, bookingHistory };
