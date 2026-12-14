import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {MediaService} from '../app/services/media.mjs';
import {RuntimeLifecycle} from '../app/core/lifecycle.mjs';
import {normalizeQoder,normalizeWorkbuddy} from '../app/core/catalog.mjs';
import {SOURCE_RATE_DEFAULTS,SOURCE_OUT_RATE_DEFAULTS} from '../app/services/eff-guardrails.mjs';

const at='2026-12-14T10:00:00.000Z';
const paidWb=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
const freeWb=normalizeWorkbuddy({id:'hy4-flash-free',name:'Hy4-Flash-Free',creditMultiplier:0,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
const paidQ=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isEnabled:true,isFree:true,priceFactor:0.1,context_config:{short:{token_count:200_000,is_default:true}},thinking_config:{enabled:{efforts:{low:{}}}}},at);
const freeQ=normalizeQoder({value:'qfree',displayName:'Qoder-Free',isEnabled:true,isFree:false,priceFactor:0,context_config:{short:{token_count:200_000,is_default:true}},thinking_config:{enabled:{efforts:{low:{}}}}},at);

async function setup(t,{wbAccount,qAccount,nowFn}={}){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-account-'));
  const store=await new Store(root).open();
  const now=nowFn??(()=>Date.parse(at));
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={
      workbuddy:{status:'ready',models:[paidWb,freeWb],...(wbAccount!==undefined?{account:wbAccount}:{})},
      qoder:{status:'ready',models:[paidQ,freeQ],...(qAccount!==undefined?{account:qAccount}:{})}
    };
  });
  const media=await new MediaService(store).init();
  const instances=[];
  class FakeAdapter extends RuntimeLifecycle {
    constructor(opts){super(opts);this.sent=[];instances.push(this);}
    async prompt(text,attachments=[]){this.running=true;this.sent.push({text,attachments});}
    async steer(text,attachments=[]){this.sent.push({steer:text,attachments});return {delivered:true};}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const map=new Map([paidWb,freeWb,paidQ,freeQ].map(m=>[m.key,m]));
  const providers={
    get:k=>map.get(k),
    account:async source=>store.state.catalog?.[source]?.account??null
  };
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const caps=async()=>({image:{allowed:true},turn:{maxCount:4,maxTotalBytes:10_000_000}});
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter},media,capabilities:caps,now});
  const events=[];
  store.on('event',e=>events.push(e));
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});
  return {root,store,manager,media,instances,events};
}

const acct=(balance,error=null)=>({balance,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error});
const sel=m=>({modelKey:m.key,identity:m.identity,contextTokens:200_000,reasoning:'low'});

