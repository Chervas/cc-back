'use strict';

const { bookingVisibility } = require('../lib/treatment-booking-visibility');
const { addDays } = require('../lib/personal-schedule-recurring');
const { formatDateLocal, resolveClinicTimezone } = require('../lib/availability-calendar');
const { loadScopedTreatment, requireOperationalProfile } = require('./treatmentBookingProfile.service');
const { searchTreatmentSlots } = require('./appointmentBookingAvailability.service');
const { tableRows } = require('../lib/lead-assistant-tables');

const normalize = (value) =>
  String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9:]+/g, ' ')
    .trim();
const contains = (phrase, name) => !!name && (' ' + phrase + ' ').includes(' ' + name + ' ');

function defersBooking(text) {
  const words = normalize(text);
  if (/^(?:que pasa |y )?si no confirmo/.test(words)) return false;
  if (/^(?:(?:vale|bueno|entonces|gracias) )*(?:mejor (?:para )?otro dia|voy a pensarmelo|voy a pensarlo)\b/.test(words)) return true;
  if (/\bno (?:quiero|necesito|hace falta) que (?:me |nos )?(?:la )?(?:reserves|reserveis|agendes|agendeis|confirmes|confirmeis)\b/.test(words)) return true;
  return /\b(?:no (?:confirmo|confirmes|(?:me )?(?:la |lo )?(?:reserves|agendes|reserv[eé]is))|no (?:quiero|voy a|pienso) (?:reservar|agendar|pedir (?:una )?cita)|no quiero (?:una )?cita|(?:lo dejamos|dejemoslo|prefiero dejarlo) para (?:otro dia|mas adelante)|mejor no reservar|me lo (?:pienso|pensare)|prefiero pensarlo)\b/.test(words);
}

// A visit mentioned as a future decision is separate from the actual question.
function withoutBookingAside(text) {
  return normalize(text).replace(/\b(?:(?:antes de|sin) (?:decidir si )?(?:pedir|reservar|agendar|coger|confirmar)(?: (?:una|la|mi))? (?:cita|hora|consulta|valoracion)|(?:para|antes de) (?:decidir|ver|saber) si (?:pido|reservo|cojo) (?:una )?(?:cita|hora))\b/g,' ').replace(/\s+/g,' ').trim();
}

function bookingCorrection(text) {
  return /^no,\s*(?:(?:quer[ií]a|quiero)\s+)?(?:una\s+)?cita(?:\s+(?:por favor|para [^,.!?]+))?[.!?]*$/iu.test(String(text || '').trim()) ||
    /^(?:era|decia|digo|me refiero a) (?:una |la )?cita$/.test(normalize(text));
}

