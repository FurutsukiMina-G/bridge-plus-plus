import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQoder,normalizeWorkbuddy,normalizeAntigravity} from '../app/core/catalog.mjs';
import {resolveDefaults} from '../app/services/eff-guardrails.mjs';

const at='2026-12-14T10:00:00.000Z';
const wbDs=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
const wbKimi=normalizeWorkbuddy({id:'kimi-k3.1-pro',name:'Kimi-K3.1-Pro',creditMultiplier:0.97},at);
const wbGlm=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69},at);
const qOtherFlash=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isEnabled:true,priceFactor:0.1},at);
const qDsExact=normalizeQoder({value:'dfmodel',displayName:'DeepSeek-V4.1-Flash',isEnabled:true,priceFactor:0.1},at);
const qDsGeneric=normalizeQoder({value:'dfmodel',displayName:'DeepSeek-Flash',isEnabled:true,priceFactor:0.1},at);
const qKimi=normalizeQoder({value:'kmodel_latest',displayName:'Kimi-K3.1-Pro',isEnabled:true,priceFactor:0.9},at);
const ag=normalizeAntigravity({id:'gemini-3-pro',name:'Gemini 3 Pro'});

const runtimes=[
  {id:'claude',installed:true,status:'ready'},
  {id:'kimi',installed:true,status:'ready'},
  {id:'codex',installed:true,status:'ready'},
  {id:'dsh',installed:true,status:'ready'},
  {id:'antigravity',installed:true,status:'ready'}
];

test('resolveDefaults picks WorkBuddy DeepSeek-V4.1-Flash first when both sources match on implementation purpose',()=>{
  const catalog={
    workbuddy:{models:[wbGlm,wbDs]},
    qoder:{models:[qDsExact]}
  };
  const res=resolveDefaults({purpose:'implementation'},catalog,runtimes);
  assert.equal(res.modelKey,wbDs.key);
  assert.equal(res.runtimeId,'claude');
  assert.equal(res.needsModelSelection,false);
  assert.equal(res.budgetRequired,false);
});

test('resolveDefaults falls back to Qoder DeepSeek-V4.1-Flash only when exact model is confirmed, never arbitrary Flash or native',()=>{
  const genericCatalog={
    workbuddy:{models:[wbGlm]},
    qoder:{models:[qOtherFlash,qDsGeneric]}
  };
  const none=resolveDefaults({purpose:'implementation'},genericCatalog,runtimes);
  assert.equal(none.modelKey,null);
  assert.equal(none.needsModelSelection,true);
  assert.equal(none.runtimeId,null);

  const exactCatalog={
    workbuddy:{models:[wbGlm]},
    qoder:{models:[qDsExact]}
  };
  const matched=resolveDefaults({purpose:'implementation'},exactCatalog,runtimes);
  assert.equal(matched.modelKey,qDsExact.key);
  assert.equal(matched.runtimeId,'claude');
});

test('resolveDefaults does not override ordinary create or explicit selections',()=>{
  const catalog={workbuddy:{models:[wbDs,wbKimi]},qoder:{models:[qKimi]},antigravity:{models:[ag]}};
  const ordinary=resolveDefaults({},catalog,runtimes);
  assert.equal(ordinary.modelKey,null);
  assert.equal(ordinary.needsModelSelection,true);

  const explicit=resolveDefaults({modelKey:wbGlm.key,purpose:'implementation'},{workbuddy:{models:[wbDs,wbGlm]}},runtimes);
  assert.equal(explicit.modelKey,wbGlm.key);
  assert.equal(explicit.runtimeId,'claude');
  assert.equal(explicit.budgetRequired,true);
  assert.equal(explicit.defaultBudgetCredits,300);
});

