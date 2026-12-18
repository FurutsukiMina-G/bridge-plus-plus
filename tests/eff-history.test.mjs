import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {createEffState,normalizeEffState,foldTurn,foldSession,estimateTurn,calibrate,SOURCE_RATE_DEFAULTS,SOURCE_OUT_RATE_DEFAULTS} from '../app/services/eff-guardrails.mjs';

const mkShape=(calls,kinds)=>({
  calls,
  kinds:{read:0,search:0,edit:0,write:0,cmd:0,plan:0,other:0,...kinds},
  editFiles:[],failedRepeat:false,nudge:null,truncated:{results:0,chars:0},sanitized:0
});

test('foldSession accumulates numerators and denominators across turns without averaging percentages',()=>{
  const turn1=foldTurn([
    {type:'usage',scope:'request',data:{prompt_tokens:1000,shape:mkShape(1,{edit:1})},eff:{requestId:'a1',pricing:'estimate',estimatedCredits:0.1,reportedCredits:null,auxiliary:false,contextTokens:1000}},
    {type:'usage',scope:'request',data:{prompt_tokens:2000,shape:mkShape(1,{edit:1})},eff:{requestId:'a2',pricing:'estimate',estimatedCredits:0.2,reportedCredits:null,auxiliary:false,contextTokens:2000}}
  ]); // 1/1 single-edit pair
  const turn2=foldTurn([
    {type:'usage',scope:'request',data:{prompt_tokens:3000,shape:mkShape(1,{edit:1})},eff:{requestId:'b1',pricing:'estimate',estimatedCredits:0.3,reportedCredits:null,auxiliary:false,contextTokens:3000}},
    {type:'usage',scope:'request',data:{prompt_tokens:4000,shape:mkShape(2,{read:2})},eff:{requestId:'b2',pricing:'estimate',estimatedCredits:0.4,reportedCredits:null,auxiliary:false,contextTokens:4000}},
    {type:'usage',scope:'request',data:{prompt_tokens:5000,shape:mkShape(3,{cmd:3})},eff:{requestId:'b3',pricing:'estimate',estimatedCredits:0.5,reportedCredits:null,auxiliary:false,contextTokens:5000}}
  ]); // 0/2 single-edit pairs (NOT averaged 0.5 with 1.0 -> should be 1/3)
  const unassigned=[
    {type:'usage',scope:'request',data:{prompt_tokens:500,auxiliary:true},eff:{requestId:'u1',pricing:'free',estimatedCredits:0,reportedCredits:null,auxiliary:true,contextTokens:500}}
  ];

  const sessionStats=foldSession([turn1,turn2],unassigned);
  assert.equal(sessionStats.mainRequests,5);
  assert.equal(sessionStats.auxiliaryRequests,1);
  assert.ok(Math.abs(sessionStats.consecutiveSingleEditRatio-1/3)<1e-12);
  assert.equal(sessionStats.avgCallsPerMainRequest,(1+1+1+2+3)/5);
  assert.equal(sessionStats.avgContextTokens,3000);
  assert.equal(sessionStats.maxContextTokens,5000);
  assert.ok(Math.abs(sessionStats.estimatedCredits-1.5)<1e-12);
  assert.ok(Math.abs(sessionStats.creditsPerRequest-0.25)<1e-12);
});

