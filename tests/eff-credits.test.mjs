import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {RuntimeLifecycle} from '../app/core/lifecycle.mjs';
import {normalizeWorkbuddy,normalizeQoder,normalizeAntigravity} from '../app/core/catalog.mjs';
import {billUsage,foldTurn,foldSession,estimateTurn,normalizeEffState} from '../app/services/eff-guardrails.mjs';
import {MODEL_RATE_DEFAULTS,WORKBUDDY_FALLBACK_RATE,normalizeModelRate,resolveModelRate,effectiveLedgerCredits,shouldReplaceUsage} from '../app/services/eff-credits.mjs';
import {relayCompletion} from '../app/services/gateway-usage.mjs';

const at='2026-12-18T12:00:00.000Z';
const close=(actual,expected,msg)=>assert.ok(Math.abs(actual-expected)<1e-8,msg??`${actual} != ${expected}`);
const glmKey='workbuddy:glm-5.4';
const glmRate=MODEL_RATE_DEFAULTS[glmKey];
const provisionalGlmRate={inPerM:330,cachedWeight:0.17,outPerM:1580,scale:1,calibration:'uncalibrated',reasoningBilling:'separate'};
const eventOf=(data,extra={})=>({type:'usage',scope:'request',source:'gateway',at,data,...extra});
const billingOf=(modelKey,multiplier,extra={})=>({requestId:'req-'+modelKey,startedAt:at,modelKey,source:'workbuddy',multiplier,pricing:{base:multiplier,free:false},runtimeId:'claude',auxiliary:false,...extra});

