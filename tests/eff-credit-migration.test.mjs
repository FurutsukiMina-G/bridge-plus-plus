import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {EffGuardrails,createEffState,normalizeEffState,calibrate} from '../app/services/eff-guardrails.mjs';
import {MODEL_RATE_DEFAULTS,normalizeModelRate,resolveModelRate,classifyCalibrationWindow,calibrateModelRate} from '../app/services/eff-credits.mjs';
import {normalizeWorkbuddy} from '../app/core/catalog.mjs';

const base=Date.parse('2026-12-18T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const close=(a,b,msg)=>assert.ok(Math.abs(a-b)<1e-8,msg??`${a} != ${b}`);
const glm=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},iso(base));
const glmKey=glm.key;
const glmIdentity=glm.identity;
const legalWindow=(scale,windowId,overrides={})=>({
  modelKey:glmKey,
  identity:glmIdentity,
  windowId,
  endedAt:iso(base+600000),
  elapsedMs:600000,
  weightedIn:100000,
  dropCredits:scale*100,
  baseEstimateCredits:100,
  estimatedTotalCredits:100,
  imputedCredits:0,
  requestCount:1,
  syntheticCount:0,
  unknownCount:0,
  settled:true,
  ...overrides
});
const submitCandidates=(scales,{overrides=null,previous=null,candidates=null,prefix='w'}={})=>{
  let rate=previous,candidateState=candidates,last=null;
  scales.forEach((scale,index)=>{
    last=calibrateModelRate({
      previous:rate,
      candidates:candidateState,
      window:legalWindow(scale,`${prefix}-${index}`,{
        endedAt:iso(base+(index+1)*600000),
        ...(overrides?overrides(scale,index):{})
      })
    });
    rate=last.rate;
    candidateState=last.candidates;
  });
  return {result:last,rate:rate};
};
async function makeRoot(t,label){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve(`.runtime/tests/${label}-`));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
test('D4-01 old workspace without eff migrates to v2 defaults and normalizes idempotently',async t=>{
  const root=await makeRoot(t,'eff-mig-d401');
  await writeFile(resolve(root,'workspace.json'),JSON.stringify({
    version:1,
    projects:[{id:'p1',name:'p1',path:root}],
    sessions:[],
    catalog:{},
    preferences:{modelDefaults:{},runtimes:{},theme:'dark',autoDownloadUpdates:false}
  }));
  const store=await new Store(root).open();
  t.after(()=>store.close());
  const eff=store.state.eff;
  assert.deepEqual(eff,createEffState());
  assert.equal(eff.version,2);
  assert.equal(eff.rates.workbuddy.inPerM,330);
  assert.equal(eff.rates.workbuddy.outPerM,1580);
  assert.deepEqual(eff.modelRates,{});
  assert.deepEqual(eff.calibrationCandidates,{});
  assert.deepEqual(eff.history,{});
  assert.deepEqual(normalizeEffState(normalizeEffState(eff)),normalizeEffState(eff));
  assert.deepEqual(normalizeEffState(undefined),createEffState());
});

test('D4-02 legacy source calibration stays isolated from per-model W defaults and Qoder keeps 12',()=>{
  const normalized=normalizeEffState({
    rates:{
      workbuddy:{inPerM:80,outPerM:1580,samples:3,basis:'split'},
      qoder:{inPerM:12,outPerM:null,samples:2}
    }
  });
  assert.equal(normalized.version,2);
  assert.equal(normalized.rates.workbuddy.inPerM,80);
  assert.equal(normalized.rates.qoder.inPerM,12);
  assert.deepEqual(normalized.modelRates,{});
  const glmRate=resolveModelRate({modelKey:glmKey,identity:glmIdentity,source:'workbuddy',multiplier:0.69,modelRates:normalized.modelRates});
  const kimiRate=resolveModelRate({modelKey:'workbuddy:kimi-k3.1-pro',identity:'kimi-id',source:'workbuddy',multiplier:0.97,modelRates:normalized.modelRates});
  const dsRate=resolveModelRate({modelKey:'workbuddy:deepseek-v4.1-flash',identity:'ds-id',source:'workbuddy',multiplier:0.11,modelRates:normalized.modelRates});
  assert.equal(glmRate.rate.inPerM,330);
  assert.equal(kimiRate.rate.inPerM,330);
  assert.equal(dsRate.rate.inPerM,330);
  assert.equal(normalized.rates.workbuddy.inPerM,80);
  assert.deepEqual(normalizeEffState(normalized),normalized);
});

