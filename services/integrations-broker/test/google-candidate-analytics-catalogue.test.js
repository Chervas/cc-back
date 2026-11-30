'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listCandidateAnalyticsProperties } = require('../src/google-first-analytics-catalogue');
const { createGoogleHttp } = require('../src/google-http');

test('empty consent returns an empty list and pagination never returns partial or conflicting data', async () => {
  const page = name => ({ accountSummaries: [{ propertySummaries: [{ property:'properties/83',displayName:name }] }] });
  assert.deepEqual(await listCandidateAnalyticsProperties({ http:async()=>({}) }),[]);
  for (const second of [{...page('First'),nextPageToken:'p'},page('Different'),{accountSummaries:null}]) {
    const pages = [{...page('First'),nextPageToken:'p'},second];
    await assert.rejects(listCandidateAnalyticsProperties({http: async()=>pages.shift()}), {code:'provider_failed'});
  }
});

test('general-purpose Google transports do not enumerate candidate properties', async () => {
  const http = createGoogleHttp({ request:()=>assert.fail('unexpected request') });
  await assert.rejects(http({hostname:'analyticsadmin.googleapis.com',path:'/v1beta/accountSummaries?pageSize=200',token:Buffer.from('test')}),{code:'invalid_request'});
});

test('signed discovery rejects a foreign destination, an unlisted property and a cancelled attempt', async t => {
  const {fixture} = require('./google-first-runtime-fixture.cjs');
  const {generateKeyPairSync,randomBytes,randomUUID} = require('node:crypto');
  const fs = require('node:fs');
  const f = await fixture(t);
  const keys = generateKeyPairSync('ed25519');
  f.config.analyticsReaderPrincipal = {id:'crm:staging:google-first-ga4-reader',keyId:'fixture-ga-reader',
    enabled:true,maxPerMinute:12,publicKey:keys.publicKey.export({type:'spki',format:'pem'})};
  f.config.analyticsCursorKeyFile=f.file('cursor.key');
  fs.writeFileSync(f.config.analyticsCursorKeyFile,randomBytes(32),{mode:0o600});
  f.config.publicationResources=[{scopeKey:'group:11',clinicId:31,service:'analytics',resource:{discovery:'consenting_google_account'}}];
  const auth=f.deps.http;
  let inventories=0;
  f.deps.http=async request=>{
    if(request.hostname!=='analyticsadmin.googleapis.com')return auth(request);
    assert.equal(request.path,'/v1beta/accountSummaries?pageSize=200');
    inventories++;
    return {accountSummaries:[{propertySummaries:[{property:'properties/123',displayName:'Practice'}]}]};
  };
  f.save();await f.start();
  const begin=(await f.call('begin')).data;
  await f.call('finish',{state:new URL(begin.authorizationUrl).searchParams.get('state'),code:'FICTITIOUS_CODE'});
  const publication={clinicId:31,selectedAssetRef:'ga4:456',expectedSubjectDigest:(await f.call('identityPreview')).data.subjectDigest,crmIntentId:randomUUID()};
  await assert.rejects(f.call('publication',{...publication,clinicId:17}),{code:'scope_denied'});
  assert.equal(inventories,0);
  await assert.rejects(f.call('publication',publication),{code:'scope_denied'});
  assert.equal(inventories,1);
  assert(!f.versions.get(f.proof.attemptId).stages.has('AWSCURRENT'));
  await f.call('abort');
  await assert.rejects(f.call('catalogue'));
  assert.equal(inventories,1);
});