test('D1-01 summary fixture reproduces 313 and 996.16 with provisional GLM price and imputation',()=>{
  const realData=[],oldRows=[],newRows=[];
  for(let i=0;i<89;i++){
    const prompt=i===88?172763:172781;
    const cached=i===88?167512:167487;
    const completion=i===88?1425:1416;
    const chars=i===88?3445:3532;
    const auxiliary=i>=86&&i<=88;
    const data={
      prompt_tokens:prompt,
      completion_tokens:completion,
      cached_tokens:cached,
      cache_status:'reported',
      reasoning_tokens:null,
      usage_accounting:{attempts:1,unknown_prompt_attempts:0,unknown_completion_attempts:0,unknown_reasoning_attempts:1,known_prompt_tokens:prompt,known_completion_tokens:completion}
    };
    realData.push({prompt,cached,completion,chars});
    const billing=billingOf(glmKey,0.69,{requestId:'glm-'+i,auxiliary,identity:'glm-id',reasoning:'high'});
    const event=eventOf(data);
    const oldRow=billUsage(event,billing,{},{modelRate:{inPerM:330,outPerM:1580,cachedWeight:0.02,scale:1},estimateUnknown:false,hints:{reasoningChars:chars}});
    const newRow=billUsage(event,billing,{},{modelRate:provisionalGlmRate,estimateUnknown:true,hints:{reasoningChars:chars}});
    oldRows.push({...event,eff:oldRow});
    newRows.push({...event,eff:newRow});
  }
  for(let i=0;i<2;i++){
    const billing=billingOf(glmKey,0.69,{requestId:'synthetic-'+i,identity:'glm-id',reasoning:'high'});
    const event=eventOf({model:glmKey,auxiliary:false});
    const row=billUsage(event,billing,{},{modelRate:provisionalGlmRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:172781}});
    assert.equal(row.synthetic,true);
    assert.equal(row.pricing,'unknown');
    newRows.push({...event,eff:row});
  }

  const promptSum=realData.reduce((n,r)=>n+r.prompt,0);
  const cachedSum=realData.reduce((n,r)=>n+r.cached,0);
  const completionSum=realData.reduce((n,r)=>n+r.completion,0);
  const charSum=realData.reduce((n,r)=>n+r.chars,0);
  assert.equal(promptSum,15377491);
  assert.equal(cachedSum,14906368);
  assert.equal(completionSum,126033);
  assert.equal(charSum,314261);

  const oldStats=foldTurn(oldRows);
  const oldSum=oldRows.reduce((n,r)=>n+r.eff.estimatedCredits,0);
  close(oldSum,312.559483572);
  assert.equal(Math.round(oldSum),313);
  const balanceDrop=5593.16-4597.00;
  close(balanceDrop,996.16);
  close(balanceDrop-oldSum,683.600516428);
  assert.ok(Math.abs(balanceDrop/oldSum-3.1871053427)<1e-6);
  assert.equal(oldStats.mainRequests+oldStats.auxiliaryRequests,89);
  assert.equal(oldStats.totalRequests,89);

  const newStats=foldTurn(newRows);
  const knownSum=newRows.filter(r=>!r.eff.synthetic).reduce((n,r)=>n+r.eff.estimatedCredits,0);
  const reasoningTokens=newRows.reduce((n,r)=>n+(r.eff.imputation?.reasoningTokens??0),0);
  const reasoningCredits=newRows.filter(r=>!r.eff.synthetic).reduce((n,r)=>n+(r.eff.imputation?.credits??0),0);
  const syntheticCredits=newRows.filter(r=>r.eff.synthetic).reduce((n,r)=>n+(r.eff.imputation?.credits??0),0);
  const totalSum=newRows.reduce((n,r)=>n+effectiveLedgerCredits(r.eff),0);
  close(knownSum,821.686482612);
  assert.equal(reasoningTokens,78566);
  close(reasoningCredits,85.6526532);
  close(syntheticCredits,150.1318146);
  close(totalSum,1057.470950412);
  close(newStats.estimatedTotalCredits,1057.470950412);
  assert.equal(newStats.hasImputation,true);
  assert.equal(newStats.syntheticRequests,2);
  assert.equal(newStats.unknownReasoningRequests,89);
  assert.equal(newStats.calibration,'uncalibrated');
  assert.equal(newStats.mainRequests,88);
  assert.equal(newStats.auxiliaryRequests,3);
  assert.equal(newStats.mainRequests+newStats.auxiliaryRequests,91);
  assert.equal(newStats.totalRequests,91);
  assert.ok(Math.abs(totalSum-996.16)/996.16<0.1);

  const measuredRows=[];
  const measuredRate={...glmRate,cachedWeight:0.21,outPerM:920,reasoningBilling:'separate'};
  for(let i=0;i<89;i++){
    const r=realData[i];
    const auxiliary=i>=86&&i<=88;
    const data={
      prompt_tokens:r.prompt,completion_tokens:r.completion,cached_tokens:r.cached,cache_status:'reported',
      reasoning_tokens:null,
      usage_accounting:{attempts:1,unknown_prompt_attempts:0,unknown_completion_attempts:0,unknown_reasoning_attempts:1,known_prompt_tokens:r.prompt,known_completion_tokens:r.completion}
    };
    const billing=billingOf(glmKey,0.69,{requestId:'measured-'+i,auxiliary,identity:'glm-id',reasoning:'high'});
    const row=billUsage(eventOf(data),billing,{},{modelRate:measuredRate,estimateUnknown:true,hints:{reasoningChars:r.chars}});
    measuredRows.push({...eventOf(data),eff:row});
  }
  for(let i=0;i<2;i++){
    const billing=billingOf(glmKey,0.69,{requestId:'measured-synthetic-'+i,identity:'glm-id',reasoning:'high'});
    const row=billUsage(eventOf({model:glmKey,auxiliary:false}),billing,{},{modelRate:measuredRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:172781}});
    measuredRows.push({...eventOf({model:glmKey,auxiliary:false}),eff:row});
  }
  const approxMeasured=(actual,expected,msg)=>assert.ok(Math.abs(actual-expected)<1e-6,msg??`${actual} != ${expected}`);
  const measuredKnown=measuredRows.filter(r=>!r.eff.synthetic).reduce((n,r)=>n+r.eff.estimatedCredits,0);
  const measuredReasoning=measuredRows.filter(r=>!r.eff.synthetic).reduce((n,r)=>n+(r.eff.imputation?.credits??0),0);
  const measuredSynthetic=measuredRows.filter(r=>r.eff.synthetic).reduce((n,r)=>n+(r.eff.imputation?.credits??0),0);
  const measuredTotal=measuredRows.reduce((n,r)=>n+effectiveLedgerCredits(r.eff),0);
  approxMeasured(measuredKnown,900.058254156);
  approxMeasured(measuredReasoning,49.8736968);
  approxMeasured(measuredSynthetic,120.2867202);
  approxMeasured(measuredTotal,1070.218671156);
  assert.ok(Math.abs(measuredTotal-996.16)/996.16<0.1);
});

