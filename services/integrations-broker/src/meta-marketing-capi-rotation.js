'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { BrokerError, fail } = require('./errors');
const { canonical } = require('./canonical');
const { fingerprint } = require('./meta-marketing-credential-shape');

const DAY = 86400000;
const RENEWAL_WINDOW = 14 * DAY;
const sourceVersionDigest = entry => createHash('sha256').update(canonical([entry.secretArn, entry.versionId])).digest('hex');

function createCapiRotation({ store, entries, authorize, secrets, transport, http, switches, now = Date.now, report }) {
  if (!entries.length || typeof http.withRefreshedCapiToken !== 'function') fail('invalid_request');
  const get = store.db.prepare('SELECT * FROM meta_marketing_capi_rotations WHERE source_version_digest=?');
  const insert = store.db.prepare(`INSERT INTO meta_marketing_capi_rotations
    (source_version_digest,candidate_version_id,state,requested_at) VALUES (?,?,'requested',?)`);
  const stage = store.db.prepare(`UPDATE meta_marketing_capi_rotations SET state='staged', staged_at=?, expires_at=?
    WHERE source_version_digest=? AND candidate_version_id=? AND state='requested'`);
  const stop = new AbortController();
  let running;

  async function prepare(declared, signal) {
    await switches?.advance(declared, signal, { checkExpiredPrevious: true });
    if (switches?.isTransitioning(declared)) return;
    const entry = switches?.activeEntry(declared) || declared;
    const key = sourceVersionDigest(entry);
    const existing = get.get(key);
    if (existing) return; // A lost response must be reconciled, even across a restart.
    const authority = authorize(declared);
    const check = () => {
      if (signal.aborted) fail('provider_timeout');
      const current = authorize(declared);
      if (current.enrollmentId !== authority.enrollmentId || current.revision !== authority.revision
        || fingerprint(current.binding) !== fingerprint(authority.binding)) fail('connection_blocked');
      return current;
    };
    const binding = authority.binding;
    const candidateId = randomUUID();
    const candidate = await secrets.withCapiCredential(binding, entry, async ({ token, appSecret, assertCurrent }) => {
      const inspect = token => transport({ binding, entry, signal, authorize: check, appSecret, token, inspectForRenewal: true });
      const current = await inspect(token);
      const expiresAt = current.credentialExpiresAt;
      if (!Number.isSafeInteger(current.tokenExpiresAt) || !Number.isSafeInteger(expiresAt) || expiresAt > now() + RENEWAL_WINDOW) return null;
      if (expiresAt <= now()) fail('credential_revoked');
      await assertCurrent();
      return http.withRefreshedCapiToken({ binding, entry, token, appSecret, signal, beforeDispatch: () => store.transaction(() => {
        const grant = check();
        if (get.get(key)) fail('oauth_flow_busy');
        insert.run(key, candidateId, now());
        grant.audit(candidateId, 'requested');
      }) }, async (next, suppliedExpiry) => {
        const proof = await inspect(next);
        const nextExpiry = proof.credentialExpiresAt;
        if (proof.grantDigest !== current.grantDigest) fail('scope_denied');
        if (!Number.isSafeInteger(proof.tokenExpiresAt) || proof.tokenExpiresAt <= current.tokenExpiresAt
          || proof.tokenExpiresAt > now() + 61 * DAY || !Number.isSafeInteger(nextExpiry) || nextExpiry <= expiresAt) fail('oauth_credentials_incomplete');
        const usableUntil = Math.min(nextExpiry, suppliedExpiry);
        if (usableUntil <= expiresAt) fail('oauth_credentials_incomplete');
        await assertCurrent(); check();
        await secrets.putCapiRotationCandidate(entry, candidateId, next, signal);
        return usableUntil;
      });
    }, signal);
    if (candidate === null) return;
    store.transaction(() => {
      const grant = check();
      if (stage.run(now(), candidate, key, candidateId).changes !== 1) fail('outcome_unknown');
      grant.audit(candidateId, 'staged');
    });
    report({ outcome: 'staged', clinicId: entry.clinicId, datasetId: entry.datasetId, versionId: candidateId, expiresAt: candidate });
    await switches?.advance(declared, signal);
  }

  return {
    tick({ reconcileOnly = false } = {}) {
      if (stop.signal.aborted) return Promise.resolve();
      return running ||= (async () => {
        for (const entry of entries) {
          if (stop.signal.aborted) break;
          const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]);
          try {
            if (reconcileOnly) await switches?.advance(entry, signal);
            else await prepare(entry, signal);
          }
          catch (error) {
            if (!stop.signal.aborted) report({ outcome: 'pending', clinicId: entry.clinicId, datasetId: entry.datasetId,
              reason: error instanceof BrokerError ? error.code : 'internal_error' });
          }
        }
      })().finally(() => { running = undefined; });
    },
    async close() { stop.abort(); await running; },
  };
}

module.exports = { createCapiRotation, sourceVersionDigest };
