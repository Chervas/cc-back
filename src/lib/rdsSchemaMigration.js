'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { snapshot, digest, compare } = require('./securitySchemaContract');
const P = require('./rdsSchemaMigrationPolicy');
const T = require('./rdsSchemaMigrationTransport');
const E = require('./mysqlEnumExtension');
const W = require('./rdsSchemaWarningPolicy');
const R = require('./rdsSchemaFirstCreateReconciliation');
const G = require('./rdsSchemaGbpGenerationIndexReplacement');
const STATE = '/var/lib/clinicaclick-rds-schema-release';
const SAFE = /^rds_schema_[a-z_]+$/;
const safeCode = error => SAFE.test(error?.message || '') ? error.message : 'rds_schema_operation_failed';
function safeResultRef(value) {
  return value && typeof value.path === 'string' && /^\/var\/lib\/clinicaclick-rds-schema-release\/runs\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/result\.json$/.test(value.path)
    && /^[a-f0-9]{64}$/.test(value.sha256 || '') ? { path: value.path, sha256: value.sha256 } : null;
}

function privateDirectory(dir, owner = 0) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  P.need(path.resolve(dir) === dir && fs.realpathSync(dir) === dir && stat.isDirectory()
    && stat.uid === owner && (stat.mode & 511) === 448, 'rds_schema_private_directory');
}
function writePrivate(file, value) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const directory = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  return { path: file, sha256: P.sha(bytes) };
}
function readPrivate(file, owner = 0, parse = JSON.parse) {
  privateDirectory(path.dirname(file), owner);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    P.need(before.isFile() && before.uid === owner && (before.mode & 511) === 384 && before.nlink === 1
      && before.size > 0 && before.size <= 32 * 1024 * 1024, 'rds_schema_private_file');
    const bytes = fs.readFileSync(fd); const after = fs.fstatSync(fd); const named = fs.lstatSync(file);
    P.need(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'uid', 'mode', 'nlink'].every(key => before[key] === after[key] && before[key] === named[key]), 'rds_schema_file_changed');
    return { value: parse(bytes), reference: { path: file, sha256: P.sha(bytes) } };
  } finally { fs.closeSync(fd); }
}
function createStore(root = STATE, owner = 0) {
  privateDirectory(root, owner); privateDirectory(root + '/claims', owner); privateDirectory(root + '/runs', owner);
  return {
    owner, root,
    pending(runDirectory) {
      const active = readPrivate(root + '/active.json', owner);
      P.need(active.value.directory === runDirectory && path.dirname(runDirectory) === root + '/runs'
        && active.value.operationNonce === path.basename(runDirectory), 'rds_schema_reconciliation_active_mismatch');
      const result = readPrivate(runDirectory + '/result.json', owner);
      const plan = readPrivate(result.value.planRef?.path, owner);
      P.need(digest(result.value.planRef) === digest(plan.reference) && digest(active.value.planRef) === digest(plan.reference)
        && result.value.operationNonce === active.value.operationNonce, 'rds_schema_reconciliation_plan_binding');
      const claim = readPrivate(root + '/claims/' + plan.reference.sha256 + '.json', owner);
      P.need(digest(claim.value.planRef) === digest(plan.reference) && claim.value.operationNonce === active.value.operationNonce,
        'rds_schema_reconciliation_claim_binding');
      const journal = readPrivate(runDirectory + '/journal.jsonl', owner, bytes => bytes.toString().trim().split('\n').map(JSON.parse));
      return { active, result, plan, journal };
    },
    acknowledgeGoalJournals(runDirectory, pending, acceptance, closure) {
      const current = this.pending(runDirectory);
      const references = ['active', 'result', 'plan', 'journal'];
      P.need(references.every(key => digest(current[key].reference) === digest(pending[key].reference))
        && current.plan.reference.sha256 === R.GOAL_JOURNALS.plan && closure.physicalCloseObserved === true
        && closure.physicalStreamDestroyed === true, 'rds_schema_reconciliation_active_mismatch');
      const value = { status: 'rds_schema_goal_journals_verified', ...acceptance,
        originalPlanRef: current.plan.reference, originalResultRef: current.result.reference,
        originalJournalRef: current.journal.reference, closure };
      const file = path.join(runDirectory, 'acknowledged-verification.json');
      const reference = fs.existsSync(file) ? readPrivate(file, owner) : { value, reference: writePrivate(file, value) };
      P.need(digest(reference.value) === digest(value), 'rds_schema_reconciliation_claim_binding');
      const active = readPrivate(path.join(root, 'active.json'), owner);
      P.need(digest(active.reference) === digest(current.active.reference), 'rds_schema_reconciliation_active_mismatch');
      fs.unlinkSync(path.join(root, 'active.json'));
      const directory = fs.openSync(root, fs.constants.O_RDONLY);
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      return { ...value, verificationRef: reference.reference };
    },
    ancestor(pending) {
      const descriptor = pending.plan.value.continuation;
      const runDirectory = root + '/runs/' + R.GBP.originalOperationNonce;
      P.need(pending.active.value.operationNonce === R.ZERO.operationNonce
        && pending.active.value.priorOperationNonce === R.GBP.originalOperationNonce
        && pending.plan.reference.sha256 === R.ZERO.planSha256 && descriptor?.priorRunDirectory === runDirectory
        && descriptor.priorResultRef?.path === runDirectory + '/result.json'
        && descriptor.priorJournalRef?.path === runDirectory + '/journal.jsonl', 'rds_schema_reconciliation_ancestor_binding');
      const result = readPrivate(descriptor.priorResultRef.path, owner), plan = readPrivate(descriptor.priorPlanRef.path, owner);
      const journal = readPrivate(descriptor.priorJournalRef.path, owner, bytes => bytes.toString().trim().split('\n').map(JSON.parse));
      P.need(digest(result.reference) === digest(descriptor.priorResultRef) && digest(plan.reference) === digest(descriptor.priorPlanRef)
        && digest(journal.reference) === digest(descriptor.priorJournalRef) && digest(result.value.planRef) === digest(plan.reference)
        && plan.reference.sha256 === R.GBP.originalPlanSha256 && result.value.operationNonce === R.GBP.originalOperationNonce,
      'rds_schema_reconciliation_ancestor_binding');
      const claim = readPrivate(root + '/claims/' + plan.reference.sha256 + '.json', owner);
      const successor = readPrivate(runDirectory + '/continuation-claim.json', owner);
      P.need(claim.value.operationNonce === R.GBP.originalOperationNonce && digest(claim.value.planRef) === digest(plan.reference)
        && successor.value.operationNonce === R.ZERO.operationNonce && digest(successor.value.planRef) === digest(pending.plan.reference)
        && digest(successor.value.priorActiveRef) === digest(descriptor.priorActiveRef), 'rds_schema_reconciliation_ancestor_claim_binding');
      return { plan, result, journal };
    },
    start(planRef, continuation) {
      if (continuation) {
        const active = readPrivate(root + '/active.json', owner);
        P.need(digest(active.reference) === digest(continuation.active.reference), 'rds_schema_reconciliation_active_mismatch');
      } else P.need(!fs.existsSync(root + '/active.json'), 'rds_schema_previous_attempt_requires_reconciliation');
      const operationNonce = randomUUID(); const directory = root + '/runs/' + operationNonce;
      if (continuation) writePrivate(continuation.active.value.directory + '/continuation-claim.json',
        { operationNonce, planRef, priorActiveRef: continuation.active.reference });
      privateDirectory(directory, owner);
      // The claim is permanent even for a known pre-DDL refusal. Make a new plan.
      P.need(!fs.existsSync(root + '/claims/' + planRef.sha256 + '.json'), 'rds_schema_plan_already_consumed');
      writePrivate(root + '/claims/' + planRef.sha256 + '.json', { operationNonce, planRef });
      if (continuation) {
        const active = readPrivate(root + '/active.json', owner);
        P.need(digest(active.reference) === digest(continuation.active.reference), 'rds_schema_reconciliation_active_mismatch');
        const next = root + '/active-next-' + operationNonce + '.json';
        writePrivate(next, { operationNonce, planRef, directory, priorOperationNonce: continuation.active.value.operationNonce });
        fs.renameSync(next, root + '/active.json');
        const fd = fs.openSync(root, fs.constants.O_RDONLY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } else writePrivate(root + '/active.json', { operationNonce, planRef, directory });
      const fd = fs.openSync(directory + '/journal.jsonl', 'wx', 0o600);
      let writesDispatched = 0; let backupRequested = false; let backupKnown = false;
      const journal = event => {
        if (event.event === 'statement_request') writesDispatched++;
        if (event.event === 'backup_request') backupRequested = true;
        if (event.event === 'backup_create_ack') backupKnown = true;
        fs.writeSync(fd, JSON.stringify({ atEpochMs: Date.now(), ...event }) + '\n'); fs.fsyncSync(fd);
      };
      let finished = false;
      return { operationNonce, directory, journal,
        finish(result, accepted) {
          P.need(!finished, 'rds_schema_terminal_once'); finished = true;
          journal({ event: 'terminal', status: result.status, accepted, writesDispatched });
          fs.closeSync(fd);
          const resultRef = writePrivate(directory + '/result.json', { ...result, operationNonce, writesDispatched });
          // Failure after a dispatched SQL write or uncertain snapshot request
          // blocks all later applies, including newly generated plans.
          if (accepted || !continuation && writesDispatched === 0 && (!backupRequested || backupKnown)
            && (!result.transportOpened || result.closure?.physicalCloseObserved === true)) {
            const active = readPrivate(root + '/active.json', owner);
            P.need(active.value.operationNonce === operationNonce, 'rds_schema_ledger_changed');
            fs.unlinkSync(root + '/active.json');
          }
          return resultRef;
        } };
    },
  };
}

async function schemaSnapshot(admin) {
  return { ...await snapshot(admin.query), triggers: await admin.query('SELECT TRIGGER_NAME,EVENT_MANIPULATION,EVENT_OBJECT_TABLE,ACTION_TIMING,ACTION_STATEMENT,SQL_MODE,CHARACTER_SET_CLIENT,COLLATION_CONNECTION,DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME') };
}

// Gate the real mysql2 dispatch used by Sequelize, not a mirror SQL generator.
// The same physical connection owns the lock, all DDL and SequelizeMeta writes.
function migrationInterface({ admin, aws, journal, migrationName, continuation, beforeDispatch = () => {}, Sequelize = require('sequelize'), ddlTimeoutMs = 300000 }) {
  const raw = admin.raw; const originals = { query: raw.query, execute: raw.execute };
  let tail = Promise.resolve(); let closed = false; let poisoned = false;
  for (const method of ['query', 'execute']) {
    raw[method] = function guardedQuery(options, values, callback) {
      if (typeof values === 'function') { callback = values; values = undefined; }
      const sql = typeof options === 'string' ? options : options.sql;
      const emitter = new EventEmitter();
      let kind;
      try { P.need(!closed && typeof callback === 'function', 'rds_schema_query_interface_required'); kind = G.accepts(sql,migrationName)&&(!values||!values.length) ? 'gbp_generation_index_replacement' : P.statementKind(sql, values, admin.identity?.database || T.DATABASE); }
      catch (error) { queueMicrotask(() => callback(error)); return emitter; }
      const task = tail.then(async () => {
        P.need(!poisoned, 'rds_schema_prior_statement_failed');
        const isDdl = kind === 'ddl' || kind === 'enum_extension' || kind === 'gbp_generation_index_replacement';
        if (continuation?.pending) {
          const prefix = continuation.proof.statements || [{ sqlSha256: continuation.proof.sqlSha256 }];
          const index = continuation.cursor || 0;
          P.need(isDdl && migrationName === continuation.proof.migration && P.sha(sql) === prefix[index]?.sqlSha256,
            'rds_schema_reconciliation_prefix_changed');
          continuation.cursor = index + 1;
          continuation.pending = continuation.cursor < prefix.length;
          journal({ event: 'statement_reconciled', migration: migrationName, kind: 'ddl', sqlSha256: P.sha(sql),
            originalResultRef: continuation.resultRef, proof: continuation.proof });
          return { result: { affectedRows: 0, warningStatus: 0 }, fields: undefined };
        }
        const target = kind === 'enum_extension' ? E.statement(sql) : null;
        const generationMetadata=async()=>{const result={};for(const [name,text] of Object.entries(G.sql))result[name]=await new Promise((resolve,reject)=>originals.query.call(raw,{sql:text,timeout:30000},[],(error,rows)=>error?reject(Error('rds_schema_gbp_generation_index_guard')):resolve(rows)));return result;};
        const metadata = () => new Promise((resolve, reject) => {
          originals.query.call(raw, { sql: E.metadataSql, timeout: 30000 }, [target.table, target.name], (error, rows) => {
            if (error || !Array.isArray(rows) || rows.length !== 1) return reject(Error('rds_schema_enum_metadata_invalid'));
            try { resolve(E.column(rows[0])); } catch (caught) { reject(caught); }
          });
        });
        aws.assertFresh((isDdl ? ddlTimeoutMs : 30000) + 30000);
        if (target) E.validate(await metadata(), target);
        if(kind==='gbp_generation_index_replacement'){const state=await generationMetadata();G.validate(state);journal({event:'gbp_generation_index_before',migration:migrationName,metadata:state});}
        return new Promise((resolve, reject) => {
          try {
            if (isDdl) { beforeDispatch(); aws.assertFresh(ddlTimeoutMs + 30000); }
            if (isDdl) journal({ event: 'statement_request', migration: migrationName, sqlSha256: P.sha(sql), kind: 'ddl' });
          } catch (error) { reject(error); return; }
          // Serialize query AND execute, including their warning readback. No
          // query can replace the warning context of the preceding DDL.
          originals[method].call(raw, { sql, timeout: isDdl ? ddlTimeoutMs : 30000 }, values, (error, result, fields) => {
            if (error) { reject(Error('rds_schema_statement_outcome_requires_reconciliation')); return; }
            originals.query.call(raw, { sql: 'SHOW WARNINGS', timeout: 5000 }, async (warningError, warnings) => {
              const warningCount = Number(result?.warningStatus || 0);
              const warningPolicy = W.policyFor({ sql, migrationName, continuationProof: continuation?.proof });
              if (warningError || !Array.isArray(warnings) || warnings.length || warningCount !== 0) {
                try { journal({ event: 'statement_diagnostics', migration: migrationName, sqlSha256: P.sha(sql), kind: isDdl ? 'ddl' : 'metadata',
                  warningReadFailed: !!warningError || !Array.isArray(warnings), warningStatus: warningCount,
                  diagnostics: W.diagnostics(warnings), policy: warningPolicy }); }
                catch (caught) { reject(caught); return; }
              }
              if (warningError || !W.accepted({ sql, kind, engineVersion: admin.identity?.engineVersion, rows: warnings, warningStatus: warningCount, migrationName, continuationProof: continuation?.proof })) {
                reject(Error('rds_schema_statement_warnings_require_reconciliation')); return;
              }
              try {
                if (target) E.validate(target, await metadata(), false);
                if(kind==='gbp_generation_index_replacement'){const state=await generationMetadata();G.validate(state,true);journal({event:'gbp_generation_index_after',migration:migrationName,metadata:state});}
                if (isDdl) journal({ event: 'statement_ack', migration: migrationName, sqlSha256: P.sha(sql), kind: 'ddl', warnings: warnings.length,
                  ...(warnings.length ? { warningPolicy } : {}) });
              } catch (caught) { reject(caught); return; }
              resolve({ result, fields });
            });
          });
        });
      });
      tail = task.then(() => {}, () => { poisoned = true; });
      task.then(value => callback(null, value.result, value.fields), error => callback(error));
      return emitter;
    };
  }
  const restore = async () => { await tail; closed = true; raw.query = originals.query; raw.execute = originals.execute; };
  const sequelize = new Sequelize({ dialect: 'mysql', logging: false });
  sequelize.connectionManager.getConnection = async () => raw;
  sequelize.connectionManager.releaseConnection = async () => {};
  const actual = sequelize.getQueryInterface(); const exposed = {};
  for (const name of P.METHODS) exposed[name] = actual[name].bind(actual);
  exposed.sequelize = Object.freeze({ query: sequelize.query.bind(sequelize), transaction: () => { throw Error('rds_schema_ddl_is_not_transactional'); } });
  return { queryInterface: Object.freeze(exposed), restore };
}

function createRunner({ sourceInfo, awsFactory = T.createAws, connect = T.connectAdmin, storeFactory = createStore,
  resolveEffectiveContract = (info, selected) => P.effectiveRequirements(info, selected), operatorPins = () => [],
  now = Date.now, operatorUid = () => process.getuid(), fileOwner = 0 } = {}) {
  async function open(profile) {
    const aws = awsFactory({ profile }); const db = await aws.inspect(); const secret = await aws.secret(db);
    const admin = await connect({ aws, db, secret }); return { aws, admin };
  }
  function infoFor(source, selected = []) {
    P.need(operatorUid() === 0, 'rds_schema_root_required');
    const raw = sourceInfo(source, true), requirements = resolveEffectiveContract(raw, selected);
    const info = { ...raw, effectiveContract: requirements.contract, effectiveContractScope: requirements.scope,
      effectiveContractDigest: requirements.digest, operatorFiles: operatorPins(source) };
    P.requirementsFor(info, selected); return info;
  }
  function fence(source, selected, plan) {
    const fresh = infoFor(source, selected);
    P.need(fresh.revision === plan.sourceRevision && fresh.contractDigest === plan.contractDigest, 'rds_schema_plan_stale');
    P.assertRequirements(plan, fresh, selected); return fresh;
  }
  async function continuationState({ source, info, store, runDirectory, before, identity }) {
    const pending = store.pending(runDirectory), original = pending.plan.value;
    const selected = original.selected.map(row => row.name), moduleFiles = P.migrationFiles(source, selected);
    R.assertOriginalRequirements(original, info, selected, pending.plan.reference.sha256);
    P.need(info.contractDigest === original.contractDigest && digest(moduleFiles) === digest(original.moduleFiles)
      && original.selected.every(row => !row.alreadyApplied && info.migrations[row.name] === row.sha256)
      && digest(original.toApply) === digest(selected), 'rds_schema_reconciliation_source_changed');
    let validation = { originalPlan: original, result: pending.result.value, journal: pending.journal.value }, zeroValidation;
    if (original.continuation && R.isGbp(original)) {
      zeroValidation = { ...validation, planSha256: pending.plan.reference.sha256 };
      R.validateZeroWrite({ ...zeroValidation, observed: before, identity });
      const ancestor = store.ancestor(pending);
      R.assertOriginalRequirements(ancestor.plan.value, info, selected, ancestor.plan.reference.sha256);
      validation = { originalPlan: ancestor.plan.value, result: ancestor.result.value, journal: ancestor.journal.value };
    }
    const proof = await R.validate({ source, ...validation, observed: before, identity });
    if (zeroValidation) P.need(digest(proof) === digest(original.continuation.proof), 'rds_schema_reconciliation_ancestor_proof_changed');
    const descriptor = { schema: 'clinicaclick-rds-first-create-continuation/1', priorRunDirectory: runDirectory,
      priorOperationNonce: pending.active.value.operationNonce, priorSourceRevision: original.sourceRevision,
      priorContractDigest: original.contractDigest, priorPlanRef: pending.plan.reference, priorResultRef: pending.result.reference,
      priorJournalRef: pending.journal.reference, priorActiveRef: pending.active.reference, proof,
      ...(zeroValidation ? { zeroWriteAncestor: original.continuation } : {}) };
    return { pending, descriptor, selected, moduleFiles, validation, zeroValidation };
  }
  return {
    async plan({ source, selected = [], profile = 'clinicaclick-prov-temp', out }) {
      const info = infoFor(source, selected); const moduleFiles = P.migrationFiles(source, selected);
      const { admin } = await open(profile); let plan; let closure;
      try { plan = P.buildPlan({ info, before: await schemaSnapshot(admin), identity: admin.identity, selected, moduleFiles, profile, at: now() }); }
      finally { closure = await admin.close(); }
      fence(source, selected, plan);
      const dir = out ? path.dirname(out) : '/home/ubuntu/qa-evidence/rds-schema-plan-' + randomUUID();
      privateDirectory(dir, fileOwner); const planRef = writePrivate(out || dir + '/plan.json', plan);
      return { status: 'rds_schema_plan_ready', planRef, sourceRevision: info.revision, selected: plan.selected,
        toApply: plan.toApply, unselectedPendingCount: plan.unselectedPending.length, compatibilityBefore: plan.compatibilityBefore,
        effectiveContractDigest: plan.effectiveContractDigest, effectiveContractScope: plan.effectiveContractScope, operatorFiles: plan.operatorFiles,
        statementPolicy: plan.policy, closure, instruction: 'Review selected migration code at this Git SHA; approve this exact plan SHA. Unselected history is never applied.' };
    },
    async reconcile({ source, runDirectory, out }) {
      P.need(operatorUid() === 0, 'rds_schema_root_required');
      const store = storeFactory(), pending = store.pending(runDirectory);
      const selected = pending.plan.value.selected.map(row => row.name), info = infoFor(source, selected);
      const acknowledged = pending.plan.reference.sha256 === R.GOAL_JOURNALS.plan;
      const { admin } = await open(pending.plan.value.awsProfile); let plan; let closure; let acceptance;
      try {
        const lock = await admin.query("SELECT GET_LOCK('clinicaclick_rds_schema_release',0) AS acquired");
        P.need(String(lock[0]?.acquired) === '1', 'rds_schema_migration_busy');
        const before = await schemaSnapshot(admin);
        if (acknowledged) {
          P.need(!out && /^[0-9a-f]{40}$/.test(pending.plan.value.sourceRevision), 'rds_schema_reconciliation_plan_binding');
          const originalContract = execFileSync('git', ['-c', 'safe.directory=' + source, '-C', source, 'show',
            pending.plan.value.sourceRevision + ':ops/security/schema-contract.json'], { maxBuffer: 8 * 1024 * 1024 });
          acceptance = R.validateAcknowledgedGoalJournals({ pending, originalContract, info, observed: before, identity: admin.identity });
        } else {
          const state = await continuationState({ source, info, store, runDirectory, before, identity: admin.identity });
          plan = P.buildPlan({ info, before, identity: admin.identity, selected: state.selected, moduleFiles: state.moduleFiles,
            profile: pending.plan.value.awsProfile, at: now(), continuation: state.descriptor });
        }
      } finally { closure = await admin.close(); }
      if (acceptance) {
        const fresh = infoFor(source, selected);
        P.need(fresh.revision === acceptance.sourceRevision && fresh.effectiveContractDigest === acceptance.effectiveContractDigest,
          'rds_schema_plan_stale');
        return store.acknowledgeGoalJournals(runDirectory, pending, acceptance, closure);
      }
      fence(source, selected, plan);
      const dir = out ? path.dirname(out) : '/home/ubuntu/qa-evidence/rds-schema-continuation-' + randomUUID();
      privateDirectory(dir, fileOwner); const planRef = writePrivate(out || dir + '/plan.json', plan);
      return { status: 'rds_schema_continuation_plan_ready', planRef, sourceRevision: info.revision,
        originalSourceRevision: plan.continuation.priorSourceRevision, continuation: plan.continuation, selected: plan.selected,
        toApply: plan.toApply, statementPolicy: plan.policy, closure, mutations: false,
        instruction: 'Review this exact continuation plan SHA. Only the proven original statement prefix is reconciled from exact metadata, never replayed or acknowledged retroactively. Original diagnostics remain immutable.' };
    },
    async apply({ source, planFile, approvePlan }) {
      P.need(operatorUid() === 0, 'rds_schema_root_required');
      const { value: plan, reference: planRef } = readPrivate(planFile, fileOwner);
      P.need(approvePlan === planRef.sha256, 'rds_schema_explicit_plan_approval_required');
      P.need(plan?.schema === P.PLAN_SCHEMA, 'rds_schema_plan_version_unsupported');
      const selected = plan.selected.map(item => item.name), info = infoFor(source, selected);
      P.assertRequirements(plan, info, selected);
      const moduleFiles = P.migrationFiles(source, selected);
      P.need(plan.sourceRevision === info.revision && plan.contractDigest === info.contractDigest
        && digest(moduleFiles) === digest(plan.moduleFiles), 'rds_schema_plan_stale');
      P.need(Number.isSafeInteger(plan.createdAtEpochMs) && plan.createdAtEpochMs <= now()
        && now() - plan.createdAtEpochMs <= 900000 && Array.isArray(plan.toApply) && plan.toApply.length > 0, 'rds_schema_plan_expired_or_empty');
      const store = storeFactory(); let continuation;
      if (plan.continuation) {
        P.need(plan.continuation.schema === 'clinicaclick-rds-first-create-continuation/1', 'rds_schema_reconciliation_plan_binding');
        continuation = await continuationState({ source, info, store, runDirectory: plan.continuation.priorRunDirectory,
          before: plan.before, identity: plan.identity });
        P.need(digest(continuation.descriptor) === digest(plan.continuation)
          && digest(continuation.selected) === digest(plan.selected.map(row => row.name)), 'rds_schema_reconciliation_plan_binding');
      }
      const acknowledgedPrefix = continuation?.descriptor.proof.kind === R.BS_ACKED.kind;
      const resumed = continuation && !acknowledgedPrefix
        ? { pending: true, proof: continuation.descriptor.proof, resultRef: continuation.pending.result.reference } : null;
      const run = store.start(planRef, continuation?.pending); let admin; let backup; let result; let error; let closure;
      try {
        const aws = awsFactory({ profile: plan.awsProfile }); await aws.inspect();
        backup = await aws.backup({ operationNonce: run.operationNonce, journal: run.journal });
        fence(source, selected, plan);
        const db = await aws.inspect(); const secret = await aws.secret(db); admin = await connect({ aws, db, secret });
        const lock = await admin.query("SELECT GET_LOCK('clinicaclick_rds_schema_release',0) AS acquired");
        P.need(String(lock[0]?.acquired) === '1', 'rds_schema_migration_busy');
        const before = await schemaSnapshot(admin);
        P.validatePlan(plan, { info, before, identity: admin.identity, moduleFiles, at: now() });
        if (continuation) {
          if (continuation.zeroValidation) R.validateZeroWrite({ ...continuation.zeroValidation, observed: before, identity: admin.identity });
          await R.validate({ source, ...continuation.validation, observed: before, identity: admin.identity });
          if (acknowledgedPrefix) run.journal({ event: 'completed_migration_prefix_reconciled',
            originalResultRef: continuation.pending.result.reference, proof: continuation.descriptor.proof });
        }
        P.need(backup.status === 'available' && backup.physicalDbId === admin.identity.physicalDbId
          && Date.parse(backup.createdAt) >= plan.createdAtEpochMs, 'rds_schema_backup_not_bound_to_plan');
        if (aws.ensureFresh) await aws.ensureFresh(15 * 60 * 1000);
        aws.assertFresh(15 * 60 * 1000);
        fence(source, selected, plan);
        const ddlDeadline = now() + plan.policy.maxDdlPhaseMs;
        const ddlAws = { assertFresh(milliseconds) {
          P.need(now() + Math.min(milliseconds, 300000) <= ddlDeadline, 'rds_schema_ddl_budget_exhausted');
          aws.assertFresh(milliseconds);
        } };
        await admin.query('SET SESSION lock_wait_timeout=15');
        await admin.query('SET SESSION innodb_lock_wait_timeout=15');
        if (plan.policy.bootstrapSequelizeMeta) {
          const sql = 'CREATE TABLE SequelizeMeta (name VARCHAR(255) NOT NULL PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
          fence(source, selected, plan);
          run.journal({ event: 'statement_request', kind: 'sequelize_meta_bootstrap', sqlSha256: P.sha(sql) });
          await admin.query(sql);
          run.journal({ event: 'statement_ack', kind: 'sequelize_meta_bootstrap', sqlSha256: P.sha(sql), warnings: 0 });
        }
        const Sequelize = require('sequelize'); const completed = [];
        for (const name of plan.toApply) {
          const loaded = P.loadMigration(source, name, plan.moduleFiles, Sequelize);
          const bridge = migrationInterface({ admin, aws: ddlAws, journal: run.journal, migrationName: name, continuation: resumed,
            beforeDispatch: () => fence(source, selected, plan), Sequelize });
          try { await loaded.migration.up(bridge.queryInterface, loaded.facade); } finally { await bridge.restore(); }
          P.need(!resumed?.pending, 'rds_schema_reconciliation_prefix_not_consumed');
          const sql = 'INSERT INTO SequelizeMeta (name) VALUES (?)';
          fence(source, selected, plan);
          aws.assertFresh(60000); run.journal({ event: 'statement_request', migration: name, kind: 'sequelize_meta', sqlSha256: P.sha(sql) });
          const inserted = await admin.query(sql, [name]);
          P.need(inserted.affectedRows === 1, 'rds_schema_meta_ack_unknown');
          run.journal({ event: 'statement_ack', migration: name, kind: 'sequelize_meta', sqlSha256: P.sha(sql), affectedRows: 1, warnings: 0 });
          completed.push(name);
        }
        const after = await schemaSnapshot(admin), afterInfo = fence(source, selected, plan);
        const compatibility = compare(after, afterInfo.effectiveContract);
        P.need(compatibility.compatible && plan.toApply.every(name => after.migrations.includes(name)), 'rds_schema_postcheck_incompatible');
        const requiredMigrations = acknowledgedPrefix ? selected : completed;
        P.need(requiredMigrations.every(name => after.migrations.includes(name)), 'rds_schema_postcheck_incompatible');
        result = { status: 'rds_schema_applied_and_verified', sourceRevision: info.revision, planRef, completed,
          effectiveContractDigest: plan.effectiveContractDigest, effectiveContractScope: plan.effectiveContractScope, operatorFiles: plan.operatorFiles,
          afterDigest: digest(after), after, compatibility, identity: admin.identity, backup,
          ...(continuation ? { continuation: plan.continuation, reconciledStatements: acknowledgedPrefix ? 0 : resumed.cursor || 1,
            ...(acknowledgedPrefix ? { reconciledCompletedMigrations: continuation.descriptor.proof.completedMigrations } : {}) } : {}),
          releaseGate: { revision: info.revision, requiredMigrations, stagingPromotion: 'fast-forward-only',
            applicationCrudPreflightStillRequired: true, preflightArgs: requiredMigrations.flatMap(name => ['--require-migration', name]),
            gitOrServicesChangedByTool: false } };
      } catch (caught) { error = caught; }
      finally {
        if (admin) { try { closure = await admin.close(); } catch (caught) { error ||= caught; } }
        else if (error?.closure) closure = error.closure;
      }
      if (error) {
        const resultRef = run.finish({ status: 'rds_schema_failed_preserve_partial', reason: safeCode(error), planRef,
          backup: backup || null, closure: closure || null, transportOpened: Boolean(admin) || error.transportOpened === true,
          ...(T.safeAwsDiagnostic(error.awsDiagnostic) ? { awsDiagnostic: T.safeAwsDiagnostic(error.awsDiagnostic) } : {}),
          ...(continuation ? { continuation: plan.continuation } : {}),
          automaticReplayAllowed: false }, false);
        throw Object.assign(Error(safeCode(error)), { resultRef });
      }
      const resultRef = run.finish({ ...result, closure }, true);
      return { status: result.status, resultRef, sourceRevision: info.revision, completed: result.completed,
        releaseGate: result.releaseGate, backup, closure, compatible: true };
    },
    async verify({ source, runDirectory }) {
      P.need(operatorUid() === 0, 'rds_schema_root_required');
      const { value: result, reference: resultRef } = readPrivate(path.join(runDirectory, 'result.json'), fileOwner);
      P.need(result.status === 'rds_schema_applied_and_verified' && typeof result.planRef?.path === 'string', 'rds_schema_successful_run_required');
      const { value: plan, reference: planRef } = readPrivate(result.planRef.path, fileOwner);
      P.need(planRef.sha256 === result.planRef.sha256, 'rds_schema_plan_changed');
      P.need(plan?.schema === P.PLAN_SCHEMA, 'rds_schema_plan_version_unsupported');
      const selected = plan.selected.map(row => row.name), info = fence(source, selected, plan);
      P.need(result.status === 'rds_schema_applied_and_verified' && result.sourceRevision === info.revision
        && result.effectiveContractDigest === plan.effectiveContractDigest
        && digest(result.effectiveContractScope) === digest(plan.effectiveContractScope), 'rds_schema_successful_run_required');
      const { admin } = await open(plan.awsProfile); let after; let closure;
      try { P.need(digest(admin.identity) === digest(result.identity), 'rds_schema_identity_changed'); after = await schemaSnapshot(admin); }
      finally { closure = await admin.close(); }
      const afterInfo = fence(source, selected, plan), compatibility = compare(after, afterInfo.effectiveContract);
      P.need(compatibility.compatible && digest(after) === result.afterDigest && result.completed.every(name => after.migrations.includes(name)), 'rds_schema_verify_drift');
      return { status: 'rds_schema_verified', sourceRevision: info.revision, resultRef, requiredMigrations: result.completed, compatible: true, closure };
    },
  };
}

module.exports = { STATE, safeCode, safeResultRef, privateDirectory, writePrivate, readPrivate, createStore, schemaSnapshot, migrationInterface, createRunner };