test('D1-02 model rate isolation and per-model Kimi override',()=>{
  const data={prompt_tokens:100000,cached_tokens:100000,cache_status:'reported',completion_tokens:1000};
  const bill=(modelKey,multiplier,extra={})=>billUsage(eventOf(data),billingOf(modelKey,multiplier,extra),{});
  const ds=bill('workbuddy:deepseek-v4.1-flash',0.11,{requestId:'iso-ds'});
  const glm=bill(glmKey,0.69,{requestId:'iso-glm'});
  const kimi=bill('workbuddy:kimi-k3.1-pro',0.97,{requestId:'iso-kimi'});
  close(ds.estimatedTotalCredits,0.2464);
  close(glm.estimatedTotalCredits,5.72631);
  close(kimi.estimatedTotalCredits,7.9346);
  assert.equal(ds.calibration,'measured');
  assert.equal(glm.calibration,'measured');
  assert.equal(kimi.calibration,'uncalibrated');
  assert.equal(ds.cachedWeight,0.02);
  assert.equal(glm.cachedWeight,0.216);
  assert.equal(kimi.cachedWeight,0.2);

  const modelRates={'workbuddy:kimi-k3.1-pro':{...MODEL_RATE_DEFAULTS['workbuddy:kimi-k3.1-pro'],outPerM:2000}};
  const kimi2=billUsage(eventOf(data),billingOf('workbuddy:kimi-k3.1-pro',0.97,{requestId:'iso-kimi-2'}),{},{modelRates});
  close(kimi2.estimatedTotalCredits,8.342);
  close(bill('workbuddy:deepseek-v4.1-flash',0.11,{requestId:'iso-ds-2'}).estimatedTotalCredits,0.2464);
  close(bill(glmKey,0.69,{requestId:'iso-glm-2'}).estimatedTotalCredits,5.72631);

  const normalized=normalizeModelRate({modelKey:glmKey,identity:'glm-id',scale:3.2,calibration:'learned',samples:5,inPerM:-1,seedVersion:glmRate.seedVersion},{...glmRate,modelKey:glmKey,identity:'glm-id'});
  assert.equal(normalized.inPerM,330);
  assert.equal(normalized.scale,3.2);
  assert.equal(normalized.calibration,'learned');
  assert.equal(normalized.reasoningBilling,'in_completion');
  const changed=normalizeModelRate({modelKey:glmKey,identity:'old-id',inPerM:80,scale:3.2,calibration:'learned',samples:5,basis:'model-split-v2',seedVersion:1},{...glmRate,modelKey:glmKey,identity:'new-id'});
  assert.equal(changed.inPerM,330);
  assert.equal(changed.scale,1);
  assert.equal(changed.calibration,'measured');
  assert.equal(changed.samples,0);
});

test('D1-03 unknown WorkBuddy model uses fallback weight and null multiplier yields null credits',()=>{
  const data={prompt_tokens:100000,cached_tokens:100000,cache_status:'reported',completion_tokens:0};
  const unknown=billUsage(eventOf(data),billingOf('workbuddy:future-model',0.6,{requestId:'future-1'}),{});
  close(unknown.estimatedTotalCredits,3.96);
  assert.equal(unknown.cachedWeight,0.2);
  assert.equal(unknown.calibration,'uncalibrated');
  const noMult=billUsage(eventOf(data),billingOf('workbuddy:future-model',null,{requestId:'future-2',pricing:{base:null,free:false}}),{});
  assert.equal(noMult.estimatedCredits,null);
  assert.equal(noMult.estimatedTotalCredits,null);
  assert.equal(effectiveLedgerCredits(noMult),null);
  const resolved=resolveModelRate({modelKey:'workbuddy:future-model',identity:null,source:'workbuddy',multiplier:0.6,modelRates:{}});
  assert.equal(resolved.rate.cachedWeight,WORKBUDDY_FALLBACK_RATE.cachedWeight);
  assert.equal(resolveModelRate({modelKey:glmKey,source:'workbuddy',multiplier:0}).calibration,'free');
  assert.equal(resolveModelRate({modelKey:'qoder:x',source:'qoder',multiplier:1}).calibration,'unknown');
});

test('D1-04 reasoning imputation covers unknown chars, known reasoning, fallback, disabled, legacy and covered attempts',()=>{
  let seq=0;
  const separateGlmRate={...glmRate,reasoningBilling:'separate',cachedWeight:0.21,outPerM:920,seedVersion:1};
  const bill=(data,hints={},billing={})=>billUsage(eventOf(data),billingOf(glmKey,0.69,{requestId:'reason-'+(++seq),identity:'glm-id',reasoning:'high',...billing}),{},{modelRate:separateGlmRate,estimateUnknown:true,hints});
  const charsRow=bill({prompt_tokens:0,completion_tokens:0,reasoning_tokens:null},{reasoningChars:4096});
  assert.equal(charsRow.imputation.reasoningTokens,1024);
  close(charsRow.imputedCredits,0.6500352);
  assert.ok(charsRow.imputation.reasons.includes('reasoning_unknown'));
  assert.ok(charsRow.imputation.basis.includes('reasoning_chars'));

  const knownRow=bill({prompt_tokens:1000,completion_tokens:2000,reasoning_tokens:1500},{reasoningChars:4096});
  assert.equal(knownRow.imputation.reasoningTokens,0);
  assert.equal(knownRow.imputedCredits,0);
  close(knownRow.estimatedCredits,(1000*330+2000*920)*0.69/1e6);

  const fallbackRow=bill({prompt_tokens:1000,completion_tokens:100,reasoning_tokens:null});
  assert.equal(fallbackRow.imputation.reasoningTokens,256);
  assert.ok(fallbackRow.imputation.basis.includes('reasoning_fallback'));

  const disabledRow=bill({prompt_tokens:1000,completion_tokens:100,reasoning_tokens:null},{reasoningChars:4096},{reasoning:'none'});
  assert.equal(disabledRow.imputation.reasoningTokens,0);
  assert.equal(disabledRow.imputedCredits,0);
  assert.equal(disabledRow.hasImputation,false);

  const legacyRow=bill({prompt_tokens:1000,completion_tokens:100});
  assert.equal(legacyRow.imputation.reasoningTokens,0);
  assert.equal(legacyRow.imputedCredits,0);
  assert.equal(legacyRow.hasImputation,false);
  close(legacyRow.estimatedCredits,(1000*330+100*920)*0.69/1e6);

  const coveredRow=bill({
    prompt_tokens:1000,
    completion_tokens:null,
    reasoning_tokens:null,
    usage_accounting:{attempts:1,unknown_prompt_attempts:0,unknown_completion_attempts:1,unknown_reasoning_attempts:1,known_prompt_tokens:1000,known_completion_tokens:0}
  },{requestOutputCap:4096});
  assert.equal(coveredRow.imputation.completionTokens,4096);
  assert.equal(coveredRow.imputation.reasoningTokens,0);
  assert.ok(!coveredRow.imputation.reasons.includes('reasoning_unknown'));
});

