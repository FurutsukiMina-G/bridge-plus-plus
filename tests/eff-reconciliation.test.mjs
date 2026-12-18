import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {Sessions,BUDGET_BALANCE_POLL_MS} from '../app/services/sessions.mjs';
import {RuntimeLifecycle} from '../app/core/lifecycle.mjs';
import {normalizeWorkbuddy,normalizeQoder} from '../app/core/catalog.mjs';
import {accountSignature,validateBalanceWindow,reconcileCreditWindow,compareCredits,BALANCE_FRESH_MS,SETTLEMENT_MIN_MS,SETTLEMENT_MAX_MS} from '../app/services/eff-credits.mjs';

const base=Date.parse('2026-12-18T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const close=(a,b,msg)=>assert.ok(Math.abs(a-b)<1e-8,msg??`${a} != ${b}`);
const mkSnap=(balance,ms,extra={})=>{
  const account={unit:'积分',parts:[],checkin:null,...extra};
  return {
    source:'workbuddy',
    balance,
    unit:account.unit,
    parts:account.parts,
    checkin:account.checkin,
    fetchedAt:iso(ms),
    readStartedAt:iso(ms),
    observedAt:iso(ms),
    error:null,
    accountSignature:accountSignature(account)
  };
};

test('D2-01 single-session complete actual charge and discrepancy warning',()=>{
  const anchor={...mkSnap(5593.16,base),sessionId:'S1',segmentId:null};
  const snapshot=mkSnap(4597.00,base+480000);
  snapshot.observedAt=iso(base+490000);
  const rows=[];
  for(let i=0;i<88;i++)rows.push({requestId:'old-'+i,estimatedCredits:3.511902798,completedAt:iso(base+300000)});
  rows.push({requestId:'old-88',estimatedCredits:3.512037348,completedAt:iso(base+300000)});
  rows.push({requestId:'old-89',estimatedCredits:0,pricing:'unknown',synthetic:true,completedAt:iso(base+300000)});
  rows.push({requestId:'old-90',estimatedCredits:0,pricing:'unknown',synthetic:true,completedAt:iso(base+300000)});
  const validation=validateBalanceWindow({anchor,snapshot,owners:['S1'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:base+500000});
  assert.equal(validation.eligible,true);
  close(validation.dropCredits,996.16);
  const obs=reconcileCreditWindow({anchor,snapshot,rows,nowMs:base+500000,eligible:validation.eligible,reason:validation.reason});
  assert.equal(obs.status,'settled');
  close(obs.actualCredits,996.16);
  close(obs.observedCredits,996.16);
  close(obs.pendingCredits,0);
  close(obs.chargeCredits,996.16);
  close(obs.estimatedCredits,312.559483572);
  assert.equal(obs.coveredRequestIds.length,91);
  assert.equal(obs.reason,null);
  const cmp=compareCredits(obs.estimatedCredits,obs.actualCredits);
  assert.equal(cmp.discrepancyWarning,true);
  assert.equal(cmp.discrepancyDirection,'actual_higher');
  close(cmp.differenceCredits,683.600516428);
  assert.ok(Math.abs(cmp.discrepancyRatio-3.1871053426876053)<1e-6);
});

test('D2-02 delayed settlement windows keep provisional charge and settle after 180 seconds',()=>{
  const T=base+1_000_000;
  const anchor={...mkSnap(1000,base),sessionId:'S1',segmentId:null};
  const rows=[
    {requestId:'m',estimatedCredits:40,completedAt:iso(T-200_000)},
    {requestId:'u',estimatedCredits:30,completedAt:iso(T-100_000)},
    {requestId:'r',estimatedCredits:20,completedAt:iso(T-10_000)}
  ];
  const snap=(balance,readMs,observedMs)=>mkSnap(balance,readMs);
  const s1=snap(940,T-1000);s1.readStartedAt=iso(T);s1.observedAt=iso(T+1000);
  const o1=reconcileCreditWindow({anchor,snapshot:s1,rows,nowMs:T+2000,eligible:true});
  assert.equal(o1.status,'pending');
  close(o1.observedCredits,60);
  close(o1.pendingCredits,30);
  close(o1.chargeCredits,90);
  assert.equal(o1.actualCredits,null);
  close(o1.estimatedCredits,90);
  assert.equal(o1.reason,'settlement_pending');
  assert.ok(o1.settlementExpectedAt);

  const s2=mkSnap(900,T);s2.readStartedAt=iso(T);s2.observedAt=iso(T+1500);
  const o2=reconcileCreditWindow({anchor,snapshot:s2,rows,nowMs:T+2000,eligible:true,previousObservation:o1});
  assert.equal(o2.status,'pending');
  close(o2.observedCredits,100);
  close(o2.pendingCredits,20);
  close(o2.chargeCredits,120);

  const T2=base+1_200_000;
  const s3=mkSnap(895,T2);s3.observedAt=iso(T2+1000);
  const o3=reconcileCreditWindow({anchor,snapshot:s3,rows,previousObservation:o2,nowMs:T2+2000,eligible:true});
  assert.equal(o3.status,'settled');
  close(o3.actualCredits,105);
  close(o3.pendingCredits,0);
  close(o3.chargeCredits,105);
  assert.equal(o3.coveredRequestIds.length,3);
});

test('D2 boundary: T is snapshot readStartedAt and exact 60/180 second boundaries group correctly',()=>{
  const T=base+1_000_000;
  const anchor={...mkSnap(1000,base),sessionId:'S1',segmentId:null};
  const mkSnapAt=balance=>{const s=mkSnap(balance,T);s.readStartedAt=iso(T);s.observedAt=iso(T+1000);return s;};
  const obs=raw=>reconcileCreditWindow({anchor,snapshot:mkSnapAt(1000-raw),rows:raw.rows,nowMs:T+2000,eligible:true});
  const single=(completedAt,estimate=10,D=5)=>reconcileCreditWindow({
    anchor,
    snapshot:mkSnapAt(995),
    rows:[{requestId:'r',estimatedCredits:estimate,completedAt:iso(completedAt)}],
    previousObservation:{status:'pending',asOf:iso(T+1000)},
    nowMs:T+2000,
    eligible:true
  });
  const mature=single(T-180000);
  assert.equal(mature.status,'pending');
  assert.equal(mature.pendingCredits,0);
  close(mature.chargeCredits,10);
  const u1=single(T-179999);
  close(u1.pendingCredits,5);
  close(u1.chargeCredits,10);
  const u2=single(T-60000);
  close(u2.pendingCredits,5);
  close(u2.chargeCredits,10);
  const recent=single(T-59999);
  close(recent.pendingCredits,10);
  close(recent.chargeCredits,15);

  const rows=[
    {requestId:'m',estimatedCredits:10,completedAt:iso(T-180000)},
    {requestId:'u1',estimatedCredits:20,completedAt:iso(T-179999)},
    {requestId:'u2',estimatedCredits:30,completedAt:iso(T-60000)},
    {requestId:'r',estimatedCredits:40,completedAt:iso(T-59999)}
  ];
  const combined=reconcileCreditWindow({anchor,snapshot:mkSnapAt(930),rows,nowMs:T+2000,eligible:true});
  assert.equal(combined.status,'pending');
  close(combined.observedCredits,70);
  close(combined.pendingCredits,40);
  close(combined.chargeCredits,110);
  close(obs({rows}).estimatedCredits,100);
});

test('D2-03 unchanged balance keeps estimates until explicitly free or a new positive snapshot arrives',()=>{
  const T=base+1_000_000;
  const anchor={...mkSnap(1000,base),sessionId:'S1',segmentId:null};
  const recent=[{requestId:'a',estimatedCredits:90,pricing:'estimate',completedAt:iso(T-10_000)}];
  const s1=mkSnap(1000,T);s1.observedAt=iso(T+1000);
  const pendingRecent=reconcileCreditWindow({anchor,snapshot:s1,rows:recent,nowMs:T+2000,eligible:true});
  assert.equal(pendingRecent.status,'pending');
  close(pendingRecent.chargeCredits,90);
  assert.equal(pendingRecent.actualCredits,null);

  const mature=[{requestId:'b',estimatedCredits:90,pricing:'estimate',completedAt:iso(T-200_000)}];
  const first=reconcileCreditWindow({anchor,snapshot:s1,rows:mature,nowMs:T+2000,eligible:true});
  assert.equal(first.status,'pending');
  close(first.chargeCredits,90);
  const noNewBalance=reconcileCreditWindow({anchor,snapshot:s1,rows:mature,nowMs:T+200_000,eligible:true,previousObservation:first});
  assert.equal(noNewBalance.status,'pending');
  close(noNewBalance.chargeCredits,90);
  assert.equal(noNewBalance.actualCredits,null);

  const T2=base+1_200_000;
  const s2=mkSnap(1000,T2);s2.observedAt=iso(T2+1000);
  const stillPaid=reconcileCreditWindow({anchor,snapshot:s2,rows:mature,nowMs:T2+2000,eligible:true,previousObservation:first});
  assert.equal(stillPaid.status,'pending');
  close(stillPaid.chargeCredits,90);
  assert.equal(stillPaid.actualCredits,null);

  const freeRows=[{requestId:'f',estimatedCredits:0,pricing:'free',multiplier:0,completedAt:iso(T-200_000)}];
  const freeObs=reconcileCreditWindow({anchor,snapshot:s2,rows:freeRows,nowMs:T2+2000,eligible:true,previousObservation:first});
  assert.equal(freeObs.status,'settled');
  close(freeObs.actualCredits,0);
  close(freeObs.chargeCredits,0);
  assert.equal(freeObs.pendingCredits,0);
});

test('D2-04 concurrent same-source sessions fall back to estimates with concurrent_sessions',()=>{
  const anchor={...mkSnap(1000,base),sessionId:null,segmentId:null};
  const snapshot=mkSnap(850,base+400000);
  const invalid=validateBalanceWindow({anchor,snapshot,owners:['S1','S2'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:base+500000});
  assert.equal(invalid.eligible,false);
  assert.equal(invalid.reason,'concurrent_sessions');
  const s1=reconcileCreditWindow({anchor,snapshot,rows:[{requestId:'s1',estimatedCredits:40,completedAt:iso(base+300000)}],nowMs:base+500000,eligible:false,reason:invalid.reason});
  const s2=reconcileCreditWindow({anchor,snapshot,rows:[{requestId:'s2',estimatedCredits:70,completedAt:iso(base+300000)}],nowMs:base+500000,eligible:false,reason:invalid.reason});
  assert.equal(s1.status,'unavailable');
  assert.equal(s2.status,'unavailable');
  assert.equal(s1.actualCredits,null);
  assert.equal(s2.actualCredits,null);
  assert.equal(s1.reason,'concurrent_sessions');
  assert.equal(s2.reason,'concurrent_sessions');
  close(s1.estimatedCredits,40);
  close(s2.estimatedCredits,70);
  const prev=validateBalanceWindow({anchor:{...anchor,sessionId:'S1'},snapshot,owners:['S1'],pollutedReasons:new Set(),previousPending:true,segmentIds:[null],nowMs:base+500000});
  assert.equal(prev.eligible,false);
  assert.equal(prev.reason,'previous_session_pending');
});

test('D2-07 account signature changes invalidate windows while remaining and ordering do not',()=>{
  const t0=base;
  const anchor=mkSnap(1000,t0,{parts:[{label:'包A',remaining:500,total:1000,expiresAt:iso(t0+10_000_000)}],checkin:{today:true,daily:10,streak:2}});
  const snapshot=mkSnap(900,t0+100_000,{parts:[{label:'包A',remaining:400,total:1000,expiresAt:iso(t0+10_000_000)}],checkin:{today:true,daily:10,streak:2}});
  snapshot.readStartedAt=iso(t0+50_000);
  const check=(a,s,expected)=>{const r=validateBalanceWindow({anchor:a,snapshot:s,owners:['S1'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:t0+200_000});assert.equal(r.eligible,expected?.eligible??false);if(expected?.reason)assert.equal(r.reason,expected.reason);return r;};
  check(anchor,snapshot,{eligible:true});
  const higher={...snapshot,balance:1100};
  check(anchor,higher,{reason:'balance_increased'});
  const totalChanged={...snapshot,parts:[{label:'包A',remaining:400,total:1200,expiresAt:iso(t0+10_000_000)}]};
  check(anchor,totalChanged,{reason:'account_changed'});
  const expiresChanged={...snapshot,parts:[{label:'包A',remaining:400,total:1000,expiresAt:iso(t0+20_000_000)}]};
  check(anchor,expiresChanged,{reason:'account_changed'});
  const checkinChanged={...snapshot,checkin:{today:false,daily:10,streak:2}};
  check(anchor,checkinChanged,{reason:'account_changed'});
  const expiring={...snapshot,parts:[{label:'包A',remaining:400,total:1000,expiresAt:iso(t0+75_000)}]};
  const expAnchor={...anchor,parts:[{label:'包A',remaining:500,total:1000,expiresAt:iso(t0+75_000)}]};
  check(expAnchor,expiring,{reason:'account_changed'});
  const remainingOnly={...snapshot,parts:[{label:'包A',remaining:200,total:1000,expiresAt:iso(t0+10_000_000)}]};
  check(anchor,remainingOnly,{eligible:true});
  const multi=[
    {label:'包B',remaining:50,total:200,expiresAt:iso(t0+20_000_000)},
    {label:'包A',remaining:400,total:1000,expiresAt:iso(t0+10_000_000)}
  ];
  const anchorMulti={...anchor,parts:[...anchor.parts,{label:'包B',remaining:60,total:200,expiresAt:iso(t0+20_000_000)}]};
  const sortedOnly={...snapshot,parts:multi};
  check(anchorMulti,sortedOnly,{eligible:true});
  assert.equal(accountSignature({parts:[...multi]}),accountSignature({parts:multi}));
  const future=validateBalanceWindow({anchor,snapshot:{...snapshot,observedAt:iso(t0+999_000)},owners:['S1'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:t0+200_000});
  assert.equal(future.eligible,false);
  assert.equal(future.reason,'non_monotonic_snapshot');
  const badNumber=validateBalanceWindow({anchor,snapshot:{...snapshot,balance:Number.NaN},owners:['S1'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:t0+200_000});
  assert.equal(badNumber.eligible,false);
  const wrongSnapshot=validateBalanceWindow({anchor,snapshot:{...snapshot,error:'fail'},owners:['S1'],pollutedReasons:new Set(),previousPending:false,segmentIds:[null],nowMs:t0+200_000});
  assert.equal(wrongSnapshot.eligible,false);
  const polluted=validateBalanceWindow({anchor,snapshot,owners:['S1'],pollutedReasons:new Set(['unattributed_request']),previousPending:false,segmentIds:[null],nowMs:t0+200_000});
  assert.equal(polluted.eligible,false);
  assert.equal(polluted.reason,'unattributed_request');
});

test('D2-08 multiple open snapshots replace rather than accumulate',()=>{
  const anchor={...mkSnap(5593.16,base),sessionId:'S1',segmentId:null};
  const rows=[{requestId:'r1',estimatedCredits:300,completedAt:iso(base+100_000)}];
  const s1=mkSnap(5100,base+200_000);s1.observedAt=iso(base+200_100);
  const o1=reconcileCreditWindow({anchor,snapshot:s1,rows,nowMs:base+210_000,eligible:true});
  assert.equal(o1.status,'pending');
  close(o1.observedCredits,493.16);
  const s2=mkSnap(4597,base+400_000);s2.observedAt=iso(base+400_100);
  const o2=reconcileCreditWindow({anchor,snapshot:s2,rows,previousObservation:o1,nowMs:base+410_000,eligible:true});
  assert.equal(o2.status,'settled');
  close(o2.observedCredits,996.16);
  close(o2.actualCredits,996.16);
  const repeat=reconcileCreditWindow({anchor,snapshot:s2,rows,previousObservation:o2,nowMs:base+420_000,eligible:true});
  close(repeat.observedCredits,996.16);
  close(repeat.actualCredits,996.16);
});

test('D2-12 discrepancy comparison boundaries',()=>{
  const table=[
    [100,150,false],
    [100,150.01,true],
    [150.01,100,true],
    [0,10,true],
    [10,0,true],
    [0,0,false],
    [null,100,false],
    [100,null,false]
  ];
  for(const [e,a,warn] of table){
    const r=compareCredits(e,a);
    assert.equal(r.discrepancyWarning,warn,`${e}/${a}`);
    if(e===100&&a===150)assert.equal(r.discrepancyRatio,1.5);
    if(e===0&&a===10)assert.equal(r.discrepancyRatio,null);
    if(e===null)assert.equal(r.differenceCredits,null);
    if(Number.isFinite(r.discrepancyRatio))assert.ok(Number.isFinite(r.discrepancyRatio));
  }
});

async function setupRecon(t,{budgetCredits=null,extraModels=[],model=null,nowStart=base}={}){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-recon-'));
  const store=await new Store(root).open();
  const wbModel=model??normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},iso(nowStart));
  const models=[wbModel,...extraModels];
  const byKey=new Map(models.map(m=>[m.key,m]));
  const clock={now:nowStart};
  const timers=[];
  const setTimer=(fn,delay)=>{const handle={fn,due:clock.now+delay,cancelled:false};timers.push(handle);return handle;};
  const clearTimer=handle=>{if(handle)handle.cancelled=true;};
  let accountValue={balance:1000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:iso(nowStart),error:null};
  let accountImpl=null;
  const calls={count:0,times:[]};
  const providers={
    get:key=>{const m=byKey.get(key);if(!m)throw new Error('Model not found: '+key);return m;},
    account:async(source,opts={})=>{
      calls.count++;
      calls.times.push(clock.now);
      if(accountImpl)return accountImpl(source,opts);
      return {...accountValue,fetchedAt:iso(clock.now)};
    }
  };
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:models.filter(m=>m.source==='workbuddy'),account:{...accountValue}}};
    const qoder=models.filter(m=>m.source==='qoder');
    if(qoder.length)s.catalog.qoder={status:'ready',models:qoder,account:null};
  });
  class FakeAdapter extends RuntimeLifecycle{
    async prompt(){this.running=true;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter},now:()=>clock.now,setTimer,clearTimer});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});
  const createSession=async({budget=budgetCredits,modelKey=wbModel.key}={})=>{
    const m=byKey.get(modelKey);
    const selection={modelKey:m.key,identity:m.identity,...(m.source==='workbuddy'?{contextTokens:m.contextMaximum,reasoning:'high'}:{})};
    return manager.create({projectId:'p1',runtimeId:'claude',selection,...(budget!==null?{budgetCredits:budget}:{})});
  };
  const observe=async(balance,atMs,extra={})=>{
    const account={balance,unit:'积分',parts:extra.parts??[],exceeded:null,checkin:extra.checkin??null,fetchedAt:iso(atMs),error:extra.error??null};
    return manager.eff.observeAccountSnapshot({
      source:'workbuddy',account,
      readStartedAt:iso(extra.readStartedAt??atMs),
      observedAt:iso(extra.observedAt??atMs),
      origin:'account'
    });
  };
  const sendRequest=async(session,run,{credits=10,auxiliary=false,bindingId=session.id,turnId=run.id,reportKind=null,standalone=false}={})=>{
    const m=byKey.get(session.selection.modelKey);
    const lease=manager.eff.openRequest({
      bindingId,turnId,source:'workbuddy',runtimeId:'claude',modelKey:m.key,pricing:m.pricing,
      multiplier:m.pricing?.base??null,startedAt:iso(clock.now),auxiliary,reportKind,standalone
    });
    lease.markSent();
    if(!standalone){
      const event={type:'usage',scope:'request',source:'gateway',at:iso(clock.now),data:{prompt_tokens:1000,completion_tokens:100,credits,auxiliary}};
      const targetSession=session;
      await manager.gateway.onUsage(targetSession.id,event,turnId,lease.bill);
    }
    await lease.end({sent:true,usageSeen:true});
    return lease.bill.requestId;
  };
  const advance=async ms=>{
    const target=clock.now+ms;
    for(let guard=0;guard<10000;guard++){
      const next=timers.filter(item=>!item.cancelled&&item.due<=target).sort((a,b)=>a.due-b.due)[0];
      if(!next)break;
      next.cancelled=true;
      clock.now=next.due;
      next.fn();
      await new Promise(resolve=>setImmediate(resolve));
      await new Promise(resolve=>setImmediate(resolve));
    }
    if(clock.now<target)clock.now=target;
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setImmediate(resolve));
  };
  const until=async(fn,label='fixture')=>{
    for(let i=0;i<400;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,2));}
    throw new Error('timeout: '+label);
  };
  return {
    root,store,manager,providers,calls,clock,timers,models,byKey,wbModel,
    createSession,observe,sendRequest,advance,until,
    setClock(ms){clock.now=ms;},
    setAccount(value){accountValue={...accountValue,...value};},
    setAccountImpl(fn){accountImpl=fn;}
  };
}