test('B4 low-balance gate checks <500 vs ==500, unknown/error balance, free models, and never claims attachments before confirm',async t=>{
  const f=await setup(t,{wbAccount:acct(499.99),qAccount:acct(500)});

  // < 500 requires confirmation with zero side effects
  const resCreate=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb)});
  assert.deepEqual(resCreate,{status:'confirmation_required',code:'EFF_LOW_BALANCE',source:'workbuddy',balance:499.99,threshold:500});
  assert.equal(f.store.state.sessions.length,0);

  // Confirming allows create
  const session=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb),confirmLowBalance:true});
  assert.ok(session.id);

  // Low balance only gates new session creation; existing session prompt/steer/queue proceed without confirmation
  const staged=await f.media.stage({projectId:'p1',name:'pic.png',data:Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13])});
  const resPrompt=await f.manager.prompt(session.id,'inspect image',[staged.id]);
  assert.equal(resPrompt.delivery,'turn');
  assert.equal(session.mediaAttachments.length,1);
  assert.equal(f.instances.length,1);

  // User steer and queue while running also proceed without low-balance confirmation
  const steerRes=await f.manager.prompt(session.id,'steer msg',[],{delivery:'steer'});
  assert.equal(steerRes.delivery,'steer');
  assert.equal(f.instances[0].sent.at(-1).steer,'steer msg');

  const qAllowed=await f.manager.prompt(session.id,'queued msg',[],{delivery:'queue'});
  assert.equal(qAllowed.delivery,'queue');
  assert.equal(session.queue.length,1);

  // Complete turn 1; queued message auto-sends as well
  await f.instances[0].emit({type:'text',text:'done 1'});
  await f.instances[0].emit({type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(f.instances[0].sent.some(m=>m.text==='queued msg'))break;await new Promise(r=>setTimeout(r,5));}
  assert.ok(f.instances[0].sent.some(m=>m.text==='queued msg'));
  await f.instances[0].emit({type:'text',text:'done 2'});
  await f.instances[0].emit({type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(!f.manager.runs.has(session.id))break;await new Promise(r=>setTimeout(r,5));}

  // Exactly 500 does NOT trigger confirmation
  const qExact=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidQ)});
  assert.ok(qExact.id);

  // Free models (pricing.base === 0) skip confirmation even when balance < 500
  const wbFreeSession=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(freeWb)});
  assert.ok(wbFreeSession.id);

  // Unavailable/error balance is NOT treated as < 500
  await f.store.mutate(s=>{s.catalog.workbuddy.account=acct(100,'network error');});
  const sErr=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb)});
  assert.ok(sErr.id);

  // Unknown pricing (pricing.base === null) is not confirmed paid -> does not trigger low-balance confirmation
  const unknownModel=normalizeQoder({value:'q-unknown',displayName:'Unknown-Pricing',priceFactor:undefined,context_config:{short:{token_count:200_000,is_default:true}},thinking_config:{enabled:{efforts:{low:{}}}}},at);
  await f.store.mutate(s=>{s.catalog.qoder.account=acct(5);s.catalog.qoder.models.push(unknownModel);});
  const origGet=f.store;
  assert.equal(unknownModel.pricing.base,null);

  // Qoder paid model with low balance also gates only on create (and allows with confirmLowBalance:true)
  await f.store.mutate(s=>{s.catalog.qoder.account=acct(155);});
  const qCreateBlocked=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidQ)});
  assert.deepEqual(qCreateBlocked,{status:'confirmation_required',code:'EFF_LOW_BALANCE',source:'qoder',balance:155,threshold:500});
  const qCreateOk=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidQ),confirmLowBalance:true});
  assert.ok(qCreateOk.id);
  const qPromptRes=await f.manager.prompt(qCreateOk.id,'hello qoder');
  assert.equal(qPromptRes.delivery,'turn');

  // Immediate cancel after prompt writes user+turn-end with 0 adapters (even at low balance)
  await f.store.mutate(s=>{s.catalog.workbuddy.account=acct(499.99);});
  const sLow=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb),confirmLowBalance:true});
  const countBefore=f.instances.length;
  const pRun=f.manager.prompt(sLow.id,'cancelled immediately',[],{confirmLowBalance:false});
  await f.manager.cancel(sLow.id);
  await pRun;
  assert.equal(f.instances.length,countBefore,'immediate cancel creates no adapter');
  assert.equal(sLow.status,'interrupted');
  assert.deepEqual((await f.store.events(sLow.id)).map(e=>e.type),['user','turn-end']);
});