test('estimateTurn uses exact samples, tier fallback, nearest-rank P20/P80, free and no_data handling',()=>{
  const pairExact=JSON.stringify(['workbuddy:deepseek-v4.1-flash','claude']);
  const pairSameRuntime=JSON.stringify(['workbuddy:glm-5.3-flash','claude']);
  const pairDiffRuntime=JSON.stringify(['workbuddy:step-5','kimi']);
  const at='2026-12-14T10:00:00.000Z';

  const history={
    [pairExact]:{
      s1:[
        {turnId:'t1',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,effInputSum:200_000,auxWeightedIn:10_000,weightedOut:0,complete:true},
        {turnId:'t2',endedAt:at,multiplier:0.11,mainRequests:4,inputSum:400_000,inputSamples:4,effInputSum:400_000,auxWeightedIn:20_000,weightedOut:0,complete:true},
        {turnId:'t3',endedAt:at,multiplier:0.11,mainRequests:6,inputSum:600_000,inputSamples:6,effInputSum:600_000,auxWeightedIn:30_000,weightedOut:0,complete:true},
        {turnId:'t4',endedAt:at,multiplier:0.11,mainRequests:8,inputSum:800_000,inputSamples:8,effInputSum:800_000,auxWeightedIn:40_000,weightedOut:0,complete:true},
        {turnId:'t5',endedAt:at,multiplier:0.11,mainRequests:10,inputSum:1_000_000,inputSamples:10,effInputSum:1_000_000,auxWeightedIn:50_000,weightedOut:0,complete:true}
      ]
    },
    [pairSameRuntime]:{
      s2:[{turnId:'t6',endedAt:at,multiplier:0.08,mainRequests:3,inputSum:300_000,inputSamples:3,effInputSum:300_000,auxWeightedIn:5_000,weightedOut:0,complete:true}]
    },
    [pairDiffRuntime]:{
      s3:[{turnId:'t7',endedAt:at,multiplier:0.33,mainRequests:5,inputSum:250_000,inputSamples:5,effInputSum:250_000,auxWeightedIn:1_000,weightedOut:0,complete:true}]
    }
  };

  // Exact match (5 samples -> nearest rank P20=idx 0, P80=idx 3)
  const exact=estimateTurn(history,{modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:53.6,pricedAt:at});
  assert.equal(exact.status,'ok');
  assert.equal(exact.basis,'exact');
  assert.equal(exact.samples,5);
  assert.equal(exact.includesAuxiliary,true);
  assert.equal(exact.avgMainRequests,6);
  assert.equal(exact.avgInputTokens,100_000);
  const t1Credits=(2*100_000*0.11*53.6+10_000*53.6)/1e6;
  const t4Credits=(8*100_000*0.11*53.6+40_000*53.6)/1e6;
  assert.ok(Math.abs(exact.lowCredits-t1Credits)<1e-12);
  assert.ok(Math.abs(exact.highCredits-t4Credits)<1e-12);

  // Rate change affects future estimate without mutating past samples
  const repriced=estimateTurn(history,{modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:107.2,pricedAt:at});
  assert.ok(Math.abs(repriced.lowCredits-t1Credits*2)<1e-12);

  // Tier fallback: same source + same runtime + same tier (0, 0.1) -> matches glm-5.3-flash on claude, single sample => low === high
  const tierSameRt=estimateTurn(history,{modelKey:'workbuddy:hy4-flash',runtimeId:'claude',multiplier:0.03,inRate:53.6,pricedAt:at,cachedWeight:0.02});
  assert.equal(tierSameRt.status,'ok');
  assert.equal(tierSameRt.basis,'tier');
  assert.equal(tierSameRt.samples,1);
  assert.equal(tierSameRt.includesAuxiliary,false);
  assert.equal(tierSameRt.lowCredits,tierSameRt.highCredits);
  assert.ok(Math.abs(tierSameRt.lowCredits-(3*100_000*0.03*53.6)/1e6)<1e-12);
  const tierSameRtDefault=estimateTurn(history,{modelKey:'workbuddy:hy4-flash',runtimeId:'claude',multiplier:0.03,inRate:53.6,pricedAt:at});
  assert.equal(tierSameRtDefault.status,'no_data');

  // Tier fallback across runtimes on same source for tier [0.1, 0.5) (5 exact + 1 kimi = 6 samples)
  const tierCrossRt=estimateTurn(history,{modelKey:'workbuddy:step-5',runtimeId:'codex',multiplier:0.33,inRate:53.6,pricedAt:at,cachedWeight:0.02});
  assert.equal(tierCrossRt.status,'ok');
  assert.equal(tierCrossRt.basis,'tier');
  assert.equal(tierCrossRt.samples,6);
  assert.equal(tierCrossRt.includesAuxiliary,false);

  // Paid target with no rate -> no_data
  const noRate=estimateTurn(history,{modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:null});
  assert.equal(noRate.status,'no_data');
  assert.equal(noRate.lowCredits,null);
  assert.equal(noRate.highCredits,null);

  // Free target with tier/exact samples -> 0 main credits
  const freePair=JSON.stringify(['workbuddy:hy4-flash-free','claude']);
  const freeHistory={[freePair]:{s4:[{turnId:'tf1',endedAt:at,multiplier:0,mainRequests:4,inputSum:80_000,inputSamples:4,effInputSum:80_000,auxWeightedIn:0,weightedOut:0,complete:true}]}};
  const freeEst=estimateTurn(freeHistory,{modelKey:'workbuddy:hy4-flash-free',runtimeId:'claude',multiplier:0,inRate:53.6,pricedAt:at});
  assert.equal(freeEst.status,'ok');
  assert.equal(freeEst.lowCredits,0);
  assert.equal(freeEst.highCredits,0);

  // No samples -> no_data
  const emptyEst=estimateTurn(history,{modelKey:'qoder:dfmodel',runtimeId:'claude',multiplier:0.1,inRate:40});
  assert.equal(emptyEst.status,'no_data');
  assert.equal(emptyEst.basis,'none');
  assert.equal(emptyEst.samples,0);
});

