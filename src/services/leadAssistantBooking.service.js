'use strict';

const { randomUUID, createHash } = require('node:crypto');
const cal = require('./leadAssistantCalendar.service');
const { addDays } = require('../lib/personal-schedule-recurring');
const { normalizePhoneE164 } = require('../lib/phone');
const { normalizeHumanName } = require('../lib/name');
const { assistantCommercialText, explicitOptOut } = require('./socialLeadInterestClassification.service');
const { areaByName, areaIn, goal, wantsVolumeReduction } = require('./leadAssistantConversationPolicy.service');
const { bookingSubjectQuestion, bookingAreaQuestion } = require('./leadAssistantBookingInvitation.service');
const { bookingPhone, invalidBookingPhone, backupEmailAnswer, offersBackupEmail, backupEmailPrompt, invalidBackupEmail, validContactEmail } = require('./leadAssistantBookingContact.service');
const { commercialText, isConfirmation } = require('./leadAssistantRequest.service');
const { reserve } = require('./leadAssistantReservation.service');

function readContact(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 300 || /[<>\n]/.test(value)) return null;
  const emailText = value.match(/(?:^|[\s,;])([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63})(?=$|[\s,;])/i);
  const address = emailText?.[1];
  const email = validContactEmail(address) ? address : null;
  const withoutEmail = address ? value.replace(address, '') : value;
  if (withoutEmail.includes('@')) return null;
  const phoneText = withoutEmail.match(/(?:\+|00)?\d(?:[ ().-]*\d){7,}/);
  const phone = phoneText ? bookingPhone(phoneText[0])?.phone || null : null;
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
  if (!prior?.executionId) return false;
  const delivered = { [db.Sequelize.Op.in]: ['sent', 'delivered', 'read'] };
  const automated = await db.Message.count({
    where: {
      conversation_id: thread.id, direction: 'outbound', status: delivered,
      'metadata.execution_id': prior.executionId, 'metadata.source': 'automations_v2',
    },
    transaction,
  });
  if (automated) return true;
  if (prior.stage !== 'offered' || !prior.slots?.length || !prior.offerMessageId || thread.channel !== 'whatsapp') return false;
  const session = await db.LeadAssistantSession.findOne({
    where: {conversation_id: thread.id, clinic_id: thread.clinic_id},
    attributes: ['conversation_id', 'origin_message_id', 'origin_input', 'state'], raw: true, transaction,
  });
  if (session?.state !== 'active' || session.origin_input !== 'whatsapp_operator_resume') return false;
  const boundary = await require('./leadAssistantHandoff.service').humanReplyBoundary(db,session,transaction);
  if (boundary <= prior.offerMessageId) return false;
  const manual = await db.Message.findOne({
    where: {id: boundary, conversation_id: thread.id, direction: 'outbound', message_type: 'text',
      status: {[db.Sequelize.Op.in]: ['delivered', 'read']}},
    attributes: ['content'], raw: true, transaction,
  });
  if (!manual?.content) return false;
  const clinic = await db.Clinica.findByPk(thread.clinic_id,{attributes:['id_clinica','configuracion'],raw:true,transaction});
  return manual.content.includes(cal.displayOptions(prior.slots,cal.resolveClinicTimezone(clinic)));
}

