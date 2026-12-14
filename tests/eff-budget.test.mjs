import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {Readable} from 'node:stream';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {RuntimeLifecycle} from '../app/core/lifecycle.mjs';
import {normalizeQoder,normalizeWorkbuddy,normalizeAntigravity,variantFor} from '../app/core/catalog.mjs';
import {budgetContinuationPrompt} from '../app/services/turn-completion.mjs';
import {SOURCE_RATE_DEFAULTS,SOURCE_OUT_RATE_DEFAULTS} from '../app/services/eff-guardrails.mjs';

const at='2026-12-14T10:00:00.000Z';
const paidHigh=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
const paidBoundary=normalizeWorkbuddy({id:'boundary-half',name:'Boundary-Half',creditMultiplier:0.5,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
const paidLow=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
const agModel=normalizeAntigravity({id:'gemini-3-pro',name:'Gemini 3 Pro'});

async function setup(t,{models=[paidHigh,paidBoundary,paidLow,agModel],account={balance:1000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null},runtimes=[{id:'claude',installed:true,status:'ready'},{id:'kimi',installed:true,status:'ready'},{id:'codex',installed:true,status:'ready'},{id:'dsh',installed:true,status:'ready'},{id:'antigravity',installed:true,status:'ready'}],constructors}={}){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-budget-'));
  const store=await new Store(root).open();
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={
      workbuddy:{status:'ready',models:models.filter(m=>m.source==='workbuddy'),account},
      antigravity:{status:'ready',models:models.filter(m=>m.source==='antigravity')}
    };
  });

  const instances=[];
  class FakeAdapter extends RuntimeLifecycle {
    constructor(opts){
      super(opts);
      this.sent=[];
      this.started=false;
      instances.push(this);
    }
    async start(){
      if(this.session.runtimeId==='kimi'&&this.session.nativeId==='missing-native')throw new Error('session not found');
      this.started=true;
      if(!this.session.nativeId)await this.saveNative('native-'+this.session.id);
    }
    async prompt(text,attachments=[]){
      await this.ensureStarted();
      this.running=true;
      this.sent.push({text,attachments});
    }
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }

  const modelMap=new Map(models.map(m=>[m.key,m]));
  const providers={
    get:key=>{const m=modelMap.get(key);if(!m)throw new Error('Model not found: '+key);return m;},
    account:async source=>store.state.catalog?.[source]?.account??null
  };
  const gateway={
    register:async(_model,variant)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:variant.id})
  };
  const ctorMap=constructors??{claude:FakeAdapter,kimi:FakeAdapter,codex:FakeAdapter,dsh:FakeAdapter,antigravity:FakeAdapter};
  const manager=new Sessions(store,providers,gateway,runtimes,{constructors:ctorMap});
  const events=[];
  store.on('event',e=>events.push(e));
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});
  return {root,store,manager,providers,gateway,instances,events};
}

async function until(fn){for(let i=0;i<300;i++){if(fn())return;await new Promise(r=>setTimeout(r,3));}throw new Error('Fixture timeout');}
const sel=m=>({modelKey:m.key,identity:m.identity,contextTokens:200_000,reasoning:'low'});