test('D2-04 integration: two budgeted same-source sessions keep estimate budget and no actual attribution',async t=>{
  const f=await setupRecon(t);
  const s1=await f.createSession({budget:1000});
  const s2=await f.createSession({budget:1000});
  await f.observe(1000,base);
  await f.manager.prompt(s1.id,'go');
  await f.manager.prompt(s2.id,'go');
  const r1=f.manager.runs.get(s1.id),r2=f.manager.runs.get(s2.id);
  await f.sendRequest(s1,r1,{credits:40});
  await f.sendRequest(s2,r2,{credits:70});
  f.setClock(base+400000);
  const result=await f.observe(850,base+400000);
  assert.equal(result.accepted,true);
  assert.equal(result.observation.status,'unavailable');
  assert.equal(result.observation.reason,'concurrent_sessions');
  const b1=f.manager.eff.budgetView(s1),b2=f.manager.eff.budgetView(s2);
  close(b1.budgetUsedCredits,40);
  close(b2.budgetUsedCredits,70);
  assert.equal(b1.actualCredits,null);
  assert.equal(b2.actualCredits,null);
  assert.equal(b1.reason,'concurrent_sessions');
  assert.equal(b2.reason,'concurrent_sessions');
});

test('D2-05 different-source parallel Qoder run does not pollute WorkBuddy window',async t=>{
  const qoder=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isEnabled:true,priceFactor:0.2,context_config:{short:{token_count:200000,is_default:true}},thinking_config:{enabled:{efforts:{low:{}}}}},iso(base));
  const f=await setupRecon(t,{extraModels:[qoder]});
  const s1=await f.createSession();
  const sq=await f.createSession({modelKey:qoder.key});
  await f.observe(1000,base);
  await f.manager.prompt(s1.id,'go');
  await f.manager.prompt(sq.id,'go qoder');
  const run=f.manager.runs.get(s1.id);
  await f.sendRequest(s1,run,{credits:100});
  f.setClock(base+400000);
  const result=await f.observe(900,base+400000);
  assert.equal(result.observation.status,'settled');
  close(result.observation.actualCredits,100);
  const b1=f.manager.eff.budgetView(s1);
  close(b1.actualCredits,100);
  assert.equal(sq.eff.estimatedCredits,0);
});

