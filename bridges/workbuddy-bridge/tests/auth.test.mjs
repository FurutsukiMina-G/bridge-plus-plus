import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthManager} from '../src/auth.mjs';
const base=(now)=>({accessToken:'old',refreshToken:'refresh-old',uid:'test-account',domain:'www.workbuddy.cn',expiresAtMs:now+20000,lastRefreshAtMs:now-1000});
async function fixture(t,opts={}){const runtime=await mkdtemp(join(tmpdir(),'wb-auth-'));t.after(()=>rm(runtime,{recursive:true,force:true}));let now=1000000;let live=base(now);let count=0,revision=0;const manager=new AuthManager({runtime,authFile:'test',now:()=>now,readLive:async()=>live,readRevision:async()=>`${runtime}:${revision}`,refresh:async()=>{count++;return {accessToken:`new-${count}`,refreshToken:`refresh-${count}`,expiresInSec:3600};},...opts});return {manager,runtime,setTime:n=>now=n,setLive:c=>{live=c;revision++;},live:()=>live,count:()=>count};}
test('simulated 8-hour lifetime crosses repeated token expiry with one refresh per burst',async t=>{const f=await fixture(t);for(let hour=0;hour<9;hour++){f.setTime(1000000+hour*3600000);const results=await Promise.all(Array.from({length:12},()=>f.manager.get()));assert.equal(new Set(results.map(c=>c.accessToken)).size,1);assert.equal(f.count(),hour+1);}const disk=JSON.parse(await readFile(join(f.runtime,'auth-cache.json'),'utf8'));assert.equal(disk.accessToken,'new-9');});
test('401 recovery refreshes a token even when its advertised expiry is far away',async t=>{const f=await fixture(t);f.setLive({...f.live(),expiresAtMs:9000000});const rejected=await f.manager.get();assert.equal(f.count(),0);assert.equal((await f.manager.recover(rejected)).accessToken,'new-1');});
test('a fresh desktop login is re-read and used without rotating to backups',async t=>{const f=await fixture(t);const old=await f.manager.get();f.setLive({...old,accessToken:'desktop-new',lastRefreshAtMs:2000000});assert.equal((await f.manager.recover(old)).accessToken,'desktop-new');assert.equal(f.count(),1);});
test('restart loads durable token cache when the desktop is unavailable',async t=>{const f=await fixture(t);await f.manager.get();const restarted=new AuthManager({runtime:f.runtime,authFile:'missing',readLive:async()=>null,refresh:async()=>assert.fail('unexpected refresh'),now:()=>1000001});assert.equal((await restarted.get()).accessToken,'new-1');});
test('refresh rejection at expiry is actionable, backs off, and later login recovers',async t=>{let attempts=0;const f=await fixture(t,{refresh:async()=>{attempts++;throw Object.assign(new Error('fixture rejected'),{status:401});}});f.setTime(2000000);await assert.rejects(f.manager.get(),{code:'login_required',evidence:'refresh_failed',login_state:'expired'});await assert.rejects(f.manager.get(),{code:'login_required',evidence:'login_backoff',login_state:'expired'});assert.equal(attempts,1);f.setLive({...f.live(),accessToken:'relogin',expiresAtMs:9000000,lastRefreshAtMs:2000001});assert.equal((await f.manager.get()).accessToken,'relogin');});
test('a confirmed WorkBuddy rejection is shared and an old credential cannot back off a new login',async t=>{
  const runtime=await mkdtemp(join(tmpdir(),'wb-shared-login-'));
  t.after(()=>rm(runtime,{recursive:true,force:true}));
  const now=1_000_000;
  let revision='first-login',live={...base(now),expiresAtMs:9_000_000};
  const manager=new AuthManager({runtime,authFile:'fixture',loginBackoffDir:runtime,now:()=>now,
    readRevision:async()=>revision,readLive:async()=>live,refresh:async()=>assert.fail('unexpected refresh')});
  const credential=await manager.get();
  const rejected=Object.assign(new Error('synthetic credential rejection'),{status:401});
  assert.equal((await manager.noteFailure(rejected,credential)).login_state,'rejected');
  const written=JSON.parse(await readFile(join(runtime,'workbuddy-login.json'),'utf8'));
  assert.deepEqual(written,{revision:'first-login',state:'rejected',until:now+60_000});
  revision='second-login';live={...live,accessToken:'relogin',lastRefreshAtMs:now+1};
  await manager.noteFailure(rejected,credential);
  assert.equal((await manager.get()).accessToken,'relogin');
});
test('an account change cannot silently recover another account request',async t=>{const f=await fixture(t);const old=await f.manager.get();f.setLive({...old,uid:'different',lastRefreshAtMs:3000000});await assert.rejects(f.manager.recover(old),{code:'login_required',evidence:'account_changed',login_state:'rejected'});});
test('status never contains token material',async t=>{const f=await fixture(t);await f.manager.get();const status=JSON.stringify(f.manager.status());assert.ok(!status.includes('new-1'));assert.ok(!status.includes('refresh-1'));assert.match(status,/expiresAt/);});

test('a temporary refresh transport error stays retryable and leaves no login backoff',async t=>{
 const cause=Object.assign(new Error('fixture connect timeout'),{code:'UND_ERR_CONNECT_TIMEOUT'});
 const transient=new TypeError('fetch failed',{cause});let attempts=0;
 const f=await fixture(t,{refresh:async()=>{if(++attempts===1)throw transient;return {accessToken:'retry-success',expiresInSec:3600};}});
 f.setTime(2_000_000);
 await assert.rejects(f.manager.get(),error=>error===transient&&error.cause.code==='UND_ERR_CONNECT_TIMEOUT');
 assert.equal(await f.manager.checkLogin(),await f.manager.login.revision());
 assert.equal((await f.manager.get()).accessToken,'retry-success');
 assert.equal(attempts,2);
});