test('budget requirements at 0.5 boundary, defaults, validation, setBudget and unmetered rejection',async t=>{
  const f=await setup(t);

  // Multiplier >= 0.5 defaults to 300 if omitted, rejects explicit null
  const sHigh=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidHigh)});
  assert.equal(sHigh.eff.budget.limitCredits,300);
  await assert.rejects(f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidBoundary),budgetCredits:null}),{code:'EFF_BUDGET_REQUIRED'});
  await assert.rejects(f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidHigh),budgetCredits:0}),{code:'EFF_BUDGET_INVALID'});
  await assert.rejects(f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidHigh),budgetCredits:1.234}),{code:'EFF_BUDGET_INVALID'});

  // Multiplier < 0.5 is optional, can set and clear when idle
  const sLow=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidLow)});
  assert.equal(sLow.eff.budget,null);
  assert.equal((await f.manager.effRead(sLow.id)).budget.state,'unset');

  // Simulate prior spend of 5 before setting budget of 10 -> grantedCredits = 15
  await f.store.mutate(()=>{sLow.eff.estimatedCredits=5;});
  const setView=await f.manager.effSetBudget(sLow.id,10);
  assert.equal(setView.state,'active');
  assert.equal(setView.limitCredits,10);
  assert.equal(setView.spentCredits,5);
  assert.equal(setView.grantedCredits,15);
  assert.equal(setView.remainingCredits,10);

  // Clearing optional budget works; clearing required budget rejects
  assert.equal((await f.manager.effSetBudget(sLow.id,null)).state,'unset');
  await assert.rejects(f.manager.effSetBudget(sHigh.id,null),{code:'EFF_BUDGET_REQUIRED'});

  // Unmetered source rejects budget
  const sAg=await f.manager.create({projectId:'p1',runtimeId:'antigravity',selection:{modelKey:agModel.key,identity:agModel.identity}});
  assert.equal((await f.manager.effRead(sAg.id)).budget.state,'unsupported');
  await assert.rejects(f.manager.effSetBudget(sAg.id,10),{code:'EFF_UNMETERED_SOURCE'});
  await assert.rejects(f.manager.create({projectId:'p1',runtimeId:'antigravity',selection:{modelKey:agModel.key,identity:agModel.identity},budgetCredits:10}),{code:'EFF_UNMETERED_SOURCE'});
});

test('budget exhaustion cancels once via microtask, overrides concurrent completion, preserves queue, and handles late usage',async t=>{
  const f=await setup(t);
  // 100k tokens * 0.5 * input rate + 200 tokens * 0.5 * output rate; the 2-decimal budget rounds down so request 1 exhausts it
  const perRequest=(100_000*0.5*SOURCE_RATE_DEFAULTS.workbuddy+200*0.5*SOURCE_OUT_RATE_DEFAULTS.workbuddy)/1e6;
  const session=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidBoundary),budgetCredits:Math.floor(perRequest*100)/100});
  await f.manager.prompt(session.id,'do work');
  const adapter=f.instances[0];
  const run=f.manager.runs.get(session.id);

  // Enqueue a message while running so we verify queue is preserved (not sent) on budget interruption
  await f.manager.prompt(session.id,'queued followup',[],{delivery:'queue'});
  assert.equal(session.queue.length,1);

  // Emit exact-limit usage through gateway hook and immediately emit a natural completed turn-end
  await f.manager.gateway.onUsage(session.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:100_000,completion_tokens:200,auxiliary:false}},run.id,f.manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:paidBoundary.key,pricing:paidBoundary.pricing,multiplier:0.5,auxiliary:false}).bill);
  // Concurrent natural completed turn-end arrives while budgetStopPending is set
  await adapter.emit({type:'text',text:'done'});
  await adapter.emit({type:'turn-end',status:'completed'});
  await until(()=>session.status==='interrupted'&&!f.manager.runs.has(session.id));

  const exhaustedEvents=f.events.filter(e=>e.type==='eff:budget-exhausted'&&e.sessionId===session.id);
  assert.equal(exhaustedEvents.length,1,'exhaustion fires once per segment');
  const turnEnds=await f.store.events(session.id);
  const lastTurnEnd=turnEnds.filter(e=>e.type==='turn-end').at(-1);
  assert.equal(lastTurnEnd.status,'interrupted');
  assert.equal(lastTurnEnd.reason.code,'EFF_BUDGET_EXHAUSTED');
  assert.equal(session.queue.length,1,'queue preserved and not auto-sent');

  // Calling setBudget when exhausted (with queue) fails with EFF_SESSION_BUSY; once queue is cleared, fails with EFF_BUDGET_EXHAUSTED
  await assert.rejects(f.manager.effSetBudget(session.id,10),{code:'EFF_SESSION_BUSY'});
  await f.manager.dequeue(session.id,session.queue[0].id);
  await assert.rejects(f.manager.effSetBudget(session.id,10),{code:'EFF_BUDGET_EXHAUSTED'});
  // Calling prompt when exhausted fails with EFF_BUDGET_EXHAUSTED
  await assert.rejects(f.manager.prompt(session.id,'new prompt'),{code:'EFF_BUDGET_EXHAUSTED'});

  // Late usage arriving on a new session or finished turn updates spent without cancelling an unrelated newer turn
  const s2=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidLow),budgetCredits:1});
  await f.manager.prompt(s2.id,'turn 1');
  const r1=f.manager.runs.get(s2.id);
  await f.instances[1].emit({type:'text',text:'ok'});
  await f.instances[1].emit({type:'turn-end',status:'completed'});
  await until(()=>s2.status==='completed');

  // Start turn 2
  await f.manager.prompt(s2.id,'turn 2');
  const r2=f.manager.runs.get(s2.id);
  // Late usage from r1 pushes spent over the 1 credit budget
  const lateBill=f.manager.eff.openRequest({bindingId:s2.id,turnId:r1.id,source:'workbuddy',runtimeId:'claude',modelKey:paidLow.key,pricing:paidLow.pricing,multiplier:0.11,auxiliary:false}).bill;
  await f.manager.gateway.onUsage(s2.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:200_000,completion_tokens:100,auxiliary:false}},r1.id,lateBill);
  assert.equal(r2.cancelled,false,'late usage from old turn must not cancel newer active turn');
  await f.instances[1].emit({type:'text',text:'t2 done'});
  await f.instances[1].emit({type:'turn-end',status:'completed'});
  await until(()=>s2.status==='interrupted'||s2.status==='completed');
  // Next prompt is blocked because budget is now exhausted
  await assert.rejects(f.manager.prompt(s2.id,'turn 3'),{code:'EFF_BUDGET_EXHAUSTED'});
});