test('D4-03 model identity change stops using old learned scale and candidates without changing selection',()=>{
  const learned={...MODEL_RATE_DEFAULTS[glmKey],identity:'identity-A',scale:3.2,calibration:'learned',samples:3};
  const modelRates={[glmKey]:learned};
  const resolved=resolveModelRate({modelKey:glmKey,identity:'identity-B',source:'workbuddy',multiplier:0.69,modelRates});
  assert.equal(resolved.rate.scale,1);
  assert.notEqual(resolved.rate.scale,3.2);
  assert.equal(resolved.rate.identity,'identity-B');
  assert.equal(modelRates[glmKey],learned);
  const candidates={identity:'identity-A',seedVersion:1,samples:3,lastAppliedWindowId:'w-old',windows:[
    {windowId:'w-old',endedAt:iso(base),candidateScale:3.2,quality:'clean',dropCredits:320,imputedShare:0,seedVersion:1}
  ]};
  const result=calibrateModelRate({
    previous:null,
    candidates,
    window:legalWindow(1,'w-new',{identity:'identity-B'})
  });
  assert.equal(result.accepted,false);
  assert.equal(result.candidateAccepted,false);
  assert.equal(result.reason,'identity_changed');
  assert.equal(result.rate.scale,1);
  assert.equal(result.candidates.identity,'identity-B');
  assert.deepEqual(result.candidates.windows,[]);
});

test('D4-04 one large deviation is accepted as a candidate without changing price',()=>{
  const result=calibrateModelRate({window:legalWindow(3.2,'w-large')});
  close(result.sample,3.2);
  assert.equal(result.candidateAccepted,true);
  assert.equal(result.accepted,false);
  assert.equal(result.rate.scale,1);
  assert.equal(result.reason,'pending_evidence');
});

test('D4-05 median consensus of five windows sets scale 3.2 and duplicate window is ignored',()=>{
  const {result,rate}=submitCandidates([0.2,3.1,3.2,3.3,8]);
  assert.equal(result.accepted,true);
  assert.equal(result.candidateAccepted,true);
  close(result.sample,8);
  const median=3.2;
  assert.equal(result.candidates.samples,3);
  assert.equal(result.candidates.windows.length,5);
  assert.equal(Math.abs(median-3.2)<1e-12,true);
  close(rate.scale,3.2);
  assert.equal(rate.calibration,'learned');
  const repeat=calibrateModelRate({
    previous:rate,
    candidates:result.candidates,
    window:legalWindow(8,'w-4',{endedAt:iso(base+5*600000)})
  });
  assert.equal(repeat.accepted,false);
  assert.equal(repeat.reason,'duplicate_window');
  close(repeat.rate.scale,3.2);
  assert.equal(repeat.candidates.samples,result.candidates.samples);
});

test('D4-06 two deviating samples among three ones do not raise price',()=>{
  const {result,rate}=submitCandidates([1,1,1,3.2,4]);
  assert.equal(result.accepted,true);
  close(rate.scale,1);
  close(result.rate.scale,1);
  assert.equal(result.candidates.samples,3);
});