test('foldSession aggregates avgEffectiveIn like context tokens, and estimateTurn prefers effInputSum with legacy fallback',()=>{
  const turn1=foldTurn([
    {type:'usage',scope:'request',data:{prompt_tokens:1000,auxiliary:false},eff:{requestId:'c1',pricing:'estimate',estimatedCredits:0.1,reportedCredits:null,auxiliary:false,contextTokens:1000,effectiveIn:900}},
    {type:'usage',scope:'request',data:{prompt_tokens:2000,auxiliary:false},eff:{requestId:'c2',pricing:'estimate',estimatedCredits:0.2,reportedCredits:null,auxiliary:false,contextTokens:2000,effectiveIn:1500}}
  ]);
  const turn2=foldTurn([
    {type:'usage',scope:'request',data:{prompt_tokens:3000,auxiliary:false},eff:{requestId:'c3',pricing:'estimate',estimatedCredits:0.3,reportedCredits:null,auxiliary:false,contextTokens:3000,effectiveIn:2100}},
    {type:'usage',scope:'request',data:{prompt_tokens:4000,auxiliary:false},eff:{requestId:'c4',pricing:'estimate',estimatedCredits:0.4,reportedCredits:null,auxiliary:false,contextTokens:4000}}
  ]);
  assert.equal(turn1.avgEffectiveIn,1200);
  assert.equal(turn2.avgEffectiveIn,2100);
  const sessionStats=foldSession([turn1,turn2],[]);
  assert.equal(sessionStats.avgContextTokens,2500);
  assert.equal(sessionStats.avgEffectiveIn,(900+1500+2100)/3);
  assert.equal(sessionStats.coverage.effectiveInSamples,3);

  const pair=JSON.stringify(['workbuddy:deepseek-v4.1-flash','claude']);
  const at='2026-12-14T10:00:00.000Z';
  const weighted={[pair]:{s1:[{turnId:'w1',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,effInputSum:120_000,auxWeightedIn:0,weightedOut:0,complete:true}]}};
  const weightedEst=estimateTurn(weighted,{modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:53.6,pricedAt:at});
  assert.equal(weightedEst.status,'ok');
  assert.equal(weightedEst.avgInputTokens,60_000);
  assert.ok(Math.abs(weightedEst.lowCredits-(2*60_000*0.11*53.6)/1e6)<1e-12);

  // Cache-weight-1 sources still fall back to inputSum for legacy samples without effInputSum.
  const qoderPair=JSON.stringify(['qoder:dfmodel','claude']);
  const legacy={[qoderPair]:{s1:[{turnId:'l1',endedAt:at,multiplier:0.1,mainRequests:2,inputSum:200_000,inputSamples:2,auxWeightedIn:0,weightedOut:0,complete:true}]}};
  const legacyEst=estimateTurn(legacy,{modelKey:'qoder:dfmodel',runtimeId:'claude',multiplier:0.1,inRate:40,pricedAt:at});
  assert.equal(legacyEst.status,'ok');
  assert.equal(legacyEst.avgInputTokens,100_000);
  assert.ok(Math.abs(legacyEst.lowCredits-(2*100_000*0.1*40)/1e6)<1e-12);

  // Invalid persisted effInputSum normalizes to null and is ignored.
  const invalid={[qoderPair]:{s1:[{turnId:'i1',endedAt:at,multiplier:0.1,mainRequests:2,inputSum:200_000,inputSamples:2,effInputSum:-1,auxWeightedIn:0,weightedOut:0,complete:true}]}};
  assert.equal(estimateTurn(invalid,{modelKey:'qoder:dfmodel',runtimeId:'claude',multiplier:0.1,inRate:40,pricedAt:at}).avgInputTokens,100_000);
});

