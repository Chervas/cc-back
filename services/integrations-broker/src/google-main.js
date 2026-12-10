'use strict';
const tlsReload = require('./tls-reload');
const fs = require('node:fs'); const path = require('node:path'); const net = require('node:net');
const { createPublicKey } = require('node:crypto');
const { fail } = require('./errors'); const { validatePolicy } = require('./policy');
const { PROVIDER, OPERATIONS, REVOKE_OPERATION, asset } = require('./google-business-profile-contract');
const { BrokerStore } = require('./store'); const { Broker } = require('./broker');
const { createServer } = require('./server'); const { createGoogleHttp } = require('./google-http');
const { createGoogleSecretStore } = require('./google-secrets');
const { createGoogleBusinessProfileOperations } = require('./google-business-profile');
const gbpWriteContract = require('./google-business-profile-write-contract');
const { createBusinessProfileWrites } = require('./google-business-profile-writes');
const scContract = require('./google-search-console-contract');
const { createSearchConsoleOperations } = require('./google-search-console');
const gaContract = require('./google-analytics-contract'); const { createAnalyticsOperations } = require('./google-analytics');
const { cursorCodec } = require('./provider-cursor'); const { drainAudit, createS3AuditSink } = require('./audit');
const oauthContract = require('./google-oauth-contract'); const { createGoogleOAuth } = require('./google-oauth');
const { createGoogleOAuthSecrets } = require('./google-oauth-secrets');
const adsContract = require('./google-ads-contract');
const { createGoogleAdsOperations } = require('./google-ads');
const { createGoogleAdsDeveloperSecret } = require('./google-ads-developer-secret');
const enrollmentContract = require('./google-ads-enrollment-contract');
const { createGoogleAdsEnrollment } = require('./google-ads-enrollment');
const gbpEnrollmentContract = require('./google-business-profile-enrollment-contract');
const { createBusinessProfileEnrollment } = require('./google-business-profile-enrollment');
const dmContract = require('./google-data-manager-contract');
const { createDataManagerOperations } = require('./google-data-manager');
const actionContract = require('./google-action-management-contract');
const { createGoogleActionManagement } = require('./google-action-management');
const destinationContract = require('./google-destination-contract');
const { createGoogleDestinations } = require('./google-destinations');
const optimizationContract = require('./google-optimization-write-contract');
const { createGoogleOptimizationWrites } = require('./google-optimization-writes');
const goalContract = require('./google-goal-policy-write-contract');
const { createGoogleGoalPolicyWrites } = require('./google-goal-policy-writes');
const ACCOUNT = '137819318729'; const REGION = 'eu-west-3';
const SOURCE = `arn:aws:sts::${ACCOUNT}:assumed-role/clinicaclick-integrations-prod-ec2-role/i-0cf40cfe823f160fa`;
const WRITER_ROLE = `arn:aws:iam::${ACCOUNT}:role/clinicaclick-audit-prod-writer-role`;
const BUCKET = 'clinicaclick-integrations-prod-foun-auditlogbucket-3fmfqc6v8ktu';
const AUDIT_KEY = `arn:aws:kms:${REGION}:${ACCOUNT}:key/9be75437-51b7-4462-80e1-36ac6c6f6e8a`;
const SECRET_KEY = `arn:aws:kms:${REGION}:${ACCOUNT}:key/15864f4f-2db5-485b-a49f-303c57eedc59`;
function privateFile(filename, limit = 1048576) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || fs.realpathSync(filename) !== filename) fail('invalid_request');
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.mode & 0o077 || stat.size > limit) fail('invalid_request');
  return fs.readFileSync(filename);
}
function validatePropertyControlSeparation(policy, contract) {
  const readers = new Set(policy.grants.filter(g => g.operations.some(op => contract.OPERATIONS.includes(op))).map(g => g.principalId));
  const keyFor = id => {
    try { return createPublicKey(policy.principals.find(p => p.id === id).publicKey).export({ type: 'spki', format: 'der' }).toString('base64'); }
    catch { fail('invalid_request'); }
  };
  const readerKeys = new Set([...readers].map(keyFor));
  for (const grant of policy.grants.filter(g => g.operations.includes(contract.REVOKE_OPERATION))) {
    if (readers.has(grant.principalId) || readerKeys.has(keyFor(grant.principalId))) fail('invalid_request');
  }
}
function validateOAuthSeparation(policy, contract) {
  const operations = Object.values(oauthContract.operationsFor(contract.PROVIDER));
  const prior = new Set(policy.grants.filter(g => g.operations.some(op => contract.OPERATIONS.includes(op)
    || op === contract.REVOKE_OPERATION)).map(g => g.principalId));
  const keyFor = id => {
    try { return createPublicKey(policy.principals.find(p => p.id === id).publicKey).export({ type: 'spki', format: 'der' }).toString('base64'); }
    catch { fail('invalid_request'); }
  };
  const keys = new Set([...prior].map(keyFor));
  for (const connection of policy.connections) if (connection.oauth) oauthContract.bindingFor(connection);
  for (const grant of policy.grants.filter(g => g.operations.some(op => operations.includes(op)))) {
    if (prior.has(grant.principalId) || keys.has(keyFor(grant.principalId))) fail('invalid_request');
    oauthContract.bindingFor(policy.connections.find(c => c.connectionRef === grant.connectionRef));
  }
}
function validateConfig(config) {
  if (config?.tlsRenewal) tlsReload.validateSettings(config.tlsRenewal);
  const keys = 'cohort,cursorKeyFile,enabled,listenAddress,policy,port,stateFile,tlsCertFile,tlsKeyFile'.split(',');
  if (Object.hasOwn(config || {}, 'tlsRenewal')) keys.push('tlsRenewal');
  if (!config || Object.keys(config).sort().join(',') !== keys.sort().join(',')
    || config.enabled !== true || !['google-business-profile-read-v1', gbpWriteContract.COHORT, 'google-search-console-read-v1', 'google-analytics-read-v1', 'google-ads-read-v1', dmContract.COHORT, optimizationContract.COHORT, goalContract.COHORT].includes(config.cohort)
    || !net.isIP(config.listenAddress) || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535
    || typeof config.stateFile !== 'string' || !path.isAbsolute(config.stateFile)) fail('invalid_request');
  validatePolicy(config.policy);
  if (!['google-business-profile-read-v1', gbpWriteContract.COHORT].includes(config.cohort)
    && config.policy.connections.some(c => c.googleBusinessProfileEnrollmentScopes)) fail('invalid_request');
  const businessProfileWrites = config.cohort === gbpWriteContract.COHORT;
  if (!businessProfileWrites && config.policy.connections.some(c => c.googleBusinessProfileWrites)
    || businessProfileWrites && !config.policy.connections.some(c => c.googleBusinessProfileWrites)) fail('invalid_request');
  const conversions = config.cohort === dmContract.COHORT;
  const optimization = config.cohort === optimizationContract.COHORT;
  const goalPolicy = config.cohort === goalContract.COHORT;
  if (!goalPolicy && config.policy.connections.some(c => c.googleAdsGoalPolicy)
    || goalPolicy && config.policy.connections.some(c => !c.googleAdsGoalPolicy || c.oauth || c.googleAdsEnrollmentScopes)) fail('invalid_request');
  if (!optimization && config.policy.connections.some(c => c.googleAdsOptimization)
    || optimization && config.policy.connections.some(c => !c.googleAdsOptimization || c.oauth || c.googleAdsEnrollmentScopes)) fail('invalid_request');
  if (!conversions && config.policy.connections.some(c => c.googleDataManager || c.googleAdsActionManagement || c.googleDataManagerEnrollment
    || c.googleAdsEnrollmentScopes?.some(scope => scope.measurement))) fail('invalid_request');
  if (config.cohort === 'google-ads-read-v1' || conversions || optimization || goalPolicy) {
    if (!config.policy.connections.length || config.policy.connections.some(c => c.provider !== adsContract.PROVIDER || !c.secretArn || !c.clientSecretArn
      || !c.developerSecretArn || !require('./google-oauth-secrets').subject(c.googleSubject) || !(c.googleAdsAccounts?.length || c.googleAdsEnrollmentScopes?.length)
      || c.analyticsProperties || c.searchConsoleSites)) fail('invalid_request');
    if (conversions && config.policy.connections.some(c => !c.googleDataManager)) fail('invalid_request');
    for (const connection of config.policy.connections) {
      const ids = new Set();
      for (const row of connection.googleAdsAccounts || []) {
        adsContract.resource(connection, row.assetRef);
        if (ids.has(row.assetRef)) fail('invalid_request'); ids.add(row.assetRef);
      }
    }
    for (const grant of config.policy.grants) {
      if (!/^clinic:[1-9]\d{0,9}$/.test(grant.tenantRef)
        || grant.operations.some(op => !adsContract.OPERATIONS.includes(op) && op !== adsContract.REVOKE_OPERATION
          && !(optimization && Object.values(optimizationContract.OPERATIONS).includes(op))
          && !(goalPolicy && Object.values(goalContract.OPERATIONS).includes(op))
          && !(conversions && [...Object.values(dmContract.OPERATIONS), ...Object.values(actionContract.OPERATIONS), ...Object.values(destinationContract.OPERATIONS)].includes(op))
          && !Object.values(oauthContract.operationsFor(adsContract.PROVIDER)).includes(op)
          && !Object.values(enrollmentContract.OPERATIONS).includes(op) && op !== enrollmentContract.REVOKE_OPERATION)) fail('invalid_request');
      const binding = config.policy.connections.find(c => c.connectionRef === grant.connectionRef);
      if (grant.assetRef.startsWith('ads-enroll:')) {
        if (grant.operations.some(op => [...Object.values(dmContract.OPERATIONS), ...Object.values(actionContract.OPERATIONS), ...Object.values(destinationContract.OPERATIONS)].includes(op))) fail('invalid_request');
        enrollmentContract.scopeFor(binding, grant.assetRef, grant.tenantRef);
      }
      else {
        if (grant.operations.some(op => Object.values(enrollmentContract.OPERATIONS).includes(op) || op === enrollmentContract.REVOKE_OPERATION)) fail('invalid_request');
        const enrolledScope = actionContract.enrollmentScope(binding, grant.assetRef);
        if (enrolledScope) {
          if (!conversions || grant.tenantRef !== enrolledScope.tenantRef || grant.principalId !== enrolledScope.readPrincipalId
            || grant.operations.some(op => !enrollmentContract.allowsConversionOperation(binding, grant.assetRef, op))) fail('invalid_request');
        } else adsContract.resource(binding, grant.assetRef);
        if (grant.operations.some(op => Object.values(optimizationContract.OPERATIONS).includes(op))) optimizationContract.resource(binding, grant.assetRef);
        if (grant.operations.some(op => Object.values(actionContract.OPERATIONS).includes(op))
          && !binding.googleAdsActionManagement?.accounts.some(row => row.assetRef === grant.assetRef)) fail('invalid_request');
        if (grant.operations.some(op => Object.values(destinationContract.OPERATIONS).includes(op))
          && !binding.googleDataManagerEnrollment?.accounts.some(row => row.assetRef === grant.assetRef)) fail('invalid_request');
        if (grant.operations.some(op => Object.values(dmContract.OPERATIONS).includes(op))
          && !binding.googleDataManager?.destinations.some(row => row.assetRef === grant.assetRef)
          && !binding.googleDataManagerEnrollment?.accounts.some(row => row.assetRef === grant.assetRef)) fail('invalid_request');
      }
    }
    if (goalPolicy && config.policy.grants.some(g => g.operations.some(op => !Object.values(goalContract.OPERATIONS).includes(op)))) fail('invalid_request');
    if (optimization) {
      const writers = new Set(config.policy.grants.filter(grant => grant.operations.some(op => Object.values(optimizationContract.OPERATIONS).includes(op))).map(grant => grant.principalId));
      if (!writers.size) fail('invalid_request');
      const publicKey = id => createPublicKey(config.policy.principals.find(row => row.id === id).publicKey).export({ type: 'spki', format: 'der' }).toString('base64');
      const writerKeys = new Set([...writers].map(publicKey));
      for (const grant of config.policy.grants) if (grant.operations.some(op => !Object.values(optimizationContract.OPERATIONS).includes(op))
        && (writers.has(grant.principalId) || writerKeys.has(publicKey(grant.principalId)))) fail('invalid_request');
    }
    const operations = { ...adsContract, OPERATIONS: [...adsContract.OPERATIONS,
      ...(optimization ? Object.values(optimizationContract.OPERATIONS) : []),
      ...(goalPolicy ? Object.values(goalContract.OPERATIONS) : []),
      ...(conversions ? [...Object.values(dmContract.OPERATIONS), ...Object.values(actionContract.OPERATIONS), ...Object.values(destinationContract.OPERATIONS)] : [])] };
    validatePropertyControlSeparation(config.policy, operations);
    validateOAuthSeparation(config.policy, operations);
    enrollmentContract.validatePolicy(config.policy);
    return config;
  }
  if (config.policy.connections.some(c => c.googleAdsAccounts || c.googleAdsEnrollmentScopes || c.developerSecretArn)) fail('invalid_request');
  if (config.cohort === 'google-search-console-read-v1') {
    if (!config.policy.connections.length || config.policy.connections.some(c => c.provider !== scContract.PROVIDER || !c.secretArn || !c.clientSecretArn
      || !require('./google-oauth-secrets').subject(c.googleSubject) || !c.searchConsoleSites?.length || c.analyticsProperties)) fail('invalid_request');
    for (const connection of config.policy.connections) {
      const ids = new Set();
      for (const row of connection.searchConsoleSites) {
        if (scContract.site(row.siteUrl).assetRef !== row.assetRef || ids.has(row.assetRef)) fail('invalid_request'); ids.add(row.assetRef);
      }
    }
    for (const grant of config.policy.grants) {
      if (!/^clinic:[1-9]\d{0,9}$/.test(grant.tenantRef) || grant.operations.some(op => !scContract.OPERATIONS.includes(op) && op !== scContract.REVOKE_OPERATION
        && !Object.values(oauthContract.operationsFor(scContract.PROVIDER)).includes(op))) fail('invalid_request');
      scContract.resource(config.policy.connections.find(c => c.connectionRef === grant.connectionRef), grant.assetRef);
    }
    validatePropertyControlSeparation(config.policy, scContract);
    validateOAuthSeparation(config.policy, scContract);
    return config;
  }
  if (config.cohort === 'google-analytics-read-v1') {
    if (!config.policy.connections.length || config.policy.connections.some(c => c.provider !== gaContract.PROVIDER || !c.secretArn || !c.clientSecretArn
      || !require('./google-oauth-secrets').subject(c.googleSubject) || !c.analyticsProperties?.length || c.searchConsoleSites)) fail('invalid_request');
    for (const connection of config.policy.connections) {
      const ids = new Set();
      for (const row of connection.analyticsProperties) {
        if (gaContract.property(row.propertyName).assetRef !== row.assetRef || ids.has(row.assetRef)) fail('invalid_request'); ids.add(row.assetRef);
      }
    }
    for (const grant of config.policy.grants) {
      if (!/^clinic:[1-9]\d{0,9}$/.test(grant.tenantRef) || grant.operations.some(op => !gaContract.OPERATIONS.includes(op) && op !== gaContract.REVOKE_OPERATION
        && !Object.values(oauthContract.operationsFor(gaContract.PROVIDER)).includes(op))) fail('invalid_request');
      gaContract.resource(config.policy.connections.find(c => c.connectionRef === grant.connectionRef), grant.assetRef);
    }
    validatePropertyControlSeparation(config.policy, gaContract);
    validateOAuthSeparation(config.policy, gaContract);
    return config;
  }
  const writeOperations = businessProfileWrites ? Object.values(gbpWriteContract.OPERATIONS) : [];
  if (!config.policy.connections.length || config.policy.connections.some(c => c.provider !== PROVIDER || !c.secretArn || !c.clientSecretArn)
    || config.policy.connections.some(c => c.searchConsoleSites || c.googleSubject || c.analyticsProperties)
    || config.policy.grants.some(g => !/^clinic:[1-9]\d{0,9}$/.test(g.tenantRef) || g.operations.some(op => !OPERATIONS.includes(op) && !writeOperations.includes(op) && op !== REVOKE_OPERATION
      && !Object.values(oauthContract.OPERATIONS).includes(op) && !gbpEnrollmentContract.isOperation(op)))) fail('invalid_request');
  const readers = new Set(config.policy.grants.filter(g => g.operations.some(op => OPERATIONS.includes(op))).map(g => g.principalId));
  const keyFor = id => {
    try { return createPublicKey(config.policy.principals.find(p => p.id === id).publicKey).export({ type: 'spki', format: 'der' }).toString('base64'); }
    catch { fail('invalid_request'); }
  };
  const readerKeys = new Set([...readers].map(keyFor));
  const writers = new Set(config.policy.grants.filter(g => g.operations.some(op => writeOperations.includes(op))).map(g => g.principalId));
  for (const writer of writers) if (readers.has(writer) || readerKeys.has(keyFor(writer))) fail('invalid_request');
  const consumers = new Set([...readers, ...writers]); const consumerKeys = new Set([...consumers].map(keyFor));
  if (config.policy.grants.some(g => g.operations.includes(REVOKE_OPERATION)
    && (consumers.has(g.principalId) || consumerKeys.has(keyFor(g.principalId))))) fail('invalid_request');
  for (const grant of config.policy.grants.filter(g => g.operations.some(op => writeOperations.includes(op)))) {
    const binding = config.policy.connections.find(c => c.connectionRef === grant.connectionRef);
    for (const [kind, op] of Object.entries(gbpWriteContract.OPERATIONS)) if (grant.operations.includes(op)) {
      // Photo URL is validated per request, capabilities and scope at startup.
      const target = gbpWriteContract.resource(binding, grant.assetRef, grant.tenantRef, kind === 'photo' ? 'status' : kind, {});
      if (kind === 'photo' && !target.policy.allowPhotos) fail('invalid_request');
    }
  }
  const priorControls = new Set([...consumers, ...config.policy.grants.filter(g => g.operations.includes(REVOKE_OPERATION)).map(g => g.principalId)]);
  const priorKeys = new Set([...priorControls].map(keyFor));
  for (const grant of config.policy.grants.filter(g => g.operations.some(op => Object.values(oauthContract.OPERATIONS).includes(op)))) {
    if (priorControls.has(grant.principalId) || priorKeys.has(keyFor(grant.principalId))) fail('invalid_request');
    oauthContract.bindingFor(config.policy.connections.find(c => c.connectionRef === grant.connectionRef));
  }
  for (const grant of config.policy.grants) {
    if (grant.assetRef.startsWith('gbp-enroll:')) {
      if (grant.operations.some(op => !gbpEnrollmentContract.isOperation(op))) fail('invalid_request');
      gbpEnrollmentContract.scopeFor(config.policy.connections.find(c => c.connectionRef === grant.connectionRef), grant.assetRef, grant.tenantRef);
    } else {
      if (grant.operations.some(op => gbpEnrollmentContract.isOperation(op))) fail('invalid_request');
      asset(grant.assetRef);
    }
  }
  if (config.policy.connections.some(c => c.googleBusinessProfileEnrollmentScopes)) gbpEnrollmentContract.validatePolicy(config.policy);
  return config;
}
async function connectAws() {
  if (Number(process.versions.node.split('.')[0]) !== 24 || process.env.AWS_CONFIG_FILE !== '/dev/null'
    || process.env.AWS_SHARED_CREDENTIALS_FILE !== '/dev/null' || process.env.AWS_EC2_METADATA_V1_DISABLED !== 'true'
    || process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT !== 'http://169.254.169.254') fail('invalid_request');
  const { fromInstanceMetadata, fromTemporaryCredentials } = require('@aws-sdk/credential-providers');
  const { STSClient, GetCallerIdentityCommand } = require('@aws-sdk/client-sts');
  const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager'); const { S3Client } = require('@aws-sdk/client-s3');
  const { NodeHttpHandler } = require('@smithy/node-http-handler');
  const handler = () => new NodeHttpHandler({ connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true });
  const config = (credentials, service) => ({ region: REGION, credentials, endpoint: `https://${service}.${REGION}.amazonaws.com`,
    maxAttempts: 1, requestHandler: handler() });
  const credentials = fromInstanceMetadata({ timeout: 1500, maxRetries: 1, ec2MetadataV1Disabled: true });
  const source = new STSClient(config(credentials, 'sts')); const clients = [source];
  try {
    const identity = await source.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(10000) });
    if (identity.Account !== ACCOUNT || identity.Arn !== SOURCE) fail('scope_denied');
    const writerCredentials = fromTemporaryCredentials({ masterCredentials: credentials,
      params: { RoleArn: WRITER_ROLE, RoleSessionName: 'clinicaclick-integrations-audit', DurationSeconds: 900 }, clientConfig: config(credentials, 'sts') });
    const writerSts = new STSClient(config(writerCredentials, 'sts')); clients.push(writerSts);
    const writerIdentity = await writerSts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(10000) });
    if (writerIdentity.Account !== ACCOUNT || writerIdentity.Arn !== `arn:aws:sts::${ACCOUNT}:assumed-role/clinicaclick-audit-prod-writer-role/clinicaclick-integrations-audit`) fail('scope_denied');
    const secrets = new SecretsManagerClient(config(credentials, 'secretsmanager')); clients.push(secrets);
    const s3 = new S3Client({ ...config(writerCredentials, 's3'), followRegionRedirects: false }); clients.push(s3);
    return { secrets, sink: createS3AuditSink({ client: s3, bucket: BUCKET, keyArn: AUDIT_KEY, expectedBucketOwner: ACCOUNT, timeoutMs: 8000 }),
      close: () => clients.forEach(c => c.destroy()) };
  } catch (error) { clients.forEach(c => c.destroy()); throw error; }
}
async function main(filename, { awsFactory = connectAws, http } = {}) {
  const config = validateConfig(JSON.parse(privateFile(filename)));
  const enrollsMeasurement = config.policy.connections.some(c => c.googleAdsEnrollmentScopes?.some(scope => scope.measurement));
  const managesActions = config.policy.connections.some(c => c.googleAdsActionManagement) || enrollsMeasurement;
  http ||= createGoogleHttp({ dataManagerEnabled: config.cohort === dmContract.COHORT,
    actionManagementEnabled: config.cohort === dmContract.COHORT && managesActions,
    optimizationEnabled: config.cohort === optimizationContract.COHORT,
    goalPolicyEnabled: config.cohort === goalContract.COHORT,
    businessProfileWritesEnabled: config.cohort === gbpWriteContract.COHORT });
  const cert = privateFile(config.tlsCertFile, 65536); const key = privateFile(config.tlsKeyFile, 65536);
  const cursorKey = privateFile(config.cursorKeyFile, 32); const cursor = cursorCodec(cursorKey);
  const store = new BrokerStore(config.stateFile); let aws; let secrets; let oauth; let adsEngine; let actionManagement; let optimizationWrites; let adsEnrollment; let gbpEnrollment; let server; let timer; let draining;
  try {
    aws = await awsFactory();
    const searchConsole = config.cohort === 'google-search-console-read-v1';
    const analytics = config.cohort === 'google-analytics-read-v1';
    const ads = config.cohort === 'google-ads-read-v1' || config.cohort === dmContract.COHORT || config.cohort === optimizationContract.COHORT || config.cohort === goalContract.COHORT;
    const businessProfileWrites = config.cohort === gbpWriteContract.COHORT ? createBusinessProfileWrites({ store, http }) : null;
    let dataManager, destinations, goalWrites;
    if (config.policy.connections.some(c => c.googleBusinessProfileEnrollmentScopes?.length)) {
      gbpEnrollment = createBusinessProfileEnrollment({ store, http, cursor });
    }
    secrets = createGoogleSecretStore({ client: aws.secrets, http, accountId: ACCOUNT, prefix: '/clinicaclick/integrations/prod/', kmsKeyArn: SECRET_KEY,
      provider: searchConsole ? scContract.PROVIDER : analytics ? gaContract.PROVIDER : ads ? adsContract.PROVIDER : PROVIDER });
    if (ads) {
      const withDeveloperSecret = createGoogleAdsDeveloperSecret({ client: aws.secrets, accountId: ACCOUNT,
        prefix: '/clinicaclick/integrations/prod/', kmsKeyArn: SECRET_KEY });
      adsEngine = createGoogleAdsOperations({ http, cursor, withDeveloperSecret });
      if (config.cohort === goalContract.COHORT) goalWrites = createGoogleGoalPolicyWrites({ store, http, withDeveloperSecret });
      if (config.cohort === optimizationContract.COHORT) optimizationWrites = createGoogleOptimizationWrites({ store, http, withDeveloperSecret });
      if (config.policy.connections.some(c => c.googleAdsEnrollmentScopes?.length)) {
        adsEnrollment = createGoogleAdsEnrollment({ store, http, cursor, withDeveloperSecret });
      }
      if (config.cohort === dmContract.COHORT) {
        if (managesActions) actionManagement = createGoogleActionManagement({ store, http, withDeveloperSecret });
        if (enrollsMeasurement || config.policy.connections.some(c => c.googleDataManagerEnrollment)) {
          destinations = createGoogleDestinations({ store, actionManagement });
        }
        dataManager = createDataManagerOperations({ store, http, destinations, enrollment: adsEnrollment });
      }
      const invalidate = secrets.invalidate;
      secrets.invalidate = ref => { invalidate(ref); adsEngine.invalidate(ref); adsEnrollment?.invalidate(ref); };
    }
    let broker;
    if (config.policy.connections.some(c => c.oauth)) oauth = createGoogleOAuth({ store, policy: config.policy, http,
      secrets: createGoogleOAuthSecrets({ client: aws.secrets, accountId: ACCOUNT, prefix: '/clinicaclick/integrations/prod/', kmsKeyArn: SECRET_KEY }),
      onActivated: ref => { secrets.invalidate(ref); for (const controller of broker.active.get(ref) || []) controller.abort(); } });
    broker = new Broker({ store, policy: config.policy, secrets, adsEnrollment, gbpEnrollment,
      operations: ads ? { ...adsEngine.operations, ...goalWrites?.operations, ...adsEnrollment?.operations, ...dataManager?.operations, ...actionManagement?.operations, ...optimizationWrites?.operations, ...destinations?.operations, ...oauthContract.controlsFor(adsContract.PROVIDER, oauth) }
        : searchConsole ? createSearchConsoleOperations({ http, cursor, oauth }) : analytics ? createAnalyticsOperations({ http, cursor, oauth })
          : { ...createGoogleBusinessProfileOperations({ http, cursor, oauth }), ...businessProfileWrites?.operations, ...gbpEnrollment?.operations }, timeoutMs: 25000 });
    let inFlight = 0;
    server = createServer({ async execute(...args) {
      if (inFlight >= (searchConsole ? 1 : 8)) fail('rate_limited'); inFlight++;
      try { return await broker.execute(...args); } finally { inFlight--; }
    } }, { cert, key });
    server.maxConnections = 64; server.timeout = 35000;
    tlsReload.install(server, config, { cert, key });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.listenAddress, resolve); });
    const tick = () => {
      if (!draining) draining = drainAudit(store, aws.sink, { limit: 20 }).catch(() => null).finally(() => { draining = null; });
    };
    tick(); timer = setInterval(tick, 1000); timer.unref();
    let closing;
    const close = () => closing ||= (async () => {
      clearInterval(timer); oauth?.close(); adsEngine?.close(); adsEnrollment?.close(); gbpEnrollment?.close(); secrets.close();
      for (const controllers of broker.active.values()) for (const controller of controllers) controller.abort();
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections?.(); });
      await draining; aws.close(); cursorKey.fill(0); store.close();
    })();
    return { server, store, broker, close };
  } catch (error) { clearInterval(timer); server?.close(); oauth?.close(); adsEngine?.close(); adsEnrollment?.close(); gbpEnrollment?.close(); secrets?.close(); aws?.close(); cursorKey.fill(0); store.close(); throw error; }
}
if (require.main === module) main(process.argv[2]).then(runtime => {
  const stop = () => runtime.close().catch(() => { process.exitCode = 1; });
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}).catch(() => { process.stderr.write('BROKER_START_FAILED\n'); process.exitCode = 1; });
module.exports = { main, validateConfig, privateFile, connectAws, ACCOUNT, SOURCE, SECRET_KEY };