function bookingRequest(text) {
  if (/^(?:cita|una cita|las alternativas de cita)$/.test(normalize(text))) return true;
  const value = withoutBookingAside(text).replace(/\bquerria\b/g, 'queria');
  if (defersBooking(text)) return false;
  if (/^(?:(?:que|como|cual) .{0,55}(?:te (?:dije|dijimos|comente|mencione|conte)|(?:recuerdas|te acuerdas))|(?:recuerdas|te acuerdas de) (?:que|cual|como|lo que))\b/.test(value)) return false;
  if (bookingCorrection(text)) return true;
  if (/\b(?:hay|teneis|tienes|que|cuales son los) horarios? (?:disponibles? )?para (?:una? |la |mi )?(?:primera )?(?:cita|valoracion|consulta)\b/.test(value)) return true;
  if (!/\b(?:de (?:apertura|atencion|recepcion|la clinica)|no (?:quiero|mirar|me mires))\b/.test(value) &&
      /\b(?:(?:me )?(?:miras|buscas|das)|(?:quiero|quisiera|necesito)) (?:los? |algun[oa]s? |unas? )?(?:horarios?|horas?|huecos?) (?:libres? |disponibles? )?(?:para|el|este|hoy|manana|pasado)\b/.test(value)) return true;
  if (/\b(?:horarios?|huecos?|horas?) (?:disponibles? )?para (?:(?:que )?(?:me|nos) (?:vea[n]?|valore[n]?|atienda[n]?)|valorar(?:me|nos))\b/.test(value)) return true;
  if (!/\b(?:no quiero|no (?:me )?(?:des|deis|mires|mireis))\b/.test(value) &&
      /\b(?:(?:me )?(?:puedes|podeis|podrias|podriais|quisiera|quiero|me gustaria|me interesa) (?:darme? |dar |ver |consultar |mirar(?:me)? |buscar(?:me)? )(?:los? |algun[oa]? |una? )?(?:horarios?|huecos?|horas?)(?! de (?:apertura|atencion|la clinica))|(?:mirad?|buscad?|da(?:d)?)(?:me)? (?:los? |unas? )?(?:horarios?|huecos?))\b/.test(value)) return true;
  if (/^(?:(?:si|vale|pues|entonces) )?(?:quiero|quisiera|necesito) (?:los |unos )?(?:horarios?|huecos?)(?: para .+)?$/.test(value)) return true;
  if (/\b(?:busco|me interesa|me gustaria|queria|quiero|quisiera|necesito|(?:me|nos) (?:das|dais)) (?:una )?primera (?:cita|consulta|visita|valoracion)\b/.test(value) ||
      /\b(?:busco|me interesa) (?:una )?cita (?:para|de)\b/.test(value)) return true;
  if (/\b(?:quiero|queria|quisiera|me gustaria|necesito) (?:pedir|solicitar|coger) (?:una |la )?(?:primera )?valoracion\b/.test(value)) return true;
  if (/\b(?:quiero|quisiera|me gustaria) que (?:me |nos )?(?:mires|mireis|busques|busqueis) (?:una |la |los |unos )?(?:valoracion|cita|horarios?|huecos?)\b/.test(value)) return true;
  if (/^(?:(?:si|vale|ok|bueno|mejor) )*(?:quiero|quisiera|me gustaria|prefiero) (?:q|que) me (?:vea|vean|valore|valoren)(?: (?:por favor|para decidir|en consulta|en la clinica))?$/.test(value)) return true;
  // Only resolve a neighboring-key typo inside an unambiguous request form.
  if (/^(?:hola )?(?:queria|quiero|quisiera|necesito|me gustaria) (?:pedir )?(?:una )?(?:vita|cira|citta|citra)(?: por favor)?$/.test(value)) return true;
  if (/\bhuecos? (?:muy |bastante )?(?:oscur|hundid|marcad|que hace sombra|debajo|en la ojera|bajo (?:el|los) ojo)/.test(value) &&
      !/\b(?:cita|horarios?|agenda|hora disponible|valoracion|hueco (?:libre|para una valoracion))\b/.test(value)) return false;
  return (
    !/\b(?:no (?:quiero|necesito|puedo)|cancelar|anular|cambiar mi cita|ya tengo (?:una )?cita|no (?:me |nos )?(?:des|deis|desearia|agendes|reserv(?:es|eis))|no me reserves)\b/.test(
      value
    ) &&
    /\b(?:(?:quiero|quisiera|prefiero|me gustaria) que me (?:vea|vean|valore|valoren) (?:alguien|(?:un|una|el|la) (?:doctor[a]?|medic[oa]|profesional))|(?:darme|dame|pedir|reservar|coger) (?:una )?hora|(?:quiero|necesito) hora|(?:quiero|queria|quisiera|me gustaria) (?:una |la |mi )?(?:primera )?valoracion|dame (?:una )?cita|dadme (?:una )?cita|(?:queria|quiero|necesito|deseo|quisiera) (?:pedir |coger |una )?cita|me ibas a dar (?:una )?cita|(?:las |los )?(?:opciones|horarios|huecos) (?:de|para) (?:la )?cita|reservar|agendar|concertar|pedir (?:una )?cita|darme (?:una )?cita|(?:puedes|pueden|podeis) (?:darme|dar) (?:una )?cita|me (?:puedes|pueden|podeis) dar (?:una )?cita|(?:tienes|teneis|hay) otr[oa] (?:hora|cita|hueco)|(?:tienes|teneis|hay) (?:(?:alguna?|unas?) )?(?:citas?|horas? (?:para|por|libres?|disponibles?)|sitio)|me gustaria (?:una )?(?:cita|primera visita)|quiero (?:una )?cita|quisiera (?:una )?cita|me (?:das|dais) (?:una )?cita|huecos?|primeras (?:horas|citas) (?:libres|disponibles|de verdad)|disponibilidad|(?:que |consultar |ver )(?:horarios?|horas?)(?: hay| teneis| tienes| disponibles?)?|(?:quins horaris hi ha|what appointment times are available)|horas? (?:libres?|disponibles?)|cuando (?:puedo ir|pueden atenderme|teneis cita))\b/.test(
      value
    )
  );
}

