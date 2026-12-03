'use strict';

const fs = require('node:fs');

// Operated by root on the CRM host. The campaign editor cannot create an approval.
const PATH = '/opt/clinicaclick-runtime/whatsapp-campaign-pacing.json';
const MAX_DURATION_MS = 6 * 60 * 60 * 1000;

function limitsFor(approval, { listId, clinicId, phoneNumberId, templateId, accepted, now = Date.now() }) {
  if (!approval || approval.version !== 1 || approval.list_id !== listId || approval.clinic_id !== clinicId
    || approval.phone_number_id !== phoneNumberId || approval.template_id !== templateId
    || !Number.isSafeInteger(approval.approved_by) || approval.approved_by <= 0
    || !Number.isSafeInteger(approval.batch_size) || approval.batch_size < 1 || approval.batch_size > 100
    || !Number.isSafeInteger(approval.delay_ms) || approval.delay_ms < 5 * 60 * 1000 || approval.delay_ms > 60 * 60 * 1000
    || !Number.isSafeInteger(approval.accepted_target) || approval.accepted_target < 1 || approval.accepted_target > 1000
    || !Number.isSafeInteger(accepted) || accepted < 0 || accepted >= approval.accepted_target) return null;
  const startsAt = Date.parse(approval.approved_at || '');
  const expiresAt = Date.parse(approval.expires_at || '');
  if (!(startsAt <= now && now < expiresAt && expiresAt - startsAt <= MAX_DURATION_MS)) return null;
  return { batchSize: Math.min(approval.batch_size, approval.accepted_target - accepted), delayMs: approval.delay_ms,
    approvedBy: approval.approved_by, expiresAt: new Date(expiresAt).toISOString(), acceptedTarget: approval.accepted_target };
}

function readApproval() {
  if ((process.env.JOB_RUNTIME_NAMESPACE || process.env.RUNTIME_NAMESPACE) !== 'staging' || process.env.RUNTIME_ROLE === 'gateway') return null;
  let fd;
  try {
    fd = fs.openSync(PATH, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || stat.size > 4096) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[marketing] WhatsApp pacing approval unavailable');
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { limitsFor, readApproval };
