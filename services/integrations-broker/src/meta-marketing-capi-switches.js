'use strict';

const { createHash } = require('node:crypto');
const { BrokerError, fail } = require('./errors');
const { canonical } = require('./canonical');
const { fingerprint } = require('./meta-marketing-credential-shape');
const { revision } = require('./meta-marketing-capi-destination');
const { sourceVersionDigest } = require('./meta-marketing-capi-rotation');

const authorityDigest = grant => createHash('sha256').update(canonical([
  grant.enrollmentId, grant.revision, fingerprint(grant.binding),
])).digest('hex');

function createCapiSwitches({ store, enabledArns, authorize, secrets, transport, http, now = Date.now, report }) {
  const enabled = new Set(enabledArns);
  if (enabled.size && typeof http.revokePreviousCapiToken !== 'function') fail('invalid_request');
  const latest = store.db.prepare('SELECT * FROM meta_marketing_capi_switches WHERE destination_digest=? ORDER BY sequence DESC LIMIT 1');
  const candidate = enabled.size && store.db.prepare(`SELECT candidate_version_id,expires_at FROM meta_marketing_capi_rotations
    WHERE source_version_digest=? AND state='staged'`);
  const busy = new Set();
  const readers = new Map();
  const rowFor = entry => latest.get(revision(entry));

  function activeEntry(entry) {
    const row = rowFor(entry);
    if (!row) return entry;
    return { ...entry, versionId: row.state === 'switching' ? row.previous_version_id : row.candidate_version_id };
  }

  function transition(entry, row, nextState, check) {
    store.transaction(() => {
      const grant = check();
      const current = rowFor(entry);
      if (current?.sequence !== row.sequence || current.state !== row.state) fail('secret_version_changed');
      store.db.prepare(`UPDATE meta_marketing_capi_switches SET state=?,
        switched_at=CASE WHEN ?='active' THEN ? ELSE switched_at END,
        retired_at=CASE WHEN ?='retired' THEN ? ELSE retired_at END WHERE sequence=?`)
        .run(nextState, nextState, now(), nextState, now(), row.sequence);
      grant.audit(row.candidate_version_id, nextState);
    });
    report({ outcome: nextState, clinicId: entry.clinicId, datasetId: entry.datasetId, versionId: row.candidate_version_id });
  }

  function verifyGrant(entry, signal, expected) {
    if (signal.aborted) fail('provider_timeout');
    const grant = authorize(entry);
    if (expected !== authorityDigest(grant)) fail('connection_blocked');
    return grant;
  }

  async function activate(entry, existing, signal) {
    const prior = activeEntry(entry);
    const next = candidate.get(sourceVersionDigest(prior));
    if (!next || next.expires_at <= now()) return;
    const grant = authorize(entry);
    const digest = existing?.state === 'switching' ? existing.authority_digest : authorityDigest(grant);
    const check = () => verifyGrant(entry, signal, digest);
    check();
    const replacement = { ...entry, versionId: next.candidate_version_id };
    const read = input => transport({ binding: grant.binding, entry, signal, authorize: check, inspectForRenewal: true, ...input });
    const currentVersion = await secrets.currentCapiVersion(entry, signal);
    if (currentVersion !== prior.versionId && currentVersion !== replacement.versionId) fail('secret_version_changed');
    let row = existing?.state === 'switching' ? existing : null;
    if (currentVersion === prior.versionId) {
      const old = await secrets.withCapiCredential(grant.binding, prior, read, signal);
      const proposed = await secrets.withCapiCandidate(grant.binding, replacement, read, signal);
      if (old.grantDigest !== proposed.grantDigest || (row && row.grant_digest !== proposed.grantDigest)) fail('scope_denied');
      if (![old.credentialExpiresAt, old.tokenExpiresAt, proposed.credentialExpiresAt, proposed.tokenExpiresAt].every(Number.isSafeInteger)
        || proposed.credentialExpiresAt <= old.credentialExpiresAt || proposed.tokenExpiresAt <= old.tokenExpiresAt) fail('credential_revoked');
      if (!row) {
        store.transaction(() => {
          const current = check();
          if (rowFor(entry)?.sequence !== existing?.sequence) fail('secret_version_changed');
          store.db.prepare(`INSERT INTO meta_marketing_capi_switches
            (destination_digest,authority_digest,previous_version_id,candidate_version_id,grant_digest,state) VALUES (?,?,?,?,?,'switching')`)
            .run(revision(entry), digest, prior.versionId, replacement.versionId, proposed.grantDigest);
          current.audit(replacement.versionId, 'switching');
        });
        row = rowFor(entry);
      }
      check();
      try { await secrets.promoteCapiCandidate(prior, replacement.versionId, signal, check); }
      catch (error) {
        // A lost response is reconciled against the exact chosen version.
        if (await secrets.currentCapiVersion(entry, signal) !== replacement.versionId) throw error;
      }
    }
    if (!row || row.candidate_version_id !== replacement.versionId) fail('secret_version_changed');
    const proof = await secrets.withCapiCredential(grant.binding, replacement, read, signal);
    if (proof.grantDigest !== row.grant_digest) fail('scope_denied');
    if (!Number.isSafeInteger(proof.credentialExpiresAt)) fail('oauth_credentials_incomplete');
    transition(entry, row, 'active', check);
  }

  async function retire(entry, row, signal) {
    const check = () => verifyGrant(entry, signal, row.authority_digest);
    const { binding } = check();
    const current = { ...entry, versionId: row.candidate_version_id };
    const previous = { ...entry, versionId: row.previous_version_id };
    const inspect = input => transport({ binding, entry, signal, authorize: check, inspectForRenewal: true, ...input });
    await secrets.withCapiCredential(binding, current, async ({ token, appSecret, assertCurrent }) => {
      const healthy = await inspect({ token, appSecret });
      if (healthy.grantDigest !== row.grant_digest) fail('scope_denied');
      const finish = async () => {
        check(); await secrets.clearCapiCandidateStage(current, signal);
        transition(entry, row, 'retired', check);
      };
      return secrets.withPreviousCapiCredential(binding, previous, async ({ token: previousToken, assertVersion }) => {
        if (token.equals(previousToken)) fail('secret_version_changed');
        const checkPrevious = () => inspect({ token: previousToken, appSecret, allowInvalidToken: true });
        const old = await checkPrevious();
        if (old.invalid) return finish();
        // A quiet account may never produce a receipt. In this state only
        // reconcile expiration confirmed by Meta, without asking it to revoke.
        if (row.state === 'active') return;
        if (old.grantDigest !== row.grant_digest) fail('scope_denied');
        if (row.state === 'revoking') fail('outcome_unknown');
        await http.revokePreviousCapiToken({ binding, entry, token, previousToken, appSecret, signal, beforeDispatch: async () => {
          await assertVersion();
          await assertCurrent();
          transition(entry, row, 'revoking', check);
          row = rowFor(entry);
        } });
        if (!(await checkPrevious()).invalid) fail('outcome_unknown');
        return finish();
      }, signal);
    }, signal);
  }

  return {
    activeEntry,
    isTransitioning(entry) {
      const row = rowFor(entry);
      return !!row && row.state !== 'retired';
    },
    async withCredential(entry, work) {
      const key = revision(entry);
      if (busy.has(key)) {
        const error = new BrokerError('rate_limited');
        error.retryAfterMs = 2000;
        throw error;
      }
      const effective = activeEntry(entry);
      readers.set(key, (readers.get(key) || 0) + 1);
      try { return await work(effective); }
      finally {
        const count = readers.get(key) - 1;
        if (count) readers.set(key, count); else readers.delete(key);
      }
    },
    accepted(entry, versionId, requestId, receipt) {
      const row = rowFor(entry);
      if (row?.state !== 'active' || versionId !== row.candidate_version_id
        || receipt?.eventsReceived !== 1 || receipt.status !== 'accepted') return;
      const grant = authorize(entry);
      if (authorityDigest(grant) !== row.authority_digest) return;
      store.db.prepare(`UPDATE meta_marketing_capi_switches SET state='confirmed',receipt_request_id=?
        WHERE sequence=? AND state='active'`).run(requestId, row.sequence);
    },
    async advance(entry, signal, { checkExpiredPrevious = false } = {}) {
      const key = revision(entry);
      if (!enabled.has(entry.secretArn) || readers.has(key) || busy.has(key)) return;
      const row = rowFor(entry);
      if (row?.state === 'active' && !checkExpiredPrevious) return;
      const retiring = row && ['active', 'confirmed', 'revoking'].includes(row.state);
      if (!retiring && !candidate.get(sourceVersionDigest(activeEntry(entry)))) return;
      busy.add(key);
      try {
        if (retiring) await retire(entry, row, signal);
        else await activate(entry, row, signal);
      } finally { busy.delete(key); }
    },
  };
}

module.exports = { createCapiSwitches };
