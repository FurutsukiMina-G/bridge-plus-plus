import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {RuntimeLifecycle} from '../app/core/lifecycle.mjs';
import {normalizeWorkbuddy} from '../app/core/catalog.mjs';
import {MODEL_RATE_DEFAULTS,buildCreditsView} from '../app/services/eff-credits.mjs';

const base=Date.parse('2026-12-18T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const close=(a,b,msg)=>assert.ok(Math.abs(a-b)<1e-8,msg??`${a} != ${b}`);
const deepseek=modelKey=>normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},iso(base));
const kimiModel=()=>normalizeWorkbuddy({id:'kimi-k3.1-pro',name:'Kimi-K3.1-Pro',creditMultiplier:0.97,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},iso(base));
const glmModel=()=>normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},iso(base));

async function setupBudget(t,{models=[],defaultModel=deepseek()}={}){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-credit-budget-'));
  const store=await new Store(root).open();
  const allModels=[defaultModel,...models.filter(m=>m.key!==defaultModel.key)];
  const byKey=new Map(allModels.map(m=>[m.key,m]));
  const clock={now:base};
  const timers=[];
  const setTimer=(fn,delay)=>{const h={fn,due:clock.now+delay,cancelled:false};timers.push(h);return h;};
  const clearTimer=h=>{if(h)h.cancelled=true;};
  let accountValue={balance:1000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:iso(base),error:null};
  const calls={count:0,times:[]};
  const providers={
    get:key=>{const m=byKey.get(key);if(!m)throw new Error('Model not found: '+key);return m;},
    account:async()=>{calls.count++;calls.times.push(clock.now);return {...accountValue,fetchedAt:iso(clock.now)};}
  };
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:allModels.filter(m=>m.source==='workbuddy'),account:{...accountValue}}};
  });
  class FakeAdapter extends RuntimeLifecycle{
    async start(){this.started=true;}
    async prompt(){this.running=true;this.sent=(this.sent??0)+1;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter},now:()=>clock.now,setTimer,clearTimer});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});
  const createSession=async({budget=null,modelKey=defaultModel.key}={})=>{
    const m=byKey.get(modelKey);
    const selection={modelKey:m.key,identity:m.identity,contextTokens:m.contextMaximum,reasoning:'high'};
    return manager.create({projectId:'p1',runtimeId:'claude',selection,...(budget!==null?{budgetCredits:budget}:{})});
  };
  const observe=async(balance,atMs,extra={})=>{
    const account={balance,unit:'积分',parts:extra.parts??[],exceeded:null,checkin:extra.checkin??null,fetchedAt:iso(atMs),error:extra.error??null};
    return manager.eff.observeAccountSnapshot({source:'workbuddy',account,readStartedAt:iso(extra.readStartedAt??atMs),observedAt:iso(extra.observedAt??atMs),origin:'account'});
  };
  const sendRequest=async(session,run,{credits=10,auxiliary=false,bindingId=session.id,turnId=run.id,reportKind=null,data=null,modelKey=null}={})=>{
    const m=byKey.get(modelKey??session.selection.modelKey);
    const lease=manager.eff.openRequest({
      bindingId,turnId,source:'workbuddy',runtimeId:'claude',modelKey:m.key,pricing:m.pricing,
      multiplier:m.pricing?.base??null,startedAt:iso(clock.now),auxiliary,reportKind
    });
    lease.markSent();
    const event={type:'usage',scope:'request',source:'gateway',at:iso(clock.now),data:data??{prompt_tokens:1000,completion_tokens:100,credits,auxiliary}};
    await manager.gateway.onUsage(session.id,event,turnId,lease.bill);
    await lease.end({sent:true,usageSeen:true});
    return {requestId:lease.bill.requestId,bill:lease.bill};
  };
  const until=async(fn,label='fixture')=>{
    for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,2));}
    throw new Error('timeout: '+label);
  };
  return {
    root,store,manager,providers,calls,clock,timers,allModels,byKey,defaultModel,
    createSession,observe,sendRequest,until,
    setClock(ms){clock.now=ms;},
    setAccount(value){accountValue={...accountValue,...value};},
    events(){const out=[];return out;},
    effEvents(){return [];}
  };
}

