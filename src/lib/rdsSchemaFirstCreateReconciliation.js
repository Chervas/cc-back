'use strict';
// Deliberately narrow recovery for one reviewed, interrupted CREATE. This is
// not a general migration retry mechanism and never executes SQL.
const { digest, compare } = require('./securitySchemaContract');
const P = require('./rdsSchemaMigrationPolicy');

const GOAL_JOURNALS = Object.freeze({
  plan: '87aad69da8c9a3608d691f18f1ccca279b9c872ca312b7e8c139a4b1362f29e5',
  result: '88d63a8846553219c1727cafc7d7c7ca066de713212eabe43fb9414fc066d90f',
  journal: '0e34d12f704e26714c1b02412e8cf7e6d4388342f84edfe77946eeb7c89da0b8',
  observed: '87ac9747c7831f74b5b5d19fe1f3479e8e1240d22f4be33c186b1189aa090b06',
  tables: ['GoogleAdsGoalPolicyJournals', 'GoogleAdsWorkspaceGoalMandates'],
  migrations: ['20261030090000-create-google-ads-goal-policy-journals.js',
    '20261207213000-create-google-ads-workspace-goal-mandates.js'],
});

// Every SQL statement in this exact run was acknowledged. Accept only the
// corrected index representation after validating the full schema again.
function validateAcknowledgedGoalJournals({ pending, originalContract, info, observed, identity }) {
  const { plan, result, journal } = pending;
  const source = plan.value;
  const selected = GOAL_JOURNALS.migrations;
  const fail = 'rds_schema_goal_journal_reconciliation_changed';
  P.need(plan.reference.sha256 === GOAL_JOURNALS.plan && result.reference.sha256 === GOAL_JOURNALS.result
    && journal.reference.sha256 === GOAL_JOURNALS.journal && !source.continuation
    && result.value.status === 'rds_schema_failed_preserve_partial'
    && result.value.reason === 'rds_schema_postcheck_incompatible' && result.value.writesDispatched === 9
    && result.value.closure?.physicalCloseObserved === true && result.value.closure.physicalStreamDestroyed === true
    && result.value.backup?.status === 'available' && result.value.backup.physicalDbId === identity.physicalDbId
    && digest(source.identity) === digest(identity) && digest(observed) === GOAL_JOURNALS.observed, fail);
  P.need(P.sha(originalContract) === source.contractDigest && digest(source.toApply) === digest(selected)
    && digest(source.effectiveContractScope) === digest(info.effectiveContractScope)
    && source.selected.every(item => !item.alreadyApplied && info.migrations[item.name] === item.sha256), fail);

  const normalized = JSON.parse(originalContract.toString('utf8'));
  for (const name of GOAL_JOURNALS.tables) {
    const table = normalized.tables[name];
    const grouped = new Map();
    for (const column of table.indexes) {
      if (!grouped.has(column.INDEX_NAME)) grouped.set(column.INDEX_NAME, []);
      grouped.get(column.INDEX_NAME).push(column);
    }
    table.indexes = [...grouped].map(([indexName, columns]) => ({ name: indexName, columns }));
  }
  P.need(digest(normalized) === digest(info.contract) && compare(observed, info.effectiveContract).compatible
    && selected.every(name => observed.migrations.includes(name)), fail);

  const requests = journal.value.filter(row => row.event === 'statement_request');
  const acknowledgements = journal.value.filter(row => row.event === 'statement_ack');
  P.need(requests.length === 9 && acknowledgements.length === requests.length
    && requests.every((req, i) => acknowledgements[i].sqlSha256 === req.sqlSha256
      && acknowledgements[i].migration === req.migration && acknowledgements[i].kind === req.kind
      && acknowledgements[i].warnings === 0 && (req.kind !== 'sequelize_meta' || acknowledgements[i].affectedRows === 1))
    && journal.value.at(-1)?.event === 'terminal' && journal.value.at(-1).accepted === false, fail);
  return { completed: selected, afterDigest: digest(observed), acceptedAcknowledgements: acknowledgements.length,
    effectiveContractDigest: info.effectiveContractDigest, sourceRevision: info.revision, databaseWrites: 0 };
}
const SUPPORTED = Object.freeze({ migration: '20261024190000-create-clinic-supplies.js', table: 'ClinicSuppliers',
  migrationSha256: '170da760689aa986f7b46ab3937fe06d776d9ac513c4fadcf478c37fec542e6a',
  sqlSha256: '37ef9ad22f006b17e49d8fdf0f84a00043da30448d9a9d33f744f8f7220c5877' });
const DPD = Object.freeze({ migration:'20261126121500-create-dpd-contracts.js', table:'DpdContracts',
  migrationSha256:'90d3842ebd87a4a5df39974197f0b3bc978a0da62bf131e3f36bb1c9024a8120',
  sqlSha256:'e1454067a58408ebc81cf38d9ed32147a43183546a685691fee020062b0b3470',
  sourceRevision:'62d718a179d5fd3840204612b6e3156b28473fb7',
  originalPlanSha256:'fc9320481234996d07596ec24d4d8de9519de7ee75af277baab906aa67c2b017',
  originalOperationNonce:'1e682be9-bd66-4256-9f28-5410e9d56480',
  diagnosticMessageSha256:'a947e3875a510823331e22329aacd5cf0733eb3fe3b6116fca640a79d1e0b2fc',
  contractDigest:'f0a829066b1facb690b8f35382144496195b9a13c7563aac9f19c42ddeb5a9a0' });