test('D1-04b default model rates do not impute reasoning already inside completion_tokens',()=>{
  const dsKey='workbuddy:deepseek-v4.1-flash';
  const models=[
    {key:dsKey,mult:0.11,identity:'ds-id'},
    {key:glmKey,mult:0.69,identity:'glm-id'}
  ];
  for(const model of models){
    for(const reasoningChars of [281,4096]){
      const row=billUsage(
        eventOf({prompt_tokens:16101,cached_tokens:2048,cache_status:'reported',completion_tokens:66,reasoning_tokens:null}),
        billingOf(model.key,model.mult,{requestId:`no-reason-${model.key}-${reasoningChars}`,identity:model.identity,reasoning:'high'}),
        {},
        {estimateUnknown:true,hints:{reasoningChars}}
      );
      assert.equal(row.imputation.reasoningTokens,0,`${model.key} chars=${reasoningChars}`);
      assert.equal(row.imputedCredits,0,`${model.key} chars=${reasoningChars}`);
      assert.equal(row.hasImputation,false,`${model.key} chars=${reasoningChars}`);
      assert.ok(!row.imputation.reasons.some(reason=>/reasoning/.test(reason)),`${model.key} reasons`);
      assert.ok(!row.imputation.basis.some(basis=>/reasoning/.test(basis)),`${model.key} basis`);
      assert.equal(row.imputation.promptTokens,0);
      assert.equal(row.imputation.completionTokens,0);
    }
  }

  const measured=billUsage(
    eventOf({prompt_tokens:16101,cached_tokens:2048,cache_status:'reported',completion_tokens:66,reasoning_tokens:null}),
    billingOf(dsKey,0.11,{requestId:'no-reason-measured',identity:'ds-id',reasoning:'high'}),
    {},
    {estimateUnknown:true,hints:{reasoningChars:281}}
  );
  close(measured.estimatedTotalCredits,0.523081548);
  assert.ok(Math.abs(measured.estimatedTotalCredits-0.5231)<1e-4);

  const synthetic=billUsage(
    eventOf({model:dsKey,auxiliary:false}),
    billingOf(dsKey,0.11,{requestId:'no-reason-synthetic',identity:'ds-id',reasoning:'high'}),
    {},
    {estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:100000,modelOutputCap:32768}}
  );
  assert.equal(synthetic.imputation.reasoningTokens,0);
  close(synthetic.imputedCredits,(100000*330+32768*1580)*0.11/1e6);

  const saved={...MODEL_RATE_DEFAULTS[dsKey],identity:'ds-id',reasoningBilling:'separate'};
  const resolved=resolveModelRate({modelKey:dsKey,identity:'ds-id',source:'workbuddy',multiplier:0.11,modelRates:{[dsKey]:saved}});
  assert.equal(resolved.rate.reasoningBilling,'in_completion');
  const storedRow=billUsage(
    eventOf({prompt_tokens:1000,completion_tokens:100,reasoning_tokens:null}),
    billingOf(dsKey,0.11,{requestId:'no-reason-stored',identity:'ds-id',reasoning:'high'}),
    {},
    {estimateUnknown:true,modelRates:{[dsKey]:saved},hints:{reasoningChars:4096}}
  );
  assert.equal(storedRow.imputation.reasoningTokens,0);
  assert.equal(storedRow.imputedCredits,0);
  assert.equal(storedRow.hasImputation,false);
});

test('D1-04c old-seed learned GLM rate resets to new measured defaults',()=>{
  const saved={
    ...MODEL_RATE_DEFAULTS[glmKey],identity:'glm-id',inPerM:330,cachedWeight:0.21,outPerM:920,
    scale:2,calibration:'learned',basis:'model-split-v2',updatedAt:at,samples:5,seedVersion:1
  };
  const resolved=resolveModelRate({modelKey:glmKey,identity:'glm-id',source:'workbuddy',multiplier:0.69,modelRates:{[glmKey]:saved}});
  assert.equal(resolved.rate.outPerM,1171);
  assert.equal(resolved.rate.cachedWeight,0.216);
  assert.equal(resolved.rate.scale,1);
  assert.equal(resolved.rate.calibration,'measured');
  assert.equal(resolved.rate.samples,0);
  assert.equal(resolved.rate.seedVersion,MODEL_RATE_DEFAULTS[glmKey].seedVersion);
  assert.equal(resolved.rate.reasoningBilling,'in_completion');
});