test('Store.open migrates legacy workspace without eff and Store.snapshot strips history and session internals',async t=>{
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-store-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(resolve(root,'sessions'),{recursive:true});
  await writeFile(resolve(root,'workspace.json'),JSON.stringify({
    version:1,
    projects:[{id:'p1',name:'p1',path:root}],
    sessions:[{
      id:'s1',projectId:'p1',runtimeId:'claude',selection:{modelKey:'workbuddy:deepseek-v4.1-flash'},status:'idle',
      eff:{version:1,budget:null,estimatedCredits:1.5,lastUsageId:'u1',lastTurnId:'t1',rateAlertAt:'2026-12-14T10:00:00.000Z',samplesByPair:{},stats:{mainRequests:1},lastTurn:{turnId:'t1'}}
    }],
    catalog:{},
    preferences:{modelDefaults:{},runtimes:{},theme:'dark',autoDownloadUpdates:false}
  }));

  const store=await new Store(root).open();
  t.after(()=>store.close());
  assert.deepEqual(store.state.eff,createEffState());
  store.state.eff.history[JSON.stringify(['workbuddy:deepseek-v4.1-flash','claude'])]={
    s1:[{turnId:'t1',endedAt:'2026-12-14T10:00:00.000Z',multiplier:0.11,mainRequests:2,inputSum:2000,inputSamples:2,auxWeightedIn:0,weightedOut:0,complete:true}]
  };
  const norm=normalizeEffState(store.state.eff);
  assert.equal(Object.keys(norm.history).length,1);

  const snap=store.snapshot();
  assert.equal(snap.eff.history,undefined);
  assert.equal(snap.eff.rates.workbuddy.inPerM,SOURCE_RATE_DEFAULTS.workbuddy);
  assert.equal(snap.eff.rates.workbuddy.outPerM,SOURCE_OUT_RATE_DEFAULTS.workbuddy);
  assert.equal(snap.sessions[0].eff.lastUsageId,undefined);
  assert.equal(snap.sessions[0].eff.samplesByPair,undefined);
  assert.equal(snap.sessions[0].eff.stats,undefined);
  assert.equal(snap.sessions[0].eff.lastTurn,undefined);
  assert.equal(snap.sessions[0].eff.estimatedCredits,1.5);
});