test('D4-07 bounded imputation candidate, excessive shares and bounded-only pool do not set price',()=>{
  const bounded=legalWindow(3.2,'bounded-1',{
    requestCount:91,
    syntheticCount:2,
    estimatedTotalCredits:1000,
    baseEstimateCredits:1000,
    imputedCredits:200,
    unknownCount:2,
    dropCredits:3200
  });
  const classification=classifyCalibrationWindow(bounded);
  assert.equal(classification.eligible,true);
  assert.equal(classification.quality,'bounded');
  close(classification.imputedShare,0.2);
  close(classification.syntheticShare,2/91);
  const accepted=calibrateModelRate({window:bounded});
  assert.equal(accepted.candidateAccepted,true);
  assert.equal(accepted.accepted,false);
  assert.equal(accepted.candidates.windows[0].quality,'bounded');

  const tooMuchImputed={...bounded,windowId:'bounded-imputed',imputedCredits:251};
  const imputedClass=classifyCalibrationWindow(tooMuchImputed);
  assert.equal(imputedClass.eligible,false);
  assert.equal(imputedClass.quality,'insufficient');
  assert.equal(imputedClass.reason,'excessive_imputation');
  const imputedResult=calibrateModelRate({window:tooMuchImputed});
  assert.equal(imputedResult.candidateAccepted,false);
  assert.equal(imputedResult.reason,'excessive_imputation');

  const tooManySynthetic={...bounded,windowId:'bounded-synthetic',syntheticCount:5};
  const syntheticClass=classifyCalibrationWindow(tooManySynthetic);
  assert.equal(syntheticClass.eligible,false);
  assert.equal(syntheticClass.quality,'insufficient');
  const syntheticResult=calibrateModelRate({window:tooManySynthetic});
  assert.equal(syntheticResult.candidateAccepted,false);

  const {result,rate}=submitCandidates([3.2,3.2,3.2,3.2,3.2],{
    prefix:'bounded',
    overrides:(_scale,index)=>({
      windowId:`bounded-only-${index}`,
      endedAt:iso(base+(index+1)*600000),
      requestCount:91,
      syntheticCount:2,
      estimatedTotalCredits:1000,
      baseEstimateCredits:1000,
      imputedCredits:200,
      unknownCount:2,
      dropCredits:3200
    })
  });
  assert.equal(result.accepted,false);
  assert.equal(result.reason,'insufficient_clean_samples');
  assert.notEqual(rate.calibration,'learned');
  assert.equal(rate.scale,1);
});

test('D4-08 hard pollution rejects all candidates while exact boundaries allow a bounded candidate',()=>{
  const variants=[
    ['multi-session',{sessions:['a','b']},'multi_session','polluted'],
    ['two-paid-models',{paidModels:[glmKey,'workbuddy:kimi-k3.1-pro']},'mixed_models','polluted'],
    ['external-activity',{externalActivity:true},'native_activity','polluted'],
    ['unsettled',{settled:false},'unsettled_window','insufficient'],
    ['balance-increased',{balanceIncreased:true},'balance_increased','insufficient'],
    ['short-interval',{elapsedMs:299999},'interval_too_short','insufficient'],
    ['small-drop',{dropCredits:19.99},'below_threshold','insufficient'],
    ['low-weighted-in',{weightedIn:99999},'below_threshold','insufficient']
  ];
  for(const [name,override,reason,quality]of variants){
    const window=legalWindow(1,`bad-${name}`,override);
    const cls=classifyCalibrationWindow(window);
    assert.equal(cls.eligible,false,name);
    assert.equal(cls.quality,quality,name);
    assert.equal(cls.reason,reason,name);
    const result=calibrateModelRate({window});
    assert.equal(result.accepted,false,name);
    assert.equal(result.candidateAccepted,false,name);
    assert.deepEqual(result.candidates.windows,[],name);
  }
  const boundary=legalWindow(0.2,'boundary-legal',{elapsedMs:300000,dropCredits:20,weightedIn:100000});
  const cls=classifyCalibrationWindow(boundary);
  assert.equal(cls.eligible,true);
  assert.equal(cls.quality,'clean');
  const result=calibrateModelRate({window:boundary});
  assert.equal(result.candidateAccepted,true);
  assert.equal(result.accepted,false);
  assert.equal(result.reason,'pending_evidence');
});

test('D4-09 small deviation uses 0.8/0.2 EMA and the same candidate set never re-applies it',()=>{
  let previous={...MODEL_RATE_DEFAULTS[glmKey],identity:glmIdentity,scale:1,calibration:'measured'};
  let candidates=null,last=null;
  for(let i=0;i<5;i++){
    last=calibrateModelRate({
      previous,
      candidates,
      window:legalWindow(1.2,`ema-${i}`,{endedAt:iso(base+(i+1)*600000)})
    });
    previous=last.rate;
    candidates=last.candidates;
  }
  assert.equal(last.accepted,true);
  close(last.rate.scale,1.04);
  assert.equal(last.rate.calibration,'learned');
  const repeat=calibrateModelRate({
    previous:last.rate,
    candidates:last.candidates,
    window:legalWindow(1.2,'ema-4',{endedAt:iso(base+5*600000)})
  });
  assert.equal(repeat.accepted,false);
  assert.equal(repeat.reason,'duplicate_window');
  close(repeat.rate.scale,1.04);
  assert.equal(repeat.candidates.samples,last.candidates.samples);
});