async function setupManager(t,model){
  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-credits-'));
  const store=await new Store(root).open();
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:[model],account:{balance:10000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null}}};
  });
  class FakeAdapter extends RuntimeLifecycle{
    async prompt(){this.running=true;}
    async cancel(){this.cancelled=true;}
    async close(){this.closed=true;this.running=false;}
  }
  const providers={get:key=>key===model.key?model:null,account:async()=>store.state.catalog.workbuddy.account};
  const gateway={register:async(_m,v)=>({baseURL:'http://127.0.0.1:1/v1',key:'fixture',model:v.id})};
  const manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter}});
  t.after(async()=>{await manager.close();await store.close();await rm(root,{recursive:true,force:true});});
  const session=await manager.create({projectId:'p1',runtimeId:'claude',selection:{modelKey:model.key,identity:model.identity,contextTokens:model.contextMaximum,reasoning:'high'}});
  await manager.prompt(session.id,'go');
  return {root,store,manager,session,run:manager.runs.get(session.id)};
}

test('D1-05 synthetic missing usage is created only for sent requests and carries conservative imputation',async t=>{
  const unknownMult=billUsage(eventOf({model:glmKey,auxiliary:false}),billingOf(glmKey,null,{requestId:'syn-unknown-mult',pricing:{base:null,free:false}}),{},{modelRate:glmRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:100000,modelOutputCap:32768}});
  assert.equal(unknownMult.imputedCredits,null);
  assert.equal(unknownMult.estimatedTotalCredits,null);
  assert.ok(unknownMult.imputation.reasons.includes('synthetic'));
  assert.equal(effectiveLedgerCredits(unknownMult),null);

  const capped=billUsage(eventOf({model:glmKey,auxiliary:false}),billingOf(glmKey,0.69,{requestId:'syn-cap'}),{},{modelRate:glmRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:100000,requestOutputCap:4096,modelOutputCap:32768}});
  assert.equal(capped.imputation.completionTokens,4096);
  assert.ok(capped.imputation.basis.includes('request_output_cap'));
  close(capped.imputedCredits,(100000*330+4096*1171)*0.69/1e6);

  const ctxFallback=billUsage(eventOf({model:glmKey,auxiliary:false}),billingOf(glmKey,0.69,{requestId:'syn-ctx'}),{},{modelRate:glmRate,estimateUnknown:true,synthetic:true,hints:{contextWindow:8192}});
  assert.equal(ctxFallback.imputation.promptTokens,8192);
  assert.ok(ctxFallback.imputation.basis.includes('context_fallback'));

  const free=billUsage(eventOf({model:glmKey,auxiliary:false}),billingOf(glmKey,0,{requestId:'syn-free',pricing:{base:0,free:true}}),{},{modelRate:glmRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:100000,modelOutputCap:32768}});
  assert.equal(free.estimatedCredits,0);
  assert.equal(free.imputedCredits,0);
  assert.equal(free.hasImputation,false);

  const model=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},at);
  const {store,manager,session,run}=await setupManager(t,model);
  const seed=manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:model.key,pricing:model.pricing,multiplier:0.69,startedAt:at,auxiliary:false,reasoning:'high'});
  await manager.gateway.onUsage(session.id,eventOf({prompt_tokens:100000,completion_tokens:200,auxiliary:false}),run.id,seed.bill);
  const before=(await store.events(session.id)).filter(e=>e.type==='usage').length;

  const unsent=manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:model.key,pricing:model.pricing,multiplier:0.69,startedAt:at,auxiliary:false,reasoning:'high'});
  await unsent.end({sent:false,usageSeen:false});
  assert.equal((await store.events(session.id)).filter(e=>e.type==='usage').length,before);

  const missing=manager.eff.openRequest({bindingId:session.id,turnId:run.id,source:'workbuddy',runtimeId:'claude',modelKey:model.key,pricing:model.pricing,multiplier:0.69,startedAt:at,auxiliary:false,reasoning:'high'});
  await missing.end({sent:true,usageSeen:false});
  const events=await store.events(session.id);
  const rows=events.filter(e=>e.type==='usage'&&e.eff?.requestId===missing.bill.requestId);
  assert.equal(rows.length,1);
  const eff=rows[0].eff;
  assert.equal(eff.synthetic,true);
  assert.equal(eff.pricing,'unknown');
  assert.equal(eff.estimatedCredits,null);
  assert.equal(eff.reportedCredits,null);
  close(eff.imputedCredits,49.24621632);
  close(eff.estimatedTotalCredits,49.24621632);
  assert.equal(eff.hasImputation,true);
  assert.equal(eff.imputation.promptTokens,100000);
  assert.equal(eff.imputation.completionTokens,32768);
});

