'use strict';

const opening = require('./clinicOpeningHours.service');
const FRESH_REPLY_MS = 15 * 60_000;

function quiet(state) {
  const match = /^(\d{2}):/.exec(state.local_time || '');
  const hour = match && Number(match[1]);
  return hour !== null && (hour >= 22 || hour < 7);
}

function closed(state) {
  return quiet(state) || (state.has_schedule && state.open_now === false);
}

function endOfNight(state) {
  const date = Number(state.local_time.slice(0, 2)) >= 22 ? opening.addLocalDays(state.local_date, 1) : state.local_date;
  return opening.localDateTimeToUtc(date, '07:00', state.timezone);
}

async function evaluate({ db, clinicId, receivedAt, allowFreshOutside = false, expiresAt, now = new Date(), findOpening = false }) {
  const stateAt = at => opening.resolveClinicOpenState({ clinicId, now: at, models: db });
  const state = await stateAt(now);
  if (!closed(state)) return { allowed: true };
  const age = +now - Number(receivedAt);
  if (allowFreshOutside && age >= 0 && age <= FRESH_REPLY_MS && closed(await stateAt(new Date(Number(receivedAt)))))
    return { allowed: true };
  if (!findOpening) return { allowed: false };
  let next = quiet(state) ? endOfNight(state) : now;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (state.has_schedule) {
      const openingTime = await opening.resolveLeadAutoReplyWait({
        clinicId, scheduleScope: 'clinic_hours', timing: 'immediate', now: next, models: db,
      });
      if (!openingTime.available || !openingTime.waitUntil) return { allowed: false };
      next = openingTime.waitUntil;
    }
    if (+next <= +now || (expiresAt && +next >= Date.parse(expiresAt))) return { allowed: false };
    const nextState = await stateAt(next);
    if (!closed(nextState)) return { allowed: false, waitUntil: next };
    if (!quiet(nextState)) return { allowed: false };
    next = endOfNight(nextState);
  }
  return { allowed: false };
}

module.exports = { FRESH_REPLY_MS, evaluate };