test('finishTurn writes deduplicated history samples, separates rebind pairs, caps at 100, and strips sensitive metadata',async t=>{
  const {Sessions}=await import('../app/services/sessions.mjs');
  const {RuntimeLifecycle}=await import('../app/core/lifecycle.mjs');
  const {normalizeWorkbuddy}=await import('../app/core/catalog.mjs');
  const at='2026-12-14T10:00:00.000Z';
  const m1=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
  const m2=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);

  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-hist-turn-'));
  const store=await new Store(root).open();
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:[m1,m2],account:{balance:1000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null}}};
  });
  class FakeAdapter extends RuntimeLifecycle {
    async prompt(){this.running=true;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const providers={get:k=>k===m1.key?m1:m2,account:async()=>store.state.catalog.workbuddy.account};
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter}});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});

  const s=await manager.create({projectId:'p1',runtimeId:'claude',selection:{modelKey:m1.key,identity:m1.identity,contextTokens:200_000,reasoning:'low'},title:'secret-title-never-in-history'});
  await manager.prompt(s.id,'secret user prompt text');
  const run=manager.runs.get(s.id);
  const lease=manager.eff.openRequest({bindingId:s.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:m1.key,pricing:m1.pricing,multiplier:0.11,startedAt:at,auxiliary:false});
  await manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:100_000,completion_tokens:500,shape:{calls:1,kinds:{read:0,search:0,edit:1,write:0,cmd:0,plan:0,other:0},editFiles:['secret/file.mjs'],nudge:null,truncated:{results:0,chars:0},sanitized:0}}},run.id,lease.bill);
  await manager.instances?.[0]?.emit?.({type:'turn-end',status:'completed'});
  await manager.receive(s,manager.adapters.get(s.id),{type:'text',text:'done'});
  await manager.receive(s,manager.adapters.get(s.id),{type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(s.status==='completed'&&!manager.runs.has(s.id))break;await new Promise(r=>setTimeout(r,3));}

  const pair1=JSON.stringify([m1.key,'claude']);
  assert.equal(store.state.eff.history[pair1][s.id].length,1);
  // Calling finishTurn again for same session+turnId overwrites without duplicating
  await manager.eff.finishTurn(s,run,'completed');
  assert.equal(store.state.eff.history[pair1][s.id].length,1);

  // History contains no title, user text, cwd, or tool filenames
  const serialized=JSON.stringify(store.state.eff.history);
  assert.ok(!serialized.includes('secret-title-never-in-history'));
  assert.ok(!serialized.includes('secret user prompt text'));
  assert.ok(!serialized.includes('secret/file.mjs'));

  // Interrupted/partial turn does NOT pollute history
  await manager.prompt(s.id,'interrupted turn');
  const r2=manager.runs.get(s.id);
  const l2=manager.eff.openRequest({bindingId:s.id,turnId:r2.id,source:'workbuddy',runtimeId:'claude',modelKey:m1.key,pricing:m1.pricing,multiplier:0.11,startedAt:at,auxiliary:false});
  await manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:50_000,completion_tokens:100,usage_accounting:{attempts:2,known_prompt_tokens:50_000,known_completion_tokens:100,unknown_prompt_attempts:1,unknown_completion_attempts:0}}},r2.id,l2.bill);
  await manager.cancel(s.id);
  assert.equal(store.state.eff.history[pair1][s.id].length,1,'interrupted/partial turn excluded');

  // Rebind to m2 keeps separate pair bucket
  await manager.effSetBudget(s.id,300);
  await store.mutate(()=>{s.selection={modelKey:m2.key,identity:m2.identity,contextTokens:200_000,reasoning:'low'};});
  await manager.prompt(s.id,'turn on m2');
  const r3=manager.runs.get(s.id);
  const l3=manager.eff.openRequest({bindingId:s.id,turnId:r3.id,source:'workbuddy',runtimeId:'claude',modelKey:m2.key,pricing:m2.pricing,multiplier:0.69,startedAt:at,auxiliary:false});
  await manager.gateway.onUsage(s.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:40_000,completion_tokens:100}},r3.id,l3.bill);
  await manager.receive(s,manager.adapters.get(s.id),{type:'text',text:'done m2'});
  await manager.receive(s,manager.adapters.get(s.id),{type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(s.status==='completed'&&!manager.runs.has(s.id))break;await new Promise(r=>setTimeout(r,3));}
  const pair2=JSON.stringify([m2.key,'claude']);
  assert.equal(store.state.eff.history[pair1][s.id].length,1);
  assert.equal(store.state.eff.history[pair2][s.id].length,1);

  // Cap at 100 samples per pair
  for(let i=0;i<105;i++){
    await manager.eff.finishTurn(s,{id:'cap-'+i,startSelection:{modelKey:m1.key,runtimeId:'claude',multiplier:0.11}},'completed');
  }
  // (cap-* had 0 mainRequests so let's push 105 via store + 1 real complete turn)
  store.state.eff.history[pair1][s.id]=Array.from({length:102},(_,i)=>({
    turnId:'old-'+i,endedAt:new Date(Date.parse(at)+i*1000).toISOString(),multiplier:0.11,mainRequests:1,inputSum:1000,inputSamples:1,auxWeightedIn:0,weightedOut:0,complete:true
  }));
  await manager.eff.finishTurn(s,run,'completed');
  assert.equal(store.state.eff.history[pair1][s.id].length,100);
});