test('D1-06 synthetic placeholder is replaced by late real usage without double counting',async t=>{
  const model=normalizeWorkbuddy({id:'glm-5.4',name:'GLM-5.4',creditMultiplier:0.69,contextWindow:200000,maxTokens:32768,reasoning:{supportedEfforts:['low','high']}},at);
  const {store,manager,session,run}=await setupManager(t,model);
  const hydrated=await manager.eff.hydrateSession(session);
  const billing=billingOf(model.key,0.69,{requestId:'same-1',pricing:model.pricing,identity:model.identity,reasoning:'high',contextWindow:200000,modelOutputCap:32768});
  const synthetic=billUsage(eventOf({model:model.key,auxiliary:false}),billing,{},{modelRate:glmRate,estimateUnknown:true,synthetic:true,hints:{recentPromptTokens:100000,modelOutputCap:32768}});
  close(synthetic.imputedCredits,49.24621632);
  await manager.eff.writeLedgerRow(session,hydrated,{turnId:run.id,run,ledgerRow:synthetic,eventPayload:{type:'usage',scope:'request',source:'gateway',data:{model:model.key,auxiliary:false}}});
  const eff=manager.eff.ensureSessionEff(session);
  assert.equal(eff.stats.syntheticRequests,1);
  assert.equal(eff.stats.totalRequests,1);
  close(eff.stats.estimatedTotalCredits,49.24621632);
  close(eff.imputedCredits,49.24621632);

  const realEvent=eventOf({prompt_tokens:10000,completion_tokens:100,credits:10,auxiliary:false});
  await manager.gateway.onUsage(session.id,realEvent,run.id,billing);
  assert.equal(eff.stats.totalRequests,1);
  assert.equal(eff.stats.syntheticRequests,0);
  assert.equal(eff.stats.mainRequests,1);
  assert.equal(eff.stats.coverage.unknownRequests,0);
  assert.equal(eff.stats.coverage.pricedRequests,1);
  close(eff.stats.estimatedTotalCredits,10);
  close(eff.stats.reportedCredits,10);
  close(eff.stats.imputedCredits,0);
  close(eff.estimatedCredits,10);
  close(eff.imputedCredits,0);

  const usageBefore=(await store.events(session.id)).filter(e=>e.type==='usage').length;
  await manager.gateway.onUsage(session.id,realEvent,run.id,billing);
  assert.equal((await store.events(session.id)).filter(e=>e.type==='usage').length,usageBefore);
  close(eff.estimatedCredits,10);
  assert.equal(eff.stats.totalRequests,1);
  assert.equal(eff.stats.syntheticRequests,0);
  assert.equal(shouldReplaceUsage({pricing:'reported',reportedCredits:10},{pricing:'reported',reportedCredits:10}),false);
  assert.equal(shouldReplaceUsage({synthetic:true,pricing:'unknown'},{pricing:'estimate',estimatedCredits:1}),true);
});

test('D1-07 reasoning characters are counted per gateway request for SSE and non-stream frames',async()=>{
  const encoder=new TextEncoder();
  const makeSSE=()=>{
    let controller;
    const stream=new ReadableStream({start(c){controller=c;}});
    return {
      response:new Response(stream,{headers:{'content-type':'text/event-stream'}}),
      push(text){controller.enqueue(encoder.encode(text));},
      close(){controller.close();}
    };
  };
  const res=()=>({write(){return true;},end(){}});
  const frame=delta=>'data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\n';
  const runStream=(sse,onCount)=>relayCompletion(sse.response,res(),{signal:new AbortController().signal,includeUsage:false,model:'m',contextWindow:null,onReasoningChars:onCount});
  const s1=makeSSE(),s2=makeSSE();
  let c1=0,c2=0;
  const p1=runStream(s1,n=>{c1+=n;});
  const p2=runStream(s2,n=>{c2+=n;});
  s1.push(frame({reasoning_content:'a'.repeat(2048)}));
  s2.push(frame({reasoning_content:'b'.repeat(1024)}));
  s1.push(frame({reasoning_content:'c'.repeat(2048)}));
  s2.push(frame({reasoning_content:'d'.repeat(1024)}));
  s1.push('data: [DONE]\n\n');s2.push('data: [DONE]\n\n');
  s1.close();s2.close();
  await Promise.all([p1,p2]);
  assert.equal(c1,4096);
  assert.equal(c2,2048);

  const both=makeSSE();
  let bothCount=0;
  const p3=runStream(both,n=>{bothCount+=n;});
  both.push('data: '+JSON.stringify({choices:[{index:0,delta:{reasoning_content:'abcd'},message:{reasoning_content:'abcd'}}]})+'\n\ndata: [DONE]\n\n');
  both.close();
  await p3;
  assert.equal(bothCount,4);

  let nonStreamCount=0;
  const upstream=new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'ok',reasoning_content:'x'.repeat(1234)},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:2}}),{headers:{'content-type':'application/json'}});
  await relayCompletion(upstream,res(),{signal:new AbortController().signal,includeUsage:true,model:'m',contextWindow:null,onReasoningChars:n=>{nonStreamCount+=n;}});
  assert.equal(nonStreamCount,1234);
});