const DELEGATED = Object.freeze({ migration: '20261028110000-create-delegated-sessions.js', table: 'DelegatedSessions',
  migrationSha256: 'd186aa13eee725796d0939b56d6c3fa9d1dfc2fc71eab30cde3012b7d66e0d10',
  sqlSha256: 'b760ee243c517c2d90c45c1d3ed85fdbec1b38af87e0e8b5d95bbd2c7faeb55e',
  sourceRevision: '31663fad9136aab5df102d7c29ac0af4eb1a6927',
  originalPlanSha256: '4f77689336cab7b6ec80a8a72ef3f55243cfb224caa27533bd04496615d0bb90',
  originalOperationNonce: 'e12232be-0657-406c-8033-0dc4a99be329',
  diagnosticMessageSha256: 'a947e3875a510823331e22329aacd5cf0733eb3fe3b6116fca640a79d1e0b2fc' });
// Exact recovery of the two additive GBP columns interrupted on MySQL's
// deprecated CHAR BINARY syntax. The original run is immutable; no generic
// schema-compatible skip or operator-pin bypass is permitted.
const GBP = Object.freeze({ migration: '20261111150000-business-profile-managed-associations.js', table: 'BusinessProfileBrokerBindings',
  migrationSha256: '5d74be56109cf2c93def72651731b3f447270e640c031124459c61de8cd00c79',
  sourceRevision: 'bb30c8f833ae312ac256af5ce52d8bc165af6212',
  contractDigest: 'e0ad1ec0486a1cb19a10b2074db54a0941aef50c11704cec293d95f1f137414e',
  originalPlanSha256: 'bdc7e7bf3d1c6721ad3ca21f25ced440c521128e83526b29770538a607afb6e0',
  originalOperationNonce: '14e450ba-86c1-41de-b566-a6418096c8ff',
  diagnosticMessageSha256: 'a947e3875a510823331e22329aacd5cf0733eb3fe3b6116fca640a79d1e0b2fc',
  statements: Object.freeze(['1e8ff4a81945b6da471fd1e89f6a3d0e91fbd5c401dec91dd2981d50f5e54001',
    '5ffd3aa9108f5faf0a15e444099ab633eb0e3568f78ad8831f59b0e7ca39433b']),
  requestCreateSha256: '08cca87641f509449b0e12cff074b955660ee3183e79c1ae3edda9c734a41125',
});
const ZERO = Object.freeze({ operationNonce: 'b29a37c6-7483-4ece-9ef9-f83cb64a9979',
  planSha256: '8ab0f742c401e3f75750497c71745799230d74bf0921736b2eb9d06c5ce8c8f5',
  sourceRevision: 'a093dfd2e73a37092a9851cecc55706dcf1d7c16' });
const GBP_OPERATOR_UPGRADE = Object.freeze({
  'src/lib/rdsSchemaMigrationTransport.js': '7bb67ff3d0dd5594c1cac24022d3ffb960555f6e682d87bd35417269674a7729',
  'src/lib/rdsSchemaFirstCreateReconciliation.js': 'f27b1e0a5156a1ad4a44fc7dfe530a99845f662efe6317d6ec79c0af22ac1d1a',
  'src/lib/rdsSchemaMigration.js': '534f6379f50d5dcdbd074911c9526ac4542a5638ba95303028fabf6c5db3c5f9',
  'src/lib/rdsSchemaWarningPolicy.js': '38368cf6e0b46e199fa6cb59409d719374ee51b7efd1bbf6df8c712d4f37c40f',
});
const ZERO_OPERATOR_UPGRADE = Object.freeze({
  'src/lib/rdsSchemaFirstCreateReconciliation.js': 'b2b171adcca395ef7afb7e96fbdfc47b5da262addbfb849a2dd11afff5a45e90',
  'src/lib/rdsSchemaMigration.js': 'f71a6ea95fef211cdcdbc3e50e2c6a3f48ea20d638ca8e81ba4736f4c2e3c4b3',
  'src/lib/rdsSchemaMigrationTransport.js': '7bb67ff3d0dd5594c1cac24022d3ffb960555f6e682d87bd35417269674a7729',
});
// One fully acknowledged migration followed by a local policy refusal before
// the next dispatch. This fourth case never reconciles uncertain SQL or turns
// an old request into an ACK. The completed migration is omitted by buildPlan.
const BS_ACKED = Object.freeze({
  kind: 'bs-follow-up-acknowledged-migration-prefix/1',
  originalOperationNonce: '9036f8b0-a878-4d3d-a8e4-31365cb293c4',
  snapshotId: 'cc-schema-9036f8b0a8784d3da8e431365cb293c4',
  originalPlanSha256: '5d30fd6fcbf4ab8c3311809fe146406d6d12bf7145f93136bf79fa8361fe421b',
  sourceRevision: 'e1b80d5db97a0aae5ec33432dc72659ece92f2ca',
  contractDigest: '67778a6bf9ce7286b8bf9e3b98b3f9654603392d0242d8a5618bffc95fd9bd1f',
  effectiveContractDigest: '023d7d1752bd587cf3b9b5ff8f19efd3a18ed229ec4fa379deba1d157bb491ec',
  migration: '20261118073000-patient-follow-up-target-month.js',
  table: 'PatientFollowUps',
  sqlSha256: '280c3b8201ef4217665c7ef7d6c71f587814278734db8c2b407ac58333bda317',
  metaSqlSha256: 'edae678bf7edd49682af14de4bc45bc4480dd32ffe0e8ac75728e3b8949a1cfc',
  selected: Object.freeze([
    Object.freeze({ name: '20261118073000-patient-follow-up-target-month.js', sha256: 'd49a3a3b53f3d135ea565ecbc02555adec0a8a3bf8cbb25369b61be7cddd3d08' }),
    Object.freeze({ name: '20261118113000-add-social-post-original-media-url.js', sha256: '1c81d87e1e2fb23cdf0c6fcd858999033e45d5dd45bd7c336027ef679c79502f' }),
    Object.freeze({ name: '20261118123000-add-social-ad-creative-payload.js', sha256: '349b4191959d0f7808ae7df5018a41ed512506db131842b88aa9d030c8474d9f' }),
  ]),
});
const BS_ACKED_OPERATOR_UPGRADE = Object.freeze({
  'src/lib/rdsSchemaMigrationPolicy.js': '200a07bf294685ba37d6984b83634106044c326ae6150deeb229280dcaa6b375',
  'src/lib/rdsSchemaFirstCreateReconciliation.js': '839e0d2bfb6bdd6664480833d985ebac3b25a9ad1807c0150d004bbf1a6bca23',
  'src/lib/rdsSchemaMigration.js': 'f7336931e29dc33b2d4ca2f220ae02d22cc49819789e50fb80f48a6e1bf39c99',
});
const isGbp = plan => plan.selected?.length === 1 && plan.selected[0].name === GBP.migration;
const isBsAcknowledged = plan => Array.isArray(plan?.selected) && plan.selected.length === BS_ACKED.selected.length
  && plan.selected.every((row, i) => row.name === BS_ACKED.selected[i].name);