function asksSessionAppointment(text) {
  const words = normalize(text);
  if (/\b(?:cambi\w*|cancel\w*|anul\w*|reagend\w*|reprogram\w*|mover\w*|pospon\w*|aplaz\w*)\b/.test(words)) return false;
  if (/\b(?:ya tengo (?:una )?cita|tengo (?:una )?cita confirmada|llegaste a (?:reservarla|confirmarla)|(?:quedo|esta) (?:(?:mi |la )?cita (?:confirmada|reservada)|(?:confirmada|reservada) (?:mi |la )?cita)|si (?:te )?escribo info (?:ya )?estoy reservando)\b/.test(words) &&
      !/\b(?:cancelar|cambiar|otra cita|ayer|anterior)\b/.test(words)) return true;
  return /\b(?:mi (?:cita|reserva)|la cita que (?:me has|hemos)|hemos (?:reservado|confirmado))\b/.test(words) &&
    /\b(?:cuando|que (?:dia|hora)|confirmad[ao]|reservad[ao]|hemos (?:reservado|confirmado)|ya tengo)\b/.test(words) &&
    !/\b(?:cambiar|anular|cancelar|otra cita|ayer|anterior|llamar|me llamen)\b/.test(words);
}

function selection(text, slots, selected, answeringOffer = false) {
  // An explicit correction selects an offered slot. It never confirms the booking.
  const correction = String(text || '').replace(/^no\s*[,.;]\s*(?=(?:prefiero|elijo|me quedo con)\b)/iu,'');
  const value = normalize(correction)
    .replace(/^(?:(?:volviendo|volvamos) a la cita|(?:para|sobre) la cita|de (?:las horas|los horarios|los huecos)(?: que me (?:diste|ofreciste))?) /,'')
    .replace(/\b(primer[ao]?|segund[ao]|tercer[ao]?) (?:hueco|horario|hora|opcion|cita)(?= (?:por favor|gracias)$|$)/, '$1')
    .replace(/^(?:(?:no )?espera |no )?(?:mejor|cambio a) (la (?:primera|segunda|tercera))$/, '$1');
  if (
    !value ||
    /\b(?:no|ni|quizas|tal vez|espera|luego|otro|otra|mejor|cancelar|cambiar|pero|aunque|si hay|si fuera)\b/.test(
      value
    )
  )
    return null;
  const ordinals = ['primera', 'segunda', 'tercera'];
  const ord =
    '(?:la |el )?(?:opcion |cita |hueco )?(1|2|3|primera?|primer|segunda?|segundo|tercera?|tercero)';
  const ending = '(?: por favor| gracias)?';
  const accepted = value.match(
    new RegExp(
      '^(?:si |vale )?(?:te )?(?:confirmo|reserva(?:me)?|agendame) ' + ord + ending + '$'
    )
  );
  const choice =
    accepted ||
    value.match(
      new RegExp(
        '^(?:si |vale )?(?:me (?:va|viene) bien |me quedo con |prefiero |quiero |elijo )?' +
          ord +
          '(?: me (?:va|viene) bien)?' +
          ending +
          '$'
      )
    );
  if (choice) {
    const word = choice[1];
    const index = /^[123]$/.test(word)
      ? Number(word) - 1
      : ordinals.findIndex((v) => v.slice(0, 3) === word.slice(0, 3));
    return slots[index] ? { index, confirmed: !!accepted } : null;
  }
  if (
    Number.isInteger(selected) &&
    slots[selected] &&
    /^(?:si|ok(?:ay|ey)?|confirmo|confirmado|de acuerdo|si confirmo|si por favor|si gracias|si confirmo la cita)$/.test(
      value
    )
  ) {
    return { index: selected, confirmed: true };
  }
  // When answering a concrete offer a time plus an unambiguous acceptance
  // confirms it. A bare time only selects an option.
  const acceptsTime = answeringOffer && !/[¿?]/u.test(text) && (
    value.match(/^(?:(?:si |vale )?(?:a las? |las? ))(\d{1,2})(?::(\d{2}))? (?:seria perfect[oa]|perfect[oa]|me (?:va|viene) (?:bien|perfect[oa]|genial)|me parece (?:bien|perfect[oa]))(?: gracias)?$/) ||
    value.match(/^(?:si )?(?:me quedo con |confirmo |reservame |me viene bien |me va bien )(?:la de )?(?:a )?las? (\d{1,2})(?::(\d{2}))?(?: gracias)?$/)
  );
  const time = acceptsTime || value.match(/^(?:la de |a las |a la |me va bien a las )?(\d{1,2})(?::(\d{2}))?$/);
  if (!time) return null;
  const matches = slots
    .map((s, i) => (s.local.slice(11, 16) === time[1].padStart(2, '0') + ':' + (time[2] || '00') ? i : -1))
    .filter((i) => i >= 0);
  return matches.length === 1 ? { index: matches[0], confirmed: !!acceptsTime } : null;
}