test('D1-08 history samples reprice by model rates while legacy samples respect discount compatibility',()=>{
  const pair=JSON.stringify([glmKey,'claude']);
  const v2={
    turnId:'t1',endedAt:at,multiplier:0.69,mainRequests:1,inputSum:100000,inputSamples:1,effInputSum:25300,
    auxWeightedIn:0,weightedOut:0,complete:true,pricingVersion:2,mainPromptSum:100000,mainCachedSum:90000,
    mainOutputSum:1000,mainImputedCredits:0,auxCredits:2,modelIdentity:'glm-id',cachedWeight:0.17,rateScale:1
  };
  const history={[pair]:{s1:[v2]}};
  const exact=estimateTurn(history,{modelKey:glmKey,runtimeId:'claude',multiplier:0.69,inRate:330,outRate:1580,cachedWeight:0.17,pricedAt:at,identity:'glm-id'});
  assert.equal(exact.status,'ok');
  assert.equal(exact.basis,'exact');
  assert.equal(exact.samples,1);
  assert.equal(exact.includesAuxiliary,true);
  close(exact.lowCredits,8.85101);
  close(exact.highCredits,8.85101);
  assert.equal(exact.avgInputTokens,25300);

  const otherPair=JSON.stringify(['workbuddy:source-high','claude']);
  const tierHistory={[otherPair]:{s2:[{...v2,turnId:'t2',modelIdentity:'other-id'}]}};
  const tier=estimateTurn(tierHistory,{modelKey:'workbuddy:tier-target',runtimeId:'claude',multiplier:0.69,inRate:330,outRate:1580,cachedWeight:0.17,pricedAt:at});
  assert.equal(tier.status,'ok');
  assert.equal(tier.basis,'tier');
  assert.equal(tier.includesAuxiliary,false);
  close(tier.lowCredits,6.85101);
  close(tier.highCredits,6.85101);

  const legacyGlm={turnId:'l1',endedAt:at,multiplier:0.69,mainRequests:1,inputSum:100000,inputSamples:1,effInputSum:2000,auxWeightedIn:0,weightedOut:0,complete:true};
  const noData=estimateTurn({[pair]:{s1:[legacyGlm]}},{modelKey:glmKey,runtimeId:'claude',multiplier:0.69,inRate:330,outRate:1580,pricedAt:at});
  assert.equal(noData.status,'no_data');
  assert.equal(noData.samples,0);

  const dsPair=JSON.stringify(['workbuddy:deepseek-v4.1-flash','claude']);
  const dsLegacy={turnId:'d1',endedAt:at,multiplier:0.11,mainRequests:2,inputSum:200000,inputSamples:2,effInputSum:200000,auxWeightedIn:10000,weightedOut:0,complete:true};
  const ds=estimateTurn({[dsPair]:{s1:[dsLegacy]}},{modelKey:'workbuddy:deepseek-v4.1-flash',runtimeId:'claude',multiplier:0.11,inRate:53.6,pricedAt:at});
  assert.equal(ds.status,'ok');
  const expectedMain=2*100000*0.11*53.6/1e6;
  const expectedAux=10000*53.6/1e6;
  close(ds.lowCredits,expectedMain+expectedAux);
  assert.equal(ds.includesAuxiliary,true);

  const normalized=normalizeEffState({history:{[pair]:{s1:[v2]}}});
  const kept=normalized.history[pair].s1[0];
  assert.equal(kept.pricingVersion,2);
  assert.equal(kept.mainPromptSum,100000);
  assert.equal(kept.mainCachedSum,90000);
  assert.equal(kept.mainOutputSum,1000);
  assert.equal(kept.auxCredits,2);
  assert.equal(kept.modelIdentity,'glm-id');
  assert.equal(kept.cachedWeight,0.17);
  assert.equal(kept.rateScale,1);
  assert.deepEqual(normalizeEffState(normalized),normalized);
});

