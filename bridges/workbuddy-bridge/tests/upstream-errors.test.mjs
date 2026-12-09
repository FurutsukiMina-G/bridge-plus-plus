import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BridgeError,publicError} from '../src/errors.mjs';
import {AuthManager} from '../src/auth.mjs';
import {SdkTransport} from '../src/sdk-transport.mjs';
import {createBridge} from '../src/server.mjs';
import {PUBLIC_MODEL} from '../src/protocol.mjs';
const message='429 您的使用量已超出频率限制，将在 2026-11-05 00:06:15 UTC+8 重置，您也可以切换其他模型继续使用。 (request-123,trace-456)';
test('WorkBuddy login and upstream auth errors use one fixed public code and evidence-based wording',()=>{
 for(const [cause,state] of [
  ...['auth_unavailable','login_required','refresh_failed','account_changed','region_changed','workbuddy_auth_rejected','WORKBUDDY_CREDENTIAL_REJECTED'].map(code=>[new BridgeError(502,code,'synthetic-private-text'),code==='auth_unavailable'?'missing':'rejected']),
  [new Error('HTTP 401 synthetic-private-text'),'rejected'],[new Error('Offline user session not found (12153)'),'rejected'],[new Error('Login has expired synthetic-private-text'),'expired'],
 ]){
  const reply=publicError(cause),error=reply.body.error;
  assert.equal(reply.status,503);assert.equal(error.code,'login_required');assert.equal(error.origin,'account');assert.equal(error.login_state,state);assert.equal(error.automatic_retry,false);
  assert.match(error.message,/请打开 WorkBuddy .*登录，然后重试/);assert.doesNotMatch(error.message,/synthetic-private-text/);
 }
 assert.equal(publicError(new Error('Transport closed')).body.error.code,'upstream_failure');
});