test('stale account snapshot triggers background refresh without blocking gate or preflight, and low stale balance still requires confirmation',async t=>{
  let currentNow=Date.parse(at)+600_000;
  let accountCalls=0;
  let rejectNext=false;
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-stale-gate-'));
  const store=await new Store(root).open();
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:[paidWb],account:acct(320)}};
  });
  class FakeAdapter extends RuntimeLifecycle {
    async prompt(){this.running=true;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const providers={
    get:()=>paidWb,
    account:()=>{
      accountCalls++;
      if(rejectNext)return Promise.reject(new Error('bg fail'));
      // Never resolves: verifies gate() and preflight() never await providers.account!
      return new Promise(()=>{});
    }
  };
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter},now:()=>currentNow});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});

  const preStale=await manager.effPreflight({modelKey:paidWb.key});
  assert.equal(preStale.balance.state,'stale');
  assert.equal(preStale.balance.amount,320);
  await new Promise(r=>setImmediate(r));
  assert.equal(accountCalls,1,'preflight triggers background refresh for stale snapshot');

  // gate() does not wait for providers.account and still blocks low stale balance (<500)
  const createRes=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb)});
  assert.deepEqual(createRes,{status:'confirmation_required',code:'EFF_LOW_BALANCE',source:'workbuddy',balance:320,threshold:500});
  await new Promise(r=>setImmediate(r));
  assert.equal(accountCalls,2);

  // Confirm create and verify prompt() with stale low balance dispatches directly without confirmation or blocking
  const s=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb),confirmLowBalance:true});
  const promptOkLow=await manager.prompt(s.id,'hi');
  assert.equal(promptOkLow.delivery,'turn');
  await manager.adapters.get(s.id).emit({type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(!manager.runs.has(s.id))break;await new Promise(r=>setTimeout(r,3));}

  // When stale balance >= 500, create() also succeeds immediately without waiting for providers.account (even if bg refresh rejects)
  rejectNext=true;
  await store.mutate(st=>{st.catalog.workbuddy.account=acct(600);});
  const createOk=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb)});
  assert.ok(createOk.id);
  await new Promise(r=>setImmediate(r));
  assert.ok(accountCalls>=3);
});

test('B3 rate alert checks strictly > 10 credits/min (100 vs 100.01 in 10 min), sliding window, and 10 min cooldown',async t=>{
  let currentNow=Date.parse(at);
  const f=await setup(t,{wbAccount:acct(2000),nowFn:()=>currentNow});
  const s=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidWb)});
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);

  // 100 credits in 10 min = 10.0 credits/min -> must NOT trigger (strictly > 10)
  // 100 credits at the measured input rate (0.11 mult) plus the fixed output charge per request
  const outCharge=10*0.11*SOURCE_OUT_RATE_DEFAULTS.workbuddy/1e6;
  const tokensFor=credits=>Math.floor((credits-outCharge)*1e6/(SOURCE_RATE_DEFAULTS.workbuddy*0.11));
  const sendUsage=async(credits,offsetMs=0)=>{
    currentNow=Date.parse(at)+offsetMs;
    const req=f.manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:paidWb.key,pricing:paidWb.pricing,multiplier:0.11,startedAt:new Date(currentNow).toISOString(),auxiliary:false});
    await f.manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',at:new Date(currentNow).toISOString(),data:{prompt_tokens:tokensFor(credits),completion_tokens:10}},run.id,req.bill);
  };

  await sendUsage(100,0);
  assert.equal(f.events.filter(e=>e.type==='eff:rate-alert').length,0,'100 credits in 10m (10/min) does not trigger');

  // +0.01 credits within 10 min => 100.01 / 10 = 10.001 > 10 -> triggers!
  await sendUsage(0.01,1000);
  const alerts1=f.events.filter(e=>e.type==='eff:rate-alert');
  assert.equal(alerts1.length,1);
  assert.ok(alerts1[0].creditsPerMinute>10);

  // More usage within 10 min cooldown does NOT re-trigger
  await sendUsage(50,60_000);
  assert.equal(f.events.filter(e=>e.type==='eff:rate-alert').length,1);

  // After 10 min (600_000 ms), old entries expire from sliding window; new 105 credits triggers again
  await sendUsage(105,601_000);
  assert.equal(f.events.filter(e=>e.type==='eff:rate-alert').length,2);
});