function assertOriginalRequirements(plan, info, selected, originalPlanSha256) {
  if (originalPlanSha256 === DPD.originalPlanSha256) {
    P.need(plan.contractDigest===DPD.contractDigest && plan.sourceRevision===DPD.sourceRevision
      && selected.length===1 && selected[0]===DPD.migration && !plan.continuation,'rds_schema_reconciliation_original_run_changed');
    const operator='src/lib/rdsSchemaFirstCreateReconciliation.js';
    const current=info.operatorFiles.find(f=>f.path===operator);
    const old=plan.operatorFiles.find(f=>f.path===operator);
    P.need(current && old?.sha256==='a70fda3ce26bc393d1a582af1217385277da6b0417490f904ab97a3cff07bd1b','rds_schema_operator_source_changed');
    return P.assertRequirements({...plan,operatorFiles:plan.operatorFiles.map(f=>f.path===operator?current:f)},info,selected);
  }
  if (isBsAcknowledged(plan)) {
    P.need(originalPlanSha256 === BS_ACKED.originalPlanSha256 && plan.sourceRevision === BS_ACKED.sourceRevision
      && plan.contractDigest === BS_ACKED.contractDigest && plan.effectiveContractDigest === BS_ACKED.effectiveContractDigest
      && !plan.continuation, 'rds_schema_reconciliation_original_run_changed');
    const old = plan.operatorFiles, current = info.operatorFiles || [];
    P.need(Array.isArray(old) && old.length === current.length && new Set(old.map(row => row.path)).size === old.length,
      'rds_schema_operator_source_changed');
    for (let i = 0; i < old.length; i++) {
      const a = old[i], b = current[i];
      P.need(a.path === b.path && /^[a-f0-9]{64}$/.test(b.sha256 || '')
        && (Object.hasOwn(BS_ACKED_OPERATOR_UPGRADE, a.path) ? a.sha256 === BS_ACKED_OPERATOR_UPGRADE[a.path] : a.sha256 === b.sha256),
      'rds_schema_operator_source_changed');
    }
    return P.assertRequirements({ ...plan, operatorFiles: current }, info, selected);
  }
  if (!isGbp(plan)) return P.assertRequirements(plan, info, selected);
  const zero = plan.continuation && originalPlanSha256 === ZERO.planSha256;
  const upgrade = zero ? ZERO_OPERATOR_UPGRADE : GBP_OPERATOR_UPGRADE;
  P.need(originalPlanSha256 === (zero ? ZERO.planSha256 : GBP.originalPlanSha256)
    && plan.sourceRevision === (zero ? ZERO.sourceRevision : GBP.sourceRevision) && plan.contractDigest === GBP.contractDigest, 'rds_schema_reconciliation_original_run_changed');
  const old = plan.operatorFiles, current = info.operatorFiles || [];
  P.need(Array.isArray(old) && old.length === current.length && new Set(old.map(r => r.path)).size === old.length,
    'rds_schema_operator_source_changed');
  for (let i = 0; i < old.length; i++) {
    const a = old[i], b = current[i];
    P.need(a.path === b.path && /^[a-f0-9]{64}$/.test(b.sha256 || '')
      && (Object.hasOwn(upgrade, a.path) ? a.sha256 === upgrade[a.path] : a.sha256 === b.sha256),
    'rds_schema_operator_source_changed');
  }
  // Only explicitly named recovery/diagnostic modules may differ. Every current byte is then
  // pinned into the newly reviewed continuation plan by the ordinary operator.
  return P.assertRequirements({ ...plan, operatorFiles: current }, info, selected);
}