function dayPeriod(text) {
  const value=normalize(text);
  if (/\b(?:medio\s?dia|hora de (?:comer|la comida))\b/.test(value)) return 'mediodia';
  if (/^(?:la )?tarde$/.test(value)) return 'tarde';
  return value.match(/\b(?:por la|de la|esta) (manana|tarde)\b/)?.[1] || null;
}

function statedPreference(text) {
  const words = normalize(text);
  const choice = words.match(/\b(?:prefiero|preferiria|solo (?:puedo|podria)|me (?:va|viene|vendria) bien)\b(.{0,95})/)?.[1]
    ?.split(/\b(?:porque|ya que|aunque|pero)\b/,1)[0].trim();
  if (!choice) return null;
  const nights = /\b(?:por la noche|de noche)\b/.test(choice);
  const period = dayPeriod(choice) || (/\b(?:cita|hora|hueco) de tarde\b/.test(choice) ? 'tarde' : null);
  const days = [...new Set(choice.match(/\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/g))];
  if (!period && !days.length && !nights) return null;
  const time = period === 'mediodia' ? 'al mediodía' : period === 'manana' ? 'por la mañana' : period ? 'por la tarde' : nights ? 'por la noche' : '';
  const names = days.map(day=>({miercoles:'miércoles',sabado:'sábado'})[day] || day);
  const when = names.length ? 'el '+new Intl.ListFormat('es',{type:'disjunction'}).format(names) : '';
  return [when,time].filter(Boolean).join(' ');
}

function inDayPeriod(period,minutes) {
  if (period==='mediodia') return minutes>=12*60 && minutes<15*60;
  if (period==='manana') return minutes<14*60;
  if (period==='tarde') return minutes>=14*60;
  return true;
}

const weekdays = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const weekdayOf = date => new Date(date+'T12:00:00Z').getUTCDay();
const periods = { manana:'por la mañana', tarde:'por la tarde', mediodia:'al mediodía' };