test('normalizeEffState migrates stored mixed rates to the measured split defaults',()=>{
  // Uncalibrated rows only stored the old mixed default.
  const legacy=normalizeEffState({rates:{workbuddy:{inPerM:53.6,outPerM:null,updatedAt:'2026-12-14T10:00:00.000Z',samples:0}}});
  assert.equal(legacy.rates.workbuddy.inPerM,SOURCE_RATE_DEFAULTS.workbuddy);
  assert.equal(legacy.rates.workbuddy.outPerM,SOURCE_OUT_RATE_DEFAULTS.workbuddy);
  assert.equal(legacy.rates.workbuddy.samples,0);

  // Calibrated rows survive only when they carry the split basis.
  const mixed=normalizeEffState({rates:{workbuddy:{inPerM:80,outPerM:null,updatedAt:'2026-12-14T10:00:00.000Z',samples:3}}});
  assert.equal(mixed.rates.workbuddy.inPerM,SOURCE_RATE_DEFAULTS.workbuddy);
  assert.equal(mixed.rates.workbuddy.samples,0);

  const split=normalizeEffState({rates:{workbuddy:{inPerM:80,outPerM:null,updatedAt:'2026-12-14T10:00:00.000Z',samples:3,basis:'split'}}});
  assert.equal(split.rates.workbuddy.inPerM,80);
  assert.equal(split.rates.workbuddy.samples,3);
  assert.equal(split.rates.workbuddy.outPerM,SOURCE_OUT_RATE_DEFAULTS.workbuddy);

  // Qoder has no cached discount, so a calibration from the old formula is still valid.
  const qoder=normalizeEffState({rates:{qoder:{inPerM:12,outPerM:null,updatedAt:'2026-12-14T10:00:00.000Z',samples:2}}});
  assert.equal(qoder.rates.qoder.inPerM,12);
  assert.equal(qoder.rates.qoder.samples,2);
  assert.equal(qoder.rates.qoder.basis,'split');
});

test('calibrate marks accepted rates with the split basis',()=>{
  const snapshot=(balance,fetchedAt)=>({balance,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt,error:null});
  const res=calibrate(
    {inPerM:SOURCE_RATE_DEFAULTS.workbuddy,outPerM:SOURCE_OUT_RATE_DEFAULTS.workbuddy,updatedAt:null,samples:0},
    snapshot(1000,'2026-12-14T10:00:00.000Z'),
    snapshot(900,'2026-12-14T10:10:00.000Z'),
    {sessions:['s1'],weightedIn:300_000,weightedOut:0,elapsedMs:600_000}
  );
  assert.equal(res.accepted,true);
  assert.equal(res.rate.basis,'split');
});

test('workbuddy estimateTurn ignores samples without effInputSum and reports no_data when none remain',()=>{
  const at='2026-12-14T10:00:00.000Z';
  const pair=JSON.stringify(['workbuddy:deepseek-v4.1-flash','claude']);
  const opts={modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:SOURCE_RATE_DEFAULTS.workbuddy,pricedAt:at};
  const mixed={[pair]:{s1:[
    {turnId:'m1',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,auxWeightedIn:0,weightedOut:0,complete:true},
    {turnId:'m2',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,effInputSum:20_000,auxWeightedIn:0,weightedOut:0,complete:true}
  ]}};
  const est=estimateTurn(mixed,opts);
  assert.equal(est.status,'ok');
  assert.equal(est.samples,1);
  assert.equal(est.avgInputTokens,10_000);

  const legacyOnly={[pair]:{s1:[{turnId:'o1',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200_000,inputSamples:2,auxWeightedIn:0,weightedOut:0,complete:true}]}};
  const none=estimateTurn(legacyOnly,opts);
  assert.equal(none.status,'no_data');
  assert.equal(none.samples,0);
});