test('resolveDefaults pairs Kimi to kimi, Antigravity via boundRuntime, other bridge to claude, and respects manual overrides',()=>{
  const catalog={workbuddy:{models:[wbDs,wbKimi]},qoder:{models:[qKimi]},antigravity:{models:[ag]}};

  assert.equal(resolveDefaults({modelKey:wbKimi.key},catalog,runtimes).runtimeId,'kimi');
  assert.equal(resolveDefaults({modelKey:qKimi.key},catalog,runtimes).runtimeId,'kimi');
  assert.equal(resolveDefaults({modelKey:wbDs.key},catalog,runtimes).runtimeId,'claude');
  assert.equal(resolveDefaults({modelKey:ag.key},catalog,runtimes).runtimeId,'antigravity');

  // Manual override in preferences.modelDefaults wins when compatible, falls back if incompatible
  const prefs={modelDefaults:{[wbDs.key]:{runtimeId:'codex'},[ag.key]:{runtimeId:'claude'}}};
  assert.equal(resolveDefaults({modelKey:wbDs.key,preferences:prefs},catalog,runtimes).runtimeId,'codex');
  assert.equal(resolveDefaults({modelKey:ag.key,preferences:prefs},catalog,runtimes).runtimeId,'antigravity');

  // Explicit incompatible runtime throws EFF_SELECTION_INVALID
  assert.throws(()=>resolveDefaults({modelKey:ag.key,runtimeId:'claude'},catalog,runtimes),{code:'EFF_SELECTION_INVALID'});
  assert.throws(()=>resolveDefaults({modelKey:'native',runtimeId:'claude'},catalog,runtimes),{code:'EFF_SELECTION_INVALID'});
  assert.throws(()=>resolveDefaults({modelKey:wbDs.key,runtimeId:'antigravity'},catalog,runtimes),{code:'EFF_SELECTION_INVALID'});

  // Missing/unready runtime reports runtimeReady:false without silently switching
  const unreadyRuntimes=[{id:'claude',installed:false,status:'missing'}];
  const unready=resolveDefaults({modelKey:wbDs.key},catalog,unreadyRuntimes);
  assert.equal(unready.runtimeId,'claude');
  assert.equal(unready.runtimeReady,false);
  assert.equal(unready.runtimeStatus,'missing');
});

test('Sessions.effPreflight and Sessions.create apply defaults, return estimate/balance without autoReview, and keep preflight read-only',async t=>{
  const {mkdir,mkdtemp,rm}=await import('node:fs/promises');
  const {resolve}=await import('node:path');
  const {Store}=await import('../app/core/store.mjs');
  const {Sessions}=await import('../app/services/sessions.mjs');
  const {RuntimeLifecycle}=await import('../app/core/lifecycle.mjs');

  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-preflight-'));
  const store=await new Store(root).open();
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={
      workbuddy:{status:'ready',models:[wbGlm,wbDs,wbKimi],account:{balance:800,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null}},
      qoder:{status:'ready',models:[qDsExact,qKimi],account:{balance:600,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null}},
      antigravity:{status:'ready',models:[ag]}
    };
    s.eff.history[JSON.stringify([wbDs.key,'claude'])]={
      s0:[{turnId:'t0',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,effInputSum:200_000,auxWeightedIn:0,weightedOut:0,complete:true}]
    };
  });

  const modelMap=new Map([wbGlm,wbDs,wbKimi,qDsExact,qKimi,ag].map(m=>[m.key,m]));
  const providers={
    get:k=>modelMap.get(k),
    account:async source=>store.state.catalog?.[source]?.account??null
  };
  class FakeAdapter extends RuntimeLifecycle {async prompt(){}async close(){this.closed=true;}}
  const manager=new Sessions(store,providers,null,runtimes,{constructors:{claude:FakeAdapter,kimi:FakeAdapter,codex:FakeAdapter,dsh:FakeAdapter,antigravity:FakeAdapter},now:()=>Date.parse(at)});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});

  // Implementation preflight selects WorkBuddy DeepSeek-V4.1-Flash + claude and computes estimate; NO autoReview field
  const pre=await manager.effPreflight({purpose:'implementation'});
  assert.equal('autoReview' in pre,false,'autoReview omitted per design override');
  assert.equal(pre.selection.modelKey,wbDs.key);
  assert.equal(pre.runtimeId,'claude');
  assert.equal(pre.runtimeReady,true);
  assert.equal(pre.needsModelSelection,false);
  assert.equal(pre.budget.required,false);
  assert.equal(pre.balance.state,'fresh');
  assert.equal(pre.balance.amount,800);
  assert.equal(pre.estimate.status,'ok');
  assert.equal(pre.estimate.basis,'exact');
  assert.equal(store.state.sessions.length,0,'preflight is read-only');

  // High-multiplier model preflight reports budget.required=true and defaultCredits=300
  const preHigh=await manager.effPreflight({modelKey:wbGlm.key});
  assert.deepEqual(preHigh.budget,{required:true,defaultCredits:300,supported:true});

  // Antigravity preflight reports balance not_applicable and runtimeId=antigravity
  const preAg=await manager.effPreflight({modelKey:ag.key});
  assert.equal(preAg.runtimeId,'antigravity');
  assert.equal(preAg.balance.state,'not_applicable');
  assert.equal(preAg.estimate.status,'no_data');

  // Incompatible explicit selection rejects with EFF_SELECTION_INVALID
  await assert.rejects(manager.effPreflight({modelKey:ag.key,runtimeId:'claude'}),{code:'EFF_SELECTION_INVALID'});

  // Sessions.create with purpose:'implementation' creates with default model & runtime
  const created=await manager.create({projectId:'p1',purpose:'implementation'});
  assert.equal(created.selection.modelKey,wbDs.key);
  assert.equal(created.runtimeId,'claude');
});
