import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker,{submit,sha256} from '../worker/index.js';
import {verifyAccess} from '../worker/access.js';
import {generateKeyPair, exportJWK, SignJWT, createLocalJWKSet} from 'jose';
const issuer='https://test.cloudflareaccess.com',audience='a'.repeat(64);
const pair=await generateKeyPair('RS256');
const key={...await exportJWK(pair.publicKey),kid:'test-key',alg:'RS256',use:'sig'};
const localKeys=createLocalJWKSet({keys:[key]});
async function token(claims={},privateKey=pair.privateKey,header={}){
 return new SignJWT({iss:issuer,aud:[audience],sub:'test-user',email:'admin@example.com',type:'app',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,...claims}).setProtectedHeader({alg:'RS256',kid:'test-key',...header}).sign(privateKey);
}
const signedToken=await token();
globalThis.fetch=async(url,...rest)=>{
 if(String(url)===issuer+'/cdn-cgi/access/certs')return Response.json({keys:[key]});
 throw new Error('Unexpected outbound fetch: '+url);
};
class MemoryR2 {
  constructor(){this.objects=new Map();this.writes=[];this.deletes=[];}
  async head(key){return this.get(key);}
  async delete(keys){for(const key of [keys].flat()){this.deletes.push(key);this.objects.delete(key);}}
  async get(key){const value=this.objects.get(key);if(!value)return null;const text=value.text;return {key,size:new TextEncoder().encode(text).length,etag:value.etag,uploaded:value.uploaded,version:value.version,text:async()=>text};}
  async put(key,text,options={}){const etag=await sha256(text),condition=options.onlyIf,old=this.objects.get(key);
    if(condition instanceof Headers){if(condition.get('If-None-Match')==='*'&&old)return null;}
    else if(condition?.etagMatches&&old?.etag!==condition.etagMatches)return null;
    this.objects.set(key,{text,etag});this.writes.push(key);return {key,etag};}
  async list({prefix,cursor,limit=100}){const all=[...this.objects.keys()].filter(x=>x.startsWith(prefix)).sort(),offset=Number(cursor||0),keys=all.slice(offset,offset+limit);return {objects:keys.map(key=>({key})),truncated:all.length>offset+limit,cursor:String(offset+limit)};}
  async set(key,value){await this.put(key,JSON.stringify(value));}
  async value(key){const x=await this.get(key);return x?JSON.parse(await x.text()):null;}
}
const root='cluster/test/';
async function fixture(){const CONTROL=new MemoryR2(),env={CONTROL,CLUSTER_ID:'test',TEAM_DOMAIN:issuer,POLICY_AUD:audience,accessJWT:signedToken};
 const control={schema:1,cluster_id:'test',revision:3,epoch:1,owner:'A',phase:'ONLINE',operation:null};
 await CONTROL.set(root+'control.json',control);
 await CONTROL.set(root+'instances/B.json',{schema:1,cluster_id:'test',instance_id:'B',bound_epoch:0,serving:false,reported_at:new Date().toISOString()});
 await CONTROL.set(root+'agents/B.json',{schema:1,cluster_id:'test',instance_id:'B',mailbox_protocol:1,handover_receipt_schema:2,preflight:{ready:true,handover_receipt_schema:2,epoch:1,checked_at:new Date().toISOString()},reported_at:new Date().toISOString()});
 await CONTROL.set(root+'agents/A.json',{schema:1,cluster_id:'test',instance_id:'A',handover_receipt_schema:2,reported_at:new Date().toISOString()});
 CONTROL.writes=[];
 const commandTime=Date.now();
 const command={schema:1,id:'cmd-one',cluster_id:'test',target:'B',action:'handover-request',created_at:new Date(commandTime).toISOString(),expires_at:new Date(commandTime+300000).toISOString(),expected:{revision:3,epoch:1,owner:'A',phase:'ONLINE'},bound_epoch:0,operation_id:'move-one',source_epoch:1};
 return {env,CONTROL,control,command};
}
function request(env,path,method='GET',body,headers={}){return new Request('https://admin.example'+path,{method,headers:{'Cf-Access-Jwt-Assertion':env.accessJWT,...(body?{'Content-Type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined});}
async function finish(env,command,state='APPLIED'){await env.CONTROL.set(root+'commands/B/results/'+command.id+'.json',{schema:1,id:command.id,target:'B',command_sha256:await sha256(JSON.stringify(command)),state,at:new Date().toISOString(),action:command.action});}

test('unauthorized API never reads or writes R2',async()=>{const {env,CONTROL}=await fixture();env.CONTROL.get=()=>{throw Error('must not read');};const r=await worker.fetch(new Request('https://admin.example/api/status'),env);assert.equal(r.status,401);assert.equal(CONTROL.writes.length,0);});
test('unconfigured Access fails closed',async()=>{const {env}=await fixture();env.POLICY_AUD='';assert.equal((await worker.fetch(new Request('https://admin.example/api/status'),env)).status,503);});
test('cross origin and file origins rejected even with valid identity',async()=>{const {env,CONTROL}=await fixture();for(const Origin of ['https://evil.example','null'])for(const method of ['GET','POST','OPTIONS']){assert.equal((await worker.fetch(request(env,'/api/status',method,null,{Origin}),env)).status,403);}assert.equal(CONTROL.writes.length,0);});
test('same origin mutation is allowed after authentication',async()=>{const {env,command}=await fixture();const response=await worker.fetch(request(env,'/api/command','POST',command,{Origin:'https://admin.example'}),env);assert.equal(response.status,200);});
test('status only reads R2; reports are labelled observations',async()=>{const {env,CONTROL}=await fixture();const response=await worker.fetch(request(env,'/api/status'),env),status=await response.json();assert.equal(status.control.owner,'A');assert.equal(status.instances[0].id,'B');assert.equal(status.instances[0].agent_fresh,true);assert.equal(CONTROL.writes.length,0);});
test('command submits immutable archive and CAS pending, never control.json',async()=>{const {env,CONTROL,command}=await fixture();const result=await submit(env,command);assert.equal(result.submitted,true);assert.equal(CONTROL.writes.length,2);assert(CONTROL.writes.every(x=>x.startsWith(root+'commands/')));assert.equal((await CONTROL.value(root+'control.json')).owner,'A');});
test('paused source or target blocks a new handover before writing any command',async()=>{
 for(const id of ['A','B']){
  const {env,CONTROL,command}=await fixture();
  const key=root+'agents/'+id+'.json',agent=await CONTROL.value(key);
  await CONTROL.set(key,{...agent,handover_paused:{at:new Date().toISOString()}});
  CONTROL.writes=[];
  await assert.rejects(()=>submit(env,command),/解除暂停/);
  assert.deepEqual(CONTROL.writes,[]);
 }
});
test('lost HTTP response retry retains original id despite changed authority',async()=>{const {env,CONTROL,command,control}=await fixture();await submit(env,command);control.phase='QUIESCING';control.revision++;await CONTROL.set(root+'control.json',control);const result=await submit(env,command);assert.equal(result.duplicate,true);assert.equal(result.command.id,'cmd-one');});
test('reused command id with different body rejected',async()=>{const {env,command}=await fixture();await submit(env,command);await assert.rejects(()=>submit(env,{...command,action:'fence-local'}),/编号/);});
test('stale expected revision rejected without writes',async()=>{const {env,CONTROL,command}=await fixture();command.expected.revision--;await assert.rejects(()=>submit(env,command),/状态已变化/);assert.equal(CONTROL.writes.length,0);});
test('missing poller capability prevents unsafe submission',async()=>{const {env,CONTROL,command}=await fixture();CONTROL.objects.delete(root+'agents/B.json');await assert.rejects(()=>submit(env,command),/轮询报告/);assert.equal(CONTROL.writes.length,0);});
test('aged observation is never online authorization',async()=>{const {env,CONTROL,command}=await fixture();const old=await CONTROL.value(root+'instances/B.json');old.reported_at='2020-01-01T00:00:00Z';await CONTROL.set(root+'instances/B.json',old);await assert.rejects(()=>submit(env,command),/过期/);});
test('concurrent submissions have one pending winner',async()=>{const {env,CONTROL,command}=await fixture();const results=await Promise.allSettled([submit(env,command),submit(env,{...command,id:'cmd-two'})]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert(['cmd-one','cmd-two'].includes((await CONTROL.value(root+'commands/B/pending.json')).id));});
test('unfinished pending cannot be overwritten even after expiry',async()=>{const {env,CONTROL,command}=await fixture();const old={...command,id:'cmd-old',created_at:'2020-01-01T00:00:00Z',expires_at:'2020-01-01T00:05:00Z'};await CONTROL.set(root+'commands/B/pending.json',old);await assert.rejects(()=>submit(env,command),/未结束指令/);});
test('terminal receipt allows next command only if hash matches',async()=>{const {env,CONTROL,command}=await fixture();await submit(env,command);await finish(env,command);const next={...command,id:'cmd-two'};assert.equal((await submit(env,next)).submitted,true);const result=await CONTROL.value(root+'commands/B/results/cmd-one.json');result.command_sha256='bad';await CONTROL.set(root+'commands/B/results/cmd-two.json',result);await assert.rejects(()=>submit(env,{...command,id:'cmd-three'}),/哈希/);});
test('closing expired unclaimed command inserts terminal receipt first',async()=>{const {env,CONTROL,command}=await fixture();const expired={...command,created_at:'2020-01-01T00:00:00Z',expires_at:'2020-01-01T00:05:00Z'};await CONTROL.set(root+'commands/B/pending.json',expired);const response=await worker.fetch(request(env,'/api/abandon-expired','POST',{target:'B',id:command.id}),env);assert.equal(response.status,200);assert.equal((await CONTROL.value(root+'commands/B/results/cmd-one.json')).state,'REJECTED');});
test('already claimed command cannot be abandoned',async()=>{const {env,CONTROL,command}=await fixture();await CONTROL.set(root+'commands/B/pending.json',{...command,created_at:'2020-01-01T00:00:00Z',expires_at:'2020-01-01T00:05:00Z'});await finish(env,command,'CLAIMED');assert.equal((await worker.fetch(request(env,'/api/abandon-expired','POST',{target:'B',id:command.id}),env)).status,409);});
test('internal transitions and force are never exposed',async()=>{const {env,command}=await fixture();for(const action of ['handover-claim','handover-release','force','delete'])await assert.rejects(()=>submit(env,{...command,action}),/不支持/);});
test('expired command cannot be submitted',async()=>{const {env,command}=await fixture();command.created_at='2020-01-01T00:00:00Z';command.expires_at='2020-01-01T00:05:00Z';await assert.rejects(()=>submit(env,command),/已过期/);});
test('unknown nested protocol fields rejected',async()=>{const {env,command}=await fixture();command.expected.force=true;await assert.rejects(()=>submit(env,command),/未知/);});
test('archive exists but pending PUT failed: retry actually claims slot',async()=>{const {env,CONTROL,command}=await fixture();await CONTROL.set(root+'commands/B/requests/cmd-one.json',command);const result=await submit(env,command);assert.equal(result.submitted,true);assert.equal((await CONTROL.value(root+'commands/B/pending.json')).id,'cmd-one');});
test('diagnostic excludes Access assertion and reads no backup credentials',async()=>{const {env,CONTROL}=await fixture();await CONTROL.set('matrix-recovery/keys/secret.json',{password:'PRIVATE'});const response=await worker.fetch(request(env,'/api/diagnostic'),env),text=await response.text();assert(!text.includes(env.accessJWT));assert(!text.includes('PRIVATE'));assert.equal(CONTROL.writes.length,1);});

test('forged identity header and old bearer token cannot access any API',async()=>{
 const {env,CONTROL}=await fixture();CONTROL.get=()=>{throw Error('must not read R2');};
 for(const path of ['/api/status','/api/diagnostic','/api/command','/api/dns','/api/abandon-expired','/api/instance-info','/api/delete-instance-registration']){
  const r=await worker.fetch(new Request('https://admin.example'+path,{headers:{'Cf-Access-Authenticated-User-Email':'admin@example.com',Authorization:'Bearer '+'x'.repeat(64)}}),env);assert.equal(r.status,401);
 }assert.equal(CONTROL.writes.length,0);
});
test('JWT signature, issuer, audience, expiry and human identity are required',async()=>{
 const {env}=await fixture();
 const rogue=await generateKeyPair('RS256');
 const invalid=[
  await token({},rogue.privateKey),await token({iss:'https://evil.cloudflareaccess.com'}),
  await token({aud:['b'.repeat(64)]}),await token({exp:Math.floor(Date.now()/1000)-1}),
  await token({nbf:Math.floor(Date.now()/1000)+1000}),await token({exp:undefined}),
  await token({email:undefined}),await token({email:''}),await token({sub:''}),await token({type:'service'}),
  'not-a-jwt',await token({},pair.privateKey,{kid:'unknown'})
 ];
 for(const value of invalid){const r=await verifyAccess(new Request('https://admin.example',{headers:{'Cf-Access-Jwt-Assertion':value}}),env,localKeys);assert.equal(r.status,401);}
});
test('valid JWT accepts matching audience in an array and trailing slash in team URL',async()=>{
 const {env}=await fixture();env.TEAM_DOMAIN+='/';env.accessJWT=await token({aud:['b'.repeat(64),audience]});
 assert.equal((await verifyAccess(request(env,'/api/status'),env,localKeys)).status,200);
});
test('key rotation accepts both published signing keys',async()=>{
 const rotated=await generateKeyPair('RS256');const second={...await exportJWK(rotated.publicKey),kid:'rotated',alg:'RS256'};
 const keys=createLocalJWKSet({keys:[key,second]});const {env}=await fixture();
 for(const assertion of [signedToken,await token({},rotated.privateKey,{kid:'rotated'})]){
  env.accessJWT=assertion;assert.equal((await verifyAccess(request(env,'/api/status'),env,keys)).status,200);
 }
});
test('invalid config cannot fetch arbitrary JWKS URLs; key service failure fails closed',async()=>{
 const {env}=await fixture();for(const domain of ['http://test.cloudflareaccess.com','https://evil.example','https://test.cloudflareaccess.com@evil.example','https://test.cloudflareaccess.com/path']){
  assert.equal((await verifyAccess(request(env,'/api/status'),{...env,TEAM_DOMAIN:domain})).status,503);
 }
 assert.equal((await verifyAccess(request(env,'/api/status'),{...env,TEAM_DOMAIN:'https://unavailable.cloudflareaccess.com'})).status,503);
});
test('invalid JWT cannot reach R2 even on write endpoints',async()=>{
 const {env,CONTROL,command}=await fixture();CONTROL.get=()=>{throw Error('must not read R2');};env.accessJWT=await token({aud:['b'.repeat(64)]});
 assert.equal((await worker.fetch(request(env,'/api/command','POST',command),env)).status,401);assert.equal(CONTROL.writes.length,0);
});

test('machine identity edits stay in their own R2 namespace and use CAS',async()=>{
 const {env,CONTROL}=await fixture();
 const input={id:'B',name:'备用 VPS',public_ip:'192.0.2.10',expected_etag:null};
 const call=body=>worker.fetch(request(env,'/api/instance-info','POST',body),env);
 assert.equal((await call(input)).status,200);
 assert.deepEqual(CONTROL.writes,[root+'instance-info/B.json']);
 let status=await (await worker.fetch(request(env,'/api/status'),env)).json();
 assert.equal(status.instances[0].info.name,'备用 VPS');
 const etag=status.instances[0].info_etag;
 assert.equal((await call({...input,name:'stale'})).status,409);
 assert.equal((await call({...input,name:'新名称',expected_etag:etag})).status,200);
 assert.equal((await call({...input,name:'other tab',expected_etag:etag})).status,409);
 assert.equal((await CONTROL.value(root+'control.json')).owner,'A');
});
test('machine identity rejects paths, nonexistent instances, invalid IPs and authority fields',async()=>{
 const {env,CONTROL}=await fixture();const input={id:'B',name:'VPS',public_ip:'192.0.2.10',expected_etag:null};
 for(const change of [{id:'../control'},{id:'missing'},{public_ip:'999.1.2.3'},{public_ip:'https://evil.example'},{public_ip:'0192.0.2.11'},{name:'x'.repeat(81)},{name:'a\nb'},{owner:'B'}]){
  const response=await worker.fetch(request(env,'/api/instance-info','POST',{...input,...change}),env);assert([400,404].includes(response.status));
 }assert.equal(CONTROL.writes.length,0);
});

async function managedFixture(action, parameters={}) {
 const f=await fixture();
 const agent=await f.CONTROL.value(root+'agents/B.json');
 agent.management_protocol=1;agent.actions=[action];await f.CONTROL.set(root+'agents/B.json',agent);
 delete f.command.operation_id;delete f.command.source_epoch;
 Object.assign(f.command,{action,parameters});f.CONTROL.writes=[];return f;
}
test('management tasks require node capability and never mutate authority',async()=>{
 const f=await managedFixture('backup-now',{full:true});
 await submit(f.env,f.command);
 assert(f.CONTROL.writes.every(k=>k.startsWith(root+'commands/')));
 const bad=await managedFixture('backup-now',{full:true});
 const agent=await bad.CONTROL.value(root+'agents/B.json');delete agent.management_protocol;await bad.CONTROL.set(root+'agents/B.json',agent);
 await assert.rejects(()=>submit(bad.env,bad.command),/升级/);
});
test('task parameters reject command injection and unsupported fields before writing',async()=>{
 for(const [action,parameters] of [['backup-now',{full:'yes'}],['health-check',{command:'sh'}],['upgrade-runtime',{version:'../latest',manifest_sha256:'a'.repeat(64)}],['storage-plan',{keep_last:1,keep_days:30}],['task-cancel',{task_id:'../x'}],['preflight',{snapshot_id:'a'.repeat(64)}]]){
  const {env,CONTROL,command}=await managedFixture(action,parameters);await assert.rejects(()=>submit(env,command));assert.equal(CONTROL.writes.length,0);
 }
});
test('forced takeover requires loss acknowledgment and isolation of every previous writer',async()=>{
 const parameters={snapshot_id:'a'.repeat(64),point_sha256:'b'.repeat(64),isolated_instances:['A'],isolation_method:'powered-off',note:'provider confirmed power off',accept_data_loss:true};
 for(const change of [{accept_data_loss:false},{isolated_instances:[]},{isolated_instances:['B']},{isolated_instances:['A','A']},{isolation_method:'no-heartbeat'}]){
  const f=await managedFixture('force-takeover',{...parameters,...change});await assert.rejects(()=>submit(f.env,f.command));assert.equal(f.CONTROL.writes.length,0);
 }
 const f=await managedFixture('force-takeover',parameters);
 f.control.operation={source:'A',target:'C'};await f.CONTROL.set(root+'control.json',f.control);f.CONTROL.writes=[];
 await assert.rejects(()=>submit(f.env,f.command),/全部/);
 f.command.parameters.isolated_instances.push('C');await submit(f.env,f.command);
 assert(f.CONTROL.writes.every(k=>k.startsWith(root+'commands/')));
});
test('failed or expired preflight blocks planned handover without stopping source',async()=>{
 for(const change of [{ready:false},{epoch:2},{checked_at:'2020-01-01T00:00:00Z'}]){
 const f=await fixture(),a=await f.CONTROL.value(root+'agents/B.json');Object.assign(a.preflight,change);await f.CONTROL.set(root+'agents/B.json',a);f.CONTROL.writes=[];
 await assert.rejects(()=>submit(f.env,f.command),/预检/);assert.equal(f.CONTROL.writes.length,0);
 }
});
test('catalog excludes retired points and never exposes configuration or repository credentials',async()=>{
 const f=await fixture();
 for(const id of ['a','b'])await f.CONTROL.set(root+'recovery/v2/points/'+id.repeat(64)+'.json',{protocol:2,point_schema:2,snapshot_id:id.repeat(64),instance_control:{cluster_id:'test',source_instance_id:'A',source_epoch:1},data_time:new Date().toISOString(),repository_password:'PRIVATE',configuration:{secret:'PRIVATE'},media_included:false});
 await f.CONTROL.set(root+'recovery/v2/retired/'+ 'b'.repeat(64)+'.json',{});
 const r=await worker.fetch(request(f.env,'/api/catalog'),f.env);assert.equal(r.status,200);
 const text=await r.text();assert(!text.includes('PRIVATE'));const data=JSON.parse(text);assert.equal(data.points.length,1);assert.equal(data.points[0].snapshot_id,'a'.repeat(64));assert.match(data.points[0].point_sha256,/^[a-f0-9]{64}$/);
 assert.equal((await worker.fetch(request(f.env,'/api/catalog?offset=-1'),f.env)).status,400);
});
test('new catalog and release endpoints require Access before any storage reads',async()=>{
 const f=await fixture();f.CONTROL.get=()=>{throw Error('must not read R2');};
 for(const path of ['/api/catalog','/api/storage-plan','/api/releases','/api/releases?refresh=1'])assert.equal((await worker.fetch(new Request('https://admin.example'+path),f.env)).status,401);
});
const releaseBase = 'https://github.com/xiao0yy/cf-worker-matrix-admin/releases';
function releasesFixture(t, handler) {
  const fetchAccess = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetchAccess; });
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/cdn-cgi/')) return fetchAccess(url, opts);
    calls.push([url,opts.method || 'GET']);
    assert.equal(new URL(url).hostname,'github.com');
    assert.equal(opts.headers.Authorization,undefined);
    assert.equal(opts.cache,'no-store');
    if (url === releaseBase+'/latest') assert.equal(opts.redirect,'manual');
    return handler(url,opts);
  };
  return calls;
}
async function releaseEntry(v, overrides = {}) {
  const manifest=JSON.stringify({schema:1,project:'matrix-admin',version:v,platform:'linux/amd64',
    runtime:'native-go-v1',control_protocol:1,mailbox_protocol:1,recovery_readers:[2],commit:'a'.repeat(40),...overrides});
  const checksums=await sha256(manifest)+'  manifest.json\n'+'d'.repeat(64)+'  matrix-admin-linux-amd64.tar.gz\n';
  return {tag:'v'+v,manifest,checksums};
}

test('legacy releases use only the public latest redirect and bypass the previous API cache',async t=>{
  const {env,CONTROL}=await fixture(), key=root+'observations/releases.json';
  await CONTROL.set(key,{checked_at:new Date().toISOString(),releases:[{version:'0.4.4'}]});
  CONTROL.writes=[];
  const calls=releasesFixture(t,()=>Response.redirect(releaseBase+'/tag/v0.4.6'));
  const get=()=>worker.fetch(request(env,'/api/releases'),env);
  const first=await get();
  assert.equal(first.status,200);
  const result=await first.json();
  assert.equal(result.automatic_install,false);
  assert.deepEqual(result.releases.map(r=>r.version),['0.4.6','0.4.5','0.4.4','0.4.2','0.4.1']);
  assert.equal(result.releases[0].manifest_sha256,'9606d1dcaf3c1ea4c9a5c4150bdc86212a8965d4f1df3825cd5fc5636615aa45');
  assert.deepEqual(await (await get()).json(),result);
  assert.deepEqual(calls,[[releaseBase+'/latest','HEAD']]);
  assert.deepEqual(CONTROL.writes,[key]);
});

test('manual check reads only the new fixed-tag static catalog and updates R2 after verifying it',async t=>{
  const {env,CONTROL}=await fixture(), path='/api/releases', key=root+'observations/releases.json';
  const cached={source:'static-v1',checked_at:new Date().toISOString(),releases:[{version:'0.4.4'}],automatic_install:false};
  await CONTROL.set(key,cached);
  CONTROL.writes=[];
  const latest=await releaseEntry('0.4.10'),older=await releaseEntry('0.4.9');
  const catalogURL=releaseBase+'/download/v0.4.10/runtime-catalog.json';
  const calls=releasesFixture(t, url=>url===releaseBase+'/latest'
    ? Response.redirect(releaseBase+'/tag/v0.4.10') : Response.json({schema:1,releases:[latest,older]}));
  const get=(suffix='')=>worker.fetch(request(env,path+suffix),env);
  assert.deepEqual(await (await get()).json(),cached);
  assert.deepEqual(await (await get('?refresh=0')).json(),cached);
  assert.equal(calls.length,0);
  const fresh=await (await get('?refresh=1')).json();
  assert.deepEqual(fresh.releases.map(r=>r.version),['0.4.10','0.4.9']);
  assert.equal(fresh.releases[0].manifest_sha256,await sha256(latest.manifest));
  assert.equal(fresh.automatic_install,false);
  assert.deepEqual(await CONTROL.value(key),fresh);
  assert.deepEqual(await (await get()).json(),fresh);
  assert.deepEqual(calls,[[releaseBase+'/latest','HEAD'],[catalogURL,'GET']]);
  assert.deepEqual(CONTROL.writes,[key]);
});

test('a denied or unsafe latest redirect never falls back to old versions or follows untrusted URLs',async t=>{
  const {env,CONTROL}=await fixture();
  let response;
  const calls=releasesFixture(t,()=>response);
  const cases=[new Response(null,{status:403}),Response.redirect('https://other.example/tag/v0.4.6'),
    ...['v0.4.6-rc1','v0.4.6?query','v0.4.6/file','latest','v01.2.3'].map(tag=>Response.redirect(releaseBase+'/tag/'+tag))];
  for (response of cases) {
    const result=await worker.fetch(request(env,'/api/releases?refresh=1'),env);
    assert.equal(result.status,502);
    assert.match((await result.json()).error,/跳转 HTTP/);
  }
  assert.equal(calls.length,cases.length);
  assert(calls.every(([url])=>url===releaseBase+'/latest'));
  assert.deepEqual(CONTROL.writes,[]);
});

test('bad catalog, checksum, protocol or tag never replaces the last verified directory',async t=>{
  const {env,CONTROL}=await fixture(), key=root+'observations/releases.json';
  const cached={source:'static-v1',checked_at:new Date().toISOString(),releases:[{version:'0.4.6'}]};
  await CONTROL.set(key,cached);
  CONTROL.writes=[];
  const good=await releaseEntry('0.4.7'),older=await releaseEntry('0.4.5');
  let response;
  releasesFixture(t,url=>url===releaseBase+'/latest'?Response.redirect(releaseBase+'/tag/v0.4.7'):response);
  const bad=[[],[older],[good,good],[good,await releaseEntry('0.4.8')],
    [{...good,manifest:good.manifest+' '}],[{...good,checksums:good.checksums.split('\n')[0]}],
    [await releaseEntry('0.4.7',{mailbox_protocol:2})],[await releaseEntry('0.4.7',{version:'0.4.6'})],
    [good,{...older,checksums:''}],[{...good,checksums:good.checksums+good.checksums}]];
  for (response of [new Response('',{status:403}),new Response('bad json'),new Response('x'.repeat(131073)),
      ...bad.map(releases=>Response.json({schema:1,releases}))]) {
    const result=await worker.fetch(request(env,'/api/releases?refresh=1'),env);
    assert.equal(result.status,502);
    const {error}=await result.json();
    if (response.status===403) assert.match(error,/静态版本目录失败.*403/);
    assert.deepEqual(await CONTROL.value(key),cached);
    assert.deepEqual(CONTROL.writes,[]);
  }
});

test('the Worker rejects runtime downgrades and allows the exact interrupted installation',async()=>{
  for (const [current,target,retry,allowed] of [
    ['0.4.5','0.4.4',null,false], ['0.4.5','0.4.5',null,false],
    ['0.4.10','0.4.9',null,false], ['0.4.9','0.4.10',null,true],
    ['0.4.5','0.4.6','0.4.5',false], ['0.4.5','0.4.5','0.4.5',true],
    ['0.4.5-rc1','0.4.5',null,true], [undefined,'0.4.6',null,false],
  ]) {
    const {env,CONTROL,command}=await managedFixture('upgrade-runtime',{version:target,manifest_sha256:'b'.repeat(64)});
    const key=root+'agents/B.json',agent=await CONTROL.value(key);
    agent.software={version:current};
    if (retry) agent.update={runtime:{version:retry}};
    await CONTROL.set(key,agent);
    CONTROL.writes=[];
    if(allowed) assert.equal((await submit(env,command)).submitted,true);
    else {
      await assert.rejects(()=>submit(env,command),err=>err.status===409);
      assert.deepEqual(CONTROL.writes,[]);
    }
  }
});

test('planned handover requires both readers and current preflight before R2 mutation',async()=>{
 for(const who of ['A','B','preflight']){
  const f=await fixture(),key=root+'agents/'+(who==='preflight'?'B':who)+'.json',agent=await f.CONTROL.value(key);
  if(who==='preflight')delete agent.preflight.handover_receipt_schema;else delete agent.handover_receipt_schema;
  await f.CONTROL.set(key,agent);f.CONTROL.writes=[];
  await assert.rejects(()=>submit(f.env,f.command),who==='preflight'?/预检/:/升级/);
  assert.equal(f.CONTROL.writes.length,0);
 }
});

test('forced takeover upgrades target only; unavailable old source is not required',async()=>{
 const parameters={snapshot_id:'a'.repeat(64),point_sha256:'b'.repeat(64),isolated_instances:['A'],isolation_method:'powered-off',note:'provider confirmed power off',accept_data_loss:true};
 const f=await managedFixture('force-takeover',parameters);
 f.CONTROL.objects.delete(root+'agents/A.json');
 const agent=await f.CONTROL.value(root+'agents/B.json');delete agent.handover_receipt_schema;
 await f.CONTROL.set(root+'agents/B.json',agent);f.CONTROL.writes=[];
 await assert.rejects(()=>submit(f.env,f.command),/接管目标需先升级/);assert.equal(f.CONTROL.writes.length,0);
 agent.handover_receipt_schema=2;await f.CONTROL.set(root+'agents/B.json',agent);
 assert.equal((await submit(f.env,f.command)).submitted,true);
});

test('large retention tasks support legacy and new review copies with verified hashes', async () => {
  const { env, CONTROL } = await fixture();
  const snapshots = Array.from({ length: 15000 }, (_, i) => i.toString(16).padStart(64, "0"));
  for (const legacy of [true, false]) {
    const id = legacy ? "old-plan" : "new-plan";
    const plan = { schema: 1, id, instance_id: "A", cluster_id: "test", epoch: 1,
      at: "2026-01-01T00:00:00Z", repository_id: "c".repeat(64),
      delete_snapshots: snapshots.slice(1), keep_snapshots: snapshots.slice(0, 1) };
    const raw = JSON.stringify(plan, null, 2) + "\n", sha = await sha256(raw);
    const task = { schema: 1, state: "SUCCEEDED",
      request: { cluster_id: "test", action: "storage-plan", target: "A", id },
      result: { plan_sha256: sha, plan: legacy ? plan : { id, at: plan.at, delete_count: 14999, keep_count: 1 } } };
    const key = root + "tasks/A/" + id + ".json";
    await CONTROL.put(key, JSON.stringify(task, null, 2));
    if (legacy) assert.ok((await CONTROL.get(key)).size > 1024 * 1024);
    const detail = root + "storage-plans/" + sha + ".json";
    if (!legacy) await CONTROL.put(detail, raw);
    const path = "/api/storage-plan?target=A&id=" + id + "&sha256=" + sha;
    const read = (path) => worker.fetch(request(env, path), env);
    const page = await read("/api/catalog");
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.ok(text.length < 4096);
    const summary = JSON.parse(text).tasks.find((t) => t.request.id === id);
    assert.equal(summary.result.plan.delete_count, 14999);
    assert.equal(summary.result.plan.keep_count, 1);
    const reviewed = await read(path);
    assert.equal(reviewed.status, 200);
    assert.deepEqual((await reviewed.json()).delete_snapshots, plan.delete_snapshots);
    assert.equal((await read(path.replace("target=A", "target=../A"))).status, 400);
    assert.equal((await read(path.replace(sha, "f".repeat(64)))).status, 409);
    if (legacy) {
      task.result.plan.delete_snapshots[0] = "a".repeat(64);
      await CONTROL.set(key, task);
    } else await CONTROL.put(detail, raw + " ");
    assert.equal((await read(path)).status, 502);
  }
  await CONTROL.set(root + "tasks/A/apply.json", { schema: 1,
    request: { id: "apply", cluster_id: "test", target: "A", action: "storage-apply" },
    result: { removed_snapshots: snapshots } });
  const result = await worker.fetch(request(env, "/api/catalog"), env);
  const applied = (await result.json()).tasks.find((t) => t.request.id === "apply");
  assert.equal(applied.result.removed_count, 15000);
  assert.equal(applied.result.removed_snapshots, undefined);
});

const deletePath = '/api/delete-instance-registration';
async function registrationFixture() {
  const f = await fixture(), {env, CONTROL} = f;
  const set = async (key, patch) => CONTROL.set(root+key, {...await CONTROL.value(root+key), ...patch});
  for (const key of ['instances/B.json','agents/B.json'])
    await set(key,{reported_at:'2020-01-01T00:00:00Z'});
  await set('instance-info/B.json',{schema:1,instance_id:'B',name:'retired'});
  const status = async () => (await worker.fetch(request(env,'/api/status'),env)).json();
  const review = async () => (await status()).instances[0]?.registration;
  const {version} = await review();
  const remove = (override={}) => worker.fetch(request(env,deletePath,'POST',{id:'B',confirm_id:'B',version,...override}),env);
  CONTROL.writes=[];
  return {...f, set, status, review, version, remove};
}

test('destroyed instance deletion only removes the three registration keys and leaves history intact',async()=>{
  const {CONTROL,env,command,set,remove,review,status} = await registrationFixture();
  await set('commands/B/pending.json',command);
  await finish(env, command);
  for (const key of ['commands/B/requests/cmd-one.json','tasks/B/task.json','recovery/v2/points/old.json',
    'instance-info/B2.json','agents/B2.json','audit/previous.json','config/B.json'])
    await set(key,{keep:true});
  const {version} = await review();
  const before = new Map(CONTROL.objects);
  CONTROL.writes=[];
  const response = await remove({version});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{deleted:true,id:'B'});
  assert.deepEqual(CONTROL.deletes.sort(),['agents/B.json','instance-info/B.json','instances/B.json'].map(key=>root+key));
  assert.equal(CONTROL.writes.length,1);
  assert.match(CONTROL.writes[0],/^cluster\/test\/audit\/registration-/);
  for(const [key,value] of before)
    assert.deepEqual(CONTROL.objects.get(key), CONTROL.deletes.includes(key)?undefined:value,key);
  assert.deepEqual((await status()).instances,[]);
  assert.equal((await remove({version})).status,409);
});

test('deletion validates exact ID, scope, Access and confirmation before writing',async()=>{
  const {env,CONTROL,remove} = await registrationFixture();
  for (const invalid of [{confirm_id:'b'},{confirm_id:undefined},{id:'../B',confirm_id:'../B'},
      {key:root+'control.json'},{version:null},{force:true}])
    assert.equal((await remove(invalid)).status,400);
  assert.equal((await worker.fetch(request(env,deletePath,'POST',{}, {Origin:'https://other.example'}),env)).status,403);
  assert.equal((await worker.fetch(new Request('https://admin.example'+deletePath,{method:'POST'}),env)).status,401);
  assert.deepEqual(CONTROL.writes,[]);
  assert.deepEqual(CONTROL.deletes,[]);
});

test('owner, handover, active work, live or inconsistent observations cannot be deleted',async()=>{
  for (const [key,patch] of [
    ['control.json',{owner:'B'}],['control.json',{operation:{target:'B'}}],
    ['control.json',{phase:'MAINTENANCE'}],['instances/B.json',{reported_at:new Date().toISOString()}],
    ['agents/B.json',{reported_at:new Date().toISOString()}],['agents/B.json',{reported_at:'2099-01-01'}],
    ['instances/B.json',{reported_at:'invalid'}],['instances/B.json',{instance_id:'C'}],
    ['agents/B.json',{cluster_id:'other'}],['instance-info/B.json',{instance_id:'A'}],
    ['agents/B.json',{active_tasks:[{state:'RUNNING'}]}],['agents/B.json',{update:{}}],
    ['commands/B/pending.json',{id:'unclaimed',expires_at:'2020-01-01'}],
  ]) {
    const {CONTROL,set,review,remove} = await registrationFixture();
    await set(key,patch);
    const registration = await review();
    assert.ok(registration.blocked,JSON.stringify(patch));
    assert.equal(registration.version,undefined);
    assert.equal((await remove()).status,409);
    assert.deepEqual(CONTROL.deletes,[]);
  }
});

test('changes after confirmation invalidate deletion including writes during audit',async()=>{
  for (const [key,patch] of [['control.json',{revision:4}],['instance-info/B.json',{name:'new'}],
      ['agents/B.json',{reported_at:'2021-01-01'}],['instances/B.json',{bound_epoch:9}]]) {
    const {CONTROL,set,remove} = await registrationFixture();
    await set(key,patch);
    assert.equal((await remove()).status,409);
    assert.deepEqual(CONTROL.deletes,[]);
  }
  const {CONTROL,set,remove,review} = await registrationFixture();
  const put = CONTROL.put.bind(CONTROL);
  CONTROL.put = async (key,...args) => {
    const result = await put(key,...args);
    if (key.startsWith(root+'audit/')) await set('agents/B.json',{reported_at:new Date().toISOString()});
    return result;
  };
  assert.equal((await remove()).status,409);
  assert.deepEqual(CONTROL.deletes,[]);
  CONTROL.objects.get(root+'instances/B.json').uploaded = new Date();
  CONTROL.objects.delete(root+'agents/B.json');
  assert.match((await review()).blocked,/90 秒/);
});

test('registration deletion refuses inconsistent receipts and reports failed storage as unconfirmed', async()=>{
  const {env,CONTROL,set,command,review,remove} = await registrationFixture();
  await set('commands/B/pending.json',command);
  await finish(env,command);
  await set('commands/B/results/cmd-one.json',{command_sha256:"bad"});
  assert.match((await review()).blocked,/回执/);
  assert.equal((await remove()).status,409);
  assert.deepEqual(CONTROL.deletes,[]);
  await finish(env,command);
  const {version} = await review();
  CONTROL.delete = async()=>{ throw new Error("unavailable"); };
  const response = await remove({version});
  assert.equal(response.status,503);
  assert.match((await response.json()).error,/无法确认登记/);
});

test('controller-only registration is removable and renewed reports are never reported as deleted',async()=>{
  const {CONTROL,set,remove,review} = await registrationFixture();
  for (const key of ['agents/B.json','instance-info/B.json']) CONTROL.objects.delete(root+key);
  const {version} = await review();
  assert.ok(version);
  const del = CONTROL.delete.bind(CONTROL);
  CONTROL.delete = async keys => {
    await del(keys);
    await set('instances/B.json',{schema:1,instance_id:'B',cluster_id:'test',reported_at:new Date().toISOString()});
  };
  assert.equal((await remove({version})).status,409);
  assert.match((await review()).blocked,/90 秒/);
});

const imageHash = x => 'sha256:'+x.repeat(64);
const bridgeRelease = {version:'v0.2611.0',image_digest:imageHash('b')};
function mockRegistry(t) {
  const previous = globalThis.fetch, calls=[];
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async (url,opts)=>{
    if (!String(url).startsWith('https://ghcr.io/')) return previous(url,opts);
    calls.push(url);
    assert.equal(opts.redirect,'manual');
    if (url==='https://ghcr.io/token?service=ghcr.io&scope=repository:xiao0yy/matrix-telegram:pull')
      return Response.json({token:'registry-token'});
    assert.equal(url,'https://ghcr.io/v2/xiao0yy/matrix-telegram/tags/list?n=1000');
    assert.equal(opts.headers.Authorization,'Bearer registry-token');
    return Response.json({name:'xiao0yy/matrix-telegram',tags:[
      'latest','v0.9.0-sha256-'+'c'.repeat(64),'v0.2610.0-sha256-'+'a'.repeat(64),
      'v0.2611.0-sha256-'+'b'.repeat(64),'v0.2612.0-rc1-sha256-'+'d'.repeat(64),
      'v0.2612.0-sha256-'+'d'.repeat(64),'v0.2612.0-sha256-'+'e'.repeat(64),
    ]});
  };
  return calls;
}
const tuwunelRelease={version:'v2.10.0',image_digest:imageHash('b')};
async function imageFixture(action,release,checks,change) {
  const f=await managedFixture(action,{...release,current_image_id:imageHash('1'),...change});
  f.command.expected.owner=f.control.owner='B';
  f.command.bound_epoch=1;
  const agent=await f.CONTROL.value(root+'agents/B.json');
  delete agent.preflight;
  agent.health={instance_id:'B',epoch:1,checked_at:new Date().toISOString(),
    checks};
  const report=await f.CONTROL.value(root+'instances/B.json');
  Object.assign(report,{serving:true,blocked:false,bound_epoch:1});
  await f.CONTROL.set(root+'control.json',f.control);
  await f.CONTROL.set(root+'instances/B.json',report);
  await f.CONTROL.set(root+'agents/B.json',agent);
  f.CONTROL.writes=[];
  return f;
}
const runningImage={container_running:true,image_digest:imageHash('a'),image_id:imageHash('1')};
function bridgeFixture(change={}) {
  return imageFixture('upgrade-bridge',bridgeRelease,{'telegram-bridge':runningImage},change);
}
function tuwunelFixture(change={}) {
  return imageFixture('upgrade-tuwunel',tuwunelRelease,{tuwunel:{...runningImage,version:'v2.9.0'}},change);
}
test('bridge catalog requires Access and lists only unambiguous fixed public digests',async t=>{
  const {env}=await fixture(), calls=mockRegistry(t);
  const path='/api/bridge-releases';
  assert.equal((await worker.fetch(new Request('https://admin.example'+path),env)).status,401);
  assert.deepEqual(calls,[]);
  const r=await worker.fetch(request(env,path),env);
  assert.deepEqual(await r.json(),{releases:[bridgeRelease,{version:'v0.2610.0',image_digest:imageHash('a')},{version:'v0.9.0',image_digest:imageHash('c')}]});
  assert.equal(calls.length,2);
  globalThis.fetch=async()=>{throw Error('private failure');};
  const failed=await worker.fetch(request(env,path),env);
  assert.equal(failed.status,502);
  assert.doesNotMatch(await failed.text(),/private failure|registry-token/);
});
test('GHCR failures identify the stage, reject redirects and keep the credential private',async t=>{
  const {env,CONTROL}=await fixture(), previous=globalThis.fetch;
  t.after(()=>{globalThis.fetch=previous;});
  for (const [step,reply,message] of [
    ['token',Response.redirect('https://other.example/secret'),/匿名授权.*HTTP 302/],
    ['token',new Response('secret',{status:403}),/匿名授权.*HTTP 403/],
    ['token',Response.json({token:''}),/匿名授权.*缺少令牌/],
    ['tags',Response.redirect('https://other.example/secret',307),/镜像标签.*HTTP 307/],
    ['tags',new Response('secret',{status:429}),/镜像标签.*HTTP 429/],
    ['tags',new Response('secret'),/镜像标签.*响应格式/],
    ['tags',Response.json({name:'other',tags:[]}),/镜像标签.*仓库/],
  ]) {
    const calls=[];
    globalThis.fetch=async (url,opts)=>{
      if (String(url).includes('/cdn-cgi/')) return previous(url,opts);
      const token=new URL(url).pathname==='/token';
      calls.push([new URL(url).hostname,opts.redirect,opts.headers.Authorization]);
      return token && step==='tags' ? Response.json({token:'secret'}) : reply;
    };
    const r=await worker.fetch(request(env,'/api/bridge-releases'),env);
    assert.equal(r.status,502);
    const {error}=await r.json();
    assert.match(error,message);
    assert.doesNotMatch(error,/secret|other.example/);
    const expected=[['ghcr.io','manual',undefined]];
    if(step==='tags') expected.push(['ghcr.io','manual','Bearer secret']);
    assert.deepEqual(calls,expected);
  }
  assert.deepEqual(CONTROL.writes,[]);
});

test('a redirect during the final bridge tag check never queues a command',async t=>{
  const f=await bridgeFixture(), previous=globalThis.fetch;
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async url=>new URL(url).pathname==='/token'
    ? Response.json({token:'secret'}) : Response.redirect('https://other.example/');
  await assert.rejects(()=>submit(f.env,f.command),/镜像标签.*HTTP 302/);
  assert.deepEqual(f.CONTROL.writes,[]);
});

test('DNS requests also use workerd manual redirects and never forward credentials',async t=>{
  const {env,CONTROL}=await fixture(), previous=globalThis.fetch,calls=[];
  Object.assign(env,{CF_ZONE_ID:'a'.repeat(32),CF_RECORD_ID:'b'.repeat(32),
    CF_RECORD_NAME:'test.example',CF_DNS_TOKEN:'dns-token'});
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async(url,opts)=>{
    if (String(url).includes('/cdn-cgi/')) return previous(url,opts);
    calls.push([new URL(url).hostname,opts.method,opts.redirect]);
    return Response.redirect('https://other.example/',307);
  };
  const r=await worker.fetch(request(env,'/api/dns'),env);
  assert.equal(r.status,502);
  assert.equal((await r.json()).error,'Cloudflare DNS HTTP 307');
  assert.deepEqual(calls,[['api.cloudflare.com','GET','manual']]);
  assert.deepEqual(CONTROL.writes,[]);
});

test('bridge upgrade rechecks a live owner and exact newer release, only queues one job', async t=>{
  const calls=mockRegistry(t);
  for(const change of [{version:'latest'},{version:'v0.2611.0;echo'},{repo:'other'},{current_image_id:imageHash('4')},{image_digest:imageHash('a')}]){
    const f=await bridgeFixture(change);
    await assert.rejects(()=>submit(f.env,f.command));
    assert.equal(f.CONTROL.writes.length,0);
  }
  const standby=await managedFixture('upgrade-bridge',{...bridgeRelease,current_image_id:imageHash('1')});
  await assert.rejects(()=>submit(standby.env,standby.command));
  for (const change of [{active_tasks:[{action:'backup-now'}]},{health:{checked_at:'2020-01-01'}}]){
    const f=await bridgeFixture(),key=root+'agents/B.json';
    await f.CONTROL.set(key,{...await f.CONTROL.value(key),...change});
    f.CONTROL.writes=[];
    await assert.rejects(()=>submit(f.env,f.command));
    assert.deepEqual(f.CONTROL.writes,[]);
  }
  assert.equal(calls.length,0);
  for(const change of [{image_digest:imageHash('e')},{version:'v0.9.0',image_digest:imageHash('c')}]){
    const f=await bridgeFixture(change);
    await assert.rejects(()=>submit(f.env,f.command),/镜像目录/);
    assert.deepEqual(f.CONTROL.writes,[]);
  }
  const f=await bridgeFixture();
  assert.equal((await submit(f.env,f.command)).submitted,true);
  const queries=calls.length;
  await submit(f.env,f.command);
  assert.equal(calls.length,queries);
  assert.equal(f.CONTROL.writes.length,2);
  assert(f.CONTROL.writes.every(k=>k.startsWith(root+'commands/B/')));
});

function mockTuwunelRegistry(t) {
  const previous=globalThis.fetch, registry={calls:[],fault:''};
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async(url,opts)=>{
    if (!String(url).startsWith('https://ghcr.io/')) return previous(url,opts);
    registry.calls.push(url);
    assert.equal(opts.redirect,'manual');
    const name='matrix-construct/tuwunel';
    if (url==='https://ghcr.io/token?service=ghcr.io&scope=repository:'+name+':pull')
      return Response.json({token:'registry-token'});
    assert.equal(opts.headers.Authorization,'Bearer registry-token');
    const base='https://ghcr.io/v2/'+name+'/';
    if (url===base+'tags/list?n=1000') return Response.json({name,tags:[
      'latest','v2.9.0','v2.10.0','v2.10.0','v2.11.0-beta','v2.8.0','v2.7.0','v2.6.0','v2.5.0',
    ]});
    assert.match(opts.headers.Accept,/application\/vnd\.oci\.image\.index/);
    assert.ok(url.startsWith(base+'manifests/'));
    const tag=url.split('/').pop();
    if (registry.fault==='redirect') return Response.redirect('https://other.example');
    const amd={os:'linux',architecture:'amd64'};
    const manifests=[
      {platform:{...amd,variant:'v3'},digest:imageHash('3')},
      {platform:{os:'linux',architecture:'arm64'},digest:imageHash('4')},
    ];
    if (tag==='v2.10.0' || tag==='v2.9.0') manifests.push({platform:amd,
      digest:imageHash(registry.fault==='changed'?'d':tag==='v2.10.0'?'b':'a')});
    if (registry.fault==='ambiguous') manifests.push({platform:{...amd,variant:'v1'},digest:imageHash('c')});
    const text=JSON.stringify({mediaType:'application/vnd.oci.image.index.v1+json',schemaVersion:2,manifests});
    const sha=registry.fault==='hash'?imageHash('0'):'sha256:'+await sha256(text);
    return new Response(text,{headers:{'Docker-Content-Digest':sha}});
  };
  return registry;
}

test('Tuwunel checks only stable GHCR indexes, authenticates and selects portable linux/amd64 digests',async t=>{
  const {env}=await fixture(), registry=mockTuwunelRegistry(t), path='/api/tuwunel-releases';
  assert.equal((await worker.fetch(new Request('https://admin.example'+path),env)).status,401);
  assert.deepEqual(registry.calls,[]);
  const response=await worker.fetch(request(env,path),env);
  assert.deepEqual(await response.json(),{releases:[tuwunelRelease,{version:'v2.9.0',image_digest:imageHash('a')}]});
  assert.deepEqual(registry.calls.slice(2).map(u=>u.split('/').pop()),['v2.10.0','v2.9.0','v2.8.0','v2.7.0','v2.6.0']);
  for(const fault of ['hash','ambiguous','redirect']) {
    registry.fault=fault;
    const r=await worker.fetch(request(env,path),env);
    assert.equal(r.status,502);
    assert.doesNotMatch(await r.text(),/other.example|registry-token/);
  }
});

test('Tuwunel requires a current serving owner, newer version and matching tag at submission',async t=>{
  const registry=mockTuwunelRegistry(t);
  for(const change of [{version:'v2.8.0'},{version:'v2.9.0'},{version:'latest'},{current_image_id:imageHash('2')},{url:'other'}]){
    const f=await tuwunelFixture(change);
    await assert.rejects(()=>submit(f.env,f.command));
    assert.deepEqual(f.CONTROL.writes,[]);
  }
  for(const mutate of [a=>a.actions=[],a=>a.health.checked_at='2020-01-01',a=>delete a.health.checks.tuwunel.version,
    a=>a.active_tasks=[{action:'upgrade-bridge'}],a=>a.health.checks.tuwunel.container_running=false]){
    const f=await tuwunelFixture(), key=root+'agents/B.json', agent=await f.CONTROL.value(key);
    mutate(agent);
    await f.CONTROL.set(key,agent);
    f.CONTROL.writes=[];
    await assert.rejects(()=>submit(f.env,f.command));
    assert.deepEqual(f.CONTROL.writes,[]);
  }
  const standby=await managedFixture('upgrade-tuwunel',{...tuwunelRelease,current_image_id:imageHash('1')});
  await assert.rejects(()=>submit(standby.env,standby.command));
  assert.equal(registry.calls.length,0);
  registry.fault='changed';
  const f=await tuwunelFixture();
  await assert.rejects(()=>submit(f.env,f.command),/版本或摘要已变化/);
  assert.deepEqual(f.CONTROL.writes,[]);
  registry.fault='';
  assert.equal((await submit(f.env,f.command)).submitted,true);
  const count=registry.calls.length;
  assert.equal(count,6); // Only the reviewed index is checked per submission.
  await submit(f.env,f.command);
  assert.equal(registry.calls.length,count);
  assert.equal(f.CONTROL.writes.length,2);
  assert(f.CONTROL.writes.every(k=>k.startsWith(root+'commands/B/')));
});

test('storage recovery cannot close a service image upgrade',async()=>{
  for (const mode of ['tuwunel-upgrade','bridge-upgrade','maintenance']) {
    const f=await managedFixture('maintenance-recover');
    f.command.expected.owner=f.control.owner='B';
    f.command.expected.phase=f.control.phase='MAINTENANCE';
    f.control.operation={mode,id:'in-progress'};
    const report=await f.CONTROL.value(root+'instances/B.json');
    await f.CONTROL.set(root+'instances/B.json',{...report,serving:false,blocked:true});
    await f.CONTROL.set(root+'control.json',f.control);
    f.CONTROL.writes=[];
    if (mode==='maintenance') assert.equal((await submit(f.env,f.command)).submitted,true);
    else {
      await assert.rejects(()=>submit(f.env,f.command),/存储维护/);
      assert.deepEqual(f.CONTROL.writes,[]);
    }
  }
});

test('catalog reads only the requested page with bounded concurrency and skips unchanged bodies', async () => {
  const {env,CONTROL}=await fixture();
  const points=root+'recovery/v2/points/', tasks=root+'tasks/', retired=root+'recovery/v2/retired/';
  const snapshot=i=>String(i).padStart(64,'0');
  const task=(n,state)=>({schema:1,request:{id:'job'+n,cluster_id:'test',target:'B',action:'backup-now'},
    state,updated_at:new Date(1700000000000+n*1000).toISOString()});
  for(let i=0;i<42;i++){
    const id=snapshot(i), tag=new Date(1700000000000+i*1000);
    await CONTROL.set(points+id+'.json',{protocol:2,point_schema:2,snapshot_id:id,data_time:tag,
      instance_control:{cluster_id:'test',source_instance_id:'B',source_epoch:1},configuration:{secret:'PRIVATE'}});
    await CONTROL.set(tasks+'B/job'+i+'.json',task(i,'RUNNING'));
    CONTROL.objects.get(points+id+'.json').uploaded=tag;
    CONTROL.objects.get(tasks+'B/job'+i+'.json').uploaded=tag;
  }
  CONTROL.writes=[];
  let pending=0, peak=0;
  const lists=[], reads=[], get=CONTROL.get.bind(CONTROL), list=CONTROL.list.bind(CONTROL);
  CONTROL.list=async args=>{
    lists.push(args.prefix);
    const page=await list(args);
    return {...page,objects:page.objects.map(({key})=>{
      const {uploaded,etag}=CONTROL.objects.get(key);
      return {key,uploaded,etag};
    })};
  };
  CONTROL.get=async key=>{
    reads.push(key);
    peak=Math.max(++pending,peak);
    await new Promise(resolve=>setImmediate(resolve));
    pending--;
    return get(key);
  };
  const read=async query=>{
    reads.length=lists.length=peak=0;
    const res=await worker.fetch(request(env,'/api/catalog?limit=20&'+query),env);
    assert.equal(res.status,200);
    const data=await res.json();
    assert.doesNotMatch(JSON.stringify(data),/PRIVATE/);
    return data;
  };
  const first=await read('scope=points');
  assert.deepEqual(lists,[points,retired]);
  assert.equal(peak,4);
  assert.equal(reads.length,20);
  assert.ok(reads.every(k=>k.startsWith(points)));
  assert.equal(first.total_points,42);
  assert.equal(first.tasks,undefined);
  assert.equal(first.points.length,20);
  assert.equal(first.points[0].snapshot_id,snapshot(41));
  assert.match(first.revision,/^[0-9a-f]{64}$/);
  assert.deepEqual(await read('scope=points&known='+first.revision),{revision:first.revision,unchanged:true});
  assert.equal(reads.length,0);
  assert.deepEqual(lists,[points,retired]);
  await CONTROL.set(retired+snapshot(41)+'.json',{});
  CONTROL.writes=[];
  const changed=await read('scope=points&known='+first.revision);
  assert.equal(changed.total_points,41);
  assert.equal(changed.points[0].snapshot_id,snapshot(40));
  assert.notEqual(changed.revision,first.revision);
  const last=await read('scope=points&offset=40');
  assert.equal(reads.length,1);
  assert.equal(last.points[0].snapshot_id,snapshot(0));
  assert.equal(last.points_truncated,false);
  const jobs=await read('scope=tasks');
  assert.deepEqual(lists,[tasks]);
  assert.equal(peak,4);
  assert.equal(reads.length,20);
  assert.equal(jobs.tasks.length,20);
  assert.equal(jobs.points,undefined);
  assert.deepEqual(await read('scope=tasks&known='+jobs.revision),{revision:jobs.revision,unchanged:true});
  assert.equal(reads.length,0);
  const updated=task(41,'SUCCEEDED');
  await CONTROL.set(tasks+'B/job41.json',updated);
  CONTROL.objects.get(tasks+'B/job41.json').uploaded=new Date(updated.updated_at);
  CONTROL.writes=[];
  const fresh=await read('scope=tasks&known='+jobs.revision);
  assert.equal(fresh.tasks[0].state,'SUCCEEDED');
  assert.notEqual(fresh.revision,jobs.revision);
  assert.deepEqual(CONTROL.writes,[]);
  const combined=await read('offset=0');
  assert.equal(combined.points.length,20);
  assert.equal(combined.tasks.length,20);
  assert.equal(peak,4);
});

test('catalog validates scope and page size before listing, and a corrupt point does not block tasks',async()=>{
  const {env,CONTROL}=await fixture();
  const read=query=>worker.fetch(request(env,'/api/catalog?'+query),env);
  let lists=0;
  const list=CONTROL.list.bind(CONTROL);
  CONTROL.list=async args=>{lists++;return list(args);};
  for(const query of ['scope=other','limit=101','limit=0','limit=2.2','offset=NaN','offset=100001'])
    assert.equal((await read(query)).status,400);
  assert.equal(lists,0);
  await CONTROL.set(root+'recovery/v2/points/bad.json',{protocol:2});
  assert.equal((await read('scope=points')).status,502);
  assert.equal((await read('scope=tasks')).status,200);
  assert.equal((await read('offset=0')).status,502);
});
