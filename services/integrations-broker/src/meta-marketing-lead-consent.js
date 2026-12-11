'use strict';

const CHECKBOX_KEY_PATTERN = '^[A-Za-z0-9_-]{1,128}$';
const checkboxKey = new RegExp(CHECKBOX_KEY_PATTERN);

function disclaimerDecision(rows, expectedKey) {
  if (!Array.isArray(rows) || rows.length > 100 || !checkboxKey.test(expectedKey || '')) return null;
  const matching = rows.filter(row => row?.checkbox_key === expectedKey);
  if (matching.length !== 1) return null;
  switch (matching[0].is_checked) {
    case '1':
    case true:
      return 'granted';
    case '':
    case '0':
    case false:
      return 'denied';
    default:
      return null;
  }
}

module.exports = { CHECKBOX_KEY_PATTERN, disclaimerDecision };