test('D2-06 auxiliary requests stay with parent session; standalone requests pollute the window',async t=>{
  const f=await setupRecon(t);
  const s=await f.createSession();
  await f.observe(1000,base);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  const ids=[];
  ids.push(await f.sendRequest(s,run,{credits:40}));
  ids.push(await f.sendRequest(s,run,{credits:20,auxiliary:true,reportKind:'bridge_review'}));
  ids.push(await f.sendRequest(s,run,{credits:10,auxiliary:true,bindingId:'rules-'+s.id,reportKind:'bridge_rules'}));
  f.setClock(base+400000);
  const settled=await f.observe(930,base+400000);
  assert.equal(settled.observation.status,'settled');
  close(settled.observation.actualCredits,70);
  const rec=s.eff.reconciliation;
  assert.equal(rec.closedWindows.length,1);
  close(rec.closedWindows[0].actualCredits,70);
  for(const id of ids)assert.ok(rec.closedWindows[0].requestIds.includes(id));

  const lease=f.manager.eff.openRequest({
    bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:f.wbModel.key,pricing:f.wbModel.pricing,
    multiplier:0.11,startedAt:iso(f.clock.now),standalone:true,auxiliary:false
  });
  lease.markSent();
  f.setClock(base+600000);
  const polluted=await f.observe(900,base+600000);
  assert.equal(polluted.observation.status,'unavailable');
  assert.equal(polluted.observation.reason,'unattributed_request');
  const view=f.manager.eff.budgetView(s);
  close(view.actualCredits,70);
  close(view.budgetUsedCredits,70);
  assert.equal(view.reason,'unattributed_request');
  assert.equal(rec.closedWindows.length,1);
});

