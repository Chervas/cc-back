'use strict';

const { DatabaseSync, backup } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { audit } = require('./contracts');
const { fail } = require('./errors');

// Installed only by a provider's trusted main, never by a network request.
const connectionAuthorities = new WeakMap();

class BrokerStore {
  constructor(filename) {
    if (!path.isAbsolute(filename)) throw Error('Absolute private state path required');
    const parent = path.dirname(filename);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if ((fs.statSync(parent).mode & 0o077) !== 0 || fs.lstatSync(parent).isSymbolicLink()) throw Error('Private state directory required');
    if (fs.existsSync(filename) && (fs.lstatSync(filename).isSymbolicLink() || (fs.statSync(filename).mode & 0o077) !== 0)) throw Error('Private state file required');
    if (!fs.existsSync(filename)) fs.closeSync(fs.openSync(filename, 'wx', 0o600));
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS connections (ref TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('active','blocked','revoked','expired')),
        revision INTEGER NOT NULL, expires_at INTEGER, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS asset_revocations (tenant TEXT NOT NULL, connection TEXT NOT NULL, asset TEXT NOT NULL,
        request_id TEXT NOT NULL, revoked_at INTEGER NOT NULL, PRIMARY KEY(tenant,connection,asset));
      CREATE TABLE IF NOT EXISTS google_ads_enrollments (asset TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        principal TEXT NOT NULL, tenant TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL,
        customer TEXT NOT NULL UNIQUE, manager TEXT, clinic_count INTEGER NOT NULL, clinic_digest TEXT NOT NULL,
        config_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','active')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS google_ads_enrollment_scope ON google_ads_enrollments(connection,scope);
      CREATE TABLE IF NOT EXISTS google_ads_enrollment_cancellations (id TEXT PRIMARY KEY,
        principal TEXT NOT NULL, tenant TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL,
        customer TEXT NOT NULL, clinic_count INTEGER NOT NULL, clinic_digest TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(tenant,connection,customer));
      CREATE TABLE IF NOT EXISTS google_business_profile_enrollments (id TEXT PRIMARY KEY,
        principal TEXT NOT NULL, tenant TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL,
        account TEXT NOT NULL, location TEXT NOT NULL, previous_asset TEXT,
        clinic_count INTEGER NOT NULL, clinic_digest TEXT NOT NULL, config_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','active','cancelled','retired')),
        verified INTEGER NOT NULL CHECK(verified IN (0,1)),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER);
      CREATE INDEX IF NOT EXISTS google_business_profile_enrollment_scope ON google_business_profile_enrollments(tenant,connection,scope);
      CREATE INDEX IF NOT EXISTS google_business_profile_enrollment_history ON google_business_profile_enrollments(location,verified);
      CREATE UNIQUE INDEX IF NOT EXISTS google_business_profile_enrollment_live_location ON google_business_profile_enrollments(location) WHERE state IN ('prepared','active');
      CREATE TABLE IF NOT EXISTS google_business_profile_scope_heads (tenant TEXT NOT NULL, connection TEXT NOT NULL,
        scope TEXT NOT NULL, asset TEXT, enrollment_id TEXT, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(tenant,connection,scope));
      CREATE TABLE IF NOT EXISTS google_business_profile_retirements (tenant TEXT NOT NULL, connection TEXT NOT NULL,
        asset TEXT NOT NULL, location TEXT NOT NULL, enrollment_id TEXT NOT NULL, retired_at INTEGER NOT NULL,
        PRIMARY KEY(tenant,connection,asset));
      CREATE INDEX IF NOT EXISTS google_business_profile_retired_location ON google_business_profile_retirements(location);
      CREATE TABLE IF NOT EXISTS google_oauth_flows (id TEXT PRIMARY KEY, principal TEXT NOT NULL, tenant TEXT NOT NULL,
        connection TEXT NOT NULL, asset TEXT NOT NULL, state_hash TEXT NOT NULL UNIQUE, config_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL,
        baseline_version TEXT NOT NULL, app_version TEXT NOT NULL, code_digest TEXT, secret_digest TEXT, activation_at INTEGER);
      CREATE INDEX IF NOT EXISTS google_oauth_connection_state ON google_oauth_flows(connection,state);
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_flows (id TEXT PRIMARY KEY, principal TEXT NOT NULL,
        tenant TEXT NOT NULL, connection TEXT NOT NULL, asset TEXT NOT NULL, state_hash TEXT NOT NULL UNIQUE,
        config_digest TEXT NOT NULL, scope_digest TEXT NOT NULL, clinic_digest TEXT NOT NULL, clinic_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('awaiting','exchanging','staging','staged','interrupted','aborted')),
        code_digest TEXT UNIQUE, waba_id TEXT, phone_id TEXT, secret_digest TEXT, credential_metadata TEXT,
        channel_role TEXT CHECK(channel_role IS NULL OR channel_role IN ('primary','secondary')));
      CREATE INDEX IF NOT EXISTS whatsapp_onboarding_scope ON whatsapp_onboarding_flows(connection,state,created_at);
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_phone_observations (flow_id TEXT PRIMARY KEY,
        observation TEXT NOT NULL, observed_at INTEGER NOT NULL,
        FOREIGN KEY(flow_id) REFERENCES whatsapp_onboarding_flows(id));
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_selections (flow_id TEXT PRIMARY KEY,
        requested_phone_id TEXT, FOREIGN KEY(flow_id) REFERENCES whatsapp_onboarding_flows(id));
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_wabas (waba_id TEXT PRIMARY KEY,
        connection TEXT NOT NULL, tenant TEXT NOT NULL, asset TEXT NOT NULL, scope_digest TEXT NOT NULL,
        clinic_digest TEXT NOT NULL, first_flow TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_scope_blocks (scope_key TEXT PRIMARY KEY,
        first_connection TEXT NOT NULL, request_id TEXT NOT NULL, revoked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS whatsapp_onboarding_assets (waba_id TEXT NOT NULL, phone_id TEXT PRIMARY KEY,
        connection TEXT NOT NULL, tenant TEXT NOT NULL, asset TEXT NOT NULL, scope_digest TEXT NOT NULL,
        clinic_digest TEXT NOT NULL, first_flow TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces (principal TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(principal,nonce));
      CREATE TABLE IF NOT EXISTS rate_windows (principal TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(principal,window));
      CREATE TABLE IF NOT EXISTS commands (principal TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(principal,id));
      CREATE TABLE IF NOT EXISTS audit_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        event TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
        lease TEXT, lease_until INTEGER, receipt TEXT);
      CREATE INDEX IF NOT EXISTS audit_pending ON audit_outbox(delivered_at,next_attempt,lease_until);`);
    // Additive upgrade: old flows keep NULL and their exact immutable v1 envelope.
    this.transaction(() => {
      if (!this.db.prepare("PRAGMA table_info(whatsapp_onboarding_flows)").all().some(column => column.name === 'channel_role')) {
        this.db.exec("ALTER TABLE whatsapp_onboarding_flows ADD COLUMN channel_role TEXT CHECK(channel_role IS NULL OR channel_role IN ('primary','secondary'))");
      }
    });
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  seedConnection(ref, { state = 'blocked', expiresAt = null } = {}) {
    // A restart/config reload must never overwrite a durable block/revocation.
    this.db.prepare('INSERT OR IGNORE INTO connections VALUES (?,?,1,?,?)').run(ref, state, expiresAt, 'initial_policy');
  }
  setConnectionAuthorityResolver(resolver) {
    if (typeof resolver !== 'function' || connectionAuthorities.has(this)) fail('invalid_request');
    connectionAuthorities.set(this, resolver);
  }
  connection(ref, now = Date.now()) {
    if (this.db.prepare("SELECT 1 FROM google_oauth_flows WHERE connection=? AND state='activating' LIMIT 1").get(ref)) fail('connection_blocked');
    const row = this.db.prepare('SELECT * FROM connections WHERE ref=?').get(ref);
    if (!row || row.state !== 'active') fail('connection_blocked');
    if (row.expires_at !== null && row.expires_at <= now) {
      let allowed = false;
      try { allowed = connectionAuthorities.get(this)?.(ref, now) === true; } catch {}
      if (!allowed) fail('connection_blocked');
    }
    return row;
  }
  connectionState(ref, now = Date.now()) {
    const row = this.db.prepare('SELECT state,expires_at FROM connections WHERE ref=?').get(ref);
    if (!row) fail('connection_blocked');
    return row.expires_at !== null && row.expires_at <= now ? 'expired' : row.state;
  }
  assertAssetActive(request) {
    if (this.db.prepare('SELECT 1 FROM asset_revocations WHERE tenant=? AND connection=? AND asset=?')
      .get(request.tenantRef, request.connectionRef, request.assetRef)) fail('asset_revoked');
  }
  revokeAsset(principal, request, digest, requested, completed, maxBacklog, now, mutate) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM commands WHERE principal=? AND id=?').get(principal, request.requestId);
      if (existing) {
        if (existing.digest !== digest) fail('idempotency_conflict');
        if (existing.state !== 'completed' || !existing.result) fail('outcome_unknown');
        return { ...JSON.parse(existing.result), replayed: true };
      }
      if (this.backlog().pending + 2 > maxBacklog) fail('audit_unavailable');
      const result = { requestId: request.requestId, data: { revoked: true }, replayed: false };
      this.appendAudit(requested);
      this.db.prepare('INSERT OR IGNORE INTO asset_revocations VALUES (?,?,?,?,?)')
        .run(request.tenantRef, request.connectionRef, request.assetRef, request.requestId, now);
      mutate?.();
      this.appendAudit(completed);
      this.db.prepare("INSERT INTO commands VALUES (?,?,?,'completed',?,?)")
        .run(principal, request.requestId, digest, JSON.stringify(result), now);
      return result;
    });
  }
  block(ref, event, state = 'blocked') {
    if (!['blocked', 'revoked', 'expired'].includes(state)) fail('invalid_request');
    return this.transaction(() => {
      const result = this.db.prepare('UPDATE connections SET state=?,revision=revision+1,reason=? WHERE ref=?').run(state, state, ref);
      if (!result.changes) fail('invalid_request');
      this.appendAudit(event);
    });
  }
  acceptNonce(principal, nonce, now, maxPerMinute, rateKey = principal) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM nonces WHERE expires_at < ?').run(now);
      if (this.db.prepare('SELECT 1 FROM nonces WHERE principal=? AND nonce=?').get(principal, nonce)) fail('request_replayed');
      const window = Math.floor(now / 60000);
      this.db.prepare('DELETE FROM rate_windows WHERE window < ?').run(window - 1);
      this.db.prepare('INSERT INTO rate_windows VALUES (?,?,1) ON CONFLICT(principal,window) DO UPDATE SET count=count+1').run(rateKey, window);
      if (this.db.prepare('SELECT count FROM rate_windows WHERE principal=? AND window=?').get(rateKey, window).count > maxPerMinute) fail('rate_limited');
      this.db.prepare('INSERT INTO nonces VALUES (?,?,?)').run(principal, nonce, now + 120000);
    });
  }
  reserve(principal, id, digest, event, maxBacklog, now) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM commands WHERE principal=? AND id=?').get(principal, id);
      if (existing) {
        if (existing.digest !== digest) fail('idempotency_conflict');
        if (existing.state !== 'completed' || !existing.result) fail('outcome_unknown');
        return JSON.parse(existing.result);
      }
      if (this.backlog().pending >= maxBacklog) fail('audit_unavailable');
      this.appendAudit(event);
      this.db.prepare("INSERT INTO commands VALUES (?,?,?,'started',NULL,?)").run(principal, id, digest, now);
      return null;
    });
  }
  complete(principal, id, result, event, { persistResult = true, mutate } = {}) {
    this.transaction(() => {
      mutate?.();
      this.appendAudit(event);
      this.db.prepare("UPDATE commands SET state='completed',result=? WHERE principal=? AND id=? AND state='started'").run(persistResult ? JSON.stringify(result) : null, principal, id);
    });
  }
  uncertain(principal, id, event) {
    this.transaction(() => {
      this.appendAudit(event);
      this.db.prepare("UPDATE commands SET state='unknown' WHERE principal=? AND id=? AND state='started'").run(principal, id);
    });
  }
  releaseUndispatched(principal, id, event) {
    this.transaction(() => {
      const released=this.db.prepare("DELETE FROM commands WHERE principal=? AND id=? AND state='started'").run(principal,id);
      if(released.changes!==1)fail('outcome_unknown');
      this.appendAudit(event);
    });
  }
  appendAudit(event) {
    const text = JSON.stringify(audit(event));
    const digest = createHash('sha256').update(text).digest('hex');
    const existing = this.db.prepare('SELECT digest FROM audit_outbox WHERE id=?').get(event.eventId);
    if (existing && existing.digest !== digest) fail('idempotency_conflict');
    this.db.prepare('INSERT OR IGNORE INTO audit_outbox(id,event,digest,created_at) VALUES (?,?,?,?)')
      .run(event.eventId, text, digest, Date.parse(event.occurredAt));
  }
  backlog() {
    return this.db.prepare('SELECT COUNT(*) AS pending,MIN(created_at) AS oldestAt FROM audit_outbox WHERE delivered_at IS NULL').get();
  }
  claim(now, leaseMs = 30000) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM audit_outbox WHERE delivered_at IS NULL AND next_attempt<=? AND (lease_until IS NULL OR lease_until<?) ORDER BY seq LIMIT 1').get(now, now);
      if (!row) return null;
      const lease = randomUUID();
      this.db.prepare('UPDATE audit_outbox SET lease=?,lease_until=? WHERE id=?').run(lease, now + leaseMs, row.id);
      return { ...row, lease };
    });
  }
  acknowledge(row, receipt, now) {
    if (!receipt || typeof receipt.versionId !== 'string' || !receipt.versionId || receipt.digest !== row.digest) fail('audit_unavailable');
    this.db.prepare('UPDATE audit_outbox SET delivered_at=?,receipt=?,lease=NULL,lease_until=NULL WHERE id=? AND lease=?')
      .run(now, JSON.stringify({ versionId: receipt.versionId, digest: receipt.digest }), row.id, row.lease);
  }
  retry(row, now) {
    const wait = Math.min(3600000, 1000 * 2 ** Math.min(row.attempts, 12));
    this.db.prepare('UPDATE audit_outbox SET attempts=attempts+1,next_attempt=?,lease=NULL,lease_until=NULL WHERE id=? AND lease=?')
      .run(now + wait, row.id, row.lease);
  }
  async backup(filename) {
    if (!path.isAbsolute(filename) || (fs.statSync(path.dirname(filename)).mode & 0o077) !== 0) throw Error('Private backup path required');
    fs.closeSync(fs.openSync(filename, 'wx', 0o600));
    await backup(this.db, filename);
  }
  close() { this.db.close(); }
}
module.exports = { BrokerStore };