test('D4-10 legacy v1 session restore keeps cumulative history, legacy reason, base 0 and remaining 2687',async t=>{
  const root=await makeRoot(t,'eff-mig-d410');
  let store=await new Store(root).open();
  t.after(()=>store.close().catch(()=>{}));
  await store.mutate(state=>{
    state.projects=[{id:'p1',name:'p1',path:root}];
    state.sessions=[{
      id:'legacy-session',projectId:'p1',runtimeId:'claude',selection:{modelKey:glmKey,identity:glmIdentity},status:'idle',
      eff:{
        version:1,
        budget:{limitCredits:3000,grantedCredits:3000,blockedTurnId:null},
        estimatedCredits:313,
        lastUsageId:null,lastTurnId:null,samplesByPair:{},stats:null,lastTurn:null,rateAlertAt:null
      }
    }];
  });
  await store.close();
  store=await new Store(root).open();
  const eff=new EffGuardrails({store,providers:{get:key=>key===glmKey?glm:null}});
  const read=await eff.read('legacy-session');
  assert.equal(read.session.credits.actualCredits,null);
  assert.equal(read.session.credits.reason,'legacy_history');
  assert.equal(read.budget.reason,'legacy_history');
  assert.equal(read.budget.baseCredits,0);
  close(read.budget.budgetUsedCredits,313);
  close(read.budget.remainingCredits,2687);
  assert.equal(read.session.credits.estimatedCredits,313);
});

test('D4-11 v2 session restore keeps confirmed actual, uncovered estimates, invalidates open window and ignores rate changes',async t=>{
  const root=await makeRoot(t,'eff-mig-d411');
  let store=await new Store(root).open();
  t.after(()=>store.close().catch(()=>{}));
  await store.mutate(state=>{
    state.projects=[{id:'p1',name:'p1',path:root}];
    state.sessions=[{
      id:'v2-session',projectId:'p1',runtimeId:'claude',selection:{modelKey:glmKey,identity:glmIdentity},status:'idle',
      eff:{
        version:2,
        budget:{segmentId:'seg1',limitCredits:3000,grantedCredits:3000,baseCredits:0,blockedTurnId:null,exhaustedEmitted:false},
        estimatedCredits:340,imputedCredits:0,revision:3,lastUsageId:null,lastTurnId:'t1',
        samplesByPair:{},stats:null,lastTurn:null,rateAlertAt:null,
        reconciliation:{
          version:2,
          closedWindows:[{
            id:'closed-1',source:'workbuddy',segmentId:'seg1',turnIds:['t1'],requestIds:['r1'],
            startedAt:iso(base),endedAt:iso(base+300000),estimatedCredits:300,actualCredits:996.16,
            modelKeys:[glmKey],status:'settled'
          }],
          openWindow:{
            source:'workbuddy',status:'pending',reason:'settlement_pending',observedCredits:100,
            pendingCredits:100,chargeCredits:100,estimatedCredits:40,asOf:iso(base+300000),
            settlementExpectedAt:iso(base+480000),requestIds:['r2'],turnIds:['t1'],
            segmentId:'seg1',sessionId:'v2-session'
          },
          legacyUntilUsageId:null,
          lastReason:'settlement_pending'
        }
      }
    }];
  });
  await store.event('v2-session',{
    type:'usage',scope:'request',source:'gateway',turnId:'t1',data:{model:glmKey},
    eff:{requestId:'r1',source:'workbuddy',modelKey:glmKey,segmentId:'seg1',pricing:'estimate',
      estimatedCredits:300,estimatedTotalCredits:300,imputedCredits:0,reportedCredits:null,
      multiplier:0.69,startedAt:iso(base),rateScale:1,identity:glmIdentity}
  });
  await store.event('v2-session',{
    type:'usage',scope:'request',source:'gateway',turnId:'t1',data:{model:glmKey},
    eff:{requestId:'r2',source:'workbuddy',modelKey:glmKey,segmentId:'seg1',pricing:'estimate',
      estimatedCredits:40,estimatedTotalCredits:40,imputedCredits:0,reportedCredits:null,
      multiplier:0.69,startedAt:iso(base+1000),rateScale:1,identity:glmIdentity}
  });
  await store.close();
  store=await new Store(root).open();
  let eff=new EffGuardrails({store,providers:{get:key=>key===glmKey?glm:null}});
  const first=await eff.read('v2-session');
  close(first.budget.actualCredits,996.16);
  close(first.session.credits.actualCredits,996.16);
  close(first.budget.budgetUsedCredits,1036.16);
  assert.equal(first.budget.reason,'process_restart');
  const session=store.session('v2-session');
  assert.equal(session.eff.reconciliation.openWindow,null);
  assert.equal(session.eff.reconciliation.lastReason,'process_restart');
  assert.equal(session.eff.estimatedCredits,340);
  await store.mutate(state=>{
    state.eff.modelRates[glmKey]={
      ...MODEL_RATE_DEFAULTS[glmKey],identity:glmIdentity,inPerM:330,cachedWeight:0.21,outPerM:2000,
      scale:2,calibration:'learned',basis:'model-split-v2',updatedAt:iso(base),samples:5,seedVersion:MODEL_RATE_DEFAULTS[glmKey].seedVersion
    };
  });
  eff=new EffGuardrails({store,providers:{get:key=>key===glmKey?glm:null}});
  const second=await eff.read('v2-session');
  close(second.budget.actualCredits,996.16);
  close(second.session.credits.actualCredits,996.16);
  close(second.budget.budgetUsedCredits,1036.16);
  assert.equal(second.budget.reason,'process_restart');
  assert.equal(session.eff.estimatedCredits,340);
});