test('continueBudget prevents double-click, checks B4, preserves budget on pre-submit failure, and resumes across runtimes without attachments',async t=>{
  const f=await setup(t);
  for(const rt of ['claude','kimi','codex','dsh']){
    const s=await f.manager.create({projectId:'p1',runtimeId:rt,selection:sel(paidHigh),budgetCredits:2});
    await f.manager.prompt(s.id,'initial task');
    const a=f.instances.at(-1);
    const run=f.manager.runs.get(s.id);
    await f.store.event(s.id,{type:'plan',data:{entries:[{content:'Step 1',status:'completed'},{content:'Step 2',status:'in_progress'}]},turnId:run.id});
    const bill=f.manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:rt,modelKey:paidHigh.key,pricing:paidHigh.pricing,multiplier:0.69,auxiliary:false}).bill;
    await f.manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:100_000,completion_tokens:50,auxiliary:false}},run.id,bill);
    await until(()=>s.status==='interrupted'&&!f.manager.runs.has(s.id));

    // Double-click continueBudget concurrently: only 1 succeeds
    const [res1,res2]=await Promise.allSettled([f.manager.continueBudget(s.id),f.manager.continueBudget(s.id)]);
    const fulfilled=[res1,res2].filter(r=>r.status==='fulfilled');
    const rejected=[res1,res2].filter(r=>r.status==='rejected');
    assert.equal(fulfilled.length,1,`${rt}: exactly one continueBudget succeeds`);
    assert.equal(rejected.length,1,`${rt}: concurrent continueBudget rejects`);
    assert.equal(fulfilled[0].value.status,'started');

    const resumedAdapter=f.instances.at(-1);
    assert.equal(resumedAdapter.sent.at(-1).attachments.length,0,'continue does not resend old attachments');
    assert.match(resumedAdapter.sent.at(-1).text,/用户已续额/);
    assert.match(resumedAdapter.sent.at(-1).text,/1 entries in the existing native plan remain open/);
    assert.ok(!/\[Bridge\+\+ task continuation/.test(resumedAdapter.sent.at(-1).text));

    await resumedAdapter.emit({type:'text',text:'resumed done'});
    await resumedAdapter.emit({type:'turn-end',status:'completed'});
    await until(()=>s.status==='completed');
  }

  // Low balance gate on continueBudget does not grant budget
  const sGate=await f.manager.create({projectId:'p1',runtimeId:'kimi',selection:sel(paidHigh),budgetCredits:2});
  await f.manager.prompt(sGate.id,'task');
  const rGate=f.manager.runs.get(sGate.id);
  const bGate=f.manager.eff.openRequest({bindingId:sGate.id,turnId:rGate.id,source:'workbuddy',runtimeId:'kimi',modelKey:paidHigh.key,pricing:paidHigh.pricing,multiplier:0.69,auxiliary:false}).bill;
  await f.manager.gateway.onUsage(sGate.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:100_000,completion_tokens:10,auxiliary:false}},rGate.id,bGate);
  await until(()=>sGate.status==='interrupted'&&!f.manager.runs.has(sGate.id));

  // Low balance does NOT block continueBudget; pre-submit failure still preserves exhausted budget
  const origNativeId=sGate.nativeId;
  await f.store.mutate(st=>{st.catalog.workbuddy.account={balance:100,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null};});

  // Pre-submit failure (missing native session) preserves exhausted budget
  await f.store.mutate(()=>{sGate.nativeId='missing-native';});
  await assert.rejects(f.manager.continueBudget(sGate.id),{code:'EFF_RESUME_UNAVAILABLE'});
  assert.equal((await f.manager.effRead(sGate.id)).budget.state,'exhausted');

  // Never sent first turn (nativeId null) rejects with EFF_RESUME_UNAVAILABLE (and still accepts confirmLowBalance)
  await f.store.mutate(()=>{sGate.nativeId=null;});
  await assert.rejects(f.manager.continueBudget(sGate.id,{confirmLowBalance:true}),{code:'EFF_RESUME_UNAVAILABLE'});
  assert.equal((await f.manager.effRead(sGate.id)).budget.state,'exhausted');

  // With valid nativeId and low balance (<500), continueBudget proceeds without confirmation
  await f.store.mutate(()=>{sGate.nativeId=origNativeId;});
  const continuedLow=await f.manager.continueBudget(sGate.id);
  assert.equal(continuedLow.status,'started');
  assert.equal((await f.manager.effRead(sGate.id)).budget.state,'active');
});