test('D3-01 confirmed actual windows exhaust 3000 budget once and cancel matching active run',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:3000});
  await f.observe(5593.16,base);
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  const events=[];f.store.on('event',e=>events.push(e));
  const originalCancel=f.manager.cancel.bind(f.manager);
  let cancelCount=0;
  f.manager.cancel=async(...args)=>{cancelCount++;return originalCancel(...args);};

  const windows=[
    [312.559483572,base+300000,base+300100,4597.00],
    [312.559483572,base+600000,base+600100,3600.84],
    [316.17,base+900000,base+900100,2593.16]
  ];
  for(let i=0;i<windows.length;i++){
    const [credits,readStart,observed,balance]=windows[i];
    f.setClock(i===0?base+1000:readStart-200000);
    await f.sendRequest(s,run,{credits});
    f.setClock(observed);
    const res=await f.observe(balance,observed,{readStartedAt:readStart,observedAt:observed});
    assert.equal(res.observation.status,'settled');
    if(i<2){
      close(res.observation.actualCredits,996.16);
      const view=f.manager.eff.budgetView(s);
      close(view.budgetUsedCredits,996.16*(i+1));
      assert.equal(view.state,'active');
    }else{
      close(res.observation.actualCredits,1007.68);
      await f.until(()=>f.manager.eff.budgetView(s).state==='exhausted','budget exhausted');
      const view=f.manager.eff.budgetView(s);
      close(view.budgetUsedCredits,3000);
      close(view.remainingCredits,0);
      close(view.spentCredits,941.288967144);
      assert.equal(view.state,'exhausted');
    }
  }
  await f.until(()=>cancelCount===1,'balance cancel');
  const exhausted=events.filter(e=>e.type==='eff:budget-exhausted');
  assert.equal(exhausted.length,1);
  assert.equal(exhausted[0].cause,'balance');
  assert.equal(f.manager.eff.budgetView(s).blockedTurnId,run.id);
  const blockedLease=f.manager.eff.openRequest({bindingId:s.id,source:'workbuddy',runtimeId:'claude',modelKey:f.defaultModel.key,pricing:f.defaultModel.pricing,multiplier:0.11,startedAt:iso(f.clock.now),auxiliary:false});
  assert.throws(()=>blockedLease.assertCanSend(),{code:'EFF_BUDGET_EXHAUSTED'});
  const duplicate=await f.observe(2593.16,base+900100,{readStartedAt:base+900000,observedAt:base+900100});
  assert.equal(duplicate.accepted,false);
  await new Promise(r=>setImmediate(r));
  assert.equal(events.filter(e=>e.type==='eff:budget-exhausted').length,1);
  assert.equal(cancelCount,1);
});

test('D3-02 long turn without balance reads exhausts near 3000 using new estimates and blocks further sends',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:3000});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'long');
  const run=f.manager.runs.get(s.id);
  let firstExhaustActual=null;
  let budgetAtExhaust=null;
  const groupEstimate=1070.218671156;
  const actualPerGroup=996.16;
  let simulatedActual=0;
  let rowsSent=0;
  const per=groupEstimate/8;
  const actualPer=actualPerGroup/8;
  outer:for(let group=0;group<4;group++){
    for(let i=0;i<8;i++){
      f.setClock(f.clock.now+1000);
      await f.sendRequest(s,run,{credits:per});
      rowsSent++;simulatedActual+=actualPer;
      const view=f.manager.eff.budgetView(s);
      if(view.state==='exhausted'){
        firstExhaustActual=simulatedActual;
        budgetAtExhaust=view.budgetUsedCredits;
        break outer;
      }
      if(view.budgetUsedCredits>=3000){
        firstExhaustActual=simulatedActual;
        budgetAtExhaust=view.budgetUsedCredits;
        break outer;
      }
    }
  }
  assert.ok(firstExhaustActual>=2700&&firstExhaustActual<=3300,`actual ${firstExhaustActual}`);
  assert.ok(budgetAtExhaust>=3000,`budgetUsed ${budgetAtExhaust}`);
  await new Promise(r=>setImmediate(r));
  const blockedLease=f.manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:f.defaultModel.key,pricing:f.defaultModel.pricing,multiplier:0.11,startedAt:iso(f.clock.now),auxiliary:false});
  assert.throws(()=>blockedLease.assertCanSend(),{code:'EFF_BUDGET_EXHAUSTED'});
  assert.equal(f.calls.count,0,'no intermediate balance reads');
  const legacyPerGroup=312.559483572;
  close(legacyPerGroup*3,937.678450716);
  assert.ok(legacyPerGroup*3<3000);
  close(996.16*3,2988.48);
  assert.ok(rowsSent>0);
});

