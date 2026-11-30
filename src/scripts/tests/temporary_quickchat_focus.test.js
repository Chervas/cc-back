'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isTemporaryQuickChatFocusUser } = require('../../lib/temporary-quickchat-focus');
const source = fs.readFileSync(require.resolve('../../controllers/conversation.controller'), 'utf8');

test('the historical director identity is specific to the account', () => {
  const email = 'maria.gonzalez@modmarketing.net';
  assert(isTemporaryQuickChatFocusUser({userId:44,email}));
  assert(!isTemporaryQuickChatFocusUser({userId:1,email}));
  assert(!isTemporaryQuickChatFocusUser({userId:44,email:'someone@example.invalid'}));
});

test('habitual list, search and patient/lead details share the usual access controls', () => {
  const list = source.slice(source.indexOf('exports.listConversations ='),source.indexOf('exports.getPermissions ='));
  assert.match(list,/resolveConversationClinicScope/);
  assert.match(list,/getAllowedQuickChatClinicIdsByCategory/);
  assert.match(list,/where\[Op.and\] = \[categoryWhere\]/);
  assert.doesNotMatch(source,/temporaryQuickChatListSql|attachTemporaryQuickChatEligibility/);
  assert.match(source,/temporary_own_appointments_focus: false/);
  for (const entry of ['exports.getMessages =','async function readConversationByPatient(','exports.getConversationByLead =']) {
    const start = source.indexOf(entry);
    assert.match(source.slice(start,source.indexOf('\nexports.',start+1)), /ensureQuickChatConversationReadAccess/);
  }
});