function clinicBookingSchedule(booking, treatment) {
  const isService = ([name]) => [treatment.name,treatment.code].filter(Boolean).some(value => normalize(value) === normalize(name));
  const rows = tableRows(booking, [/^servicio de agenda$/, /^dia de la semana$/, /^franja$/]).filter(isService);
  if (!rows.length) return null;
  const [,day,periodName] = rows[0];
  const weekday = weekdays.findIndex(name => normalize(name) === normalize(day));
  const period = normalize(periodName);
  if (rows.length !== 1 || weekday < 0 || !Object.hasOwn(periods, period)) return { invalid:true };
  const exceptions = tableRows(booking, [/^servicio de agenda$/, /^fecha de visita previa$/, /^aviso de la visita previa$/])
    .filter(isService).map(([,date,notice]) => ({ date, notice }));
  for (const {date,notice} of exceptions) {
    const localDate = new Date(date+'T12:00:00Z');
    if (!notice || !/^\d{4}-\d{2}-\d{2}$/.test(date) || localDate.getUTCDay() !== weekday ||
        localDate.toISOString().slice(0,10) !== date) return { invalid:true };
  }
  const label = weekdays[weekday];
  return { weekday, period, label:`los ${label.endsWith('s') ? label : label+'s'} ${periods[period]}`, exceptions };
}

function rangeForClinicSchedule(range, schedule, preVisitDate) {
  let date = preVisitDate || addDays(range.date, (schedule.weekday - weekdayOf(range.date) + 7) % 7);
  while (date !== preVisitDate && schedule.exceptions.some(visit => visit.date === date)) date = addDays(date,7);
  const incompatiblePeriod = range.period && range.period !== schedule.period;
  const time = range.hourMinute;
  const incompatibleHour = time?.kind === 'at' && !inDayPeriod(schedule.period,time.value);
  return { date, days:1, period:schedule.period, hourMinute:incompatiblePeriod || incompatibleHour ? null : time,
    ...(preVisitDate ? {preVisitDate} : {onlyWeekday:true}) };
}

function fitsClinicSchedule(local, schedule, preVisitDate) {
  const date = local.slice(0,10);
  const minutes = Number(local.slice(11,13))*60 + Number(local.slice(14,16));
  return weekdayOf(date) === schedule.weekday && inDayPeriod(schedule.period,minutes) &&
    (date === preVisitDate || !schedule.exceptions.some(visit => visit.date === date));
}

function requestedCalendar(text, timezone, now, prioritizeEarliest = false) {
  const raw = schedulingCorrection(text);
  const value = normalize(raw);
  const today = formatDateLocal(now, timezone);
  const monthNames = [
    'enero',
    'febrero',
    'marzo',
    'abril',
    'mayo',
    'junio',
    'julio',
    'agosto',
    'septiembre',
    'octubre',
    'noviembre',
    'diciembre',
  ];
  const iso = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const numeric = raw.match(/\b(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{4}|\d{2}))?\b/);
  const named = value.match(
    new RegExp('\\b(\\d{1,2}) (?:de )?(' + monthNames.join('|') + ')(?: (?:de )?(\\d{4}))?\\b')
  );
  const weekday = weekdays.findIndex(day => contains(value, normalize(day)));
  const nextWeek = /\b(?:proxima semana|semana que viene)\b/.test(value);
  const currentYear = Number(today.slice(0, 4));
  let date = today,
    days = 7;
  if (iso || numeric || named) {
    if (iso) date = iso[1];
    else {
      const input = numeric || named;
      const month = numeric ? Number(input[2]) : monthNames.indexOf(input[2]) + 1;
      const suffix = '-' + String(month).padStart(2, '0') + '-' + input[1].padStart(2, '0');
      const year = input[3]
        ? (input[3].length === 2 ? 2000 : 0) + Number(input[3])
        : currentYear + (currentYear + suffix < today ? 1 : 0);
      date = year + suffix;
    }
    const parsed = new Date(date + 'T12:00:00Z');
    if (
      !Number.isFinite(+parsed) ||
      parsed.toISOString().slice(0, 10) !== date ||
      date < today ||
      (weekday >= 0 && parsed.getUTCDay() !== weekday)
    )
      return null;
    days = 1;
  } else if (contains(value, 'pasado manana')) {
    date = addDays(today, 2);
    days = 1;
  } else if (contains(value.replace(/(?:por la|de la|esta) manana/g, ''), 'manana')) {
    date = addDays(today, 1);
    days = 1;
  } else if (contains(value, 'hoy') || contains(value, 'esta tarde') || contains(value, 'esta manana'))
    days = 1;
  else if (weekday >= 0) {
    date = addDays(today, (7 + weekday - new Date(today + 'T12:00:00Z').getUTCDay()) % 7);
    days = 1;
  } else if (nextWeek) {
    const current = new Date(today + 'T12:00:00Z').getUTCDay();
    date = addDays(today, current === 0 ? 1 : 8 - current);
  } else if (/\b(?:mes que viene|proximo mes|fin de semana|en \d+ dias|dia \d+)\b/.test(value)) return null;
  const period = dayPeriod(value);
  const time = value.match(/\b(a partir de|desde|antes de|despues de|hasta|a) (?:las? )?(\d{1,2})(?::(\d{2}))?\b/);
  let hourMinute = null;
  if (time) {
    let hour = Number(time[2]),
      minute = Number(time[3] || 0);
    if (hour > 23 || minute > 59) return null;
    if (period === 'tarde' && hour < 12) hour += 12;
    hourMinute = {
      value: hour * 60 + minute,
      kind: time[1] === 'a' ? 'at' : ['antes de', 'hasta'].includes(time[1]) ? 'before' : 'after',
    };
  }
  const earliestDay = prioritizeEarliest && days === 7 && !nextWeek && !period && !hourMinute;
  return { date, days, period, hourMinute, ...(earliestDay ? { earliestDay } : {}) };
}