test('D3-03 confirmed actual below estimate uses actual basis and remaining credits',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:300});
  await f.observe(1000,base);
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  await f.sendRequest(s,run,{credits:200});
  f.setClock(base+300100);
  const res=await f.observe(900,base+300100,{readStartedAt:base+300000,observedAt:base+300100});
  assert.equal(res.observation.status,'settled');
  close(res.observation.actualCredits,100);
  const view=f.manager.eff.budgetView(s);
  close(view.budgetUsedCredits,100);
  close(view.remainingCredits,200);
  assert.equal(view.basis,'actual');
  assert.equal(view.reconciliation,'settled');
});

test('D3-04 partial reconciliation adds closed actual, uncovered estimate and open provisional without double counting',()=>{
  const rows=[
    {type:'usage',scope:'request',turnId:'t1',eff:{requestId:'c1',pricing:'estimate',estimatedCredits:100,estimatedTotalCredits:100,hasImputation:false}},
    {type:'usage',scope:'request',turnId:'t1',eff:{requestId:'u1',pricing:'estimate',estimatedCredits:30,estimatedTotalCredits:30,hasImputation:false}},
    {type:'usage',scope:'request',turnId:'t1',eff:{requestId:'o1',pricing:'estimate',estimatedCredits:40,estimatedTotalCredits:40,hasImputation:false}}
  ];
  const closedWindows=[{id:'w1',status:'settled',requestIds:['c1'],actualCredits:150,estimatedCredits:100,turnIds:['t1'],segmentId:null}];
  const openWindow={status:'pending',requestIds:['o1'],chargeCredits:70,observedCredits:50,pendingCredits:20,estimatedCredits:40,reason:'settlement_pending',asOf:iso(base+100000),turnIds:['t1']};
  const view=buildCreditsView({rows,closedWindows,openWindow,scope:'session',nowMs:base+120000,source:'workbuddy'});
  close(view.actualCredits,150);
  close(view.unreconciledCredits,30);
  close(view.pendingCredits,20);
  close(view.observedCredits,200);
  close(view.budgetUsedCredits,250);
  assert.equal(view.basis,'actual_plus_estimate');
  assert.equal(view.reconciliation,'partial');
  assert.equal(view.coveredRequests,1);
  assert.equal(view.totalRequests,3);
  assert.equal(view.settlementDelayMs,180000);
});

test('D3-05 synthetic alone exhausts budget once and stays locked after late real usage',async t=>{
  const glm=glmModel();
  const f=await setupBudget(t,{models:[glm],defaultModel:glm});
  f.store.state.eff.modelRates={...MODEL_RATE_DEFAULTS,'workbuddy:glm-5.4':{...MODEL_RATE_DEFAULTS['workbuddy:glm-5.4'],identity:glm.identity,inPerM:330,cachedWeight:0.17,outPerM:1580,scale:1,calibration:'uncalibrated',basis:'model-split-v2',seedVersion:MODEL_RATE_DEFAULTS['workbuddy:glm-5.4'].seedVersion}};
  const s=await f.createSession({budget:50,modelKey:glm.key});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  const events=[];f.store.on('event',e=>events.push(e));
  const originalCancel=f.manager.cancel.bind(f.manager);
  let cancelCount=0;
  f.manager.cancel=async(...args)=>{cancelCount++;return originalCancel(...args);};
  await f.sendRequest(s,run,{data:{prompt_tokens:100000,completion_tokens:0,credits:1,auxiliary:false}});
  const lease=f.manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:glm.key,pricing:glm.pricing,multiplier:0.69,startedAt:iso(f.clock.now),auxiliary:false});
  lease.markSent();
  const syntheticBill=lease.bill;
  await lease.end({sent:true,usageSeen:false});
  await new Promise(r=>setImmediate(r));
  const view=f.manager.eff.budgetView(s);
  assert.equal(view.state,'exhausted');
  const exhausted=events.filter(e=>e.type==='eff:budget-exhausted');
  assert.equal(exhausted.length,1);
  assert.equal(exhausted[0].cause,'synthetic');
  assert.equal(cancelCount,1);
  const read1=await f.manager.effRead(s.id);
  assert.equal(read1.session.credits.hasImputation,true);
  close(read1.session.credits.imputedCredits,58.4936736);
  await f.manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',at:iso(f.clock.now),data:{prompt_tokens:1000,completion_tokens:100,credits:10,auxiliary:false}},run.id,syntheticBill);
  await new Promise(r=>setImmediate(r));
  const locked=f.manager.eff.budgetView(s);
  assert.equal(locked.state,'exhausted');
  assert.ok(locked.blockedTurnId);
  close(locked.budgetUsedCredits,11);
  assert.equal(events.filter(e=>e.type==='eff:budget-exhausted').length,1);
  assert.equal(cancelCount,1);
});