test('D4-12 hydration replaces synthetic with late real usage once across repeated restores',async t=>{
  const root=await makeRoot(t,'eff-mig-d412');
  const store=await new Store(root).open();
  t.after(()=>store.close().catch(()=>{}));
  await store.mutate(state=>{
    state.projects=[{id:'p1',name:'p1',path:root}];
    state.sessions=[{
      id:'checkpoint-session',projectId:'p1',runtimeId:'claude',selection:{modelKey:glmKey,identity:glmIdentity},status:'idle',
      eff:{version:2,budget:null,estimatedCredits:0,imputedCredits:0,revision:0,lastUsageId:null,lastTurnId:'t1',
        samplesByPair:{},stats:null,lastTurn:null,rateAlertAt:null,
        reconciliation:{version:2,closedWindows:[],openWindow:null,legacyUntilUsageId:null,lastReason:null}}
    }];
  });
  const synthetic=await store.event('checkpoint-session',{
    type:'usage',scope:'request',source:'gateway',turnId:'t1',data:{model:glmKey},
    eff:{requestId:'same-request',source:'workbuddy',modelKey:glmKey,pricing:'unknown',synthetic:true,
      estimatedCredits:null,estimatedTotalCredits:58.4936736,imputedCredits:58.4936736,reportedCredits:null,
      multiplier:0.69,startedAt:iso(base),rateScale:1,identity:glmIdentity}
  });
  const real=await store.event('checkpoint-session',{
    type:'usage',scope:'request',source:'gateway',turnId:'t1',data:{model:glmKey,credits:10},
    eff:{requestId:'same-request',source:'workbuddy',modelKey:glmKey,pricing:'reported',
      estimatedCredits:null,estimatedTotalCredits:null,imputedCredits:0,reportedCredits:10,
      multiplier:0.69,startedAt:iso(base+1000),rateScale:1,identity:glmIdentity}
  });
  assert.ok(synthetic.id);
  assert.ok(real.id);
  await store.mutate(state=>{
    const session=state.sessions.find(item=>item.id==='checkpoint-session');
    session.eff.estimatedCredits=58.4936736;
    session.eff.imputedCredits=58.4936736;
    session.eff.lastUsageId=synthetic.id;
  });
  let eff=new EffGuardrails({store,providers:{get:key=>key===glmKey?glm:null}});
  const first=await eff.read('checkpoint-session');
  close(first.session.credits.estimatedCredits,10);
  close(first.session.credits.reportedCredits,10);
  close(first.session.credits.budgetUsedCredits,10);
  assert.equal(store.session('checkpoint-session').eff.estimatedCredits,10);
  eff=new EffGuardrails({store,providers:{get:key=>key===glmKey?glm:null}});
  const second=await eff.read('checkpoint-session');
  close(second.session.credits.estimatedCredits,10);
  close(second.session.credits.reportedCredits,10);
  close(second.session.credits.budgetUsedCredits,10);
});