test('rebind validates high-multiplier budget requirement and rejects switching budgeted session to unmetered source',async t=>{
  const f=await setup(t);
  const sLegacy=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidLow)});
  // Simulate legacy session or catalog price bump without budget
  await f.store.mutate(st=>{
    const m=st.catalog.workbuddy.models.find(x=>x.key===paidLow.key);
    m.pricing.base=0.69;
  });
  paidLow.pricing.base=0.69;
  await assert.rejects(f.manager.rebind(sLegacy.id,sel(paidLow)),{code:'EFF_BUDGET_REQUIRED'});
  paidLow.pricing.base=0.11;

  const sBudgeted=await f.manager.create({projectId:'p1',runtimeId:'codex',selection:sel(paidHigh)});
  await assert.rejects(f.manager.applyRebind(sBudgeted,{modelKey:'native'}),{code:'EFF_UNMETERED_SOURCE'});
});

test('an interrupted turn still counts the gateway usage that arrives after cancellation',async t=>{
  const f=await setup(t);
  // Budget stays above two measured-price requests so cancellation, not exhaustion, interrupts the turn.
  const perRequest=(100_000*0.11*SOURCE_RATE_DEFAULTS.workbuddy+200*0.11*SOURCE_OUT_RATE_DEFAULTS.workbuddy)/1e6;
  const session=await f.manager.create({projectId:'p1',runtimeId:'claude',selection:sel(paidLow),budgetCredits:Math.ceil(perRequest*3*100)/100});
  await f.manager.prompt(session.id,'do work');
  const run=f.manager.runs.get(session.id);
  const usage={type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:100_000,completion_tokens:200,auxiliary:false}};
  const bill=()=>f.manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:paidLow.key,pricing:paidLow.pricing,multiplier:0.11,auxiliary:false}).bill;
  await f.manager.gateway.onUsage(session.id,usage,run.id,bill());
  assert.equal(run.stats.requests,1);
  run.cancelled=true;
  await f.manager.gateway.onUsage(session.id,usage,run.id,bill());
  assert.equal(run.stats.requests,2,'a request reported after cancellation is still counted');
  await f.manager.finish(session,run,'interrupted');
  const events=await f.store.events(session.id),lastTurnEnd=events.filter(e=>e.type==='turn-end').at(-1);
  assert.equal(lastTurnEnd.status,'interrupted');
  assert.equal(lastTurnEnd.stats.requests,2);
});

test('budgetContinuationPrompt keeps plan pending count without task-continuation prefix',()=>{
  const prompt=budgetContinuationPrompt([{content:'a',status:'completed'},{content:'b',status:'pending'},{content:'c',status:'in_progress'}]);
  assert.match(prompt,/^\[Bridge\+\+ budget continuation\]/);
  assert.match(prompt,/用户已续额/);
  assert.match(prompt,/2 entries in the existing native plan remain open/);
});