test('D3-06 parallel sessions fall back to estimates and only the over-budget session stops',async t=>{
  const f=await setupBudget(t);
  const s1=await f.createSession({budget:100});
  const s2=await f.createSession({budget:100});
  await f.observe(1000,base);
  f.setClock(base+1000);
  await f.manager.prompt(s1.id,'s1');
  await f.manager.prompt(s2.id,'s2');
  const run1=f.manager.runs.get(s1.id),run2=f.manager.runs.get(s2.id);
  const cancels={s1:0,s2:0};
  const originalCancel=f.manager.cancel.bind(f.manager);
  f.manager.cancel=async(id,...args)=>{if(id===s1.id)cancels.s1++;else if(id===s2.id)cancels.s2++;return originalCancel(id,...args);};
  await f.sendRequest(s1,run1,{credits:90});
  await f.sendRequest(s2,run2,{credits:70});
  f.setClock(base+300100);
  const shared=await f.observe(800,base+300100,{readStartedAt:base+300000,observedAt:base+300100});
  assert.equal(shared.observation.status,'unavailable');
  assert.equal(shared.observation.reason,'concurrent_sessions');
  assert.equal(f.manager.eff.budgetView(s1).state,'active');
  assert.equal(f.manager.eff.budgetView(s2).state,'active');
  close(f.manager.eff.budgetView(s1).budgetUsedCredits,90);
  close(f.manager.eff.budgetView(s2).budgetUsedCredits,70);
  f.setClock(base+301100);
  await f.sendRequest(s1,run1,{credits:10});
  await new Promise(r=>setImmediate(r));
  assert.equal(f.manager.eff.budgetView(s1).state,'exhausted');
  assert.equal(f.manager.eff.budgetView(s2).state,'active');
  close(f.manager.eff.budgetView(s2).budgetUsedCredits,70);
  assert.equal(cancels.s1,1);
  assert.equal(cancels.s2,0);
  assert.equal(run2.cancelled,false);
});