test('D4-13 public snapshot strips calibration, history and reconciliation internals while keeping compat fields',async t=>{
  const root=await makeRoot(t,'eff-mig-d413');
  const store=await new Store(root).open();
  t.after(()=>store.close().catch(()=>{}));
  await store.mutate(state=>{
    state.eff=createEffState();
    state.eff.history[JSON.stringify([glmKey,'claude'])]={s1:[{turnId:'t1',endedAt:iso(base),multiplier:0.69,mainRequests:1,inputSum:1000,inputSamples:1,auxWeightedIn:0,weightedOut:0,complete:true}]};
    state.eff.modelRates[glmKey]={...MODEL_RATE_DEFAULTS[glmKey],identity:glmIdentity,scale:2,calibration:'learned'};
    state.eff.calibrationCandidates[glmKey]={identity:glmIdentity,seedVersion:1,samples:1,lastAppliedWindowId:'w1',windows:[
      {windowId:'w1',endedAt:iso(base),candidateScale:2,quality:'clean',dropCredits:200,imputedShare:0,seedVersion:1}
    ]};
    state.projects=[{id:'p1',name:'p1',path:root}];
    state.sessions=[{
      id:'snap-session',projectId:'p1',runtimeId:'claude',selection:{modelKey:glmKey,identity:glmIdentity},status:'idle',
      eff:{
        version:2,budget:null,estimatedCredits:12,imputedCredits:0,revision:2,lastUsageId:'u1',lastTurnId:'t1',
        rateAlertAt:iso(base),samplesByPair:{a:1},stats:{mainRequests:1},lastTurn:{turnId:'t1'},
        reconciliation:{version:2,closedWindows:[],openWindow:null,legacyUntilUsageId:null,lastReason:null}
      }
    }];
  });
  const snap=store.snapshot();
  assert.equal(Object.hasOwn(snap.eff,'history'),false);
  assert.equal(Object.hasOwn(snap.eff,'modelRates'),false);
  assert.equal(Object.hasOwn(snap.eff,'calibrationCandidates'),false);
  assert.equal(snap.eff.version,2);
  assert.equal(snap.eff.rates.workbuddy.inPerM,330);
  const session=snap.sessions[0];
  for(const key of ['reconciliation','lastUsageId','lastTurnId','rateAlertAt','samplesByPair','stats','lastTurn']){
    assert.equal(Object.hasOwn(session.eff,key),false,`snapshot leaked eff.${key}`);
  }
  assert.equal(session.eff.estimatedCredits,12);
  assert.equal(session.eff.version,2);
});

test('D4-14 legacy source calibrate still accepts its split-basis sample and uses EMA',()=>{
  const accountA={balance:1000,unit:'积分',parts:[],checkin:null,fetchedAt:iso(base),error:null};
  const accountB={balance:700,unit:'积分',parts:[],checkin:null,fetchedAt:iso(base+600000),error:null};
  const previous={inPerM:200,outPerM:100,updatedAt:null,samples:1,basis:'split'};
  const result=calibrate(previous,accountA,accountB,{elapsedMs:600000,sessions:['s1'],weightedIn:1_000_000,weightedOut:0});
  assert.equal(result.accepted,true);
  assert.equal(result.rate.basis,'split');
  assert.equal(result.rate.outPerM,100);
  const sample=(300*1e6)/1_000_000;
  close(result.sample,sample);
  close(result.rate.inPerM,0.8*200+0.2*sample);
  const outlier=calibrate({inPerM:100,outPerM:100,samples:1,basis:'split'},accountA,{...accountB,balance:0},{elapsedMs:600000,sessions:['s1'],weightedIn:1_000_000,weightedOut:0});
  assert.equal(outlier.accepted,false);
  assert.equal(outlier.reason,'outlier');
});