test('D1-09 Qoder keeps its original pricing results and never receives WorkBuddy imputation',()=>{
  const qRates={qoder:{inPerM:40,outPerM:null,updatedAt:at,samples:1}};
  const qFlash=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isFree:true,priceFactor:0.1},at);
  const uncalibrated=billUsage(eventOf({prompt_tokens:50000,completion_tokens:500,reasoning_tokens:null}),{requestId:'q-1',startedAt:at,modelKey:qFlash.key,source:'qoder',multiplier:qFlash.pricing.base,pricing:qFlash.pricing,runtimeId:'claude',auxiliary:false},{},{estimateUnknown:true,hints:{reasoningChars:4096}});
  assert.equal(uncalibrated.pricing,'unknown');
  assert.equal(uncalibrated.estimatedCredits,null);
  assert.equal(uncalibrated.imputedCredits,0);
  assert.equal(uncalibrated.hasImputation,false);
  assert.deepEqual(uncalibrated.imputation.reasons,[]);
  assert.equal(uncalibrated.imputation.credits,0);
  assert.equal(effectiveLedgerCredits(uncalibrated),null);

  const reportedZero=billUsage(eventOf({prompt_tokens:50000,completion_tokens:500,credits:0,reasoning_tokens:null}),{requestId:'q-2',startedAt:at,modelKey:qFlash.key,source:'qoder',multiplier:qFlash.pricing.base,pricing:qFlash.pricing,runtimeId:'claude',auxiliary:false},{...qRates},{estimateUnknown:true,hints:{reasoningChars:4096}});
  assert.equal(reportedZero.pricing,'reported');
  assert.equal(reportedZero.reportedCredits,0);
  assert.equal(reportedZero.estimatedCredits,null);
  assert.equal(reportedZero.imputedCredits,0);
  assert.equal(reportedZero.hasImputation,false);
  assert.equal(effectiveLedgerCredits(reportedZero),0);

  const qPromo=normalizeQoder({
    value:'qmodel_38max',displayName:'Qwen3.8-Max',priceFactor:0.5,
    promotion:{rule_id:'idle_time_model_credit_discount',discount_factor:0.4,window_start:'22:00',window_end:'08:00',timezone:'Asia/Shanghai'}
  },at);
  const night='2026-12-14T15:00:00.000Z';
  const promoRow=billUsage(eventOf({prompt_tokens:50000,completion_tokens:500}),{requestId:'q-3',startedAt:night,modelKey:qPromo.key,source:'qoder',multiplier:0.5,pricing:qPromo.pricing,runtimeId:'claude',auxiliary:false},{...qRates},{estimateUnknown:true});
  assert.equal(promoRow.pricing,'unknown');
  assert.equal(promoRow.promoUnconfirmed,true);
  assert.equal(promoRow.hasImputation,false);

  const qPeak=normalizeQoder({value:'dfmodel',displayName:'DeepSeek-Flash',priceFactor:0.1},at);
  const monPeak='2026-12-14T02:00:00.000Z';
  const peakRow=billUsage(eventOf({prompt_tokens:50000,completion_tokens:500}),{requestId:'q-4',startedAt:monPeak,modelKey:qPeak.key,source:'qoder',multiplier:0.1,pricing:qPeak.pricing,runtimeId:'claude',auxiliary:false},{...qRates},{estimateUnknown:true});
  assert.equal(peakRow.pricing,'unknown');
  assert.equal(peakRow.promoUnconfirmed,true);

  const freeQ=normalizeQoder({value:'qfree',displayName:'Qoder-Free',priceFactor:0},at);
  const freeRow=billUsage(eventOf({prompt_tokens:50000,completion_tokens:500,reasoning_tokens:null}),{requestId:'q-5',startedAt:at,modelKey:freeQ.key,source:'qoder',multiplier:freeQ.pricing.base,pricing:freeQ.pricing,runtimeId:'claude',auxiliary:false},{},{estimateUnknown:true,hints:{reasoningChars:4096}});
  assert.equal(freeRow.pricing,'free');
  assert.equal(freeRow.estimatedCredits,0);
  assert.equal(freeRow.hasImputation,false);
  assert.equal(freeRow.imputedCredits,0);

  const ag=normalizeAntigravity({id:'gemini-3-pro',name:'Gemini 3 Pro'});
  assert.equal(billUsage({type:'usage',scope:'native-session',data:{prompt_tokens:10000}},{modelKey:ag.key,source:'antigravity'},{},{}),null);
});

test('effectiveLedgerCredits sums estimatedCredits with valid imputedCredits and rejects invalid imputation',()=>{
  assert.equal(effectiveLedgerCredits({estimatedCredits:12.5,imputedCredits:3.25}),15.75);
  assert.equal(effectiveLedgerCredits({estimatedCredits:10,imputedCredits:-1}),null);
  assert.equal(effectiveLedgerCredits({estimatedCredits:10,imputedCredits:Number.NaN}),null);
  assert.equal(effectiveLedgerCredits({estimatedCredits:10,imputedCredits:Number.POSITIVE_INFINITY}),null);
  assert.equal(effectiveLedgerCredits({estimatedCredits:10,imputedCredits:null}),null);
  assert.equal(effectiveLedgerCredits({estimatedCredits:null,imputedCredits:4.5}),4.5);
  assert.equal(effectiveLedgerCredits({reportedCredits:0,estimatedCredits:10,imputedCredits:5}),0);
});
