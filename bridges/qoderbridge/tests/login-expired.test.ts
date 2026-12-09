import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,utimes,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {AddressInfo} from 'node:net';
import {qoderLogin} from '../src/qoder-login.js';
import {bridgeFailure} from '../src/failures.js';
import {createBridgeServer} from '../src/server.js';
import {nativeConfig} from './native-fake.js';
import {LoginFailure,loginBackoff} from '../src/login-failure.mjs';

test('only the current owned run can turn a bare Transport closed into preflight expiry',async t=>{
  const config=await mkdtemp(join(tmpdir(),'qoder-login-'));
  t.after(()=>rm(config,{recursive:true,force:true}));
  const env={QODERCN_CONFIG_DIR:config,AWB_LOGIN_BACKOFF_DIR:join(config,'backoff')};
  const pid=1234,now=Date.now(),runtime=qoderLogin({auth:{type:'qodercli'},env});
  const makeRun=async(name:string,ppid:number,startedAt:number,log:string)=>{
    const run=join(config,'logs','runs',`${name}-p${pid}`);
    await mkdir(run,{recursive:true});
    await writeFile(join(run,'manifest.json'),JSON.stringify({pid,ppid,started_at:new Date(startedAt).toISOString(),process_role:'main'}));
    await writeFile(join(run,'qodercli.log'),log);
  };
  await runtime.beforeStart();runtime.starting();runtime.processId(pid);
  const expired='ERROR debug.message [sdk-auth] auth_expired: Local login has expired. Do not echo synthetic-private-text.\nWARN process.exiting exit_code=41 reason="auth_error"';
  await makeRun('3-foreign',process.pid+1,Date.now(),expired);
  await makeRun('2-old',process.pid,now-60_000,expired);
  const closed=new Error('Transport closed');
  assert.equal(await runtime.failure(closed),undefined);
  assert.equal(bridgeFailure({requestId:'test',phase:'upstream',accepted:true,cause:closed}).code,'unclassified_failure');
  await makeRun('1-owned',process.pid,Date.now(),expired);
  const failure=await runtime.failure(closed);
  assert.equal(failure?.evidence,'owned_runtime_log');
  assert.equal(failure?.login_state,'expired');assert.match(failure!.message,/登录已过期/);
  assert.doesNotMatch(JSON.stringify(failure!.details()),/synthetic-private-text/);
  await assert.rejects(qoderLogin({auth:{type:'qodercli'},env}).beforeStart(),{code:'login_required',login_state:'expired',evidence:'login_backoff'});
  await mkdir(join(config,'.auth'));await writeFile(join(config,'.auth','user'),'synthetic credential metadata change');
  await qoderLogin({auth:{type:'qodercli'},env}).beforeStart();
});

test('the login backoff expires without a credential file change',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'login-timeout-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.now();
  const gate=loginBackoff({source:'qoder',directory:dir,revision:async()=>dir,now:()=>now});
  await gate.remember(new LoginFailure('qoder','missing','fixture'),await gate.check());
  now+=59_999;await assert.rejects(gate.check(),{code:'login_required',login_state:'missing'});
  now++;assert.equal(await gate.check(),dir);
});

test('the first Qoder expiry after a startup credential touch is shared on disk until relogin',async t=>{
  const config=await mkdtemp(join(tmpdir(),'qoder-login-touch-'));
  t.after(()=>rm(config,{recursive:true,force:true}));
  const directory=join(config,'backoff'),env={QODERCN_CONFIG_DIR:config,AWB_LOGIN_BACKOFF_DIR:directory};
  const authDir=join(config,'.auth'),user=join(authDir,'user'),machine=join(authDir,'machine_id');
  await mkdir(authDir);await writeFile(user,'expired fixture');
  const runtime=qoderLogin({auth:{type:'qodercli'},env});
  await runtime.beforeStart();runtime.starting();
  // Reproduce the metadata change between the bridge's preflight and the SDK's failure.
  await utimes(user,new Date(1_000),new Date(1_000));
  await writeFile(machine,'machine fixture');
  assert.equal((await runtime.failure(new Error('auth_expired')))?.login_state,'expired');

  // A separate module instance has no access to the writer's in-memory entries.
  const isolatedModule=new URL('../src/login-failure.mjs?isolated-reader',import.meta.url).href;
  const {loginBackoff:readerBackoff,loginRevision}=await import(isolatedModule) as typeof import('../src/login-failure.mjs');
  const reader=readerBackoff({source:'qoder',directory,revision:()=>loginRevision([user,machine],'cli')});
  await assert.rejects(reader.check(),{code:'login_required',login_state:'expired',evidence:'login_backoff'});
  await writeFile(user,'new login fixture');
  await reader.check();
});

test('bridge returns fixed HTTP and SSE errors, avoids repeat SDK cold starts, and tries after relogin',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qoder-login-http-'));
  const prior=Object.fromEntries(['QODERCN_CONFIG_DIR','QODER_SDK_AUTH_CONFIG_DIR','AWB_LOGIN_BACKOFF_DIR'].map(key=>[key,process.env[key]]));
  process.env.QODERCN_CONFIG_DIR=dir;delete process.env.QODER_SDK_AUTH_CONFIG_DIR;process.env.AWB_LOGIN_BACKOFF_DIR=join(dir,'backoff');
  t.after(async()=>{for(const [key,value] of Object.entries(prior)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(dir,{recursive:true,force:true});});
  let starts=0;
  const server=await createBridgeServer(nativeConfig(),{key:'fixture',port:0,telemetry:false,reportDir:dir,prewarm:false,startRuntime:async()=>{
    starts++;
    if(starts===1)throw Object.assign(new Error('Local login has expired. synthetic-private-text'),{exitCode:41});
    throw new Error('unrelated synthetic failure after relogin');
  }});
  const request=(stream:boolean)=>fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify({model:'qoder-deepseek-flash',stream,messages:[{role:'user',content:'fixture'}]})});
  try{
    const first=await request(false),{error}=await first.json();
    assert.equal(first.status,503);assert.equal(error.code,'login_required');assert.equal(error.origin,'account');assert.equal(error.login_state,'expired');assert.equal(error.automatic_retry,false);
    const raw=await (await request(true)).text(),stream=JSON.parse(raw.split('\n').find(row=>row.startsWith('data: {"error":'))!.slice(6)).error;
    assert.equal(stream.message,error.message);assert.equal(stream.code,error.code);assert.equal(starts,1);assert.doesNotMatch(raw,/synthetic-private-text|\[DONE\]/);
    await mkdir(join(dir,'.auth'));await writeFile(join(dir,'.auth','user'),'synthetic relogin');
    assert.equal((await (await request(false)).json()).error.code,'unclassified_failure');assert.equal(starts,2);
  }finally{await new Promise<void>(done=>server.close(()=>done()));}
});