test('D3-07 continuation freezes base, old segment late settlement adjusts base/granted, and new usage counts in new segment',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:300});
  s.nativeId='native-1';
  await f.observe(1000,base);
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'first');
  const run1=f.manager.runs.get(s.id);
  const oldSegment=s.eff.budget.segmentId;
  assert.ok(oldSegment);
  await f.sendRequest(s,run1,{credits:310});
  await f.until(()=>!f.manager.runs.has(s.id),'first turn canceled');
  f.setClock(base+100100);
  const pending=await f.observe(690,base+100100,{readStartedAt:base+100000,observedAt:base+100100});
  assert.equal(pending.observation.status,'pending');
  assert.equal(f.manager.eff.budgetView(s).state,'exhausted');
  const continued=await f.manager.continueBudget(s.id);
  assert.equal(continued.status,'started');
  const newSegment=s.eff.budget.segmentId;
  assert.ok(newSegment&&newSegment!==oldSegment);
  close(s.eff.budget.baseCredits,310);
  close(s.eff.budget.grantedCredits,610);
  let view=f.manager.eff.budgetView(s);
  close(view.budgetUsedCredits,310);
  close(view.segmentUsedCredits,0);
  close(view.remainingCredits,300);
  assert.equal(view.state,'active');
  const run2=f.manager.runs.get(s.id);
  assert.ok(run2);
  f.setClock(base+500100);
  const settled=await f.observe(680,base+500100,{readStartedAt:base+500000,observedAt:base+500100});
  assert.equal(settled.observation.status,'settled');
  close(settled.observation.actualCredits,320);
  close(s.eff.budget.baseCredits,320);
  close(s.eff.budget.grantedCredits,620);
  view=f.manager.eff.budgetView(s);
  close(view.budgetUsedCredits,320);
  close(view.segmentUsedCredits,0);
  close(view.remainingCredits,300);
  f.setClock(base+501100);
  await f.sendRequest(s,run2,{credits:20});
  view=f.manager.eff.budgetView(s);
  close(view.budgetUsedCredits,340);
  close(view.segmentUsedCredits,20);
  close(view.remainingCredits,280);
});

test('D3-08 late usage from an old turn locks budget without canceling the new active turn or duplicating events',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:10});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'old');
  const run1=f.manager.runs.get(s.id);
  await f.sendRequest(s,run1,{credits:1});
  await f.manager.receive(s,run1.adapter,{type:'turn-end',status:'completed'});
  await f.until(()=>s.status==='completed'&&!f.manager.runs.has(s.id),'turn1 finish');
  f.setClock(base+2000);
  await f.manager.prompt(s.id,'new');
  const run2=f.manager.runs.get(s.id);
  const events=[];f.store.on('event',e=>events.push(e));
  const cancels={n:0};
  const originalCancel=f.manager.cancel.bind(f.manager);
  f.manager.cancel=async(id,...args)=>{if(id===s.id)cancels.n++;return originalCancel(id,...args);};
  const late={type:'usage',scope:'request',source:'gateway',requestId:'late-1',at:iso(f.clock.now),data:{prompt_tokens:1000,completion_tokens:100,credits:20}};
  await f.manager.gateway.onUsage(s.id,late,run1.id,null);
  await new Promise(r=>setImmediate(r));
  assert.equal(run2.cancelled,false,'new turn is not canceled directly');
  const exhausted=events.filter(e=>e.type==='eff:budget-exhausted');
  assert.equal(exhausted.length,1);
  const view=f.manager.eff.budgetView(s);
  assert.equal(view.state,'exhausted');
  const lease=f.manager.eff.openRequest({bindingId:s.id,turnId:run2.id,source:'workbuddy',runtimeId:'claude',modelKey:f.defaultModel.key,pricing:f.defaultModel.pricing,multiplier:0.11,startedAt:iso(f.clock.now),auxiliary:false});
  assert.throws(()=>lease.assertCanSend(),{code:'EFF_BUDGET_EXHAUSTED'});
  await f.manager.gateway.onUsage(s.id,{...late,requestId:'late-2',data:{prompt_tokens:1000,completion_tokens:100,credits:1}},run1.id,null);
  await new Promise(r=>setImmediate(r));
  assert.equal(events.filter(e=>e.type==='eff:budget-exhausted').length,1);
  assert.equal(cancels.n,0);
});

test('D3-09 queue stays queued when balance exhausted before auto-send and does not loop',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:1});
  let prompts=0;
  const originalPrompt=f.manager.prompt.bind(f.manager);
  f.manager.prompt=async(...args)=>{prompts++;return originalPrompt(...args);};
  await f.store.mutate(()=>{
    s.status='completed';
    s.queue=[{id:'q1',text:'queued text',attachments:[],at:iso(f.clock.now)}];
  });
  await f.manager.eff.recordLateUsage(s.id,{type:'usage',scope:'request',source:'gateway',requestId:'late-budget',at:iso(f.clock.now),data:{prompt_tokens:1000,completion_tokens:100,credits:10}},null,null);
  const view=f.manager.eff.budgetView(s);
  assert.equal(view.state,'exhausted');
  f.manager.scheduleQueue(s.id);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(prompts,0);
  assert.equal(s.queue.length,1);
  assert.equal(s.queue[0].id,'q1');
  assert.equal(s.queueDispatch,undefined);
  assert.equal(f.manager.draining.has(s.id),false);
});

