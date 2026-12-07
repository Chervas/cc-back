'use strict';
const path=require('node:path'),net=require('node:net'),{createPublicKey}=require('node:crypto');
const {fail}=require('./errors'),{validatePolicy}=require('./policy');
const {privateFile,connectAws,ACCOUNT,SECRET_KEY}=require('./google-main');
const {BrokerStore}=require('./store'),{Broker}=require('./broker'),{createServer}=require('./server');
const {drainAudit}=require('./audit'),tlsReload=require('./tls-reload');
const C=require('./meta-marketing-oauth-contract');
const D=require('./meta-marketing-discovery-contract');
const E=require('./meta-marketing-enrollment-contract');
const A=require('./meta-marketing-ads-contract');
const L=require('./meta-marketing-leads-contract'),X=require('./meta-marketing-enrolled-asset-access-contract');
const R=require('./meta-marketing-credential-renewal-contract'),B=require('./meta-marketing-business-contract'),T=require('./meta-marketing-credential-maintenance-contract'),AG=require('./meta-marketing-agency-contract'),I=require('./meta-marketing-business-issuer');
const businessRegistry=config=>{const active=[config.businessLogin,config.agencySystemUser].filter(Boolean);return Object.hasOwn(config,'businessCredentialHistory')?{active,history:config.businessCredentialHistory}:active;};
const businessConfigs=config=>I.configs(businessRegistry(config));
const businessScope=(config,key)=>businessConfigs(config).some(c=>c.scopeKeys.includes(key));
const {createMetaMarketingCredentialEpochs}=require('./meta-marketing-credential-epochs');
const {createMetaMarketingCredentialRenewal}=require('./meta-marketing-credential-renewal');
const {createMetaMarketingEnrollment}=require('./meta-marketing-enrollment');
const {createMetaMarketingOAuthSecrets}=require('./meta-marketing-oauth-secrets');
const {createMetaMarketingOAuthHttp}=require('./meta-marketing-oauth-http');
const {createMetaMarketingOAuth,createMetaMarketingOAuthOperations}=require('./meta-marketing-oauth');
const Instagram=require('./meta-marketing-instagram-extension-contract');
const admissionContract=require('./meta-marketing-admission-contract');
const {createMetaMarketingAdmission,validateAdmissionPolicy}=require('./meta-marketing-admission');
const Capi=require('./meta-marketing-capi-destination');
const CapiEvent=require('./meta-marketing-capi-event');
const prefix=environment=>`/clinicaclick/integrations/prod/meta-marketing/${environment}/`;
function validateConfig(config) {
  const fields=['cohort','enabled','environment','listenAddress','policy','port','stateFile','tlsCertFile','tlsKeyFile'];
  if(config&&Object.hasOwn(config,'admission')){
    fields.push('admission');const admission=admissionContract.validateSettings(config.admission);
    if(!admission||admission.enabled&&(admission.environment!==config.environment||config.standby===true))fail('invalid_request');
    if(admission?.discoveryScopeKeys?.length&&config.assetDiscovery!==true)fail('invalid_request');
    if(admission?.enrollmentScopeKeys?.length&&config.assetEnrollment!==true)fail('invalid_request');
    if(admission?.adsReadScopeKeys?.length&&config.assetEnrollment!==true)fail('invalid_request');
  }
  if (config && Object.hasOwn(config,'standby')) { fields.push('standby'); if(typeof config.standby!=='boolean')fail('invalid_request'); }
  if (config && Object.hasOwn(config,'assetDiscovery')) { fields.push('assetDiscovery'); if(typeof config.assetDiscovery!=='boolean')fail('invalid_request'); }
  if (config && Object.hasOwn(config,'assetEnrollment')) { fields.push('assetEnrollment'); if(typeof config.assetEnrollment!=='boolean'||config.assetEnrollment&&!config.assetDiscovery)fail('invalid_request'); }
  if (config && Object.hasOwn(config,'credentialRenewal')) {fields.push('credentialRenewal');if(typeof config.credentialRenewal!=='boolean'||config.credentialRenewal&&config.assetEnrollment!==true)fail('invalid_request');}
  if(config&&Object.hasOwn(config,'instagramSelfService')){
    fields.push('instagramSelfService');
    const options=config.instagramSelfService;
    if(!C.exact(options,'maxSlots')||!Number.isInteger(options.maxSlots)||options.maxSlots<1||options.maxSlots>1000
        ||config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');
  }
  if(config&&Object.hasOwn(config,'instagramExtension')){
    fields.push('instagramExtension');Instagram.targets(config.instagramExtension,config.environment,ACCOUNT);
    if(config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');
  }
  if(config&&Object.hasOwn(config,'userCredentialHealth')){fields.push('userCredentialHealth');const v=config.userCredentialHealth;
    if(!C.exact(v,'scopeKeys')||!Array.isArray(v.scopeKeys)||!v.scopeKeys.length||v.scopeKeys.length>64||new Set(v.scopeKeys).size!==v.scopeKeys.length
      ||v.scopeKeys.some(key=>typeof key!=='string'||!/^(clinic|group):[1-9][0-9]{0,9}$/.test(key))||config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if(config&&Object.hasOwn(config,'businessLogin')){fields.push('businessLogin');B.config(config.businessLogin);if(config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if(config&&Object.hasOwn(config,'agencySystemUser')){fields.push('agencySystemUser');AG.config(config.agencySystemUser);if(config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if(config&&Object.hasOwn(config,'businessCredentialHistory')){fields.push('businessCredentialHistory');if(!Array.isArray(config.businessCredentialHistory)||!config.businessCredentialHistory.length||config.credentialRenewal!==true||config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if(businessConfigs(config||{}).length)I.config(businessRegistry(config));
  if (config && Object.hasOwn(config,'adsRead')) {fields.push('adsRead');A.config(config.adsRead);if(config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if (config && Object.hasOwn(config,'capiDestinations')) {
    fields.push('capiDestinations');Capi.config(config.capiDestinations,config.environment,ACCOUNT);
    if(config.assetEnrollment!==true||config.standby===true)fail('invalid_request');
  }
  if (config && Object.hasOwn(config, 'capiRenewalSecretArns')) {
    fields.push('capiRenewalSecretArns');
    const targets = config.capiRenewalSecretArns;
    if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length
      || targets.some(arn => !config.capiDestinations?.destinations.some(entry => entry.secretArn === arn && entry.delivery))) fail('invalid_request');
  }
  if (config && Object.hasOwn(config, 'capiActivateSecretArns')) {
    fields.push('capiActivateSecretArns');
    const targets = config.capiActivateSecretArns;
    if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length
      || targets.some(arn => !config.capiRenewalSecretArns?.includes(arn))) fail('invalid_request');
  }
  if (config && Object.hasOwn(config,'leadAds')) {fields.push('leadAds');L.config(config.leadAds);if(config.assetEnrollment!==true||config.standby===true)fail('invalid_request');}
  if (config && Object.hasOwn(config,'socialInboxAdvancedChannels')) {
    fields.push('socialInboxAdvancedChannels');
    const channels=require('./meta-marketing-social-consent').advancedChannels(config.socialInboxAdvancedChannels);
    if (channels.length && (!config.leadAds || !config.credentialRenewal || config.standby)) fail('invalid_request');
  }
  if (config && Object.hasOwn(config,'socialInbox')) {
    fields.push('socialInbox');
    require('./meta-marketing-social').config(config.socialInbox);
    if (!config.leadAds || !config.assetEnrollment || config.standby) fail('invalid_request');
  }
  if(config&&Object.hasOwn(config,'leadRecovery')){fields.push('leadRecovery');require('./meta-marketing-lead-recovery-config').config(config.leadRecovery);
    if(config.assetEnrollment!==true||!config.leadAds||config.standby===true)fail('invalid_request');}
  if(config&&Object.hasOwn(config,'enrolledAssetAccess')){fields.push('enrolledAssetAccess');X.config(config.enrolledAssetAccess);if(config.assetEnrollment!==true||config.assetDiscovery!==true||!config.leadAds||config.standby===true)fail('invalid_request');}
  if (config?.tlsRenewal) { fields.push('tlsRenewal');tlsReload.validateSettings(config.tlsRenewal); }
  if (!config || Object.keys(config).sort().join(',')!==fields.sort().join(',') || config.enabled!==true || config.cohort!==C.COHORT
    || !['dev','staging'].includes(config.environment) || !net.isIP(config.listenAddress) || !Number.isInteger(config.port)
    || config.port<1024 || config.port>65535 || typeof config.stateFile!=='string' || !path.isAbsolute(config.stateFile)) fail('invalid_request');
  const policy=validatePolicy(config.policy),gateway=`gateway:${config.environment}:meta-marketing-oauth`,control=`control:${config.environment}:meta-marketing-oauth`;
  validateAdmissionPolicy(policy,config.admission);
  for(const entry of config.businessCredentialHistory||[])for(const key of entry.configuration.scopeKeys){
    const bindings=policy.connections.filter(binding=>C.bindingFor(binding).scopeKey===key);
    if(bindings.length!==1||C.bindingFor(bindings[0]).appId!==entry.appId)fail('invalid_request');
  }
  if (config.standby) {
    if (policy.principals.length || policy.connections.length || policy.grants.length) fail('invalid_request');
    return config;
  }
  const expected=config.assetEnrollment?Object.values(E.roles(config.environment)):[gateway,control];
  if(config.capiDestinations?.destinations.some(entry=>entry.delivery)){
    const sender=CapiEvent.principal(config.environment);
    if(!policy.principals.some(p=>p.id===sender&&p.enabled===true))fail('invalid_request');
    expected.push(sender);
  }
  const ingress=L.ingressPrincipal(config.environment);
  if(config.leadAds&&policy.principals.some(p=>p.id===ingress))expected.push(ingress);
  if (!policy.connections.length || policy.connections.length>64 || policy.principals.length!==expected.length
    || !expected.every(id=>policy.principals.some(p=>p.id===id)) || policy.principals.some(p=>p.maxPerMinute>20)) fail('invalid_request');
  const keys=policy.principals.map(p=>createPublicKey(p.publicKey).export({type:'spki',format:'der'}).toString('base64'));
  if (new Set(keys).size!==keys.length) fail('invalid_request');
  const slots=new Set(),apps=new Set(),scopes=new Set();
  for(const scopeKey of config.leadRecovery?.scopeKeys||[]){
    const matches=policy.connections.filter(binding=>C.bindingFor(binding).scopeKey===scopeKey);
    if(matches.length!==1||!L.REQUIRED_SCOPES.every(scope=>C.bindingFor(matches[0]).scopes.includes(scope)))fail('invalid_request');
  }
  for (const binding of policy.connections) {
    if (Object.keys(binding).sort().join(',')!=='clientSecretArn,connectionRef,expiresAt,initialState,metaMarketingOAuth,provider,secretArn') fail('invalid_request');
    const b=C.bindingFor(binding);
    if (slots.has(binding.secretArn) || scopes.has(b.scopeKey)) fail('invalid_request');
    slots.add(binding.secretArn);apps.add(binding.clientSecretArn);scopes.add(b.scopeKey);
    const base=`arn:aws:secretsmanager:eu-west-3:${ACCOUNT}:secret:${prefix(config.environment)}`;
    for (const arn of [binding.secretArn,binding.clientSecretArn]) if (!arn.startsWith(base) || arn.length>2048
      || !/^[A-Za-z0-9/_+=.@-]+$/.test(arn.slice(base.length))) fail('invalid_request');
    const grants=policy.grants.filter(g=>g.connectionRef===binding.connectionRef);
    if (grants.length!==2) fail('invalid_request');
    for (const principal of [gateway,control]) {
      const grant=grants.find(g=>g.principalId===principal),operations=principal===gateway?[...Object.values(C.OPERATIONS),...(config.assetDiscovery?[D.OPERATION]:[]),...(config.assetEnrollment?Object.values(E.OPERATIONS):[]),...(config.credentialRenewal?Object.values(R.OPERATIONS):[]),...(businessScope(config,b.scopeKey)?Object.values(B.OPERATIONS):[])]:[C.OPERATIONS.status,C.OPERATIONS.abort,...(config.assetEnrollment?[E.OPERATIONS.status,E.OPERATIONS.revoke]:[]),...(config.credentialRenewal?[R.OPERATIONS.status,R.OPERATIONS.abort]:[]),...(businessScope(config,b.scopeKey)?[B.OPERATIONS.status,B.OPERATIONS.abort,B.OPERATIONS.drain,...Object.values(T.OPERATIONS)]:config.userCredentialHealth?.scopeKeys.includes(b.scopeKey)?[T.OPERATIONS.health]:[])];
      if (!grant || grant.tenantRef!=='clinic:'+b.clinicIds[0] || grant.assetRef!=='meta-enroll:'+b.scopeKey
        || JSON.stringify([...grant.operations].sort())!==JSON.stringify(operations.sort())) fail('invalid_request');
    }
  }
  for(const scope of config.userCredentialHealth?.scopeKeys||[]){
    const admitted=config.admission?.enabled===true&&config.admission.enrollmentScopeKeys?.includes(scope);
    if(!scopes.has(scope)&&!admitted)fail('invalid_request');
  }
  for(const scope of config.enrolledAssetAccess?.scopeKeys||[]){
    const bindings=policy.connections.filter(binding=>C.bindingFor(binding).scopeKey===scope);
    if(!bindings.length&&config.admission?.enabled===true&&config.admission.enrollmentScopeKeys?.includes(scope)){
      if(!config.admission.adsReadScopeKeys?.includes(scope)||!X.REQUIRED_SCOPES.every(s=>config.admission.scopes.includes(s))
        ||!policy.principals.some(p=>p.id===ingress&&p.enabled===true))fail('invalid_request');
      continue;
    }
    if(bindings.length!==1||businessScope(config,scope)||!config.adsRead)fail('invalid_request');
    const b=C.bindingFor(bindings[0]);if(b.clinicIds.length!==1||scope!=='clinic:'+b.clinicIds[0]||!X.REQUIRED_SCOPES.every(s=>b.scopes.includes(s)))fail('invalid_request');
  }
  if ([...slots].some(arn=>apps.has(arn))) fail('invalid_request');
  for (const entry of config.capiDestinations?.destinations || []) {
    const binding=policy.connections.find(value=>C.bindingFor(value).scopeKey===entry.scopeKey);
    const registered=binding ? C.bindingFor(binding) : config.admission;
    if ((!binding && (!registered?.enabled || !registered.adsReadScopeKeys?.includes(entry.scopeKey)))
      || registered?.appId!==entry.appId || binding && !registered.clinicIds.includes(entry.clinicId)
      || slots.has(entry.secretArn) || apps.has(entry.secretArn) || entry.secretArn===config.leadAds?.verifyTokenRef.secretArn
      || !policy.principals.some(p=>p.id===E.roles(config.environment).reader&&p.enabled===true)) fail('invalid_request');
  }
  for(const settings of config.instagramExtension ? Instagram.targets(config.instagramExtension,config.environment,ACCOUNT) : []){
    if(slots.has(settings.secretArn)||apps.has(settings.secretArn)||settings.secretArn===config.leadAds?.verifyTokenRef.secretArn
      ||config.capiDestinations?.destinations.some(entry=>entry.secretArn===settings.secretArn))fail('invalid_request');
    const binding=policy.connections.find(value=>C.bindingFor(value).scopeKey===settings.scopeKey);
    if(binding)Instagram.derive(binding,settings);
    else if(config.admission?.enabled!==true||!config.admission.enrollmentScopeKeys?.includes(settings.scopeKey))fail('invalid_request');
  }
  if(config.leadAds){
    const ref=config.leadAds.verifyTokenRef;if(!ref.secretArn.startsWith(`arn:aws:secretsmanager:eu-west-3:${ACCOUNT}:secret:${prefix(config.environment)}`)||slots.has(ref.secretArn)||apps.has(ref.secretArn))fail('invalid_request');
    const enabled=policy.connections.filter(binding=>L.REQUIRED_SCOPES.every(s=>C.bindingFor(binding).scopes.includes(s)));
    if(!enabled.length||new Set(enabled.map(binding=>C.bindingFor(binding).appId)).size!==1)fail('invalid_request');
  }
  return config;
}
async function main(filename,{awsFactory=connectAws,http,oauthRequest,adsRequest,leadsRequest,capiRequest,adsNow=Date.now,adsWait}={}) {
  const config=validateConfig(JSON.parse(privateFile(filename))),cert=privateFile(config.tlsCertFile,65536),key=privateFile(config.tlsKeyFile,65536);
  const store=new BrokerStore(config.stateFile);let aws,oauth,enrollment,renewal,instagram,business,maintenance,server,timer,draining,adsHttp,leadsHttp,cursorKey;
  let capiRotation, capiSwitches, capiRotationTimer, capiReconcileTimer;
  try {
    if(!config.credentialRenewal&&store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta_marketing_credential_renewals'").get()
      &&store.db.prepare('SELECT 1 FROM meta_marketing_credential_renewals LIMIT 1').get())fail('invalid_request');
    if(!businessConfigs(config).length&&store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta_marketing_business_handovers'").get()&&store.db.prepare('SELECT 1 FROM meta_marketing_business_handovers LIMIT 1').get())fail('invalid_request');
    if(config.standby) {
      // This is installation before the first cohort, never a way to hide
      // existing authority, revocations, uncertain commands or undelivered audit.
      for(const {name} of store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
        const quoted='"'+name.replace(/"/g,'""')+'"';
        if(store.db.prepare(`SELECT 1 FROM ${quoted} LIMIT 1`).get())fail('invalid_request');
      }
    }
    aws=await awsFactory();
    const secrets=createMetaMarketingOAuthSecrets({client:aws.secrets,accountId:ACCOUNT,prefix:prefix(config.environment),kmsKeyArn:SECRET_KEY});
    let pacer;
    if(!config.standby){
      const {createPacing,sqliteState}=require('./meta-marketing-ads-pacing');
      pacer=createPacing({state:sqliteState(store.db),now:adsNow,...(adsWait?{wait:adsWait}:{})});
    }
    const agencyBootstrap=config.agencySystemUser?require('./meta-marketing-agency-bootstrap').createAgencyBootstrap({store,policy:config.policy,now:adsNow}):undefined;
    http??=createMetaMarketingOAuthHttp({pacer,agencyBootstrap,now:adsNow,...(oauthRequest?{request:oauthRequest}:{})});
    const admission=createMetaMarketingAdmission({store,policy:config.policy,settings:config.admission,client:aws.secrets,credentialRenewal:config.credentialRenewal===true,userHealthScopeKeys:config.userCredentialHealth?.scopeKeys,capiDestinations:config.capiDestinations,
      ...(config.enrolledAssetAccess?{enrolledAssetAccess:config.enrolledAssetAccess}:{})});
    oauth=createMetaMarketingOAuth({store,policy:config.policy,secrets,http,socialInbox:config.socialInbox,socialInboxAdvancedChannels:config.socialInboxAdvancedChannels,
      assertConsentAvailable: pacer && (appId => pacer.checkPause('meta-ads-app:' + appId)),assetDiscovery:config.assetDiscovery===true,onAbort:id=>enrollment?.abortFlow(id),
      ...(admission?{resolvePolicy:(request,principal,base)=>admission.resolve(request,principal,base)}:{})});
    if(config.adsRead||config.admission?.adsReadScopeKeys?.length||config.leadAds){
      cursorKey=require('node:crypto').randomBytes(32);
      const cursor=require('./provider-cursor').cursorCodec(cursorKey,adsNow);
      if(config.adsRead||config.admission?.adsReadScopeKeys?.length)adsHttp=require('./meta-marketing-ads-http').createMetaMarketingAdsHttp({pacer,cursor,now:adsNow,...(adsRequest?{request:adsRequest}:{})});
      if(config.leadAds)leadsHttp=require('./meta-marketing-leads-http').createMetaMarketingLeadsHttp({pacer,cursor,now:adsNow,...(leadsRequest?{request:leadsRequest}:{})});
    }
    const credentialEpochs=config.credentialRenewal?createMetaMarketingCredentialEpochs({store}):null;
    const capiTransport=config.capiDestinations&&Capi.createCapiTransport({request:capiRequest,pacer,now:adsNow});
    if(config.assetEnrollment)enrollment=createMetaMarketingEnrollment({store,secrets,http,subscriptionPacer:pacer,socialInbox:config.socialInbox,socialInboxAdvancedChannels:config.socialInboxAdvancedChannels,environment:config.environment,...(businessConfigs(config).length?{businessConfig:businessRegistry(config)}:{}),...(credentialEpochs?{credentialEpochs}:{}),...(config.adsRead?{adsRead:config.adsRead}:{}),...(adsHttp?{adsHttp}:{}),...(config.leadAds?{leadAds:config.leadAds,leadsHttp}:{}),...(config.leadRecovery?{leadRecovery:config.leadRecovery}:{}),...(config.enrolledAssetAccess?{enrolledAssetAccess:config.enrolledAssetAccess}:{}),
      ...(capiTransport?{capiDestinations:config.capiDestinations,capiTransport,capiSwitches:()=>capiSwitches}:{}),
      ...(admission?{resolvePolicy:(request,principal,base)=>admission.resolve(request,principal,base),
        ...(config.admission.adsReadScopeKeys?{admissionAdsReadScopeKeys:config.admission.adsReadScopeKeys}:{})}:{})});
    if(config.credentialRenewal)renewal=createMetaMarketingCredentialRenewal({store,epochs:credentialEpochs,enrollment,oauth,secrets,http,environment:config.environment,socialInbox:config.socialInbox,socialInboxAdvancedChannels:config.socialInboxAdvancedChannels,
      ...(admission?{resolvePolicy:(request,principal,base)=>admission.resolve(request,principal,base)}:{})});
    const resolveOwnerBinding=ref=>config.policy.connections.find(value=>value.connectionRef===ref)||admission?.resolveBinding(ref);
    const capiAuthority = entry => enrollment.capiRotationAuthority(entry, config.policy, resolveOwnerBinding);
    const reportCapiRotation = result => process.stdout.write(JSON.stringify({ event: 'meta_marketing_capi_rotation', ...result }) + '\n');
    if (config.capiDestinations && (config.capiActivateSecretArns || store.db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta_marketing_capi_switches'").get())) {
      capiSwitches = require('./meta-marketing-capi-switches').createCapiSwitches({ store,
        enabledArns: config.capiActivateSecretArns || [], authorize: capiAuthority, secrets, transport: capiTransport, http,
        now: adsNow, report: reportCapiRotation });
    }
    if (config.capiRenewalSecretArns) {
      const entries = config.capiDestinations.destinations.filter(entry => config.capiRenewalSecretArns.includes(entry.secretArn));
      capiRotation = require('./meta-marketing-capi-rotation').createCapiRotation({ store, entries,
        authorize: capiAuthority, secrets, http, transport: capiTransport, switches: capiSwitches,
        now: adsNow, report: reportCapiRotation });
    }
    const instagramTargets=config.instagramExtension?Instagram.targets(config.instagramExtension,config.environment,ACCOUNT):[];
    const resolveInstagramPolicy=(request,principal,base)=>{
      const binding=resolveOwnerBinding(request.connectionRef);
      const scopeKey=binding&&C.bindingFor(binding).scopeKey;
      const settings=instagramTargets.find(target=>target.scopeKey===scopeKey)||(config.instagramSelfService&&{scopeKey});
      if(!settings||!binding)fail('scope_denied');
      Instagram.authorize({request,principal,binding},config.environment,settings);
      const grant={principalId:principal.id,tenantRef:request.tenantRef,connectionRef:request.connectionRef,
        assetRef:request.assetRef,operations:[request.operation]};
      return {...base,connections:base.connections.some(value=>value.connectionRef===binding.connectionRef)
        ?base.connections:[...base.connections,binding],grants:[...base.grants,grant]};
    };
    if(config.instagramExtension||config.instagramSelfService){
      const autoSlot=config.instagramSelfService&&require('./meta-marketing-instagram-slots').createInstagramSlots({
        store,client:aws.secrets,environment:config.environment,account:ACCOUNT,limit:config.instagramSelfService.maxSlots});
      const readCandidate=require('./meta-marketing-instagram-candidate-read-http').createMetaMarketingInstagramCandidateReadHttp({pacer,now:adsNow,...(oauthRequest?{request:oauthRequest}:{})});
      instagram=require('./meta-marketing-instagram-extension').createInstagramExtension({store,enrollment,oauth,secrets,
        settings:instagramTargets,autoSlot,environment:config.environment,readCandidate,resolveBinding:resolveOwnerBinding,resolvePolicy:resolveInstagramPolicy,now:adsNow});
    }
    if(businessConfigs(config).length||config.userCredentialHealth){const businessHttp=businessConfigs(config).length?require('./meta-marketing-business-issuer-http').createIssuerHttp({pacer,now:adsNow,...(oauthRequest?{request:oauthRequest}:{})}):null;
      if(businessConfigs(config).length)business=require('./meta-marketing-business').createMetaMarketingBusiness({store,epochs:credentialEpochs,enrollment,oauth,secrets,http,environment:config.environment,config:businessRegistry(config)});
      const userHealthHttp=require('./meta-marketing-user-health-http').createUserHealthHttp({pacer,now:adsNow,...(oauthRequest?{request:oauthRequest}:{})});
      maintenance=require('./meta-marketing-credential-maintenance').createMetaMarketingCredentialMaintenance({store,epochs:credentialEpochs,enrollment,secrets,http,businessHttp,userHealthHttp,environment:config.environment,
        ...(admission?{resolveHealthPolicy:(request,principal,base)=>admission.resolve(request,principal,base)}:{}),...(businessConfigs(config).length?{config:businessRegistry(config)}:{})});}
    if(businessConfigs(config).length)store.setConnectionAuthorityResolver(ref=>enrollment.connectionAuthority(ref,config.policy));
    // Discovery is separately scoped and derives no enrollment/reader grant.
    // Existing static sources retain their original authority and guards.
    const policyResolver=admission||instagram?{resolve(request,principal,base){
      if(instagram&&Object.values(Instagram.OPERATIONS).includes(request.operation))return resolveInstagramPolicy(request,principal,base);
      const prepared=admission?.resolve(request,principal,base)||base;
      return enrollment?.resolve(request,principal,prepared)||prepared;
    }}:enrollment;
    const broker=new Broker({store,policy:config.policy,secrets,policyResolver,...(config.leadAds?{transportProfile:'meta-marketing'}:{}),operations:{...createMetaMarketingOAuthOperations(oauth,{assetDiscovery:config.assetDiscovery===true}),...enrollment?.operations,...renewal?.operations,...instagram?.operations,...business?.operations,...maintenance?.operations}});
    const controlKeys=new Set(config.policy.principals.filter(p=>p.id.startsWith('control:')).map(p=>p.keyId));
    let ordinary=0,controls=0;
    server=createServer({async execute(...args) {
      const control=controlKeys.has(args[1]?.['x-broker-key-id']);
      if (control?controls>=1:ordinary>=2) fail('rate_limited');
      if (control) controls++;else ordinary++;
      try {
        let prepare=false;try{prepare=!!admission&&JSON.parse(args[0].toString('utf8')).operation===admissionContract.OPERATION;}catch{}
        return await (prepare?admission.prepare(...args):broker.execute(...args));
      } finally {if(control) controls--;else ordinary--;}
    }},{cert,key},config.leadAds?{transportProfile:'meta-marketing'}:{});
    server.maxConnections=16;server.timeout=35000;tlsReload.install(server,config,{cert,key});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port,config.listenAddress,resolve);});
    const tick=()=>{if(!draining)draining=drainAudit(store,aws.sink,{limit:20}).catch(()=>null).finally(()=>{draining=null;});};
    tick();timer=setInterval(tick,1000);timer.unref();let closing;
    if (capiRotation) {
      const rotate = () => capiRotation.tick();
      capiRotationTimer = setInterval(rotate, 86400000);
      capiRotationTimer.unref();
      rotate();
      if (config.capiActivateSecretArns) {
        capiReconcileTimer = setInterval(() => capiRotation.tick({ reconcileOnly: true }), 60000);
        capiReconcileTimer.unref();
      }
    }
    const close=()=>closing||=(async()=>{clearInterval(timer);clearInterval(capiRotationTimer);clearInterval(capiReconcileTimer);await capiRotation?.close();maintenance?.close();business?.close();instagram?.close();renewal?.close();enrollment?.close();oauth.close();await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections?.();});await draining;aws.close();key.fill(0);cursorKey?.fill(0);store.close();})();
    return {server,store,broker,close};
  } catch(error) {clearInterval(timer);clearInterval(capiRotationTimer);clearInterval(capiReconcileTimer);await capiRotation?.close();maintenance?.close();business?.close();instagram?.close();renewal?.close();enrollment?.close();oauth?.close();server?.close();aws?.close();key.fill(0);cursorKey?.fill(0);store.close();throw error;}
}
if(require.main===module)main(process.argv[2]).then(runtime=>{
  const stop=()=>runtime.close().catch(()=>{process.exitCode=1;});process.once('SIGTERM',stop);process.once('SIGINT',stop);
}).catch(()=>{process.stderr.write('META_MARKETING_OAUTH_START_FAILED\n');process.exitCode=1;});
module.exports={main,validateConfig,prefix};