test('D2-08 integration: repeated and late snapshots do not double count or roll back',async t=>{
  const f=await setupRecon(t);
  const s=await f.createSession();
  await f.observe(5593.16,base);
  f.setClock(base+100000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  await f.sendRequest(s,run,{credits:300});
  f.setClock(base+200100);
  const first=await f.observe(5100,base+200100,{readStartedAt:base+200000,observedAt:base+200100});
  assert.equal(first.observation.status,'pending');
  close(first.observation.observedCredits,493.16);
  assert.equal(f.manager.eff.budgetView(s).actualCredits,null);
  f.setClock(base+400100);
  const second=await f.observe(4597,base+400100,{readStartedAt:base+400000,observedAt:base+400100});
  assert.equal(second.observation.status,'settled');
  close(second.observation.actualCredits,996.16);
  close(f.manager.eff.budgetView(s).actualCredits,996.16);
  const repeat=await f.observe(4597,base+400100,{readStartedAt:base+400000,observedAt:base+400100});
  assert.equal(repeat.accepted,false);
  close(f.manager.eff.budgetView(s).actualCredits,996.16);
  const older=await f.observe(5100,base+200100,{readStartedAt:base+200000,observedAt:base+200100});
  assert.equal(older.accepted,false);
  close(f.manager.eff.budgetView(s).actualCredits,996.16);
});

test('D2-09 integration: one window covering two turns attributes actual only at session level',async t=>{
  const f=await setupRecon(t);
  const s=await f.createSession();
  await f.observe(1000,base);
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'turn 1');
  const run1=f.manager.runs.get(s.id);
  await f.sendRequest(s,run1,{credits:100});
  run1.terminal=true;
  f.manager.runs.delete(s.id);
  f.manager.eff.noteRunFinished(s,run1);
  const adapter=run1.adapter;
  const run2={...run1,id:'turn-2',terminal:false,events:Promise.resolve(),approvals:new Set(),stats:{requests:0,failedRequests:0,corrections:0},endedNativeTurns:new Set(),startSelection:run1.startSelection};
  f.manager.runs.set(s.id,run2);
  f.manager.eff.noteRunStarted(s,run2);
  f.setClock(base+2000);
  await f.sendRequest(s,run2,{credits:100});
  run2.terminal=true;
  f.manager.runs.delete(s.id);
  f.manager.eff.noteRunFinished(s,run2);
  f.setClock(base+300000);
  const result=await f.observe(800,base+300000);
  assert.equal(result.observation.status,'settled');
  close(result.observation.actualCredits,200);
  const rec=s.eff.reconciliation;
  assert.equal(rec.closedWindows.length,1);
  close(rec.closedWindows[0].actualCredits,200);
  assert.deepEqual([...rec.closedWindows[0].turnIds].sort(),[run1.id,run2.id].sort());
  close(f.manager.eff.budgetView(s).actualCredits,200);
  assert.ok(adapter);
});

