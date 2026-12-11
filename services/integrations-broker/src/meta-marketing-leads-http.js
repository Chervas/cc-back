'use strict';
const K=require('./meta-marketing-credential-shape'),R=require('./meta-marketing-read-diagnostics');
const https=require('node:https'),{createHmac,createHash}=require('node:crypto'),{BrokerError,fail}=require('./errors'),{tokenText}=require('./whatsapp-secrets');
const L=require('./meta-marketing-leads-contract'),M=require('./meta-marketing-contract'),C=require('./meta-marketing-oauth-contract'),D=require('./meta-marketing-discovery-contract'),F=require('./meta-marketing-lead-form-response'),{usage}=require('./meta-marketing-ads-http');
const {pageFields,ensureField,subscriptionForm}=require('./meta-page-subscription');
const {disclaimerDecision,projectCheckboxes}=require('./meta-marketing-lead-consent');
const AD_FIELDS='id,account_id,campaign_id,adset_id,effective_status,creative{id,call_to_action,object_story_spec}';
// Only provider-defined standard contact question types authorize projection.
// Localized keys are matched exactly, never inferred from labels or aliases.
const CONTACT_TYPES=Object.freeze({FULL_NAME:'full_name',EMAIL:'email',PHONE:'phone_number',FIRST_NAME:'first_name',LAST_NAME:'last_name'});
const contactText=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value);
function contactQuestionMap(questions){
  if(!Array.isArray(questions)||questions.length>100)fail('provider_failed');const keys=new Set(),types=new Set(),map=new Map();
  for(const q of questions){if(!(C.exact(q,'key,type')||C.exact(q,'id,key,type'))||Object.hasOwn(q,'id')&&!M.graphId(q.id)||!contactText(q.key,256)||!contactText(q.type,64)||!/^[A-Z][A-Z0-9_]*$/.test(q.type)||keys.has(q.key))fail('provider_failed');keys.add(q.key);
    const name=CONTACT_TYPES[q.type];if(!name)continue;if(types.has(name))fail('provider_failed');types.add(name);map.set(q.key,name);}
  if(types.has('full_name')&&(types.has('first_name')||types.has('last_name')))fail('provider_failed');return map;
}
function projectContactFields(rows,questions){
  if(!Array.isArray(rows)||rows.length>100)fail('provider_failed');const names=new Set(),values=new Map();
  for(const row of rows){if(!row||Object.getPrototypeOf(row)!==Object.prototype||!contactText(row.name,256)||names.has(row.name))fail('provider_failed');names.add(row.name);
    const name=questions.get(row.name);if(!name)continue;if(!Array.isArray(row.values)||row.values.length>1||values.has(name))fail('provider_failed');if(!row.values.length)continue;const value=row.values[0];
    if(typeof value!=='string'||value.length>512||/[\x00-\x1f\x7f]/.test(value))fail('provider_failed');if(!value.trim().length)continue;values.set(name,value);}
  if(!values.has('full_name')&&(values.has('first_name')||values.has('last_name'))){const full=[values.get('first_name'),values.get('last_name')].filter(Boolean).join(' ');if(!contactText(full,512))fail('provider_failed');values.set('full_name',full);}
  return ['full_name','email','phone_number'].filter(name=>values.has(name)).map(name=>({name,values:[values.get(name)]}));
}
function createMetaMarketingLeadsHttp({request=https.request,pacer,cursor,now=Date.now,timeoutMs=8000}={}){
  if(typeof pacer?.run!=='function'||typeof pacer?.observe!=='function'||typeof cursor?.open!=='function'||typeof cursor?.seal!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)fail('invalid_request');
  async function read(input){
    const {binding,metadata,token,appSecret,asset,account,operation,payload,signal,authorize,context,receipt,recipientClinicId}=input,name=L.validate(operation,payload);
    if(['receiptAccept','challenge'].includes(name)||Object.keys(input).some(k=>!['binding','metadata','token','appSecret','asset','account','operation','payload','signal','authorize','context','receipt','recipientClinicId'].includes(k))
      ||asset?.kind!=='facebook_page'||asset.assetRef!==`meta-facebook_page:${asset.id}`||!M.graphId(asset.id)||account?.kind!=='ad_account'||account.assetRef!==payload.adAccountAssetRef||account.assetRef!==`meta-ad_account:${account.id}`||!M.graphId(account.id)
      ||typeof authorize!=='function'||!(signal instanceof AbortSignal)||!Buffer.isBuffer(token)||!tokenText(token.toString('utf8'))||!Buffer.isBuffer(appSecret)||!/^[a-f0-9]{32}$/.test(appSecret.toString('ascii')))fail('invalid_request');
    K.metadata(metadata,binding);K.assertPaidAttribution(binding,metadata,account);for(const a of [asset,account])M.assertAssetCredential(metadata,a);
    for(const scope of L.REQUIRED_SCOPES){if(!metadata.scopes.includes(scope))fail('scope_denied');const granular=metadata.granularScopes.find(r=>r.scope===scope);if(granular&&!granular.targetIds.includes(scope==='ads_read'?account.id:asset.id))fail('scope_denied');}
    const codecScope={principalId:context?.principalId,tenantRef:context?.tenantRef,binding,assetRef:asset.assetRef,operation,policyVersion:context?.policyVersion};
    if(['principalId','tenantRef','policyVersion'].some(k=>typeof codecScope[k]!=='string'||!codecScope[k]))fail('invalid_request');
    const recovering=['recoveryList','recoveryRead'].includes(name),recoveryPin=recovering?{
      pageId:asset.id,accountId:account.id,recipientClinicId,credentialEpoch:context.credentialEpoch,
      credentialVersionId:context.credentialVersionId,credentialDigest:context.credentialDigest}:null;
    if(recovering&&(!Number.isSafeInteger(recipientClinicId)||recipientClinicId<1||!Number.isSafeInteger(recoveryPin.credentialEpoch)||recoveryPin.credentialEpoch<0
      ||!C.uuid(recoveryPin.credentialVersionId)||!/^[a-f0-9]{64}$/.test(recoveryPin.credentialDigest)))fail('invalid_request');
    const proofScope={...codecScope,operation:L.OPERATIONS.recoveryRead};
    const matchesRecoveryPin=value=>Object.entries(recoveryPin).every(([key,v])=>value[key]===v);
    let recoveryProof=null;
    if(name==='recoveryRead'){
      try{recoveryProof=JSON.parse(cursor.open(payload.proof,proofScope));}catch{fail('invalid_request');}
      if(!C.exact(recoveryProof,'purpose,pageId,accountId,recipientClinicId,credentialEpoch,credentialVersionId,credentialDigest,formId,startDate,endDate,leadId,adId,campaignId,createdTime,isOrganic')
        ||recoveryProof.purpose!=='meta-lead-recovery-read-v1'||!matchesRecoveryPin(recoveryProof)||!M.graphId(recoveryProof.formId)||!M.graphId(recoveryProof.leadId))fail('invalid_request');
      const bounds=L.recoveryWindow(recoveryProof),created=Date.parse(recoveryProof.createdTime);
      if(typeof recoveryProof.createdTime!=='string'||recoveryProof.createdTime.length>40||!Number.isFinite(created)||created<bounds.start||created>=bounds.end
        ||typeof recoveryProof.isOrganic!=='boolean'||(recoveryProof.isOrganic?recoveryProof.adId!==null||recoveryProof.campaignId!==null:!M.graphId(recoveryProof.adId)||!M.graphId(recoveryProof.campaignId)))fail('invalid_request');
    }
    let after=null,pages=0;if(name==='destinations'&&payload.cursor!==null){let v;try{v=JSON.parse(cursor.open(payload.cursor,codecScope));}catch{fail('invalid_request');}
      if(!C.exact(v,'after,pages,campaignId,adAccountAssetRef')||typeof v.after!=='string'||!/^[\x21-\x7e]{1,1024}$/.test(v.after)||v.campaignId!==payload.campaignId||v.adAccountAssetRef!==account.assetRef||!Number.isInteger(v.pages)||v.pages<1||v.pages>=2000)fail('invalid_request');after=v.after;pages=v.pages;}
    if(name==='recoveryList'&&payload.cursor!==null){let v;try{v=JSON.parse(cursor.open(payload.cursor,codecScope));}catch{fail('invalid_request');}
      if(!C.exact(v,'purpose,pageId,accountId,recipientClinicId,credentialEpoch,credentialVersionId,credentialDigest,formId,startDate,endDate,after,pages')
        ||v.purpose!=='meta-lead-recovery-list-v1'||!matchesRecoveryPin(v)||['formId','startDate','endDate'].some(key=>v[key]!==payload[key])
        ||typeof v.after!=='string'||!/^[\x21-\x7e]{1,1024}$/.test(v.after)||!Number.isInteger(v.pages)||v.pages<1||v.pages>=2000)fail('invalid_request');after=v.after;pages=v.pages;}
    if(name==='receiptRead'&&(!receipt||L.event(receipt).page_id!==asset.id))fail('scope_denied');
    const diagnostic=R.create({operation,assetRef:asset.assetRef});
    const ownToken=Buffer.from(token),ownApp=Buffer.from(appSecret),appToken=Buffer.concat([Buffer.from(metadata.appId+'|'),ownApp]);let pageToken;
    const rejectReflections=value=>{let encoded=value;for(let i=0;i<3;i++){if([ownToken,ownApp,appToken,pageToken].filter(Boolean).some(b=>encoded.includes(b.toString('utf8'))))fail('provider_failed');let decoded;try{decoded=decodeURIComponent(encoded);}catch{break;}if(decoded===encoded)break;encoded=decoded;}};
    const wipe=()=>{ownToken.fill(0);ownApp.fill(0);appToken.fill(0);pageToken?.fill(0);};signal.addEventListener('abort',wipe,{once:true});
    const scope='meta-ads-app:'+metadata.appId,deadline=now()+25000;let observed=0;
    const check=()=>{if(signal.aborted||now()>=deadline)fail('provider_timeout');authorize();};
    const proof=bearer=>createHmac('sha256',ownApp).update(bearer).digest('hex');
    // Targets and fields are built only below. Neither a provider next URL nor
    // a caller URL/field list can ever reach this transport.
    const fetchGraph=(path,bearer,method='GET',body)=>{diagnostic.begin();diagnostic.credential(bearer===appToken?'application':bearer===ownToken?'primary':'page');return pacer.run(scope,{signal,deadline},async()=>{
      diagnostic.stage('request');check();const result=await new Promise((resolve,reject)=>{let req,res,timer,settled=false,bytes=0;const chunks=[];
        const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);for(const b of chunks)b.fill(0);error?reject(error):resolve(value);};
        const abort=()=>{diagnostic.stage('timeout');finish(new BrokerError('provider_timeout'));res?.destroy();req?.destroy();};timer=setTimeout(abort,Math.min(timeoutMs,Math.max(1,deadline-now())));timer.unref?.();
        try{const headers={authorization:'Bearer '+bearer.toString('utf8'),accept:'application/json','accept-encoding':'identity'};if(body){headers['content-type']='application/x-www-form-urlencoded';headers['content-length']=String(Buffer.byteLength(body));}
          req=request({protocol:'https:',hostname:'graph.facebook.com',port:443,method,path,agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',headers},response=>{
            res=response;if(settled){res.destroy();return;}diagnostic.status(res.statusCode);const pct=usage(res.headers);observed=Math.max(observed,pct);pacer.observe(scope,pct);
            if(res.statusCode===429){finish(new BrokerError('rate_limited'));res.destroy();req?.destroy();return;}
            if(String(res.headers['content-type']||'').split(';')[0].trim().toLowerCase()!=='application/json'||!['','identity'].includes(String(res.headers['content-encoding']||'').toLowerCase())||res.statusCode>=300&&res.statusCode<400){finish(new BrokerError('provider_failed'));res.destroy();req?.destroy();return;}
            res.on('data',chunk=>{diagnostic.stage('body');bytes+=chunk.length;if(bytes>131072){chunk.fill(0);finish(new BrokerError('provider_failed'));res.destroy();req?.destroy();}else if(!settled)chunks.push(chunk);});
            res.on('aborted',()=>{diagnostic.stage('aborted');finish(new BrokerError('provider_failed'));});res.on('error',()=>{diagnostic.stage('transport');finish(new BrokerError('provider_failed'));});
            res.on('end',()=>{let buf;try{if(settled)return;buf=Buffer.concat(chunks);diagnostic.stage('json');const v=JSON.parse(buf.toString('utf8'));diagnostic.meta(v?.error);diagnostic.stage('http');if([4,17,32,613].includes(v?.error?.code))fail('rate_limited');
              // The inspector app and the derived Page token have independent
              // authorization. Neither failure proves the primary token revoked.
              if([190,102].includes(v?.error?.code))fail(bearer===appToken?'secret_unavailable':bearer===ownToken?'credential_revoked':'provider_unauthorized');
              if([401,403].includes(res.statusCode)||[10,200].includes(v?.error?.code))fail('provider_unauthorized');if(res.statusCode!==200||!v||v.error||typeof v!=='object'||Array.isArray(v))fail('provider_failed');diagnostic.stage('complete');finish(null,v);}catch(e){finish(e instanceof BrokerError?e:new BrokerError('provider_failed'));}finally{buf?.fill(0);}});
          });req.on('error',()=>{diagnostic.stage('transport');finish(new BrokerError('provider_failed'));});signal.addEventListener('abort',abort,{once:true});if(signal.aborted||settled)abort();else req.end(body);
        }catch{diagnostic.stage('transport');finish(new BrokerError('provider_failed'));req?.destroy();}
      });check();return result;
    });};
    const get=(node,fields,bearer=ownToken,extra={})=>fetchGraph(`/${metadata.graphVersion||M.GRAPH_VERSION}/${node}?`+new URLSearchParams({fields,appsecret_proof:proof(bearer),...extra}),bearer);
    const verifyUser=async(afterRead=false)=>{diagnostic.phase(afterRead?'after_credential_http':'before_credential_http');const raw=await fetchGraph(`/${metadata.graphVersion||M.GRAPH_VERSION}/debug_token?`+new URLSearchParams({input_token:ownToken.toString('utf8')}),appToken);diagnostic.scopes(raw?.data?.scopes);diagnostic.phase(afterRead?'after_credential_validation':'before_credential_validation');diagnostic.credential('primary');const fresh=D.fresh(raw,binding,metadata,now());for(const a of [asset,account])M.assertAssetCredential(fresh,a);};
    const derivePage=async()=>{diagnostic.phase('page_token_http');const raw=await get(asset.id,'id,access_token');diagnostic.phase('page_token_validation');if(raw.id!==asset.id||!tokenText(raw.access_token))fail('scope_denied');pageToken=Buffer.from(raw.access_token);delete raw.access_token;
      diagnostic.phase('page_token_debug_http');const debug=await fetchGraph(`/${metadata.graphVersion||M.GRAPH_VERSION}/debug_token?`+new URLSearchParams({input_token:pageToken.toString('utf8')}),appToken),d=debug.data;diagnostic.phase('page_token_debug_validation');diagnostic.credential('page');
      if(!d||d.is_valid!==true||d.app_id!==metadata.appId||d.type!=='PAGE'||d.profile_id!=null&&d.profile_id!==asset.id||!Array.isArray(d.scopes)||!d.scopes.includes('leads_retrieval'))fail('scope_denied');
      if([d.expires_at,d.data_access_expires_at].some(v=>!Number.isSafeInteger(v)||v<0||v!==0&&v*1000<=now()))fail('provider_unauthorized');
      diagnostic.phase('page_identity_http');const me=await get('me','id',pageToken);diagnostic.phase('page_identity_validation');if(me.id!==asset.id)fail('scope_denied');};
    const form=async(id,withQuestions=false,withResponse=false,withLegalContent=false)=>{
      const f=await get(id,'id,name,page_id,status'+(withQuestions?(withResponse?',questions{key,type,label}':',questions{key,type}') :'')
        +(withLegalContent?',legal_content{custom_disclaimer{checkboxes{key,text,is_required,is_checked_by_default}}}':''),pageToken);
      if(f.id!==id||f.page_id!==asset.id)fail('scope_denied');
      if(withLegalContent)return {form:{id:f.id,name:f.name,page_id:f.page_id,status:f.status},
        measurement_options:projectCheckboxes(f.legal_content)};
      if(!withQuestions)return {id:f.id,name:f.name,page_id:f.page_id,status:f.status};
      if(!withResponse)return contactQuestionMap(f.questions);
      if(!contactText(f.name,256))fail('provider_failed');
      const definition=F.questions(f.questions);
      return {name:f.name,definition,contacts:contactQuestionMap(definition.map(({key,type})=>({key,type})))};
    };
    const reception=async()=>{
      // HasLeadAccess is not available for this app. Read one owned Form and
      // one lead identifier through the supported APIs, never contact fields.
      diagnostic.phase('page_access_http');const forms=await get(asset.id+'/leadgen_forms','id,page_id',pageToken,{limit:'1'});
      diagnostic.phase('page_access_projection');if(!Array.isArray(forms.data)||forms.data.length>1||forms.data.some(f=>!C.exact(f,'id,page_id')||!M.graphId(f.id)||f.page_id!==asset.id))fail('scope_denied');
      let access=false;
      if(forms.data.length){diagnostic.phase('data_http');const probe=await get(forms.data[0].id+'/leads','id',pageToken,{limit:'1'});diagnostic.phase('data_projection');
        if(!Array.isArray(probe.data)||probe.data.length>1||probe.data.some(v=>!C.exact(v,'id')||!M.graphId(v.id)))fail('provider_failed');access=true;}
      diagnostic.phase('page_subscriptions_http');const raw=await get(asset.id+'/subscribed_apps','id,subscribed_fields',pageToken,{limit:'100'});diagnostic.phase('page_subscriptions_projection');const subscription=pageFields(raw,metadata.appId);
      return {page:{id:asset.id,has_lead_access:access},subscription:{...subscription,revision:L.subscription(metadata.appId,asset.id,account.id,subscription.fields)}};};
    try{
      diagnostic.phase('authorization');check();await verifyUser();let result;
      if(name==='destinations'){
        const path=`/${metadata.graphVersion||M.GRAPH_VERSION}/act_${account.id}/ads`,q=new URLSearchParams({fields:AD_FIELDS,limit:'50',appsecret_proof:proof(ownToken),filtering:JSON.stringify([{field:'campaign.id',operator:'EQUAL',value:payload.campaignId}])});if(after)q.set('after',after);
        diagnostic.phase('data_http');const raw=await fetchGraph(path+'?'+q,ownToken);diagnostic.phase('data_projection');if(!Array.isArray(raw.data)||raw.data.length>50)fail('provider_failed');const results=raw.data.map(L.projectAd);let nextCursor=null;
        diagnostic.phase('pagination');
        if(raw.paging?.next){let u;try{u=new URL(raw.paging.next);}catch{diagnostic.pagination({urlInvalid:true});fail('provider_failed');}const next=raw.paging?.cursors?.after;
          let reflected=false;if(typeof next==='string')try{rejectReflections(next);}catch{reflected=true;}
          const pagination={urlInvalid:false,protocolRejected:u.protocol!=='https:',hostRejected:u.hostname!=='graph.facebook.com',
            authorityRejected:Boolean(u.port||u.username||u.password),fragmentRejected:Boolean(u.hash),pathMismatch:u.pathname!==path,
            cursorMissing:typeof next!=='string',cursorMalformed:typeof next==='string'&&!/^[\x21-\x7e]{1,1024}$/.test(next),cursorUrlMismatch:u.searchParams.get('after')!==next,
            cursorRepeated:next===after,emptyPage:!results.length,pageLimitReached:pages>=1999,credentialReflection:reflected};
          diagnostic.pagination(pagination);if(Object.values(pagination).some(Boolean))fail('provider_failed');
          nextCursor=cursor.seal(JSON.stringify({after:next,pages:pages+1,campaignId:payload.campaignId,adAccountAssetRef:account.assetRef}),codecScope);}
        result={results,nextCursor};
      }else{
        await derivePage();
        if(name==='recoveryList'){
          diagnostic.phase('data_http');await form(payload.formId);
          const bounds=L.recoveryWindow(payload),path=`/${metadata.graphVersion||M.GRAPH_VERSION}/${payload.formId}/leads`;
          // Meta's primary lead-retrieval example documents time_created and
          // GREATER_THAN. Include the first second; enforce the upper bound
          // locally before issuing proofs, without assuming since/until support.
          // https://github.com/facebookincubator/catalogue-of-api-solutions/blob/main/solutions/leads/leads-retrieval-set-up-checker.md
          const filtering=JSON.stringify([{field:'time_created',operator:'GREATER_THAN',value:Math.floor(bounds.start/1000)-1}]);
          const q=new URLSearchParams({fields:'id,form_id,ad_id,campaign_id,created_time,is_organic',limit:'20',filtering,appsecret_proof:proof(pageToken)});if(after)q.set('after',after);
          const raw=await fetchGraph(path+'?'+q,pageToken);diagnostic.phase('data_projection');if(!Array.isArray(raw.data)||raw.data.length>50)fail('provider_failed');const seen=new Set(),results=[];
          for(const lead of raw.data){
            if(!lead||typeof lead!=='object'||Array.isArray(lead)||!M.graphId(lead.id)||lead.form_id!==payload.formId||seen.has(lead.id)||typeof lead.created_time!=='string'
              ||lead.created_time.length>40||!Number.isFinite(Date.parse(lead.created_time))||typeof lead.is_organic!=='boolean'
              ||(lead.is_organic?lead.ad_id!=null||lead.campaign_id!=null:!M.graphId(lead.ad_id)||!M.graphId(lead.campaign_id)))fail('provider_failed');seen.add(lead.id);
            const created=Date.parse(lead.created_time);if(created<bounds.start||created>=bounds.end)continue;
            const row={leadId:lead.id,formId:lead.form_id,adId:lead.ad_id??null,campaignId:lead.campaign_id??null,createdTime:lead.created_time,isOrganic:lead.is_organic};
            const proofValue={purpose:'meta-lead-recovery-read-v1',...recoveryPin,formId:payload.formId,startDate:payload.startDate,endDate:payload.endDate,...row};
            results.push({...row,proof:cursor.seal(JSON.stringify(proofValue),proofScope)});
          }
          diagnostic.phase('pagination');let nextCursor=null;
          if(raw.paging?.next){let u;try{u=new URL(raw.paging.next);}catch{diagnostic.pagination({urlInvalid:true});fail('provider_failed');}const next=raw.paging?.cursors?.after;
            let reflected=false;if(typeof next==='string')try{rejectReflections(next);}catch{reflected=true;}
            const pagination={urlInvalid:false,protocolRejected:u.protocol!=='https:',hostRejected:u.hostname!=='graph.facebook.com',authorityRejected:Boolean(u.port||u.username||u.password),fragmentRejected:Boolean(u.hash),pathMismatch:u.pathname!==path,
              cursorMissing:typeof next!=='string',cursorMalformed:typeof next==='string'&&!/^[\x21-\x7e]{1,1024}$/.test(next),cursorUrlMismatch:u.searchParams.get('after')!==next,cursorRepeated:next===after,emptyPage:!raw.data.length,pageLimitReached:pages>=1999,credentialReflection:reflected};
            diagnostic.pagination(pagination);if(Object.values(pagination).some(Boolean))fail('provider_failed');
            nextCursor=cursor.seal(JSON.stringify({purpose:'meta-lead-recovery-list-v1',...recoveryPin,formId:payload.formId,startDate:payload.startDate,endDate:payload.endDate,after:next,pages:pages+1}),codecScope);
          }
          result={results,nextCursor};
        }else if(name==='form')result=payload.includeMeasurementOptions
          ? await form(payload.formId,false,false,true) : {form:await form(payload.formId)};
        else if(['pageStatus','pageEnable'].includes(name)){
          result=name==='pageStatus'?await reception():await ensureField({
            appId:metadata.appId,pageId:asset.id,field:'leadgen',read:reception,
            authorize:before=>{
              if(!before.page.has_lead_access)fail('scope_denied');
              if(before.subscription.revision!==payload.expectedSubscriptionRevision)fail('idempotency_conflict');
            },
            write:fields=>fetchGraph(`/${metadata.graphVersion||M.GRAPH_VERSION}/${asset.id}/subscribed_apps`,pageToken,'POST',
              subscriptionForm(fields,proof(pageToken))),
          });
        }else if(name==='receiptRead'||name==='recoveryRead'){
          const readEvent=name==='recoveryRead'?{lead_id:recoveryProof.leadId,page_id:asset.id,form_id:recoveryProof.formId,ad_id:recoveryProof.adId}:receipt;
          const consentKey=payload.measurementCheckboxKey;
          if(consentKey&&payload.formId!==readEvent.form_id)fail('scope_denied');
          const withResponse=payload.responseVersion===2||name==='recoveryRead',definition=await form(readEvent.form_id,true,withResponse);
          const questions=withResponse?definition.contacts:definition;
          // Identity comes before contact fields. HMAC proves the application;
          // it does not prove an Ad belongs to this reviewed account.
          diagnostic.phase('data_http');const metadataLead=await get(readEvent.lead_id,'id,form_id,ad_id,campaign_id,created_time,is_organic',pageToken);
          if(metadataLead.id!==readEvent.lead_id||metadataLead.form_id!==readEvent.form_id||readEvent.ad_id!==null&&metadataLead.ad_id!==readEvent.ad_id||typeof metadataLead.is_organic!=='boolean')fail('scope_denied');
          if(recoveryProof&&['adId','campaignId','createdTime','isOrganic'].some((key,index)=>(metadataLead[['ad_id','campaign_id','created_time','is_organic'][index]]??null)!==recoveryProof[key]))fail('scope_denied');
          let identity=null;
          if(metadataLead.ad_id!=null){if(!M.graphId(metadataLead.ad_id))fail('scope_denied');const ad=await get(metadataLead.ad_id,'id,account_id,campaign_id,adset_id');if(ad.id!==metadataLead.ad_id||ad.account_id!==account.id||ad.campaign_id!==metadataLead.campaign_id||metadataLead.is_organic)fail('scope_denied');identity={account_id:ad.account_id,campaign_id:ad.campaign_id,ad_id:ad.id,adset_id:ad.adset_id};}
          else if(!metadataLead.is_organic||metadataLead.campaign_id!=null)fail('scope_denied');
          check();const lead=await get(readEvent.lead_id,'id,form_id,ad_id,campaign_id,created_time,is_organic,field_data',pageToken);
          for(const k of ['id','form_id','ad_id','campaign_id','created_time','is_organic'])if((lead[k]??null)!==(metadataLead[k]??null))fail('scope_denied');
          if(!Array.isArray(lead.field_data)||lead.field_data.length>100)fail('provider_failed');
          result={event:readEvent,recipientClinicId,lead:{id:lead.id,form_id:lead.form_id,ad_id:lead.ad_id??null,campaign_id:lead.campaign_id??null,created_time:lead.created_time,is_organic:lead.is_organic,field_data:projectContactFields(lead.field_data,questions)},identity,
            ...(withResponse?{form_response:F.projectFormResponse({formId:lead.form_id,name:definition.name,definition:definition.definition,rows:lead.field_data})}:{}),
            ...(recoveryProof?{recovery:{proofDigest:createHash('sha256').update(payload.proof).digest('hex'),formId:recoveryProof.formId,startDate:recoveryProof.startDate,endDate:recoveryProof.endDate}}:{})};
          if(consentKey){
            result.measurement_consent=null;
            if(identity){
              diagnostic.phase('data_http');
              // An unsupported optional field cannot block ordinary lead reception.
              const response=await get(readEvent.lead_id,'id,custom_disclaimer_responses',pageToken).catch(error=>{
                if(!['provider_failed','provider_unauthorized'].includes(error.code))throw error;
                return null;
              });
              if(response?.id===readEvent.lead_id)result.measurement_consent=disclaimerDecision(response.custom_disclaimer_responses,consentKey);
            }
          }
        }else fail('operation_denied');
      }
      await verifyUser(true);diagnostic.phase('authorization');check();result.usage=pacer.usage(scope,observed);diagnostic.phase('response_validation');const safe=L.validateResponse(operation,result,payload);diagnostic.phase('reflection');rejectReflections(JSON.stringify(safe));
      return safe;
    }catch(e){const error=e instanceof BrokerError?e:new BrokerError('provider_failed');diagnostic.fail(error);throw error;}finally{signal.removeEventListener('abort',wipe);wipe();}
  }
  return {read};
}
module.exports={createMetaMarketingLeadsHttp,AD_FIELDS};