function schedulingCorrection(text) {
  const raw = String(text || '');
  return raw.replace(/^.*?(?:\bno\s+(?=mejor\b)|[,.;]\s*)(?:mejor|prefiero)\s+(?:(?:para|el|este) )*(?=(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|hoy|ma[ñn]ana|pasado|por la|a las?|al mediod[ií]a|\d)\b)/iu,'');
}

function authorizedNames(booking) {
  return [
    ...new Set(
      String(booking || '')
        .split(/\r?\n/)
        .map((line) =>
          line
            .trim()
            .match(
              /^(?:[-*]\s*)?(?:(?:servicio|tratamiento) de agenda|servei d[’']agenda|calendar service)\s*:\s*(.{1,255})$/i
            )?.[1]
            ?.trim()
        )
        .filter(Boolean)
    ),
  ];
}

async function services(db, clinic, fields, offer) {
  const names = authorizedNames(fields.booking);
  const visibility = await db.Tratamiento.findAll({
    where: {
      activo: true,
      [db.Sequelize.Op.or]: [
        { clinica_id: clinic.id_clinica, origen: 'clinica' },
        { origen: 'sistema' },
        ...(clinic.grupoClinicaId ? [{ origen: 'grupo', grupo_clinica_id: clinic.grupoClinicaId }] : []),
      ],
    },
    attributes: ['id_tratamiento', 'nombre', 'codigo', 'eliminado_por_clinica'],
    raw: true,
  });
  const source = normalize([fields.booking, offer?.title, offer?.description].filter(Boolean).join(' '));
  const exact = names.map(normalize);
  return visibility
    .filter(
      (row) =>
        !Array.isArray(row.eliminado_por_clinica) ||
        !row.eliminado_por_clinica.map(Number).includes(Number(clinic.id_clinica))
    )
    .filter((row) =>
      [row.nombre, row.codigo]
        .filter(Boolean)
        .map(normalize)
        .some((alias) =>
          exact.length ? exact.includes(alias) : alias.length >= 3 && contains(source, alias)
        )
    )
    .map((row) => ({ id: row.id_tratamiento, name: row.nombre, code: row.codigo || null }));
}

function pickTreatment(choices, text, offer, previous) {
  const matching = (source) =>
    choices.filter((c) =>
      [c.name, c.code].filter(Boolean).some((n) => contains(normalize(source), normalize(n)))
    );
  for (const value of [text, [offer?.title, offer?.description].filter(Boolean).join(' ')]) {
    const matches = matching(value);
    if (matches.length) return matches.length === 1 ? matches[0] : null;
  }
  return choices.find((c) => c.id === previous) || (choices.length === 1 ? choices[0] : null);
}

function timeLabel(slot, timezone) {
  return new Intl.DateTimeFormat('es-ES', { timeZone: timezone, hour: '2-digit', minute: '2-digit' }).format(new Date(slot.start));
}

function display(slot, timezone) {
  const day = new Intl.DateTimeFormat('es-ES', {
    timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date(slot.start)).replace(',', '');
  return day + ' a las ' + timeLabel(slot, timezone);
}

function displayOptions(slots, timezone) {
  const labels = slots.map((slot, i) => {
    const sameDay = i > 0 && slot.local.slice(0, 10) === slots[i - 1].local.slice(0, 10);
    return sameDay ? 'a las ' + timeLabel(slot, timezone) : 'el ' + display(slot, timezone);
  });
  return new Intl.ListFormat('es', { type: 'disjunction' }).format(labels);
}

async function available({
  db,
  clinic,
  treatment,
  calendar,
  patientId,
  professionalId,
  pairLead = null,
  now = new Date(),
  capabilities,
}) {
  const current = await loadScopedTreatment({ db, treatmentId: treatment.id, clinic });
  // A continuation-only catalogue entry needs clinical proof. The assistant only books first-contact services.
  if (bookingVisibility(current) || !current.activo) return [];
  requireOperationalProfile(current, { capabilities });
  const result = await searchTreatmentSlots({
    db,
    clinic,
    treatmentId: treatment.id,
    patientId: patientId || null,
    startingDoctorId: professionalId || null,
    extraSlots: pairLead ? (params, solve) => require('./leadAssistantOverlap.service').pairedSlots({
      ...params, doctorId: professionalId, leadId: pairLead.id, patientId,
    }, solve) : null,
    date: calendar.date,
    days: calendar.days,
    stepMinutes: 15,
    limit: 500,
    now,
    capabilities,
  });
  const seen = new Set(),
    candidates = [];
  for (const slot of result.slots) {
    if (professionalId && Number(slot.doctor_id) !== Number(professionalId)) continue;
    const hour = Number(slot.start_local.slice(11, 13));
    const minutes = hour * 60 + Number(slot.start_local.slice(14, 16));
    const time = calendar.hourMinute;
    if (
      time &&
      ((time.kind === 'at' && minutes !== time.value) ||
        (time.kind === 'after' && minutes < time.value) ||
        (time.kind === 'before' && minutes >= time.value))
    )
      continue;
    if (
      slot.requires_priority_acknowledgement ||
      slot.requires_overlap_acknowledgement ||
      slot.requires_restriction_acknowledgement ||
      slot.capacity_fully_verified === false ||
      seen.has(slot.start_at) ||
      !inDayPeriod(calendar.period,minutes)
    )
      continue;
    seen.add(slot.start_at);
    candidates.push({
      start: slot.start_at,
      end: slot.end_at,
      local: slot.start_local,
      doctorId: slot.doctor_id,
      roomId: slot.installation_id,
      receipt: slot.booking_plan_sha256,
      selections: Object.fromEntries(
        slot.phases.map((p) => [p.key, { doctor_id: p.doctor_ids[0], installation_id: p.installation_id }])
      ),
    });
    if (candidates.length === 3) break;
  }
  return candidates;
}

module.exports = {
  defersBooking,
  withoutBookingAside,
  normalize,
  bookingRequest,
  bookingCorrection,
  asksSessionAppointment,
  selection,
  requestedCalendar,
  schedulingCorrection,
  dayPeriod,
  statedPreference,
  inDayPeriod,
  clinicBookingSchedule,
  rangeForClinicSchedule,
  fitsClinicSchedule,
  services,
  pickTreatment,
  display,
  displayOptions,
  available,
  resolveClinicTimezone,
};