test('runtime 401 survives WorkBuddy JSON/SSE, backs off before SDK startup and recovers on file replacement',async t=>{
 const runtime=await mkdtemp(join(tmpdir(),'wb-login-http-'));t.after(()=>rm(runtime,{recursive:true,force:true}));
 const authFile=join(runtime,'desktop-fixture'),info={id:'deepseek-v4.1-flash',name:'DeepSeek Flash',supportsToolCall:true,contextWindow:1000000,maxTokens:32000};
 await writeFile(authFile,'synthetic login marker');
 let calls=0,credential={accessToken:'synthetic-old',uid:'fake',domain:'www.workbuddy.cn',expiresAtMs:Date.now()+3600000};
 const auth=new AuthManager({authFile,runtime,loginBackoffDir:runtime,readLive:async()=>credential,refresh:async()=>assert.fail('unexpected refresh')});
 const transport=new SdkTransport({runtime,cliPath:process.execPath},auth,{run:async function*(){calls++;yield {type:'system',subtype:'init',model:info.id};throw new Error(calls===1?'HTTP 401 synthetic-private-text':'unrelated failure after relogin');}});
 const provider={model:info,ready:async()=>info,chat:(...args)=>transport.chat(...args),status:()=>({}),close:()=>transport.close()};
 const bridge=createBridge({cfg:{concurrency:1,queueLimit:3,timeoutMs:5000,heartbeatMs:100,bodyLimit:100000},provider,key:'fixture-key',instanceId:'fixture',log:async()=>{}});
 await new Promise(r=>bridge.server.listen(0,'127.0.0.1',r));t.after(()=>bridge.close());
 const request=stream=>fetch(`http://127.0.0.1:${bridge.server.address().port}/v1/chat/completions`,{method:'POST',headers:{authorization:'Bearer fixture-key','content-type':'application/json'},body:JSON.stringify({model:PUBLIC_MODEL,stream,messages:[{role:'user',content:'fixture'}]})});
 const first=await request(false),{error}=await first.json();assert.equal(first.status,503);assert.equal(error.login_state,'rejected');
 const raw=await (await request(true)).text(),stream=JSON.parse(raw.split('\n').find(row=>row.startsWith('data: {"error":')).slice(6)).error;
 assert.deepEqual(stream,error);assert.doesNotMatch(raw,/synthetic-private-text|\[DONE\]/);assert.equal(calls,1);
 credential={...credential,accessToken:'synthetic-new',lastRefreshAtMs:Date.now()};await writeFile(authFile,'replacement synthetic login marker');
 const after=await (await request(false)).json();assert.equal(after.error.code,'upstream_failure');assert.equal(calls,2);
});
test('the native hold lane preserves terminal auth evidence and does not open a replacement SDK session',async t=>{
 const runtime=await mkdtemp(join(tmpdir(),'wb-native-login-'));t.after(()=>rm(runtime,{recursive:true,force:true}));
 const model='deepseek-v4.1-flash';let starts=0;
 const transport=new SdkTransport({runtime,cliPath:process.execPath,toolMode:'native',timeoutMs:5000,nativeWarmLimit:0},{get:async()=>({accessToken:'synthetic',uid:'fake',domain:'www.workbuddy.cn'})},{
  run:()=>assert.fail('native hold must not use the replay runtime'),
  createSession:()=>{starts++;return {connect:async()=>{},getAvailableModes:async()=>[],send:async()=>{},close(){},async *stream(){
   yield {type:'system',subtype:'init',model,mcp_servers:[{name:'host',status:'connected'}]};
   yield {type:'result',subtype:'error_during_execution',is_error:true,errors:['Session token expired. synthetic-private-text']};
  }};},
 });
 try{
  const response=await transport.chat({model,messages:[{role:'user',content:'fixture'}],tools:[{type:'function',function:{name:'read',parameters:{type:'object'}}}]},AbortSignal.timeout(5000));
  const raw=await response.text(),error=JSON.parse(raw.split('\n').find(row=>row.startsWith('data: {"error":')).slice(6)).error;
  assert.equal(error.code,'login_required');assert.equal(error.login_state,'expired');assert.equal(starts,1);assert.doesNotMatch(raw,/synthetic-private-text|\[DONE\]/);
 }finally{await transport.close();}
});
test('WorkBuddy rate limit parses status/reset/request IDs and redacts all credential forms',()=>{
 const p=publicError(new Error(message+'\nCookie: private-cookie'));assert.equal(p.status,429);assert.equal(p.body.error.code,'upstream_rate_limited');assert.equal(p.body.error.upstream_status,429);assert.equal(p.body.error.reset_at,'2026-11-05T00:06:15+08:00');assert.equal(p.body.error.request_id,'request-123,trace-456');assert.equal(p.body.error.automatic_retry,false);assert.equal(p.body.error.message,message.replace(/ \(.*\)$/,''));
 for(const secret of ['Bearer fake-bearer','api_key="fake key"','cookie=fake-cookie','token=fake-token','sk-fake-api']){const raw=JSON.stringify(publicError(new Error('upstream failed '+secret)));assert.doesNotMatch(raw,/fake-bearer|fake key|fake-cookie|fake-token|sk-fake-api/);assert.doesNotMatch(raw,/see token-free/);}
 assert.equal(publicError(new Error('503 unavailable')).body.error.reset_at,undefined);assert.equal(publicError(new Error('broken reset UTC+8')).body.error.upstream_status,undefined);
 assert.equal(publicError(new Error('429 将在 2026-02-30 00:06:15 UTC+8 重置')).body.error.reset_at,undefined);assert.equal(publicError(new Error('429 limited (req-123, trace-456)')).body.error.request_id,'req-123, trace-456');
});
test('WorkBuddy SDK and HTTP/SSE preserve a single nonretryable rate limit without paid retry',async t=>{
 const runtime=await mkdtemp(join(tmpdir(),'wb-upstream-errors-'));t.after(()=>rm(runtime,{recursive:true,force:true}));const info={id:'deepseek-v4.1-flash',name:'DeepSeek Flash',supportsToolCall:true,contextWindow:1000000,maxTokens:32000};let calls=0;
 const transport=new SdkTransport({runtime,cliPath:process.execPath},{get:async()=>({accessToken:'fake-access',refreshToken:'fake-refresh',uid:'fake',domain:'www.workbuddy.cn'})},{run:async function*(){calls++;yield {type:'system',subtype:'init',model:info.id};throw new Error(message+'\nfake-access fake-refresh');}});
 const provider={model:info,ready:async()=>info,chat:(...args)=>transport.chat(...args),status:()=>({}),close:()=>transport.close?.()};
 const bridge=createBridge({cfg:{concurrency:1,queueLimit:3,timeoutMs:5000,heartbeatMs:100,bodyLimit:100000},provider,key:'fake-local-key',instanceId:'fixture',log:async()=>{}});await new Promise(r=>bridge.server.listen(0,'127.0.0.1',r));t.after(()=>bridge.close());
 for(const stream of [false,true]){
  const response=await fetch(`http://127.0.0.1:${bridge.server.address().port}/v1/chat/completions`,{method:'POST',headers:{authorization:'Bearer fake-local-key','content-type':'application/json'},body:JSON.stringify({model:PUBLIC_MODEL,messages:[{role:'user',content:'fixture'}],stream})});const raw=await response.text();const e=stream?JSON.parse(raw.split('\n').find(line=>line.startsWith('data: {"error":')).slice(6)).error:JSON.parse(raw).error;
  assert.equal(response.status,stream?200:429);assert.equal(e.code,'upstream_rate_limited');assert.equal(e.automatic_retry,false);assert.equal(e.upstream_status,429);assert.equal(e.reset_at,'2026-11-05T00:06:15+08:00');assert.equal(e.request_id,'request-123,trace-456');assert.equal(e.message,message.replace(/ \(.*\)$/,''));assert.doesNotMatch(raw,/fake-access|fake-refresh|\[DONE\]/);
 }
 assert.equal(calls,2);
});