async function acknowledgedMonthDefinition(source, plan) {
  const names = BS_ACKED.selected.map(row => row.name), pins = P.migrationFiles(source, names);
  P.need(isBsAcknowledged(plan) && digest(plan.selected) === digest(BS_ACKED.selected.map(row => ({ ...row, alreadyApplied: false })))
    && digest(plan.toApply) === digest(names) && digest(pins) === digest(plan.moduleFiles)
    && pins.length === names.length && pins.every(row => BS_ACKED.selected.some(item => row.path === 'migrations/' + item.name && row.sha256 === item.sha256)),
  'rds_schema_reconciliation_source_changed');
  const S = require('sequelize'), sequelize = new S({ dialect: 'mysql', logging: false }), statements = [];
  sequelize.connectionManager.getConnection = async () => { throw Error('rds_schema_reconciliation_network_forbidden'); };
  sequelize.query = async sql => { P.need(typeof sql === 'string', 'rds_schema_reconciliation_sql_changed'); statements.push(sql); return []; };
  const q = Object.fromEntries(P.METHODS.map(name => [name, async () => { throw Error('rds_schema_reconciliation_prefix_changed'); }]));
  q.describeTable = async table => {
    P.need(table === BS_ACKED.table, 'rds_schema_reconciliation_prefix_changed');
    return Object.fromEntries(plan.before.columns.filter(row => row.TABLE_NAME === table).map(row => [row.COLUMN_NAME, {}]));
  };
  q.addColumn = async (table, name, attr) => {
    P.need(table === BS_ACKED.table && name === 'clinical_target_month' && !statements.length,
      'rds_schema_reconciliation_prefix_changed');
    return sequelize.getQueryInterface().addColumn(table, name, attr);
  };
  const loaded = P.loadMigration(source, BS_ACKED.migration, pins, S);
  await loaded.migration.up(Object.freeze(q), loaded.facade);
  P.need(statements.length === 1 && P.sha(statements[0]) === BS_ACKED.sqlSha256, 'rds_schema_reconciliation_sql_changed');
  return { TABLE_NAME: BS_ACKED.table, COLUMN_NAME: 'clinical_target_month', COLUMN_TYPE: 'varchar(7)', IS_NULLABLE: 'YES',
    COLUMN_DEFAULT: null, EXTRA: '', CHARACTER_SET_NAME: 'utf8mb4', COLLATION_NAME: 'utf8mb4_0900_ai_ci', GENERATION_EXPRESSION: '' };
}

