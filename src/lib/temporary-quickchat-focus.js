'use strict';

// Existing commercial follow-up and appointment notifications use this account.
const TEMPORARY_FOCUSED_ACCOUNT = Object.freeze({
  userId: 44,
  email: 'maria.gonzalez@modmarketing.net',
});
const TEMPORARY_DIRECTOR_CLINICS = Object.freeze([66, 72, 77]);

function isTemporaryQuickChatFocusUser(actor) {
  return Number(actor?.userId) === TEMPORARY_FOCUSED_ACCOUNT.userId
    && String(actor?.email || '').trim().toLowerCase() === TEMPORARY_FOCUSED_ACCOUNT.email;
}

module.exports = { TEMPORARY_FOCUSED_ACCOUNT, TEMPORARY_DIRECTOR_CLINICS, isTemporaryQuickChatFocusUser };
