'use strict';

const CHECKBOX_KEY_PATTERN = '^[A-Za-z0-9_-]{1,128}$';
const checkboxKey = new RegExp(CHECKBOX_KEY_PATTERN);

function validCheckbox(option) {
  return option && Object.getPrototypeOf(option) === Object.prototype
    && Object.keys(option).sort().join(',') === 'checked_by_default,key,required,text'
    && typeof option.key === 'string' && checkboxKey.test(option.key)
    && typeof option.text === 'string' && option.text.trim().length > 0 && option.text.length <= 1024
    && !/[\x00-\x1f\x7f]/.test(option.text)
    && [true, false, null].includes(option.required) && [true, false, null].includes(option.checked_by_default);
}

function projectCheckboxes(legalContent) {
  if (!legalContent || Object.getPrototypeOf(legalContent) !== Object.prototype) return null;
  const rows = legalContent.custom_disclaimer?.checkboxes;
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.length > 50) return null;
  const options = rows.map(row => ({ key: row?.key,
    text: typeof row?.text === 'string' ? row.text.replace(/\s+/g, ' ').trim() : null,
    required: typeof row?.is_required === 'boolean' ? row.is_required : null,
    checked_by_default: typeof row?.is_checked_by_default === 'boolean' ? row.is_checked_by_default : null }));
  return options.every(validCheckbox) && new Set(options.map(option => option.key)).size === options.length ? options : null;
}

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

module.exports = { CHECKBOX_KEY_PATTERN, disclaimerDecision, projectCheckboxes, validCheckbox };