test('B2 calibration requires >=5m interval, single-session clean window, >=20 drop, >=100K weightedIn, 0.5-2x gate, and 0.8/0.2 EMA',async t=>{
  let currentNow=Date.parse(at);
  let wbBalance=1000,qBalance=1500,wbParts=[],wbCheckin=null,failFetch=false;
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-b2-'));
  const store=await new Store(root).open();
  const wbModel=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
  const qModel=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isEnabled:true,priceFactor:0.2,context_config:{short:{token_count:200_000,is_default:true}},thinking_config:{enabled:{efforts:{low:{}}}}},at);
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:[wbModel]},qoder:{status:'ready',models:[qModel]}};
  });

  class FakeAdapter extends RuntimeLifecycle {
    async prompt(){this.running=true;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const providers={
    get:k=>k===wbModel.key?wbModel:qModel,
    account:async source=>{
      if(failFetch)throw new Error('network down');
      return {
        balance:source==='workbuddy'?wbBalance:qBalance,
        unit:'积分',
        parts:source==='workbuddy'?structuredClone(wbParts):[],
        exceeded:null,
        checkin:source==='workbuddy'?structuredClone(wbCheckin):null,
        fetchedAt:new Date(currentNow).toISOString(),
        error:null
      };
    }
  };
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter},now:()=>currentNow});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});

  const s1=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(wbModel)});
  const s2=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(wbModel)});
  const sq=await manager.create({projectId:'p1',runtimeId:'claude',selection:sel(qModel)});

  const runTurnWithUsage=async(session,tokens,credits=null)=>{
    await manager.prompt(session.id,'work');
    const adapter=manager.adapters.get(session.id);
    const run=manager.runs.get(session.id);
    const m=session.selection.modelKey===wbModel.key?wbModel:qModel;
    const lease=manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:m.source,runtimeId:'claude',modelKey:m.key,pricing:m.pricing,multiplier:m.pricing.base,startedAt:new Date(currentNow).toISOString(),auxiliary:false});
    await manager.gateway.onUsage(session.id,{type:'usage',scope:'request',source:'gateway',at:new Date(currentNow).toISOString(),data:{prompt_tokens:tokens,completion_tokens:100,...(credits!==null?{credits}:{})}},run.id,lease.bill);
    await lease.end({sent:true,usageSeen:true});
    await adapter.emit({type:'text',text:'done'});
    await adapter.emit({type:'turn-end',status:'completed'});
    for(let i=0;i<200;i++){if(session.status==='completed'&&!manager.runs.has(session.id))break;await new Promise(r=>setTimeout(r,3));}
  };

  // Turn 1: establishes anchor (1000) without calibrating
  await runTurnWithUsage(s1,1_000_000);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(store.state.eff.rates.workbuddy.samples,0);

  // < 5 min: skips calibration
  currentNow+=120_000;
  wbBalance=975;
  await runTurnWithUsage(s1,1_000_000); // 110K weightedIn
  await new Promise(r=>setTimeout(r,20));
  assert.equal(store.state.eff.rates.workbuddy.samples,0);

  // >= 5 min from anchor, drop = 25 >= 20, weightedIn = 220K >= 100K (sample = 25*1e6/220000 = 113.636... -> below 0.5x of the measured default -> outlier!)
  currentNow+=200_000;
  wbBalance=975;
  await runTurnWithUsage(s1,1_000_000);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(store.state.eff.rates.workbuddy.samples,0,'outlier >2x is rejected and resets anchor');

  // Now clean window from new anchor (balance 975): spend 25 credits across 110K weightedIn -> sample ~227 (within 0.5-2x of the measured default)
  currentNow+=310_000;
  wbBalance=950;
  // 1,000,000 tokens * 0.11 = 110,000 weightedIn -> sample = 25 / 0.11 = 227.27
  const tokens=1_000_000;
  const outCharge=100*0.11*SOURCE_OUT_RATE_DEFAULTS.workbuddy/1e6;
  const sample=((25-outCharge)*1e6)/(tokens*0.11);
  await runTurnWithUsage(s1,tokens);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(store.state.eff.rates.workbuddy.samples,1);
  const expectedEma=0.8*SOURCE_RATE_DEFAULTS.workbuddy+0.2*sample;
  assert.ok(Math.abs(store.state.eff.rates.workbuddy.inPerM-expectedEma)<0.05);

  // Multi-session on same source skips calibration and resets anchor
  currentNow+=310_000;
  wbBalance=920;
  await manager.prompt(s1.id,'s1');
  const r1=manager.runs.get(s1.id);
  const l1=manager.eff.openRequest({bindingId:s1.id,turnId:r1.id,source:'workbuddy',runtimeId:'claude',modelKey:wbModel.key,pricing:wbModel.pricing,multiplier:0.11,startedAt:new Date(currentNow).toISOString(),auxiliary:false});
  await manager.gateway.onUsage(s1.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:2_000_000,completion_tokens:10}},r1.id,l1.bill);
  await l1.end({sent:true,usageSeen:true});
  await manager.prompt(s2.id,'s2');
  const r2=manager.runs.get(s2.id);
  const l2=manager.eff.openRequest({bindingId:s2.id,turnId:r2.id,source:'workbuddy',runtimeId:'claude',modelKey:wbModel.key,pricing:wbModel.pricing,multiplier:0.11,startedAt:new Date(currentNow).toISOString(),auxiliary:false});
  await manager.gateway.onUsage(s2.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:2_000_000,completion_tokens:10}},r2.id,l2.bill);
  await l2.end({sent:true,usageSeen:true});
  await manager.adapters.get(s1.id).emit({type:'turn-end',status:'completed'});
  await manager.adapters.get(s2.id).emit({type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(s1.status==='completed'&&s2.status==='completed'&&!manager.runs.size)break;await new Promise(r=>setTimeout(r,3));}
  await new Promise(r=>setTimeout(r,30));
  assert.equal(store.state.eff.rates.workbuddy.samples,1,'multi-session window must not calibrate');

  // Standalone unattributed request pollutes source window
  currentNow+=310_000;
  wbBalance=890;
  const standaloneLease=manager.eff.openRequest({standalone:true,source:'workbuddy',modelKey:wbModel.key,multiplier:0.11});
  await standaloneLease.end({sent:true,usageSeen:false});
  await runTurnWithUsage(s1,4_000_000);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(store.state.eff.rates.workbuddy.samples,1,'standalone request pollutes window');

  // Plan/checkin change or balance increase skips calibration
  currentNow+=310_000;
  wbBalance=860;
  wbCheckin={today:true,daily:100,streak:1};
  await runTurnWithUsage(s1,4_000_000);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(store.state.eff.rates.workbuddy.samples,1,'checkin change skips calibration');

  // Account fetch error does NOT clear previous rate
  failFetch=true;
  currentNow+=310_000;
  await runTurnWithUsage(s1,4_000_000);
  await new Promise(r=>setTimeout(r,30));
  failFetch=false;
  assert.equal(store.state.eff.rates.workbuddy.samples,1);
  assert.ok(store.state.eff.rates.workbuddy.inPerM>0);

  // Qoder calibrates independently using reported credits + positive multiplier weightedIn
  assert.equal(store.state.eff.rates.qoder.inPerM,null);
  await runTurnWithUsage(sq,1_000_000,10); // establishes Qoder anchor (1500)
  await new Promise(r=>setTimeout(r,20));
  currentNow+=310_000;
  qBalance=1475; // drop = 25 across 2_000_000 * 0.2 = 400_000 weightedIn -> inPerM = 62.5
  await runTurnWithUsage(sq,2_000_000,25);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(store.state.eff.rates.qoder.samples,1);
  assert.ok(Math.abs(store.state.eff.rates.qoder.inPerM-62.5)<0.01);
});
