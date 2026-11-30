'use strict';

const { CreateSecretCommand, DescribeSecretCommand } = require('@aws-sdk/client-secrets-manager');
const { fail } = require('./errors');

// Only called after a successful provider exchange. The sealed config fixes the
// name and initial version before OAuth starts. Persist the ARN AWS actually
// issued so a deleted/recreated secret cannot take over an existing connection.
function createOnDemandSlots({ client, db, accountId, prefix, kmsKeyArn, secrets }) {
  db.exec(`CREATE TABLE IF NOT EXISTS google_first_allocated_slots_v1 (
    name TEXT PRIMARY KEY, arn TEXT NOT NULL UNIQUE, baseline TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`);
  const select = db.prepare('SELECT arn, baseline FROM google_first_allocated_slots_v1 WHERE name = ?');
  const insert = db.prepare('INSERT INTO google_first_allocated_slots_v1 VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING');

  function validateArn(slot, arn) {
    const start = 'arn:aws:secretsmanager:eu-west-3:' + accountId + ':secret:' + slot.secretName + '-';
    if (typeof arn !== 'string' || !arn.startsWith(start) || !/^[a-zA-Z0-9]{6}$/.test(arn.slice(start.length))) fail('secret_unavailable');
    return arn;
  }
  function lookup(slot) {
    const row = select.get(slot.secretName);
    if (!row) return null;
    if (row.baseline !== slot.baselineVersion) fail('secret_version_changed');
    return validateArn(slot, row.arn);
  }
  async function allocate(slot, signal) {
    const pinned = lookup(slot);
    if (pinned) return pinned;
    const tags = {application:'clinicaclick', component:'integrations', environment:prefix.includes('/prod/') ? 'prod' : 'dev',
      purpose:'google-analytics-first-oauth'};
    const marker = {version:1, provider:'google-first-empty-slot', connectionRef:slot.connectionRef,
      scopeKey:slot.scopeKey, service:slot.service};
    const options = {abortSignal:signal};
    try {
      await client.send(new CreateSecretCommand({Name:slot.secretName, KmsKeyId:kmsKeyArn,
        ClientRequestToken:slot.baselineVersion, SecretString:JSON.stringify(marker),
        Tags:Object.entries(tags).map(([Key,Value]) => ({Key,Value}))}), options);
    } catch {
      // Read back after a lost response or a concurrent create. Never overwrite.
      if (signal?.aborted) fail('secret_unavailable');
    }
    let observed;
    try { observed = await client.send(new DescribeSecretCommand({SecretId:slot.secretName}), options); }
    catch { fail('secret_unavailable'); }
    const arn = validateArn(slot, observed.ARN);
    if (observed.Name !== slot.secretName || observed.KmsKeyId !== kmsKeyArn || observed.DeletedDate || signal?.aborted
      || !Object.entries(tags).every(([key,value]) => observed.Tags?.some(t => t.Key === key && t.Value === value))) fail('secret_unavailable');
    await secrets.assertFirstSlot({...slot, secretArn:arn}, slot, signal);
    insert.run(slot.secretName, arn, slot.baselineVersion, Date.now());
    if (lookup(slot) !== arn) fail('secret_version_changed');
    return arn;
  }
  return {lookup, allocate};
}
module.exports = { createOnDemandSlots };