function requestedProfessional(text) {
  return String(text).match(
    /\b(?:con (?:el |la )?(?:dr\.?|dra\.?|doctor|doctora|profesional)|(?:profesional|doctor[a]?) de agenda\s*:)\s+([\p{L}][\p{L} .'-]{1,65})/iu
  )?.[1] || null;
}

async function localProfessional(db, clinicId, text) {
  const requested = requestedProfessional(text);
  if (!requested) return { id: null };
  const rows = await db.DoctorClinica.findAll({
    where: { clinica_id: clinicId, activo: true, recibe_citas: true },
    attributes: ['doctor_id'],
    include: [{ model: db.Usuario, as: 'doctor', attributes: ['nombre', 'apellidos'], required: true }],
    raw: true,
    nest: true,
  });
  const request = ' ' + cal.normalize(requested) + ' ';
  const matches = rows.filter((r) =>
    [r.doctor.nombre, r.doctor.apellidos, ...(r.doctor.apellidos || '').split(/\s+/), [r.doctor.nombre, r.doctor.apellidos].join(' ')].some(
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
  const history = state.historyQuestion ? [{role:'user',text:state.historyQuestion}] :
    area ? [{role:'user',text:'Consulta sobre '+(state.volume ? 'volumen en ' : '')+area.label+'.'}] : [];
  if (state.awaitingSubject) history.push({role:'user',text:state.reduceVolume ? 'Pido cita para reducir volumen.' : 'Quiero pedir una cita.'});
  if (state.stage === 'offered') history.push({role:'assistant',text:'Se ofrecieron horarios. Aún no se ha confirmado la cita.'});
  if (state.stage === 'booked' || state.stage === 'backup_email_done')
    history.push({role:'assistant',text:'La cita quedó confirmada en esta conversación.'});
  return history;
}

const scheduleLanguage = /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|tarde|semana|mediodia|medio dia)\b|\b(?:a las?|a partir de(?: las?)?|antes de las?|despues de las?|desde las?|hasta las?) \d{1,2}\b|\d{1,4}[/-]\d{1,2}|\b\d{1,2} de [a-z]+\b/;

function schedulePreference(parts, timezone, now) {
  let date, days, period, hourMinute, explicit = false;
  const statements = parts.flatMap(part => part.split(/(?<=[.!?])\s+|,\s*(?=(?:el |la |mejor |por la |a las |antes |despu[eé]s |hoy|ma[ñn]ana))|\s+\b(?:no,?\s+mejor|pero mejor|en realidad mejor)\s+/iu));
  for (const part of statements) {
    const words = cal.normalize(part);
    const flexible = /\b(?:cualquier hora|a la hora que sea|me da igual la hora)\b/.test(words);
    if (!flexible && !cal.dayPeriod(part) && !scheduleLanguage.test(words)) continue;
    if (/\b(?:no puedo|no me (?:va|viene) bien|(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana) no)\b/.test(words)) continue;
    explicit = true;
    const range = cal.requestedCalendar(part, timezone, now);
    if (!range) return { invalid:true };
    if (range.days === 1 || /\b(?:proxima semana|semana que viene)\b/.test(words)) {
      date = range.date;
      days = range.days;
    }
    if (range.period || range.hourMinute) {
      period = range.period || null;
      hourMinute = range.hourMinute || null;
    }
    if (flexible) {
      period = null;
      hourMinute = null;
    }
  }
  return explicit ? { date, days, period, hourMinute } : null;
}

function contactInGroup(parts, chosen) {
  const fields = {};
  for (const part of parts) {
    if (part === chosen || /[?¿]/u.test(part) || scheduleLanguage.test(cal.normalize(part))) continue;
    const contact = readContact(part);
    if (!contact) continue;
    if (contact.name && (/^(?:me llamo|mi nombre es|soy)\b/i.test(part) || /^\p{Lu}\p{Ll}+(?: \p{Lu}\p{Ll}+){0,3}$/u.test(part))) {
      fields.name = fields.name && !fields.name.includes(' ') && !contact.name.includes(' ') ? fields.name+' '+contact.name : contact.name;
    }
    if (contact.phone) fields.phone = contact.phone;
    if (contact.email) fields.email = contact.email;
  }
  return Object.keys(fields).length ? fields : null;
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
  const parts = entry.parts || [raw];
  const commercialInput = commercialText(entry);
  const statusRequest = cal.asksSessionAppointment(raw);
  const asksToBook = parts.some(cal.bookingRequest) || cal.bookingRequest(raw);
  if (scope.originMessageId === scope.messageId && !statusRequest && !asksToBook) return null;
  const searchSlots = preview?.calendar === 'demo'
    ? params => require('./leadAssistantSampleCalendar.service').sampleSlots(params)
    : findSlots || cal.available;
  const previousBooking = preview ? preview.booking : await previous(db, scope);
  // An explicit treatment choice must obtain its own service, professional
  // and free times, including on a thread started by an earlier release.
  const pending = entry.switchedOffer && previousBooking?.stage!=='booked' ? null : previousBooking;
  const replyWords = cal.normalize(raw);
  const offeredPreVisit = pending?.stage !== 'booked' && pending?.calendar?.offeredPreVisit;
  const acceptsAbsence = offeredPreVisit && /\b(?:quiero|prefiero|puedo|me (?:va|viene) bien)\b.{0,85}\b(?:aunque (?:el doctor )?no este|sin (?:el |la )?doctor[a]?)\b/.test(replyWords);
  const declinesPreVisit = /\b(?:no (?:quiero|prefiero|puedo|me (?:va|viene) bien|me interesa|acepto)|sin visita previa|descarto)\b/.test(replyWords);
  const wantsDoctor = !acceptsAbsence && /\b(?:con|ver) (?:el |al |la |a la )?(?:dr|dra|doctor[a]?)\b/.test(replyWords);
  const wantsPreVisit = !/[¿?]/u.test(raw) && !declinesPreVisit && !wantsDoctor &&
    (/^(?:(?:si|vale) )?(?:(?:quiero|prefiero|elijo|me interesa|me queda mejor|me gustaria|me quedo con) )?(?:(?:la|una|esa) )?(?:visita|consulta|cita) previa\b/.test(replyWords) ||
      acceptsAbsence || (offeredPreVisit?.person && ['primero', 'solo'].some(choice =>
        (' '+replyWords+' ').includes(' '+choice+' con '+cal.normalize(offeredPreVisit.person)+' '))));
  const mentionedDay = replyWords.match(/\b(?:el(?: dia)?|dia) (\d{1,2})\b/)?.[1];
  const mentionedDate = raw.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
  const choosesPreVisit = offeredPreVisit && wantsPreVisit &&
    (!mentionedDay || Number(mentionedDay) === Number(offeredPreVisit.date.slice(-2))) &&
    (!mentionedDate || mentionedDate === offeredPreVisit.date);
  const preVisitQuery = choosesPreVisit ? offeredPreVisit.date+' '+raw : '';
  const backupEmail = pending?.stage === 'booked' && pending.awaitingBackupEmail && backupEmailAnswer(raw);
  const companion = ['offered','contact','confirm'].includes(pending?.stage) && /\b(?:mi [a-z]+ y yo|yo y mi [a-z]+|somos dos|(?:ir|venir|cita|valoracion) (?:las|los) dos|dos (?:personas|valoraciones|citas))\b/.test(replyWords);
  const sameForCompanion = pending?.askedAboutCompanion && /^(?:si|la misma|lo mismo|el mismo|las dos|los dos)(?: zona| valoracion| tratamiento| para lo mismo)?$/.test(replyWords);
  const discovery = require('./leadAssistantOfferDiscovery.service');
  const assessment = ['contact','confirm','offered'].includes(pending?.stage) &&
    /\b(?:valoracion|primera (?:visita|consulta)|evaluacion)\b/.test(cal.normalize(pending.treatment?.name));
  const comparesFees = assessment && discovery.visitComparedToTreatment.test(replyWords);
  const followupFee = pending?.answeredConsultationFee && /\bsi no (?:me (?:hago|lo hago)|contrato|hago|reserv[oae]) (?:el |ningun |ninguna )?(?:tratamiento|sesion)\b/.test(replyWords);
  const feeQuestion = assessment && !cal.bookingRequest(raw) &&
    (followupFee || discovery.asksConsultationFee(raw,[],true) || (comparesFees && /precio|cuesta|coste/.test(replyWords)));

  const postponed = pending && !['booked','deferred'].includes(pending.stage) &&
    (cal.defersBooking(raw) || /^(?:(?:p+f+|bueno|gracias|ahora) )?(?:mejor (?:para )?otro dia|lo dejamos para otro dia|ahora no|lo pensare|me lo (?:pienso|pensare)|prefiero pensarlo)(?: gracias)?$/.test(replyWords));
  // A pending slot can survive a side question. Only a reply to the actual
  // booking prompt can select or confirm it implicitly.
  const lastBooking = !!pending?.reply && (previousAnswer?.endsWith(pending.reply) ||
    (pending.stage === 'offered' && previousAnswer === require('./leadAssistantBookingInvitation.service').offeredSlotsReminder));
  const anotherDay = /^(?:y |pero )?(?:(?:(?:puede|podria) ser |(?:hay|tienes|teneis) (?:huecos? (?:para |en )?)?)?otro dia|que otros dias (?:hay|tienes|teneis))$/.test(replyWords);
  const dayDoesNotWork = /\b(?:no (?:me (?:va|viene) bien|(?:voy a )?poder(?: ir)?|puedo(?: (?:ir|venir|acudir))?) (?:en )?(?:ese dia|esa fecha)|(?:ese dia|esa fecha) (?:no (?:puedo|me (?:va|viene) bien)|(?:me )?va mal|(?:tengo que )?trabaj[oa]))\b/.test(replyWords);
  const hasPreferredDate = /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|semana que viene|el \d{1,2})\b/.test(replyWords);
  const offeredDay = pending?.slots?.[0]?.local?.slice(0,10);
  const oneDay = offeredDay && pending.slots.every(slot=>slot.local.slice(0,10)===offeredDay);
  const replyingToDays = pending?.stage === 'offered' && lastBooking && offeredDay;
  const asksForAnotherDay = replyingToDays && (anotherDay || (oneDay && dayDoesNotWork && !hasPreferredDate));
  const clarifyDay = replyingToDays && !oneDay && dayDoesNotWork && !hasPreferredDate && !anotherDay;
  const awaitingAnswer = lastBooking && (pending.stage === 'contact' || /[?¿]/u.test(pending.reply));
  const affirmative = /^(?:si|ok(?:ay|ey)?|vale|de acuerdo|me viene bien|que si(?: cone)?)$/.test(replyWords);
  const waitingOnContact = pending?.stage === 'contact' && pending.waitingForDetails && (!previousAnswer || lastBooking);
  const asksForContactStep = pending?.stage === 'contact' &&
    /^(?:(?:y|entonces|ahora|pues|vale) )?(?:que (?:me )?(?:falta|pides|necesitas)|que datos? (?:(?:me|te) )?(?:faltan?|necesitas|pides|paso|doy|mando)|que te (?:doy|paso|mando)|te paso mis datos)(?: para (?:reservar|confirmar|la cita|la reserva))?$/.test(replyWords);
  const resumeContact = asksForContactStep || (pending?.stage === 'contact' && isConfirmation(raw)) ||
    (waitingOnContact && /^(?:si|que si(?: cone)?|(?:si )?(?:quiero (?:la cita|reservar|seguir)|vamos a reservar|sigamos|continuemos|reservamela)|que (?:falta|datos (?:faltan|necesitas)))$/.test(replyWords));
  const unclear = resumeContact || affirmative || /^(?:so|la que hemos dicho)$/.test(replyWords) ||
    (replyWords.split(' ').length === 1 && offer && areaIn(raw)?.words.test(cal.normalize(offer.title)));
  if (waitingOnContact && unclear && !resumeContact) {
    return { stop:'assistant_waiting_for_contact' };
  }
  const asksForPhone = pending?.stage === 'contact' && (pending.requestedContact === 'phone' ||
    (!pending.requestedContact && pending.contact?.name && !pending.contact?.phone));
  const phoneFragments = parts.length > 1 && parts.every(part=>/^[\d+ ().-]+$/.test(part));
  const lastPhone = asksForPhone && bookingPhone(parts.at(-1));
  const phoneAnswer = asksForPhone && phoneFragments && !lastPhone?.phone ? bookingPhone(parts.join(' ')) : lastPhone;
  const details = pending?.stage === 'contact' && !/[?¿]/u.test(raw) ? readContact(raw) : null;
  const isPendingName = details?.name && ['name', 'surname'].includes(pending?.requestedContact) &&
    (/^(?:me llamo|mi nombre es|a nombre de) /iu.test(raw) ||
      /^\p{Lu}\p{Ll}+(?: (?:de|del|la|los|las|\p{Lu}\p{Ll}+)){1,4}$/u.test(raw));
  let contactTurn = !postponed && pending?.stage === 'contact' && !wantsHumanInput(raw) &&
    ((awaitingAnswer && unclear) || resumeContact || phoneAnswer ||
      (details && (lastBooking || waitingOnContact || isPendingName || details.phone || details.email)));
  const explicitlyConfirms = isConfirmation(raw) || (lastBooking && /^(?:si confirmo|confirmo|confirmado)$/.test(replyWords));
  const select = part => pending?.slots?.length &&
    cal.selection(part,pending.slots,pending.stage === 'confirm' && (awaitingAnswer || explicitlyConfirms) ? pending.selected : null,
      lastBooking && ['offered','confirm'].includes(pending.stage));
  const chosenPart = asksForPhone && phoneFragments ? null : parts.length > 1 ? parts.findLast(part => select(part)) : raw;
  const choice =
    pending?.slots?.length &&
    (select(explicitlyConfirms ? 'confirmo' : chosenPart) ||
      (pending.stage === 'offered' && (pending.slots.length === 1 || pending.askedAboutFirst) && awaitingAnswer && affirmative
        ? { index: 0, confirmed: false } : null));
  const groupedContact = parts.length > 1 && (choice || pending?.stage === 'contact') ? contactInGroup(parts,chosenPart) : null;
  if (groupedContact && !postponed && pending?.stage === 'contact') contactTurn = true;
  const again = pending?.treatment && /^(?:(?:si|vale) )?(?:(?:y )?las al(?:t)?ernativas|(?:y )?las opciones|las de cita|las horas|dimel[oa]s|dime las horas|(?:me )?(?:recuerdas|repites) (?:las horas|los huecos|los horarios)(?: que me (?:diste|ofreciste))?)$/.test(cal.normalize(raw));
  const commercial = commercialInput;
  const mentionedArea = areaIn(raw);
  const bodyVolume = ['abdomen','caderas','cintura','brazos','piernas','gluteos','muslos'].includes(mentionedArea?.name) &&
    /\b(?:cita|valoracion) para (?:el |la )?volumen\b/.test(replyWords);
  const reduceVolume = !!commercial && (wantsVolumeReduction(raw) || bodyVolume);
  const bareArea = mentionedArea && !/[?¿]/u.test(raw) &&
    replyWords.replace(/^(?:(?:pues|seria|para|en|el|la|los|las|mi|mis|la zona de|sobre todo) )+/, '') === mentionedArea.words.exec(replyWords)?.[0];
  // People sometimes send their contact details before choosing one of the offered times.
  // Retain control of the appointment here so those details never go to the language model.
  const offeredPhone = pending?.stage === 'offered' && /^\+?[\d() .-]{7,22}$/.test(raw) ? bookingPhone(raw) : null;
  const offeredEmail = pending?.stage === 'offered' && raw.includes('@') ? backupEmailAnswer(raw) : null;
  const offeredName = awaitingAnswer && pending.stage === 'offered' && !choice && !mentionedArea &&
    (/^(?:me llamo|mi nombre es|a nombre de|soy) /iu.test(raw) ||
      (/^\p{Lu}\p{Ll}+(?: \p{Lu}\p{Ll}+)?$/u.test(raw) && !discovery.namedClinicTreatment(fields, raw) &&
        !cal.bookingRequest(raw) && !cal.dayPeriod(raw) && !hasPreferredDate && !affirmative)) && readContact(raw)?.name;
  const asksForSubject = /¿(?:para qué tratamiento|(?:en )?qué zona)\b[^¿?]*\?$/iu.test(previousAnswer || '');
  let earlierMessages, legacySubject = false, legacyReduction = false;
  if (!pending && asksForSubject && commercial && (reduceVolume || bareArea)) {
    // Conversations that started before this booking step was stored can
    // continue only from the person's own recent appointment request.
    earlierMessages = await readHistory();
    const lastUsers = earlierMessages.filter(item => item.role === 'user').slice(-2);
    legacyReduction = wantsVolumeReduction(lastUsers.at(-1)?.text || '') && cal.bookingRequest(lastUsers.at(-2)?.text);
    legacySubject = legacyReduction || cal.bookingRequest(lastUsers.at(-1)?.text);
  }
  const awaitingSubject = pending?.stage === 'service' && lastBooking && (pending.awaitingSubject || asksForSubject);
  const answersSubject = (awaitingSubject || legacySubject) && (reduceVolume || bareArea);
  const requestBooking = !!commercial && (asksToBook || again || answersSubject || choosesPreVisit);
  if (wantsHumanInput(raw)) return null;
  const statedTime = pending?.stage === 'offered' && lastBooking &&
    /^(?:a las? )?(?:[01]?\d|2[0-3])(?::[0-5]\d)?$/.test(replyWords);
  const revisesDate =
    !!pending &&
    ['service', 'offered', 'contact', 'confirm'].includes(pending.stage) && !!commercial &&
    (requestBooking || ((lastBooking || cal.schedulingCorrection(raw) !== raw || /^(?:(?:no |si |vale )?mejor|prefiero|puede ser|me vendria mejor|podria ser|(?:(?:puedes|podeis|podria|podriais) )?(?:a partir de|antes de las?|despues de las?|desde las?))\b/.test(replyWords)) &&
      !/\b(?:efectos?|resultados?|notar\w*|sirv\w*|cuesta|precio|dura|incluye|venc\w*|caduc\w*)\b/.test(replyWords))) &&
    (cal.dayPeriod(raw) || scheduleLanguage.test(replyWords));
  const unspecifiedYes =
    pending?.stage === 'offered' && awaitingAnswer && (unclear || replyWords === 'confirmo');
  if (
    !postponed && !feeQuestion && !statusRequest && !requestBooking && !asksForAnotherDay && !clarifyDay && !backupEmail && !companion && !sameForCompanion &&
    !choice && !offeredPhone && !offeredName && !offeredEmail &&
    !contactTurn &&
    !statedTime && !revisesDate &&
    !unspecifiedYes &&
    !(pending?.stage === 'service' && !pending.awaitingSubject && lastBooking && commercial && !/[?¿]/.test(raw) && !/\b(?:recomiend|prefiero esperar|mejor no|no lo se|no se)\w*/.test(cal.normalize(raw)))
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
  const statedPreference = (requestBooking || revisesDate || statedTime) &&
    schedulePreference(preVisitQuery ? [preVisitQuery] : parts, timezone, now);
  const calendarPreference = statedPreference?.invalid ? null : {
    ...(pending?.calendarPreference || entry.calendarPreference),
    ...Object.fromEntries(Object.entries(statedPreference || {}).filter(([, value]) => value !== undefined)),
  };
  const historical = earlierMessages || await readHistory();
  const earlier = bookingHistory(pending);
  const subject = goal([...earlier,...historical],raw);
  const activeArea = areaByName(entry.subjectArea);
  if (activeArea && activeArea !== subject.area) {
    subject.area = activeArea;
    subject.reducing = false;
  }
  const assessmentAreas = (entry.assessmentAreas || []).map(areaByName).filter(Boolean).map(area => area.name);
  const assessmentDetails = assessmentAreas.length ? {assessmentAreas} : {};
  async function materialize(build) {
    function context(state) {
      const historyQuestion = (requestBooking || (state.stage === 'service' && bareArea)) && !offeredPhone && !offeredName && !offeredEmail && !details && !groupedContact
        ? commercial : null;
      return { ...state, ...assessmentDetails, area:subject.area?.name || null, volume:subject.reducing,
        calendarPreference, historyQuestion };
    }
    if (preview) {
      const state = await build({ current:thread });
      if (!state?.stage || state.review || state.stop) return state;
      preview.booking = context(state);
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
      if (!state?.stage || state.review || state.stop) return state;
      const complete = { ...context(state), executionId: execution.id, createdAt: now.toISOString() };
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
  if (backupEmail) {
    if (!(await allowed(execution.created_by, thread.clinic_id))) return { stop:'assistant_turn_unavailable' };
    return materialize(async ({ current, transaction }) => {
      let start = pending.slots[pending.selected].start;
      let appointment;
      if (!preview) {
        appointment = current.patient_id === pending.patientId &&
          await db.CitaPaciente.findOne({where:{id_cita:pending.appointmentId,clinica_id:current.clinic_id,
            paciente_id:pending.patientId,inicio:{[db.Sequelize.Op.gt]:now},
            estado:{[db.Sequelize.Op.ne]:'cancelada'}},attributes:['import_metadata','lead_intake_id','inicio'],transaction});
        if (appointment?.import_metadata?.source_quickchat_assistant?.request_key !== pending.requestKey ||
            !await hasDelivered(db,current,pending,transaction)) return {stop:'assistant_turn_unavailable'};
        start = appointment.inicio;
      }
      if (backupEmail.invalid) return {reply:invalidBackupEmail};
      let reply = 'De acuerdo.';
      if (backupEmail.email) {
        if (preview) {
          reply = 'Gracias. He guardado tu correo como contacto de respaldo.';
        } else {
          const empty = {[db.Sequelize.Op.or]:[{email:null},{email:''}]};
          const [updated] = await db.Paciente.update({email:backupEmail.email}, {where:{...empty,id_paciente:pending.patientId,
            clinica_id:current.clinic_id},transaction});
          if (updated && current.lead_id && current.lead_id === appointment.lead_intake_id)
            await db.LeadIntake.update({email:backupEmail.email}, {where:{...empty,id:current.lead_id,
              clinica_id:current.clinic_id,archived_at:null,es_paciente:true},transaction});
          reply = updated ? 'Gracias. He guardado tu correo como contacto de respaldo.' : 'Gracias. Ya tenemos un correo de contacto para tu cita.';
        }
      }
      return {...pending,stage:'backup_email_done',awaitingBackupEmail:false,
        reply:reply+' ¡Nos vemos el '+cal.display({start},timezone)+'!'};
    });
  }
  if (postponed) {
    const price = discovery.priceWhenDeferring(offer, raw, fields);
    const invitation = require('./leadAssistantBookingInvitation.service');
    if (invitation.confirmationQuestion(raw))
      return materialize(async () => ({stage:'deferred',reply:invitation.confirmationExplanation}));
    return materialize(async () => ({stage:'deferred', reply:price
      ? price + ' No hemos reservado ninguna hora.'
      : 'Claro, lo dejamos para otro día. No hemos reservado ninguna hora.'}));
  }
  if (clarifyDay) return materialize(async () => ({...pending,stage:'service',slots:[],reply:'¿Qué día te vendría mejor para la valoración?'}));
  if (feeQuestion) {
    const fee = (comparesFees && discovery.bookingPriceAnswer(fields,offer,raw)) || discovery.consultationFee(fields,followupFee ? '¿La valoración es gratis?' : raw,[],true,offer) || 'El equipo tendría que confirmarte el coste de la valoración.';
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
  if (companion || sameForCompanion) {
    const purpose = subject.area ? ' para valorar '+subject.area.label : ' para esta valoración';
    const resume = pending.replyBeforeCompanion || pending.reply;
    const reply = sameForCompanion
      ? 'De acuerdo, queréis una cita cada una'+purpose+'. Podemos seguir con tu cita por aquí. Tu acompañante puede escribirnos para pedir la suya. '+
        (pending.stage === 'offered' ? '¿Cuál de los horarios que te propuse te viene mejor?' : resume)
      : 'Si tu acompañante también quiere una valoración, cada persona necesita su cita'+purpose+'. ¿Quiere valorar lo mismo que tú?';
    return materialize(async () => ({...pending,askedAboutCompanion:!sameForCompanion,replyBeforeCompanion:sameForCompanion ? null : resume,reply}));
  }
  if (!(await allowed(execution.created_by, thread.clinic_id))) return { review: true };
  if (entry.askBookingSubject) return materialize(async () => ({
    stage:'service', awaitingSubject:true, reply:bookingSubjectQuestion,
  }));
  const reducingForAssessment = !offer && !entry.suggestedRoute && requestBooking && (reduceVolume || (answersSubject && (pending?.reduceVolume || legacyReduction)));
  if (reducingForAssessment) subject.reducing = true;
  if (reducingForAssessment && !subject.area) return materialize(async () => ({
    stage:'service', awaitingSubject:true, reduceVolume:true, reply:'¿En qué zona te gustaría reducir volumen?',
  }));
  const mappings = require('../lib/lead-assistant-tables').tableRows(fields.booking, [
    /promocion|oferta/, /tratamiento|servicio/, /persona|profesional/,
  ]);
  const mapped = offer ? mappings.filter(([title]) => cal.normalize(title) === cal.normalize(offer.title)) : [];
  if (mapped.length > 1) return { review:true };
  let mapping = mapped[0];
  if (!offer && requestBooking) {
    const explicit = mappings.filter(([title]) => (' '+replyWords+' ').includes(' '+cal.normalize(title)+' '));
    if (explicit.length === 1) mapping = explicit[0];
  }
  const volumeRoute = reducingForAssessment && subject.area &&
    require('./leadAssistantTreatmentOptions.service').volumeAssessmentRoute(fields,subject.area,mappings);
  if (reducingForAssessment && !volumeRoute) return materialize(async () => ({
    stage:'service', reply:'¿Tienes algún tratamiento en mente para '+subject.area.label+'? Así puedo buscar la valoración adecuada.',
  }));
  // A named non-promotional service may have its own booking instructions.
  // If the clinic has several agendas but no route for that known service, the
  // team can resolve it without asking the contact to repeat the treatment.
  if (!offer && !entry.suggestedRoute && requestBooking && (!pending || pending.stage === 'service')) {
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
  if (!mapping && !offer && subject.area && !/\b(?:servicio de agenda|profesional de agenda)\b/i.test(raw))
    mapping = require('./leadAssistantTreatmentOptions.service').areaAssessmentMapping(mappings,subject.area,requestBooking || pending?.stage === 'service');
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
  const suggested = entry.suggestedRoute || volumeRoute || pending?.suggestedRoute;
  if (suggested) mapping = [suggested.name,suggested.service,suggested.person];
  const catalog = await cal.services(db, clinic, fields, suggested ? null : offer);
  const choices = mapping ? catalog.filter(item => [item.name, item.code].some(name => cal.normalize(name) === cal.normalize(mapping[1]))) : catalog;
  if (mapping && choices.length !== 1) return { review: true, routeFor:mapping[0] };
  const assessmentOnly = !!(entry.assessmentOnly || volumeRoute || pending?.assessmentOnly);
  if (assessmentOnly && choices.some(t => !/\b(?:valoracion|evaluacion|consulta inicial|primera consulta|primera visita)\b/.test(cal.normalize(t.name)))) return {review:true,routeFor:'una primera valoración'};
  if (!choices.length) return { review: true };
  const treatment = cal.pickTreatment(choices, raw, offer, pending?.treatment?.id);
  if (!treatment && lastRequest) return {review:true, routeFor:lastRequest.name};
  if (!treatment && pending?.stage === 'service' && !requestBooking && !subject.area) return null;
  if (!treatment)
    return materialize(async () => ({
      stage: 'service',
      awaitingSubject:true,
      reply: cal.bookingCorrection(raw)
        ? 'Claro, una cita. ¿Qué te gustaría tratar?'
        : bookingAreaQuestion,
    }));
  const schedule = cal.clinicBookingSchedule(fields.booking, treatment);
  if (schedule?.invalid) return { review:true, routeFor:mapping?.[0] };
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
    && require('./leadAssistantOverlap.service').allowsLeadPair(fields.booking, fields.allowLeadAppointmentOverlap);
  const currentOffer =
    pending?.treatment?.id === treatment.id && (!pending.area || !subject.area || pending.area === subject.area.name) && pending.stage !== 'booked' && pending.slots?.length;
  const assigned = mapping ? await localProfessional(db, thread.clinic_id, 'Profesional de agenda: ' + mapping[2]) : null;
  const requestedName = cal.normalize(requestedProfessional(raw));
  const serviceProfessional = cal.normalize(mapping?.[1].match(/(?:^|·)\s*(?:dra?\.?|doctor[a]?)\s+([^·]+)\s*$/iu)?.[1]);
  const matchesServiceProfessional = !!requestedName && !!serviceProfessional && requestedName === serviceProfessional && assigned?.id;
  const professional = matchesServiceProfessional ? assigned : await localProfessional(db, thread.clinic_id, raw);
  if (professional.unclear) return { review: true };
  if (mapping && (!assigned?.id || (professional.id && professional.id !== assigned.id))) return { review: true };
  const professionalId = assigned?.id || professional.id || (currentOffer ? pending.professionalId : null);
  const dateQuery = preVisitQuery || (statedTime ? 'a las '+replyWords.replace(/^a las? /,'') : parts.length > 1 && statedPreference ? '' : raw);
  const calendar = cal.requestedCalendar(dateQuery, timezone, now,
    fields.prioritizeEarliestBooking === true);
  if (calendar && calendarPreference && (requestBooking || revisesDate || statedTime)) {
    if (calendarPreference.date >= cal.requestedCalendar('hoy', timezone, now).date) {
      calendar.date = calendarPreference.date;
      calendar.days = calendarPreference.days;
    }
    if (!statedTime && (calendarPreference.period || calendarPreference.hourMinute)) {
      calendar.period = calendarPreference.period;
      calendar.hourMinute = calendarPreference.hourMinute;
    }
    if (calendarPreference.date || calendarPreference.period || calendarPreference.hourMinute) delete calendar.earliestDay;
  }
  // Combine successive preferences for the same unconfirmed visit. A new day
  // keeps the requested time band and a new time band keeps an explicit date.
  if (calendar && revisesDate && pending?.calendar && !entry.switchedOffer) {
    const undated = replyWords.replace(/(?:por la|de la|esta) manana/g,'');
    const namesDate = /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|esta (?:manana|tarde)|semana|\d{1,4}[/-]\d{1,2})\b/.test(undated) || calendar.days===1;
    if (!calendar.period && !calendar.hourMinute && namesDate) calendar.period=pending.calendar.period;
    if (calendar.period && !namesDate && pending.calendar.days===1) {
      calendar.date=pending.calendar.date;
      calendar.days=1;
    }
    if (calendar.period) delete calendar.earliestDay;
  }
  if (calendar && statedTime && pending.calendar) {
    calendar.date = pending.calendar.date;
    calendar.days = pending.calendar.days;
  }
  if (calendar && asksForAnotherDay) calendar.date = addDays(pending.slots.at(-1).local.slice(0,10),1);
  if (!calendar || statedPreference?.invalid)
    return materialize(async () => ({
      stage: 'service',
      treatment,
      ...(assessmentOnly ? {assessmentOnly:true} : {}),
      ...(suggested ? {suggestedRoute:suggested} : {}),
      reply: '¿Qué día futuro te vendría bien para la cita?',
    }));
  async function propose({ range = calendar, prefix = '', afterConflict = false, contact = pending?.contact } = {}) {
    const today = cal.requestedCalendar('hoy', timezone, now).date;
    const preVisit = assigned?.name && schedule?.exceptions.find(visit => visit.date >= today &&
      ((choosesPreVisit && visit.date === offeredPreVisit.date) ||
        (wantsPreVisit && range.days === 1 && visit.date === range.date) ||
        (visit.date === range.date && visit.date === pending?.calendar?.preVisitDate)));
    const earliestRequested = range.date;
    if (schedule) range = cal.rangeForClinicSchedule(range,schedule,preVisit?.date);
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
    if (!schedule && range.days === 1 && /\b(?:solo|solamente|unicamente|exclusivamente)\b/.test(replyWords) &&
        /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.test(replyWords)) {
      range = {...range, onlyWeekday:true};
    }
    if (!available.length && range.onlyWeekday) {
      const firstDate = range.date;
      for (let weeks = 1; !available.length && weeks <= 4; weeks++) {
        const from = addDays(firstDate,weeks*7);
        if (schedule?.exceptions.some(visit=>visit.date === from)) continue;
        const later = { ...range, date:from };
        available = await search(later);
        if (available.length) range = later;
      }
    }
    if (!available.length && !schedule && !range.onlyWeekday && (afterConflict || (range.days === 1 && !range.hourMinute))) {
      const next = { ...range, date: addDays(range.date, range.days), days: 7 };
      available = await search(next);
      if (available.length) {
        range = next;
        prefix += afterConflict ? 'Si te encaja otro día, tengo estas alternativas. ' : range.period==='mediodia' ? 'Ese día no queda hueco al mediodía. ' : 'Ese día no quedan huecos. ';
      }
    }
    if (!available.length && (statedTime || (revisesDate && !requestBooking) || entry.answersScheduleInvitation) && range.hourMinute?.kind === 'at' &&
        !/\b(?:solo|unicamente|exactamente)\b/.test(replyWords)) {
      const nearby = {...range, hourMinute:null};
      available = await search(nearby);
      if (available.length) {
        range = nearby;
        prefix += 'A esa hora no tengo disponibilidad. ';
      }
    }
    if (range.earliestDay && available.length) {
      const firstDay = available[0].local.slice(0, 10);
      available = available.filter(slot => slot.local.startsWith(firstDay));
    }
    const slots = /\b(?:dos|2) (?:alternativas|opciones|huecos)\b/i.test(fields.booking) ? available.slice(0, 2) : available;
    const repeated = currentOffer && !afterConflict;
    const assessment = /\b(?:valoracion|primera visita|evaluacion)\b/.test(cal.normalize(treatment.name));
    const assessmentIntroduction = suggested && subject.area
      ? 'Para valorar '+(suggested.areas?.length ? suggested.name : subject.area.label)+(assigned?.name ? ' con '+assigned.name : '')+' puedo ofrecerte '
      : 'Para una primera valoración puedo ofrecerte ';
    const requestedAreas = assessmentAreas.map(name => areaByName(name).label);
    const offerLabel = entry.switchedOffer ? offer?.title : pending?.offerLabel;
    const consultationLabel = offerLabel && assessment ? 'Para la valoración de «'+offerLabel.split(' · ')[0]+'»' :
      suggested?.subjectTitle && assessment ? 'Para la valoración de '+suggested.subjectTitle.toLocaleLowerCase('es') : null;
    const introduction = preVisit ? 'Para la visita previa con '+assigned.name+' puedo ofrecerte ' :
      schedule && assigned?.name ? 'Para una primera valoración con '+assigned.name+' puedo ofrecerte ' :
      consultationLabel ? consultationLabel+(assigned?.name ? ' con '+assigned.name : '')+' puedo ofrecerte ' : assessment && requestedAreas.length && !repeated
      ? 'Para valorar '+new Intl.ListFormat('es').format(requestedAreas)+(assigned?.name ? ' con '+assigned.name : '')+' puedo ofrecerte '
      : assessmentOnly ? assessmentIntroduction : repeated ? 'Las horas que tengo disponibles son ' : assessment
        ? 'Para una primera valoración puedo darte cita ' : 'Para tu tratamiento puedo darte cita ';
    const optionalVisit = !preVisit && assigned?.name && schedule?.exceptions.filter(visit =>
      visit.date >= today && visit.date >= earliestRequested && visit.date < range.date
    ).sort((a,b)=>a.date.localeCompare(b.date))[0];
    const notice = optionalVisit ? ' '+optionalVisit.notice : '';
    if (optionalVisit) range = {...range,offeredPreVisit:{date:optionalVisit.date,person:assigned.name}};
    const noSlots = preVisit ? 'No quedan huecos que encajen para la visita previa. ' :
      schedule ? 'Estas valoraciones son '+schedule.label+'. Ahora mismo no encuentro un hueco que encaje. ' : '';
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
            ...(offerLabel ? {offerLabel} : {}),
            ...(contact ? { contact } : {}),
            slots,
            requestKey: randomUUID(),
            reply: prefix + introduction + cal.displayOptions(slots, timezone) +
              (slots.length === 1 ? '. ¿Te viene bien?' : '. ¿Cuál te viene mejor?') + notice,
          }
        : {
            stage: 'service',
            calendar: range,
            ...(offerLabel ? {offerLabel} : {}),
            ...(assessmentOnly ? {assessmentOnly:true} : {}),
            ...(suggested ? {suggestedRoute:suggested} : {}),
            treatment,
            reply:
              prefix + (noSlots ? (noSlots+notice).trim()+' '+require('./leadAssistantTreatmentOptions.service').teamQuestion :
                'No tengo hueco para '+(assessmentOnly ? 'esa valoración' : 'tu tratamiento')+' en esas fechas. ¿Qué otro día te iría bien?'),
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
  if (currentOffer && (offeredPhone || offeredName || offeredEmail) && !choice && !requestBooking && !revisesDate) {
    const contact = { ...pending.contact };
    const surname = offeredName && contact.name && !contact.name.includes(' ') && !offeredName.includes(' ');
    if (offeredName) contact.name = surname ? contact.name+' '+offeredName : offeredName;
    if (offeredPhone?.phone) contact.phone = offeredPhone.phone;
    if (offeredEmail?.email && offersBackupEmail(fields.booking)) contact.email = offeredEmail.email;
    const prefix = offeredPhone?.invalid ? 'Ese número parece incompleto. Puedes corregirlo después de elegir hora. ' :
      surname ? 'Gracias, guardo tu apellido. Nos falta elegir la hora. ' :
      'Gracias, guardo ese dato. Primero elijamos la hora. ';
    return propose({range:pending.calendar,prefix,contact});
  }
  if (unspecifiedYes && currentOffer && !choice) {
    return materialize(async () => ({
      ...pending,
      askedAboutFirst: true,
      reply: 'Te propongo la primera hora, el ' + cal.display(pending.slots[0], timezone) +
        '. ¿Te viene bien esa? Si prefieres otra, dime cuál.',
    }));
  }
  if (again && pending.calendar) return propose({range:pending.calendar,prefix:lastBooking ? 'Te repito los horarios. ' : ''});
  if (!currentOffer || (!choice && !contactTurn)) return propose();
  if (!preview && !(await hasDelivered(db, thread, pending))) return { review: true };
  const index = choice ? choice.index : pending.selected;
  const selected = pending.slots[index];
  if (!selected || +new Date(selected.start) <= +now) return propose({ prefix: 'Ese hueco ya ha pasado. ' });
  if (schedule && !cal.fitsClinicSchedule(selected.local,schedule,pending.calendar?.preVisitDate)) return propose();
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
  const entered = groupedContact || (contactTurn && !unclear && !choice ? phoneAnswer || details : null);
  // An acceptance belongs to the slot in this proposal. Keep it while collecting
  // missing contact details, and discard it when the person makes a fresh choice.
  const accepted = choice ? choice.confirmed :
    pending.stage === 'contact' && !!selected.receipt && pending.acceptedReceipt === selected.receipt;
  const name =
    lead?.external_source === 'quickchat_social' && lead.nombre === thread.social_alias ? null : lead?.nombre;
  const wantsBackupEmail = offersBackupEmail(fields.booking);
  const needsSurname = /\bnombre y (?:un )?apellido/i.test(fields.booking);
  const enteredName = pending.requestedContact === 'surname' && pending.contact?.name && entered?.name && !entered.name.includes(' ')
    ? pending.contact.name+' '+entered.name : entered?.name;
  const contact = {
    name: enteredName || pending.contact?.name || name || null,
    phone: knownPhone || entered?.phone || pending.contact?.phone || lead?.telefono || null,
  };
  if (wantsBackupEmail) contact.email = entered?.email || pending.contact?.email || lead?.email || null;
  let requestedContact, need, question;
  if (!thread.patient_id && !contact.name) {
    requestedContact = 'name';
    need = needsSurname ? 'tu nombre y un apellido' : 'tu nombre';
    question = 'Para enviarte el recordatorio de la cita, ¿me indicas '+need+'?';
  } else if (!thread.patient_id && needsSurname && !contact.name.trim().includes(' ')) {
    requestedContact = 'surname';
    need = 'un apellido';
    question = 'Gracias. ¿Me indicas también un apellido?';
  } else if (!thread.patient_id && !contact.phone) {
    requestedContact = 'phone';
    need = 'tu número de móvil';
    question = phoneAnswer?.invalid ? invalidBookingPhone : 'Ahora necesito tu número de móvil para enviarte el recordatorio.';
  }
  if (requestedContact) {
    const clarification = contactTurn && unclear;
    const waitingForDetails = clarification && !!pending.askedForOneDetail;
    let reply = question.trim();
    if (choice && pending.stage === 'contact' && index !== pending.selected)
      reply = 'De acuerdo, la nueva hora es el ' + cal.display(selected, timezone) + '. ' + reply;
    if (resumeContact) {
      reply = 'Sí, elegiste el ' + cal.display(selected, timezone) + '. Para confirmarla, ¿me indicas ' + need + '?';
    } else if (waitingForDetails)
      reply = 'La cita sigue sin confirmar. Cuando quieras retomarla, puedes escribirme ' + need + '.';
    else if (clarification)
      reply = 'La hora que elegiste es el ' + cal.display(selected, timezone) + '. ¿Me indicas ' + need + '?';
    return materialize(async () => ({
      ...common,
      stage: 'contact',
      ...(accepted ? {acceptedReceipt:selected.receipt} : {}),
      askedForOneDetail: !!clarification,
      waitingForDetails: !!waitingForDetails,
      requestedContact,
      contact,
      reply,
    }));
  }
  if (!accepted)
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
  const awaitingBackupEmail = wantsBackupEmail && !contact.email;
  function confirmed(askEmail) {
    const time = cal.display(selected, timezone);
    return askEmail
      ? {awaitingBackupEmail:true,reply:'¡Listo! Tu cita queda confirmada.'+backupEmailPrompt}
      : {reply:'Tu cita ha quedado reservada. ¡Nos vemos el '+time+'!'};
  }
  // A test can confirm only a slot offered in its own in-memory conversation.
  // Re-read availability, then finish the preview before entering the real reservation transaction.
  if (preview) {
    const fresh = await searchSlots({ db, clinic, treatment, calendar:pending.calendar, patientId:null,
      pairLead:allowLeadPair ? { id:null } : null, professionalId, now, capabilities });
    if (!fresh.some(slot => slot.start === selected.start && slot.doctorId === selected.doctorId && slot.receipt === selected.receipt))
      return propose({range:pending.calendar, prefix:'Ese hueco se acaba de ocupar. ', afterConflict:true});
    return materialize(async () => ({ ...common, stage:'booked', ...confirmed(awaitingBackupEmail) }));
  }
  try {
    return await materialize(async ({ current, transaction }) => {
      if (!(await hasDelivered(db, current, pending, transaction))) return { review: true };
      const ends =
        entry.channel === 'whatsapp'
          ? Date.parse(entry.expiresAt)
          : await require('./instagramMessagingWindow.service').dmDeadline(db, current, Date.now(), transaction);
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
        assessmentArea: original.assessmentOnly || /\b(?:valoracion|primera visita)\b/.test(cal.normalize(treatment.name)) ? original.suggestedRoute?.areas || original.assessmentAreas || original.area : null,
        requestKey: pending.requestKey,
        transaction,
        now,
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
        ...confirmed(awaitingBackupEmail && booked.newPatient),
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

// A lead-only rule can finish its own reservation or collect the requested backup address.
async function excludedPatient(db, rule, thread, messageId, transaction) {
  if (rule.audience !== 'leads' || !thread.patient_id) return false;
  const row = await db.Message.findOne({
    where: { id: messageId, conversation_id: thread.id, direction: 'inbound' },
    attributes: ['metadata','content'],
    transaction,
    raw: true,
  });
  const receipt = row?.metadata?.assistantBooking;
  if (
    receipt?.stage === 'booked' &&
    receipt.patientId === thread.patient_id &&
    receipt.appointmentId === row.metadata.assistantAppointment?.id &&
    row.metadata.leadAssistantTurn?.publicationVersion === rule.version
  ) return false;
  if (rule.action !== 'assistant' || row?.metadata?.social?.type === 'comment' || !backupEmailAnswer(row?.content)) return true;
  const session = await db.LeadAssistantSession.findOne({
    where:{conversation_id:thread.id,clinic_id:thread.clinic_id,publication_version:rule.version,state:'active',
      ...(rule.templateId ? {template_id:rule.templateId} : {})},
    attributes:['origin_message_id','template_id'],raw:true,transaction,
  });
  if (!session) return true;
  const offered = await previous(db,{conversationId:thread.id,messageId,originMessageId:session.origin_message_id,
    templateId:session.template_id,version:rule.version},transaction);
  return !(offered?.stage === 'booked' && offered.awaitingBackupEmail && offered.patientId === thread.patient_id &&
    await hasDelivered(db,thread,offered,transaction));
}

module.exports = { processTurn, previous, readContact, excludedPatient, bookingHistory };