test('D2-10 polling: active budgeted WorkBuddy run reads every 300000ms once per source and stops after run ends',async t=>{
  const f0=await setupRecon(t);
  const noBudget=await f0.createSession();
  await f0.manager.prompt(noBudget.id,'no budget');
  f0.calls.count=0;
  await f0.advance(900000);
  assert.equal(f0.calls.count,0,'no budget or idle run adds no balance calls');
  const noBudgetRun=f0.manager.runs.get(noBudget.id);
  noBudgetRun.terminal=true;
  f0.manager.runs.delete(noBudget.id);
  f0.manager.eff.noteRunFinished(noBudget,noBudgetRun);

  const idleBudget=await f0.createSession({budget:1000});
  f0.calls.count=0;
  await f0.advance(900000);
  assert.equal(f0.calls.count,0,'budget without active run adds no balance calls');
  assert.ok(idleBudget.id);

  const f=await setupRecon(t);
  const s=await f.createSession({budget:3000});
  await f.manager.prompt(s.id,'budgeted');
  f.calls.count=0;
  await f.advance(900000);
  assert.equal(f.calls.count,3,'15 minutes with active budgeted run reads 3 times');
  const run=f.manager.runs.get(s.id);
  await f.manager.receive(s,run.adapter,{type:'turn-end',status:'completed'});
  await f.until(()=>s.status==='completed'&&!f.manager.runs.has(s.id),'turn finish');
  await f.advance(0);
  f.calls.count=0;
  await f.advance(900000);
  assert.equal(f.calls.count,0,'ended run stops polling');

  const f2=await setupRecon(t);
  const a=await f2.createSession({budget:3000});
  const b=await f2.createSession({budget:3000});
  await f2.manager.prompt(a.id,'a');
  await f2.manager.prompt(b.id,'b');
  f2.calls.count=0;
  await f2.advance(900000);
  assert.equal(f2.calls.count,3,'two same-source budgeted sessions share one timer');
  assert.equal(f2.manager.budgetPollTimers.size,1);

  const f3=await setupRecon(t);
  const c=await f3.createSession({budget:3000});
  await f3.manager.prompt(c.id,'skip');
  await f3.advance(100000);
  const recent={balance:1000,unit:'积分',parts:[],checkin:null,fetchedAt:iso(f3.clock.now),error:null};
  f3.manager.noteAccountSnapshotSeen({source:'workbuddy',account:recent,readStartedAt:iso(f3.clock.now),observedAt:iso(f3.clock.now),origin:'account'});
  f3.calls.count=0;f3.calls.times.length=0;
  await f3.advance(800000);
  assert.equal(f3.calls.count,2,'recent read within 300000ms skips one tick');
  assert.deepEqual(f3.calls.times,[base+400000,base+700000]);

  const f4=await setupRecon(t);
  const d=await f4.createSession({budget:3000});
  let resolveRead=null;
  f4.setAccountImpl(()=>new Promise(resolve=>{resolveRead=resolve;}));
  await f4.manager.prompt(d.id,'inflight');
  f4.calls.count=0;
  await f4.advance(300000);
  assert.equal(f4.calls.count,1);
  await f4.advance(300000);
  assert.equal(f4.calls.count,1,'unfinished read is not overlapped');
  resolveRead({balance:1000,unit:'积分',parts:[],checkin:null,fetchedAt:iso(f4.clock.now),error:null});
  await f4.advance(0);
  await f4.advance(300000);
  assert.equal(f4.calls.count,2);

  const f5=await setupRecon(t);
  const e=await f5.createSession({budget:3000});
  f5.setAccountImpl(()=>{f5.clock.now+=2000;return{balance:1000,unit:'积分',parts:[],checkin:null,fetchedAt:iso(f5.clock.now),error:null};});
  await f5.manager.prompt(e.id,'slow read');
  f5.calls.count=0;f5.calls.times.length=0;
  await f5.advance(900000);
  assert.equal(f5.calls.count,3,'2s read duration still reads 3 times in 15 minutes');
  assert.deepEqual(f5.calls.times,[base+300000,base+600000,base+900000]);

  const f6=await setupRecon(t);
  const g=await f6.createSession({budget:3000});
  await f6.manager.prompt(g.id,'recent other channel');
  await f6.advance(100000);
  const seen={balance:1000,unit:'积分',parts:[],checkin:null,fetchedAt:iso(f6.clock.now),error:null};
  f6.manager.noteAccountSnapshotSeen({source:'workbuddy',account:seen,readStartedAt:iso(f6.clock.now),observedAt:iso(f6.clock.now+1000),origin:'account'});
  f6.calls.count=0;f6.calls.times.length=0;
  await f6.advance(500000);
  assert.equal(f6.calls.count,1);
  assert.equal(f6.calls.times[0],base+400000,'skip reschedules to last read + 300000ms');

  const f7=await setupRecon(t);
  const h=await f7.createSession();
  h.eff.budget={grantedCredits:100,blockedTurnId:null};
  await f7.manager.prompt(h.id,'budget object without limit');
  f7.calls.count=0;
  await f7.advance(900000);
  assert.equal(f7.calls.count,0,'budget object without finite positive limitCredits does not poll');
});