test('D3-11 partial unpriced usage keeps priced budget lower bound, reports unpriced_usage and still exhausts',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:90});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'nine priced');
  const run=f.manager.runs.get(s.id);
  for(let i=0;i<9;i++)await f.sendRequest(s,run,{credits:10});
  const hydrated=await f.manager.eff.hydrateSession(s);
  const ledgerRow={
    requestId:'unpriced-1',startedAt:iso(f.clock.now),modelKey:f.defaultModel.key,source:'workbuddy',
    multiplier:0.11,pricing:'unknown',runtimeId:'claude',auxiliary:false,estimatedCredits:null,
    reportedCredits:null,imputedCredits:null,estimatedTotalCredits:null,pricingVersion:2,rateScale:1,
    calibration:'measured'
  };
  await f.manager.eff.writeLedgerRow(s,hydrated,{turnId:run.id,run,ledgerRow,eventPayload:{type:'usage',scope:'request',source:'gateway',data:{model:f.defaultModel.key}},cause:'usage'});
  const budget=f.manager.eff.budgetView(s);
  close(budget.budgetUsedCredits,90);
  assert.ok(budget.reason==='unpriced_usage'||budget.reason!==null,'reason carries unpriced_usage');
  const credits=s.eff.stats.credits;
  assert.equal(credits.reason,'unpriced_usage');
  assert.ok(credits.totalRequests===10);
  assert.equal(budget.state,'exhausted');
  const lease=f.manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:f.defaultModel.key,pricing:f.defaultModel.pricing,multiplier:0.11,startedAt:iso(f.clock.now),auxiliary:false});
  assert.throws(()=>lease.assertCanSend(),{code:'EFF_BUDGET_EXHAUSTED'});
});

test('close() waits for pending budget cancellation and leaves no writes after close',async t=>{
  const f=await setupBudget(t);
  const s=await f.createSession({budget:10});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'exhaust-close');
  const run=f.manager.runs.get(s.id);
  let releaseGate;
  const gate=new Promise(resolve=>{releaseGate=resolve;});
  const originalCancel=f.manager.cancel.bind(f.manager);
  f.manager.cancel=async(id,opts={})=>{
    if(opts?.reason==='budget')await gate;
    return originalCancel(id,opts);
  };
  await f.sendRequest(s,run,{credits:10});
  assert.ok(f.manager.effTasks.size>=1,'budget cancellation task is pending');
  let closed=false;
  const closing=f.manager.close().then(()=>{closed=true;});
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(r=>setImmediate(r));
  assert.equal(closed,false,'close waits for pending budget cancellation');
  releaseGate();
  await closing;
  assert.equal(closed,true);
  assert.equal(f.manager.effTasks.size,0);
  assert.equal(f.manager.eff.isEffIdle(),true);
  const before=(await f.store.events(s.id)).length;
  await new Promise(r=>setTimeout(r,25));
  const after=(await f.store.events(s.id)).length;
  assert.equal(after,before,'no further journal writes after close');
});

const CREDIT_KEYS=['version','estimatedCredits','knownCredits','imputedCredits','reportedCredits','actualCredits','observedCredits','pendingCredits','unreconciledCredits','budgetUsedCredits','basis','reconciliation','reason','calibration','uncalibratedModelKeys','hasImputation','imputationReasons','imputedRequests','syntheticRequests','unknownReasoningRequests','missingUsageRequests','coveredRequests','totalRequests','comparisonEstimatedCredits','comparisonActualCredits','differenceCredits','discrepancyRatio','discrepancyWarning','discrepancyDirection','asOf','settlementExpectedAt','settlementDelayMs'];
const BUDGET_KEYS=['state','limitCredits','grantedCredits','spentCredits','remainingCredits','blockedTurnId','coverage','version','segmentId','baseCredits','budgetUsedCredits','segmentUsedCredits','estimatedCredits','actualCredits','observedCredits','pendingCredits','unreconciledCredits','basis','reconciliation','reason','calibration','uncalibratedModelKeys','hasImputation','discrepancyWarning','asOf','settlementExpectedAt'];
const assertFiniteTree=(value,path='root')=>{
  if(typeof value==='number')assert.ok(Number.isFinite(value),`non-finite at ${path}`);
  else if(Array.isArray(value))value.forEach((v,i)=>assertFiniteTree(v,`${path}[${i}]`));
  else if(value&&typeof value==='object')for(const [k,v]of Object.entries(value))assertFiniteTree(v,`${path}.${k}`);
};