async function validateAcknowledgedMonth({ source, originalPlan: plan, observed, identity, result, journal }) {
  P.need(isBsAcknowledged(plan) && plan.sourceRevision === BS_ACKED.sourceRevision && plan.contractDigest === BS_ACKED.contractDigest
    && plan.effectiveContractDigest === BS_ACKED.effectiveContractDigest && !plan.continuation
    && result.operationNonce === BS_ACKED.originalOperationNonce && result.planRef?.sha256 === BS_ACKED.originalPlanSha256
    && identity.engineVersion === '8.4.11', 'rds_schema_reconciliation_original_run_changed');
  P.need(result.status === 'rds_schema_failed_preserve_partial' && result.reason === 'rds_schema_sql_scope'
    && result.writesDispatched === 2 && result.automaticReplayAllowed === false && result.transportOpened === true
    && result.closure?.physicalCloseObserved === true && result.closure.physicalStreamDestroyed === true,
  'rds_schema_reconciliation_unsupported_outcome');
  P.need(digest(plan.before) === plan.beforeDigest && digest(identity) === digest(plan.identity),
    'rds_schema_reconciliation_identity_or_baseline_changed');
  const sequence = ['backup_request', 'backup_create_ack', 'backup_available', 'statement_request', 'statement_ack', 'statement_request', 'statement_ack', 'terminal'];
  P.need(digest(journal.map(row => row.event)) === digest(sequence), 'rds_schema_reconciliation_prefix_changed');
  const backup = result.backup;
  P.need(backup?.status === 'available' && backup.snapshotId === BS_ACKED.snapshotId && backup.physicalDbId === identity.physicalDbId
    && Number.isFinite(Date.parse(backup.createdAt)) && Date.parse(backup.createdAt) >= plan.createdAtEpochMs
    && Date.parse(backup.createdAt) <= journal[2].atEpochMs
    && Object.keys(backup).every(key => journal[2][key] === backup[key])
    && journal.slice(0, 2).every(row => row.snapshotId === backup.snapshotId), 'rds_schema_reconciliation_backup_binding');
  P.need(journal.every((row, i) => Number.isSafeInteger(row.atEpochMs) && row.atEpochMs >= plan.createdAtEpochMs
    && (!i || row.atEpochMs >= journal[i - 1].atEpochMs)), 'rds_schema_reconciliation_prefix_changed');
  for (const [index, kind, sqlSha256] of [[3, 'ddl', BS_ACKED.sqlSha256], [5, 'sequelize_meta', BS_ACKED.metaSqlSha256]]) {
    const request = journal[index], ack = journal[index + 1];
    P.need([request, ack].every(row => row.migration === BS_ACKED.migration && row.kind === kind && row.sqlSha256 === sqlSha256)
      && ack.warnings === 0 && (kind !== 'sequelize_meta' || ack.affectedRows === 1), 'rds_schema_reconciliation_prefix_changed');
  }
  P.need(journal[7].accepted === false && journal[7].status === result.status && journal[7].writesDispatched === 2,
    'rds_schema_reconciliation_prefix_changed');
  const added = await acknowledgedMonthDefinition(source, plan), expected = structuredClone(plan.before);
  P.need(expected.defaults.DEFAULT_CHARACTER_SET_NAME === 'utf8mb4' && expected.defaults.DEFAULT_COLLATION_NAME === 'utf8mb4_0900_ai_ci'
    && expected.tables.some(row => row.TABLE_NAME === BS_ACKED.table && row.ENGINE === 'InnoDB' && row.TABLE_COLLATION === 'utf8mb4_0900_ai_ci')
    && !expected.columns.some(row => row.TABLE_NAME === BS_ACKED.table && row.COLUMN_NAME === added.COLUMN_NAME)
    && !expected.migrations.includes(BS_ACKED.migration), 'rds_schema_reconciliation_metadata_drift');
  expected.columns.splice(expected.columns.findLastIndex(row => row.TABLE_NAME === BS_ACKED.table) + 1, 0, added);
  expected.migrations.push(BS_ACKED.migration); expected.migrations.sort();
  P.need(digest(expected) === digest(observed), 'rds_schema_reconciliation_metadata_drift');
  return { kind: BS_ACKED.kind, completedMigrations: [BS_ACKED.migration], replayedStatements: 0,
    originalBeforeDigest: plan.beforeDigest, observedDigest: digest(observed), definitionDigest: digest(added),
    originalAcknowledgements: [4, 6].map(journalIndex => ({ journalIndex, journalRowDigest: digest(journal[journalIndex]), warnings: 0 })),
    originalDiagnostics: { count: 0, retainedAcknowledgements: true } };
}
function validateZeroWrite({ originalPlan: plan, result, journal, observed, identity, planSha256 }) {
  P.need(isGbp(plan) && plan.continuation && planSha256 === ZERO.planSha256 && plan.sourceRevision === ZERO.sourceRevision
    && result.operationNonce === ZERO.operationNonce && result.planRef?.sha256 === ZERO.planSha256
    && result.status === 'rds_schema_failed_preserve_partial' && result.reason === 'rds_schema_aws_operation_failed'
    && result.writesDispatched === 0 && result.automaticReplayAllowed === false && result.transportOpened === true
    && result.closure?.physicalCloseObserved === true && result.closure.physicalStreamDestroyed === true
    && digest(result.continuation) === digest(plan.continuation)
    && plan.continuation.priorOperationNonce === GBP.originalOperationNonce
    && plan.continuation.priorPlanRef?.sha256 === GBP.originalPlanSha256,
  'rds_schema_reconciliation_zero_write_outcome_changed');
  P.need(digest(plan.before) === plan.beforeDigest && digest(observed) === plan.beforeDigest && digest(identity) === digest(plan.identity),
    'rds_schema_reconciliation_metadata_drift');
  P.need(result.backup?.status === 'available' && result.backup.physicalDbId === identity.physicalDbId
    && Date.parse(result.backup.createdAt) >= plan.createdAtEpochMs, 'rds_schema_reconciliation_backup_binding');
  P.need(digest(journal.map(r => r.event)) === digest(['backup_request','backup_create_ack','backup_available','terminal'])
    && journal.at(-1).accepted === false && journal.at(-1).writesDispatched === 0
    && journal.at(-1).status === result.status && Object.keys(result.backup).every(k => journal[2][k] === result.backup[k])
    && journal.slice(0, 2).every(r => r.snapshotId === result.backup.snapshotId),
  'rds_schema_reconciliation_zero_write_journal_changed');
  return true;
}
async function gbpDefinition(source, plan) {
  const pins = P.migrationFiles(source, [GBP.migration]);
  P.need(isGbp(plan) && plan.toApply?.length === 1 && plan.toApply[0] === GBP.migration
    && plan.selected[0].sha256 === GBP.migrationSha256 && digest(pins) === digest(plan.moduleFiles),
    'rds_schema_reconciliation_source_changed');
  const S = require('sequelize'), sequelize = new S({ dialect: 'mysql', logging: false }), sql = [], columns = [];
  const stop = Error('rds_schema_gbp_prefix_captured');
  sequelize.query = async value => { P.need(typeof value === 'string', 'rds_schema_reconciliation_sql_changed'); sql.push(value); return []; };
  sequelize.connectionManager.getConnection = async () => { throw Error('rds_schema_reconciliation_network_forbidden'); };
  const q = Object.fromEntries(P.METHODS.map(name => [name, async () => { throw stop; }]));
  q.addColumn = async (table, name, attr) => { P.need(table === GBP.table && columns.length < 2, 'rds_schema_reconciliation_prefix_changed');
    columns.push({ name, attr }); await sequelize.getQueryInterface().addColumn(table, name, attr); };
  const loaded = P.loadMigration(source, GBP.migration, pins, S);
  try { await loaded.migration.up(Object.freeze(q), loaded.facade); } catch (error) { if (error !== stop) throw error; }
  P.need(sql.length === 2 && digest(sql.map(P.sha)) === digest(GBP.statements)
    && columns[0]?.name === 'state' && columns[1]?.name === 'association_attempt_id', 'rds_schema_reconciliation_sql_changed');
  return [{ TABLE_NAME: GBP.table, COLUMN_NAME: 'state', COLUMN_TYPE: "enum('active','staged','retired')", IS_NULLABLE: 'NO',
    COLUMN_DEFAULT: 'active', EXTRA: '', CHARACTER_SET_NAME: 'utf8mb4', COLLATION_NAME: 'utf8mb4_0900_ai_ci', GENERATION_EXPRESSION: '' },
  { TABLE_NAME: GBP.table, COLUMN_NAME: 'association_attempt_id', COLUMN_TYPE: 'char(36)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null,
    EXTRA: '', CHARACTER_SET_NAME: 'utf8mb4', COLLATION_NAME: 'utf8mb4_bin', GENERATION_EXPRESSION: '' }];
}
async function validateGbp({ source, originalPlan: plan, observed, identity, result, journal }) {
  P.need(result.operationNonce === GBP.originalOperationNonce && result.planRef?.sha256 === GBP.originalPlanSha256
    && plan.sourceRevision === GBP.sourceRevision && plan.contractDigest === GBP.contractDigest
    && identity.engineVersion === '8.4.11' && !plan.continuation, 'rds_schema_reconciliation_original_run_changed');
  P.need(result.status === 'rds_schema_failed_preserve_partial' && result.reason === 'rds_schema_statement_warnings_require_reconciliation'
    && result.writesDispatched === 2 && result.automaticReplayAllowed === false && result.transportOpened === true
    && result.closure?.physicalCloseObserved === true && result.closure.physicalStreamDestroyed === true,
  'rds_schema_reconciliation_unsupported_outcome');
  P.need(result.backup?.status === 'available' && result.backup.physicalDbId === plan.identity.physicalDbId
    && Date.parse(result.backup.createdAt) >= plan.createdAtEpochMs, 'rds_schema_reconciliation_backup_binding');
  P.need(digest(plan.before) === plan.beforeDigest && digest(plan.identity) === digest(identity), 'rds_schema_reconciliation_identity_or_baseline_changed');
  const sequence = ['backup_request','backup_create_ack','backup_available','statement_request','statement_ack','statement_request','statement_diagnostics','terminal'];
  P.need(digest(journal.map(r => r.event)) === digest(sequence), 'rds_schema_reconciliation_prefix_changed');
  const [first, ack, second, diagnostics] = journal.slice(3, 7);
  P.need([first,ack,second,diagnostics].every(r => r.migration === GBP.migration && r.kind === 'ddl')
    && first.sqlSha256 === GBP.statements[0] && ack.sqlSha256 === GBP.statements[0] && ack.warnings === 0
    && second.sqlSha256 === GBP.statements[1] && diagnostics.sqlSha256 === GBP.statements[1]
    && journal.at(-1).accepted === false && journal.at(-1).writesDispatched === 2,
  'rds_schema_reconciliation_prefix_changed');
  const expectedDiagnostics = [{ level: 'Warning', code: 1287, messageSha256: GBP.diagnosticMessageSha256 }];
  P.need(diagnostics.warningReadFailed === false && diagnostics.warningStatus === 1
    && diagnostics.policy === 'mysql-8.4.11-tinyint1-display-width/1'
    && digest(diagnostics.diagnostics) === digest(expectedDiagnostics), 'rds_schema_reconciliation_original_diagnostics_changed');
  const added = await gbpDefinition(source, plan), expected = structuredClone(plan.before);
  P.need(expected.defaults.DEFAULT_CHARACTER_SET_NAME === 'utf8mb4' && expected.defaults.DEFAULT_COLLATION_NAME === 'utf8mb4_0900_ai_ci'
    && expected.tables.some(r => r.TABLE_NAME === GBP.table) && !expected.columns.some(r => r.TABLE_NAME === GBP.table
      && added.some(a => a.COLUMN_NAME === r.COLUMN_NAME)), 'rds_schema_reconciliation_metadata_drift');
  const offset = expected.columns.findLastIndex(r => r.TABLE_NAME === GBP.table) + 1;
  expected.columns.splice(offset, 0, ...added);
  P.need(digest(expected) === digest(observed), 'rds_schema_reconciliation_metadata_drift');
  return { migration: GBP.migration, table: GBP.table, statements: GBP.statements.map(sqlSha256 => ({ sqlSha256 })),
    definitionDigest: digest(added), originalBeforeDigest: plan.beforeDigest, observedDigest: digest(observed),
    originalWarning: 'retained_by_original_operator_hashed_diagnostics',
    originalDiagnostics: { journalIndex: 6, journalRowDigest: digest(diagnostics), warningReadFailed: false, warningStatus: 1,
      diagnostics: expectedDiagnostics, policy: diagnostics.policy },
    continuationWarningPolicy: { name: 'mysql-8.4.11-gbp-request-char-binary/1', sqlSha256: GBP.requestCreateSha256,
      warningCount: 7, code: 1287, messageSha256: GBP.diagnosticMessageSha256 } };
}
const supported = plan => [DPD,DELEGATED].find(entry=>entry.migration===plan.toApply?.[0]) || SUPPORTED;
const canonicalType = value => String(value).toLowerCase().replace(/\binteger\b/g, 'int').replace(/\b(int|bigint)\(\d+\)/g, '$1').replace(/,\s*/g, ',');
async function definition(source, plan) {
  const selected = supported(plan), delegated = selected === DELEGATED;
  const S = require('sequelize'), sequelize = new S({ dialect: 'mysql', logging: false });
  const stop = Error('rds_schema_first_create_captured'); let captured, sql;
  const pins = P.migrationFiles(source, plan.selected.map(row => row.name));
  P.need(digest(pins) === digest(plan.moduleFiles) && plan.toApply[0] === selected.migration
    && plan.selected[0]?.name === selected.migration && plan.selected[0]?.sha256 === selected.migrationSha256
    && (!delegated || plan.sourceRevision === DELEGATED.sourceRevision && plan.selected.length === 1 && plan.toApply.length === 1),
  'rds_schema_reconciliation_source_changed');
  const { migration, facade } = P.loadMigration(source, selected.migration, pins, S);
  sequelize.connectionManager.getConnection = async () => { throw Error('rds_schema_reconciliation_network_forbidden'); };
  sequelize.query = async value => { P.need(!sql && typeof value === 'string', 'rds_schema_reconciliation_first_create_only'); sql = value; throw stop; };
  const q = Object.fromEntries(P.METHODS.map(name => [name, async () => { throw Error('rds_schema_reconciliation_first_create_only'); }]));
  q.sequelize = Object.freeze({ query: q.describeTable });
  q.createTable = async (table, columns, options) => {
    P.need(!captured && table === selected.table && options === undefined, 'rds_schema_reconciliation_first_create_only');
    captured = { table, columns };
    await sequelize.getQueryInterface().createTable(table, columns);
  };
  try { await migration.up(Object.freeze(q), facade); P.need(false, 'rds_schema_reconciliation_first_create_only'); }
  catch (error) { if (error !== stop) throw error; }
  P.need(captured && P.sha(sql) === selected.sqlSha256, 'rds_schema_reconciliation_sql_changed');
  const table = { TABLE_NAME: captured.table, ENGINE: 'InnoDB', TABLE_COLLATION: plan.before.defaults.DEFAULT_COLLATION_NAME };
  if(selected===DPD){
    const bytes=require('node:fs').readFileSync(require('node:path').join(source,'ops/security/schema-contract.json'));
    P.need(P.sha(bytes)===DPD.contractDigest && plan.sourceRevision===DPD.sourceRevision && plan.selected.length===1 && plan.toApply.length===1,'rds_schema_reconciliation_source_changed');
    const shape=JSON.parse(bytes).tables.DpdContracts;
    return {table,columns:shape.columns.map(col=>({TABLE_NAME:table.TABLE_NAME,...col})),
      indexes:shape.indexes.flatMap(idx=>idx.columns.map(col=>({TABLE_NAME:table.TABLE_NAME,...col}))),foreignKeys:[]};
  }
  const columns = [], primary = [], foreignKeys = [], indexes = [];
  for (const [name, input] of Object.entries(captured.columns)) {
    const attr = sequelize.normalizeAttribute(input), rawType = canonicalType(attr.type.toSql());
    const uuid = delegated && rawType === 'char(36) binary' && attr.type.key === 'UUID';
    const type = uuid ? 'char(36)' : rawType;
    const unique = delegated && name === 'handoff_digest' && attr.unique === true;
    P.need((!attr.unique || unique) && !attr.autoIncrement && !attr.comment && !attr.field && !attr.defaultValue?.val,
      'rds_schema_reconciliation_definition_unsupported');
    const textual = uuid || /^(?:varchar|text)\b/.test(type);
    P.need(/^(?:varchar\(\d+\)|text|int(?: unsigned)?|tinyint\(1\)|datetime)$/.test(type)
      || delegated && (uuid || type === 'datetime(3)'), 'rds_schema_reconciliation_definition_unsupported');
    columns.push({ TABLE_NAME: captured.table, COLUMN_NAME: name, COLUMN_TYPE: type,
      IS_NULLABLE: attr.primaryKey || attr.allowNull === false ? 'NO' : 'YES',
      COLUMN_DEFAULT: attr.defaultValue == null ? null : typeof attr.defaultValue === 'boolean' ? attr.defaultValue ? '1' : '0' : String(attr.defaultValue),
      EXTRA: '', CHARACTER_SET_NAME: textual ? plan.before.defaults.DEFAULT_CHARACTER_SET_NAME : null,
      COLLATION_NAME: uuid ? 'utf8mb4_bin' : textual ? plan.before.defaults.DEFAULT_COLLATION_NAME : null, GENERATION_EXPRESSION: '' });
    if (attr.primaryKey) primary.push(name);
    if (unique) indexes.push({ TABLE_NAME: captured.table, INDEX_NAME: name, NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: name, SUB_PART: null, INDEX_TYPE: 'BTREE' });
    if (attr.references) {
      P.need(typeof attr.references.model === 'string' && typeof attr.references.key === 'string' && attr.onDelete === 'RESTRICT'
        && (delegated ? attr.onUpdate === 'RESTRICT' : !attr.onUpdate), 'rds_schema_reconciliation_definition_unsupported');
      foreignKeys.push({ TABLE_NAME: captured.table, CONSTRAINT_NAME: captured.table + '_ibfk_' + (foreignKeys.length + 1), ORDINAL_POSITION: 1,
        COLUMN_NAME: name, REFERENCED_TABLE_SCHEMA: '<self>', REFERENCED_TABLE_NAME: attr.references.model,
        REFERENCED_COLUMN_NAME: attr.references.key, UPDATE_RULE: delegated ? 'RESTRICT' : 'NO ACTION', DELETE_RULE: 'RESTRICT' });
      indexes.push({ TABLE_NAME: captured.table, INDEX_NAME: name, NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: name, SUB_PART: null, INDEX_TYPE: 'BTREE' });
    }
  }
  P.need(primary.length === 1 && foreignKeys.length === (delegated ? 3 : 1)
    && (!delegated || columns.length === 20 && indexes.filter(row => row.NON_UNIQUE === 0).length === 1
      && columns.filter(row => row.COLUMN_TYPE === 'char(36)' && row.COLLATION_NAME === 'utf8mb4_bin').length === 2
      && plan.before.defaults.DEFAULT_CHARACTER_SET_NAME === 'utf8mb4'), 'rds_schema_reconciliation_definition_unsupported');
  indexes.push({ TABLE_NAME: captured.table, INDEX_NAME: 'PRIMARY', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: primary[0], SUB_PART: null, INDEX_TYPE: 'BTREE' });
  return { table, columns, indexes, foreignKeys };
}
async function validate({ source, originalPlan, observed, identity, result, journal }) {
  if (isBsAcknowledged(originalPlan)) return validateAcknowledgedMonth({ source, originalPlan, observed, identity, result, journal });
  if (isGbp(originalPlan)) return validateGbp({ source, originalPlan, observed, identity, result, journal });
  const selected = supported(originalPlan), delegated = selected === DELEGATED;
  P.need(result.status === 'rds_schema_failed_preserve_partial' && result.reason === 'rds_schema_statement_warnings_require_reconciliation'
    && result.writesDispatched === 1 && result.automaticReplayAllowed === false && result.closure?.physicalCloseObserved === true
    && result.closure.physicalStreamDestroyed === true && result.transportOpened === true && !originalPlan.continuation,
  'rds_schema_reconciliation_unsupported_outcome');
  P.need(result.backup?.status === 'available' && result.backup.physicalDbId === originalPlan.identity.physicalDbId
    && Date.parse(result.backup.createdAt) >= originalPlan.createdAtEpochMs, 'rds_schema_reconciliation_backup_binding');
  P.need(digest(originalPlan.before) === originalPlan.beforeDigest && digest(originalPlan.identity) === digest(identity), 'rds_schema_reconciliation_identity_or_baseline_changed');
  const requests = journal.filter(row => row.event === 'statement_request');
  P.need(requests.length === 1 && requests[0].migration === selected.migration && requests[0].sqlSha256 === selected.sqlSha256
    && requests[0].kind === 'ddl' && !journal.some(row => row.event === 'statement_ack' || row.event === 'statement_reconciled')
    && journal.at(-1)?.event === 'terminal' && journal.at(-1)?.accepted === false, 'rds_schema_reconciliation_prefix_changed');
  let originalDiagnostics;
  if (delegated || selected===DPD) {
    const count=selected===DPD?1:2;
    P.need(result.operationNonce === selected.originalOperationNonce && result.planRef?.sha256 === selected.originalPlanSha256
      && originalPlan.sourceRevision === selected.sourceRevision && identity.engineVersion === '8.4.11', 'rds_schema_reconciliation_original_run_changed');
    const diagnostics = journal.filter(row => row.event === 'statement_diagnostics');
    const expected = Array.from({ length: count }, () => ({ level: 'Warning', code: 1287, messageSha256: selected.diagnosticMessageSha256 }));
    P.need(diagnostics.length === 1 && diagnostics[0].migration === selected.migration && diagnostics[0].sqlSha256 === selected.sqlSha256
      && diagnostics[0].kind === 'ddl' && diagnostics[0].warningReadFailed === false && diagnostics[0].warningStatus === count
      && diagnostics[0].policy === 'mysql-8.4.11-tinyint1-display-width/1' && digest(diagnostics[0].diagnostics) === digest(expected)
      && journal.indexOf(diagnostics[0]) > journal.indexOf(requests[0]) && journal.indexOf(diagnostics[0]) < journal.length - 1,
    'rds_schema_reconciliation_original_diagnostics_changed');
    originalDiagnostics = { journalIndex: journal.indexOf(diagnostics[0]), journalRowDigest: digest(diagnostics[0]),
      warningReadFailed: false, warningStatus: count, diagnostics: expected, policy: diagnostics[0].policy };
  }
  const shape = await definition(source, originalPlan), before = originalPlan.before, tableName = selected.table;
  P.need(!before.tables.some(row => row.TABLE_NAME === tableName), 'rds_schema_reconciliation_original_table_existed');
  const canonicalRows = rows => rows.slice().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const same = (a, b) => digest(canonicalRows(a)) === digest(canonicalRows(b));
  P.need(digest(before.defaults) === digest(observed.defaults), 'rds_schema_reconciliation_metadata_drift');
  for (const group of ['tables', 'columns', 'indexes', 'foreignKeys']) {
    const wanted = group === 'tables' ? [shape.table] : shape[group];
    const equal = group === 'columns' ? (a, b) => digest(a) === digest(b) : same;
    P.need(equal(observed[group].filter(row => row.TABLE_NAME === tableName), wanted)
      && equal(observed[group].filter(row => row.TABLE_NAME !== tableName), before[group]), 'rds_schema_reconciliation_metadata_drift');
  }
  for (const group of ['checks', 'triggers', 'migrations']) P.need(digest(observed[group]) === digest(before[group]), 'rds_schema_reconciliation_metadata_drift');
  return { migration: selected.migration, table: tableName, sqlSha256: selected.sqlSha256,
    definitionDigest: digest(shape), originalBeforeDigest: originalPlan.beforeDigest, observedDigest: digest(observed),
    originalWarning: originalDiagnostics ? 'retained_by_original_operator_hashed_diagnostics' : 'not_retained_by_original_operator_unknown',
    ...(delegated ? { originalDiagnostics } : {}) };
}
module.exports = { SUPPORTED, DELEGATED, GBP, ZERO, GBP_OPERATOR_UPGRADE, ZERO_OPERATOR_UPGRADE,
  GOAL_JOURNALS, validateAcknowledgedGoalJournals,
  BS_ACKED, BS_ACKED_OPERATOR_UPGRADE, isBsAcknowledged, acknowledgedMonthDefinition, validateAcknowledgedMonth,
  isGbp, validateZeroWrite, assertOriginalRequirements, gbpDefinition, definition, validate };