test('D2-11 integration: later unexplained balance drop is not appended to a closed window or calibrated',async t=>{
  const f=await setupRecon(t);
  const s=await f.createSession();
  await f.observe(5593.16,base);
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  await f.sendRequest(s,run,{credits:312.559483572});
  run.terminal=true;
  f.manager.runs.delete(s.id);
  f.manager.eff.noteRunFinished(s,run);
  f.setClock(base+300000);
  const closed=await f.observe(4597,base+300000);
  assert.equal(closed.observation.status,'settled');
  close(closed.observation.actualCredits,996.16);
  const before=f.manager.eff.budgetView(s);
  close(before.actualCredits,996.16);
  close(before.observedCredits,996.16);
  f.setClock(base+600000);
  const later=await f.observe(4562.26,base+600000);
  assert.equal(later.observation.status,'unavailable');
  assert.equal(later.observation.reason,'unattributed_request');
  const after=f.manager.eff.budgetView(s);
  close(after.actualCredits,996.16);
  close(after.observedCredits,996.16);
  assert.equal(s.eff.reconciliation.closedWindows.length,1);
  close(s.eff.reconciliation.closedWindows[0].actualCredits,996.16);
  const effState=f.store.state.eff;
  assert.ok(!effState.modelRates||Object.keys(effState.modelRates).length===0);
});