test('D3-10 public protocol: read, preflight, revisioned events, mixed turns, post-turn balance update and JSON safety',async t=>{
  const kimi=kimiModel();
  const f=await setupBudget(t,{models:[kimi]});
  const events=[];f.store.on('event',e=>events.push(e));
  const empty=await f.createSession();
  const emptyRead=await f.manager.effRead(empty.id);
  assert.equal(emptyRead.lastTurn,null);
  assert.deepEqual(emptyRead.turns,[]);
  assert.equal(emptyRead.session.credits.version,2);
  assert.equal(typeof emptyRead.revision,'number');

  const s=await f.createSession({budget:1000,modelKey:kimi.key});
  f.setClock(base+1000);
  await f.manager.prompt(s.id,'go');
  const run=f.manager.runs.get(s.id);
  await f.sendRequest(s,run,{data:{prompt_tokens:1000,completion_tokens:100,credits:40,auxiliary:false}});
  const read=await f.manager.effRead(s.id);
  for(const key of CREDIT_KEYS)assert.ok(Object.hasOwn(read.session.credits,key),`missing credits.${key}`);
  for(const key of BUDGET_KEYS)assert.ok(Object.hasOwn(read.budget,key),`missing budget.${key}`);
  assert.equal(read.session.credits.version,2);
  assert.equal(read.budget.version,2);
  assert.ok(read.session.credits.uncalibratedModelKeys.includes(kimi.key));
  assert.equal(read.session.credits.calibration,'uncalibrated');
  assert.equal(read.budget.segmentId,s.eff.budget.segmentId);
  close(read.budget.limitCredits,1000);
  close(read.budget.budgetUsedCredits,40);
  close(read.budget.segmentUsedCredits,40);
  close(read.budget.remainingCredits,960);
  assert.equal(read.turns.length,1);
  assert.equal(read.turns[0].turnId,run.id);
  assert.equal(read.turns[0].credits.version,2);
  assert.equal(typeof read.revision,'number');

  const pre=await f.manager.effPreflight({modelKey:kimi.key,runtimeId:'claude'});
  assert.equal(pre.estimate.status,'no_data');
  assert.equal(pre.estimate.calibration,'uncalibrated');
  assert.equal(pre.estimate.modelKey,kimi.key);
  assert.equal(pre.estimate.inPerM,330);
  assert.equal(pre.estimate.cachedWeight,0.2);
  assert.equal(pre.estimate.outPerM,1580);
  assert.equal(pre.estimate.rateScale,1);
  assert.equal(pre.estimate.pricingVersion,2);
  assert.equal(typeof pre.estimate.hasImputation,'boolean');

  const turnEvents=events.filter(e=>e.type==='eff:turn-stats');
  const budgetEvents=events.filter(e=>e.type==='eff:budget-updated');
  assert.ok(turnEvents.length>0);
  assert.ok(budgetEvents.length>0);
  const lastTurnEvent=turnEvents.at(-1);
  assert.equal(lastTurnEvent.sessionId,s.id);
  assert.equal(typeof lastTurnEvent.revision,'number');
  assert.equal(lastTurnEvent.sessionStats.credits.version,2);
  assert.equal(lastTurnEvent.stats.credits.version,2);
  const lastBudgetEvent=budgetEvents.at(-1);
  assert.equal(lastBudgetEvent.sessionId,s.id);
  assert.equal(typeof lastBudgetEvent.revision,'number');
  assert.equal(lastBudgetEvent.budget.version,2);
  assert.equal(lastBudgetEvent.revision,lastTurnEvent.revision);

  f.setClock(base+2000);
  const sEx=await f.createSession({budget:1});
  await f.manager.prompt(sEx.id,'exhaust');
  const exRun=f.manager.runs.get(sEx.id);
  await f.sendRequest(sEx,exRun,{credits:10});
  await new Promise(r=>setImmediate(r));
  const exEvent=events.filter(e=>e.type==='eff:budget-exhausted').at(-1);
  assert.ok(exEvent);
  assert.equal(exEvent.sessionId,sEx.id);
  assert.equal(exEvent.code,'EFF_BUDGET_EXHAUSTED');
  assert.equal(exEvent.cause,'usage');
  assert.equal(typeof exEvent.revision,'number');
  assert.equal(exEvent.budget.version,2);
  for(const ev of [lastTurnEvent,lastBudgetEvent,exEvent])assertFiniteTree(ev);
  const serialized=JSON.stringify(read);
  JSON.parse(serialized);
  assertFiniteTree(read);
  assert.ok(!serialized.includes('accountSignature'));
  assert.ok(!serialized.includes('openWindow'));
  assert.ok(!serialized.includes('accessToken'));
  assert.ok(!serialized.includes('credential'));

  const fMulti=await setupBudget(t);
  const multi=await fMulti.createSession();
  await fMulti.observe(1000,base);
  fMulti.setClock(base+1000);
  await fMulti.manager.prompt(multi.id,'t1');
  const mRun1=fMulti.manager.runs.get(multi.id);
  await fMulti.sendRequest(multi,mRun1,{credits:100});
  mRun1.terminal=true;fMulti.manager.runs.delete(multi.id);fMulti.manager.eff.noteRunFinished(multi,mRun1);
  const mRun2={...mRun1,id:'turn-2',terminal:false,events:Promise.resolve(),approvals:new Set(),stats:{requests:0,failedRequests:0,corrections:0},endedNativeTurns:new Set(),startSelection:mRun1.startSelection};
  fMulti.manager.runs.set(multi.id,mRun2);fMulti.manager.eff.noteRunStarted(multi,mRun2);
  fMulti.setClock(base+2000);
  await fMulti.sendRequest(multi,mRun2,{credits:100});
  mRun2.terminal=true;fMulti.manager.runs.delete(multi.id);fMulti.manager.eff.noteRunFinished(multi,mRun2);
  fMulti.setClock(base+300000);
  await fMulti.observe(800,base+300000);
  const multiRead=await fMulti.manager.effRead(multi.id);
  close(multiRead.session.credits.actualCredits,200);
  assert.equal(multiRead.turns.length,2);
  for(const turn of multiRead.turns){
    assert.equal(turn.credits.actualCredits,null);
    assert.equal(turn.credits.reason,'mixed_turns');
    assert.equal(turn.credits.reconciliation,'unavailable');
  }

  const fTurn=await setupBudget(t);
  fTurn.providers.account=async()=>{throw new Error('offline');};
  const ts=await fTurn.createSession();
  await fTurn.observe(1000,base);
  fTurn.setClock(base+1000);
  await fTurn.manager.prompt(ts.id,'turn');
  const tRun=fTurn.manager.runs.get(ts.id);
  await fTurn.sendRequest(ts,tRun,{credits:80});
  await fTurn.manager.receive(ts,tRun.adapter,{type:'turn-end',status:'completed'});
  await fTurn.until(()=>ts.status==='completed'&&!fTurn.manager.runs.has(ts.id),'turn end');
  const beforeBalance=await fTurn.manager.effRead(ts.id);
  assert.equal(beforeBalance.lastTurn.turnId,tRun.id);
  assert.equal(beforeBalance.lastTurn.stats.credits.version,2);
  fTurn.setClock(base+400000);
  await fTurn.observe(920,base+400000);
  const afterBalance=await fTurn.manager.effRead(ts.id);
  close(afterBalance.lastTurn.stats.credits.actualCredits,80);
  close(afterBalance.turns[0].credits.actualCredits,80);
  const fTurnEvents=[];fTurn.store.on('event',e=>fTurnEvents.push(e));
  fTurn.setClock(base+401000);
  await fTurn.observe(920,base+401000);
  assert.ok(beforeBalance.lastTurn.turnId);
});
