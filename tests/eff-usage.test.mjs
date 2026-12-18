import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQoder,normalizeWorkbuddy,normalizeAntigravity} from '../app/core/catalog.mjs';
import {createEffState,billUsage,foldTurn,SOURCE_CACHED_WEIGHT,SOURCE_RATE_DEFAULTS,SOURCE_OUT_RATE_DEFAULTS} from '../app/services/eff-guardrails.mjs';

const rates=createEffState().rates;
const inRate=SOURCE_RATE_DEFAULTS.workbuddy;
const outRate=SOURCE_OUT_RATE_DEFAULTS.workbuddy;
const at='2026-12-14T10:00:00.000Z';

test('billUsage handles all 7 WorkBuddy multiplier tiers and the 205K calibration example',()=>{
  const tiers=[
    ['kimi-k3.1-pro',0.97],
    ['glm-5.4',0.69],
    ['step-5',0.33],
    ['deepseek-v4.1-flash',0.11],
    ['glm-5.3-flash',0.08],
    ['hy4-flash',0.03],
    ['hy4-flash-free',0]
  ];
  for(const [id,mult] of tiers){
    const model=normalizeWorkbuddy({id,name:id,creditMultiplier:mult},at);
    const row=billUsage(
      {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,completion_tokens:1_000,auxiliary:false}},
      {requestId:'req-'+id,startedAt:at,modelKey:model.key,source:'workbuddy',multiplier:model.pricing.base,pricing:model.pricing,runtimeId:'claude',auxiliary:false},
      rates
    );
    if(mult===0){
      assert.equal(row.pricing,'free');
      assert.equal(row.estimatedCredits,0);
    }else{
      assert.equal(row.pricing,'estimate');
      assert.ok(Math.abs(row.estimatedCredits-(100_000*mult*inRate+1_000*mult*outRate)/1e6)<1e-12);
    }
  }

  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const sample=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:205_000,completion_tokens:500}},
    {requestId:'req-205k',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:ds.pricing.base,pricing:ds.pricing,runtimeId:'claude',auxiliary:false},
    rates
  );
  assert.ok(Math.abs(sample.estimatedCredits-(205_000*0.11*inRate+500*0.11*outRate)/1e6)<1e-12);
  assert.equal(sample.weightedIn,205_000*0.11);
});

test('billUsage does not subtract cached tokens or double-count cache/reasoning tokens',()=>{
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const cached=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,cached_tokens:98_500,cache_creation_input_tokens:1_000,completion_tokens:2_000,reasoning_tokens:1_500}},
    {requestId:'req-cache',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false},
    rates
  );
  assert.equal(cached.contextTokens,100_000);
  assert.equal(cached.weightedIn,11_000);
  assert.ok(Math.abs(cached.estimatedCredits-(11_000*inRate+2_000*0.11*outRate)/1e6)<1e-12);

  // Explicit outRate uses completion_tokens directly without re-adding reasoning_tokens.
  const withOutRate=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,completion_tokens:2_000,reasoning_tokens:1_500}},
    {requestId:'req-out',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false},
    {...rates,workbuddy:{...rates.workbuddy,outPerM:100}}
  );
  assert.equal(withOutRate.weightedOut,220);
  assert.ok(Math.abs(withOutRate.estimatedCredits-((11_000*inRate+220*100)/1e6))<1e-12);
});

test('billUsage reads the gateway cached_tokens field only when the provider reported it',()=>{
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const billing={requestId:'req-gw',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false};
  const bill=(extra,id)=>billUsage({type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,completion_tokens:1_000,...extra}},{...billing,requestId:id},rates);

  const reported=bill({cached_tokens:80_000,cache_status:'reported'},'req-gw-reported');
  assert.equal(reported.cachedTokens,80_000);
  assert.equal(reported.effectiveIn,20_000+80_000*SOURCE_CACHED_WEIGHT.workbuddy);

  const estimated=bill({cached_tokens:80_000,cache_status:'estimated'},'req-gw-estimated');
  assert.equal(estimated.cachedTokens,null);
  assert.equal(estimated.effectiveIn,100_000);

  const unreported=bill({cached_tokens:null,cache_status:'not_reported'},'req-gw-unreported');
  assert.equal(unreported.cachedTokens,null);
  assert.equal(unreported.effectiveIn,100_000);
});

test('billUsage applies the measured cached weight by default for WorkBuddy',()=>{
  assert.deepEqual(SOURCE_CACHED_WEIGHT,{workbuddy:0.02,qoder:1});
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const billing={requestId:'req-w1',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false};

  const plain=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,completion_tokens:1_000}},
    billing,
    rates
  );
  const withCached=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:100_000,completion_tokens:1_000,prompt_tokens_details:{cached_tokens:80_000}}},
    {...billing,requestId:'req-w1-cached'},
    rates
  );

  assert.equal(plain.cachedTokens,null);
  assert.equal(plain.effectiveIn,100_000);
  assert.equal(plain.weightedIn,11_000);
  assert.equal(withCached.cachedTokens,80_000);
  const expectedEffectiveIn=20_000+80_000*SOURCE_CACHED_WEIGHT.workbuddy;
  assert.equal(withCached.effectiveIn,expectedEffectiveIn);
  assert.equal(withCached.weightedIn,expectedEffectiveIn*0.11);
  assert.ok(Math.abs(withCached.estimatedCredits-(expectedEffectiveIn*0.11*inRate+1_000*0.11*outRate)/1e6)<1e-12);
});

test('billUsage bills cached prompt tokens at an explicit cachedWeight',()=>{
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const row=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:10_000,completion_tokens:0,prompt_tokens_details:{cached_tokens:8_000}}},
    {requestId:'req-w01',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false},
    rates,
    {cachedWeight:0.1}
  );
  assert.equal(row.cachedTokens,8_000);
  assert.equal(row.effectiveIn,2_800);
  assert.ok(Math.abs(row.weightedIn-308)<1e-12);
  assert.ok(Math.abs(row.estimatedCredits-(308*inRate)/1e6)<1e-12);
});

test('billUsage clamps cached prompt tokens to prompt_tokens and treats invalid values as 0',()=>{
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const mk=data=>billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{completion_tokens:0,...data}},
    {requestId:'req-clamp',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false},
    rates,
    {cachedWeight:0.1}
  );

  const over=mk({prompt_tokens:10_000,prompt_tokens_details:{cached_tokens:15_000}});
  assert.equal(over.cachedTokens,10_000);
  assert.equal(over.effectiveIn,1_000);
  assert.ok(Math.abs(over.weightedIn-110)<1e-12);

  const negative=mk({prompt_tokens:10_000,prompt_tokens_details:{cached_tokens:-5}});
  assert.equal(negative.cachedTokens,null);
  assert.equal(negative.effectiveIn,10_000);
  assert.ok(Math.abs(negative.weightedIn-1_100)<1e-12);

  const notNumber=mk({prompt_tokens:10_000,prompt_tokens_details:{cached_tokens:'8000'}});
  assert.equal(notNumber.cachedTokens,null);
  assert.equal(notNumber.effectiveIn,10_000);
  assert.ok(Math.abs(notNumber.weightedIn-1_100)<1e-12);
});

test('foldTurn averages effectiveIn across main requests only',()=>{
  const rows=[
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:1000,auxiliary:false},eff:{requestId:'e1',pricing:'estimate',estimatedCredits:0.1,reportedCredits:null,auxiliary:false,contextTokens:1000,cachedTokens:200,effectiveIn:800}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:500,auxiliary:true},eff:{requestId:'e-aux',pricing:'free',estimatedCredits:0,reportedCredits:null,auxiliary:true,contextTokens:500,cachedTokens:450,effectiveIn:50}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:2000,auxiliary:false},eff:{requestId:'e2',pricing:'estimate',estimatedCredits:0.2,reportedCredits:null,auxiliary:false,contextTokens:2000,cachedTokens:500,effectiveIn:1500}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:3000,auxiliary:false},eff:{requestId:'e3',pricing:'estimate',estimatedCredits:0.3,reportedCredits:null,auxiliary:false,contextTokens:3000,effectiveIn:null}}
  ];
  const stats=foldTurn(rows);
  assert.equal(stats.mainRequests,3);
  assert.equal(stats.auxiliaryRequests,1);
  assert.equal(stats.avgContextTokens,2000);
  // Aux request (50) excluded; the row without effectiveIn is not a sample.
  assert.equal(stats.avgEffectiveIn,1150);
  assert.equal(stats.coverage.effectiveInSamples,2);

  const legacy=foldTurn([
    {type:'usage',scope:'request',source:'gateway',data:{auxiliary:false},eff:{requestId:'e-legacy',pricing:'unknown',estimatedCredits:null,reportedCredits:null,auxiliary:false,contextTokens:null}}
  ]);
  assert.equal(legacy.avgEffectiveIn,null);
  assert.equal(legacy.coverage.effectiveInSamples,0);
});

test('billUsage handles SDK multi-attempts, unknown attempts, and 0-attempt local replay',()=>{
  const ds=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11},at);
  const billing={requestId:'req-multi',startedAt:at,modelKey:ds.key,source:'workbuddy',multiplier:0.11,pricing:ds.pricing,runtimeId:'claude',auxiliary:false};

  const multi=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{
      prompt_tokens:12_000,completion_tokens:800,
      usage_accounting:{attempts:2,known_prompt_tokens:22_000,known_completion_tokens:1_200,unknown_prompt_attempts:0,unknown_completion_attempts:0,sources:['workbuddy-official-sdk']}
    }},
    billing,
    rates
  );
  assert.equal(multi.contextTokens,12_000);
  assert.equal(multi.weightedIn,22_000*0.11);
  assert.equal(multi.partial,undefined);

  const partial=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{
      prompt_tokens:10_000,completion_tokens:500,
      usage_accounting:{attempts:2,known_prompt_tokens:10_000,known_completion_tokens:500,unknown_prompt_attempts:1,unknown_completion_attempts:1,sources:['workbuddy-official-sdk']}
    }},
    billing,
    rates
  );
  assert.equal(partial.partial,true);
  assert.equal(partial.pricing,'estimate');
  assert.ok(Math.abs(partial.estimatedCredits-(10_000*0.11*inRate+500*0.11*outRate)/1e6)<1e-12);

  const allUnknown=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{
      prompt_tokens:null,completion_tokens:null,
      usage_accounting:{attempts:1,known_prompt_tokens:0,known_completion_tokens:0,unknown_prompt_attempts:1,unknown_completion_attempts:1,sources:[]}
    }},
    billing,
    rates
  );
  assert.equal(allUnknown.pricing,'unknown');
  assert.equal(allUnknown.estimatedCredits,null);

  const replay=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{
      prompt_tokens:0,completion_tokens:0,
      usage_accounting:{attempts:0,known_prompt_tokens:0,known_completion_tokens:0,unknown_prompt_attempts:0,unknown_completion_attempts:0,sources:['local-response-replay']}
    }},
    billing,
    rates
  );
  assert.equal(replay.estimatedCredits,0);
  assert.equal(replay.localReplay,true);
});

test('billUsage handles Qoder pricing, reported credits (including 0), isFree trap, and unconfirmed promo/peak',()=>{
  // isFree:true with priceFactor:0.1 is NOT free.
  const qFlash=normalizeQoder({value:'qfmodel',displayName:'Qwen3.8-Flash',isFree:true,priceFactor:0.1},at);
  const uncalibrated=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:50_000,completion_tokens:500}},
    {requestId:'q-1',startedAt:at,modelKey:qFlash.key,source:'qoder',multiplier:qFlash.pricing.base,pricing:qFlash.pricing,runtimeId:'claude',auxiliary:false},
    rates
  );
  assert.equal(uncalibrated.pricing,'unknown');
  assert.equal(uncalibrated.estimatedCredits,null);

  // Reported credits (including 0) take priority and are never multiplied twice.
  const reportedZero=billUsage(
    {type:'usage',scope:'request',source:'gateway',at,data:{prompt_tokens:50_000,completion_tokens:500,credits:0}},
    {requestId:'q-2',startedAt:at,modelKey:qFlash.key,source:'qoder',multiplier:qFlash.pricing.base,pricing:qFlash.pricing,runtimeId:'claude',auxiliary:false},
    {...rates,qoder:{inPerM:40,outPerM:null,updatedAt:at,samples:1}}
  );
  assert.equal(reportedZero.pricing,'reported');
  assert.equal(reportedZero.reportedCredits,0);
  assert.equal(reportedZero.estimatedCredits,null);

  // Unconfirmed promotion window marks unknown without reported credits.
  const qPromo=normalizeQoder({
    value:'qmodel_38max',displayName:'Qwen3.8-Max',priceFactor:0.5,
    promotion:{rule_id:'idle_time_model_credit_discount',discount_factor:0.4,window_start:'22:00',window_end:'08:00',timezone:'Asia/Shanghai'}
  },at);
  const night='2026-12-14T15:00:00.000Z'; // 23:00 Asia/Shanghai
  const promoRow=billUsage(
    {type:'usage',scope:'request',source:'gateway',at:night,data:{prompt_tokens:50_000,completion_tokens:500}},
    {requestId:'q-3',startedAt:night,modelKey:qPromo.key,source:'qoder',multiplier:0.5,pricing:qPromo.pricing,runtimeId:'claude',auxiliary:false},
    {...rates,qoder:{inPerM:40,outPerM:null,updatedAt:at,samples:1}}
  );
  assert.equal(promoRow.pricing,'unknown');
  assert.equal(promoRow.promoUnconfirmed,true);

  // Peak calendar on dfmodel during weekday peak (Mon 10:00 CST = 02:00 UTC) marks unknown if no credits.
  const qPeak=normalizeQoder({value:'dfmodel',displayName:'DeepSeek-Flash',priceFactor:0.1},at);
  const monPeak='2026-12-14T02:00:00.000Z'; // Mon 10:00 Asia/Shanghai
  const peakRow=billUsage(
    {type:'usage',scope:'request',source:'gateway',at:monPeak,data:{prompt_tokens:50_000,completion_tokens:500}},
    {requestId:'q-4',startedAt:monPeak,modelKey:qPeak.key,source:'qoder',multiplier:0.1,pricing:qPeak.pricing,runtimeId:'claude',auxiliary:false},
    {...rates,qoder:{inPerM:40,outPerM:null,updatedAt:at,samples:1}}
  );
  assert.equal(peakRow.pricing,'unknown');
  assert.equal(peakRow.promoUnconfirmed,true);

  // Native-session snapshots are never billed or counted as request rows.
  const ag=normalizeAntigravity({id:'gemini-3-pro',name:'Gemini 3 Pro'});
  assert.equal(billUsage({type:'usage',scope:'native-session',data:{prompt_tokens:10_000}},{modelKey:ag.key,source:'antigravity'},rates),null);
});

test('foldTurn deduplicates by requestId, handles missing shape, aux interleaving, single-edit pairs, nudges and truncation',()=>{
  const mkShape=(calls,kinds,extras={})=>({
    calls,
    kinds:{read:0,search:0,edit:0,write:0,cmd:0,plan:0,other:0,...kinds},
    editFiles:[],failedRepeat:false,nudge:null,truncated:{results:0,chars:0},sanitized:0,...extras
  });
  const rows=[
    // Synthetic placeholder later replaced by real usage for the same requestId
    {type:'usage',scope:'request',source:'gateway',data:{auxiliary:false},eff:{requestId:'r1',pricing:'unknown',estimatedCredits:null,reportedCredits:null,auxiliary:false,synthetic:true}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:1000,auxiliary:false,shape:mkShape(1,{edit:1},{nudge:'edit',truncated:{results:1,chars:1200},sanitized:3})},eff:{requestId:'r1',pricing:'estimate',estimatedCredits:0.1,reportedCredits:null,auxiliary:false,contextTokens:1000}},
    // Auxiliary request interleaved between two single-edit main requests (does NOT break pair)
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:500,auxiliary:true},eff:{requestId:'aux1',pricing:'free',estimatedCredits:0,reportedCredits:null,auxiliary:true,contextTokens:500}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:2000,auxiliary:false,shape:mkShape(1,{edit:1},{nudge:2,truncated:{results:0,chars:300}})},eff:{requestId:'r2',pricing:'estimate',estimatedCredits:0.2,reportedCredits:null,auxiliary:false,contextTokens:2000}},
    // Missing shape breaks the adjacency chain
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:3000,auxiliary:false},eff:{requestId:'r3',pricing:'unknown',estimatedCredits:null,reportedCredits:null,auxiliary:false,contextTokens:3000}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:4000,auxiliary:false,shape:mkShape(1,{edit:1})},eff:{requestId:'r4',pricing:'estimate',estimatedCredits:0.4,reportedCredits:null,auxiliary:false,contextTokens:4000}},
    {type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:5000,auxiliary:false,shape:mkShape(2,{edit:1,read:1})},eff:{requestId:'r5',pricing:'estimate',estimatedCredits:0.5,reportedCredits:null,auxiliary:false,contextTokens:5000}},
    // Native snapshot must be ignored
    {type:'usage',scope:'native-session',data:{prompt_tokens:99999}}
  ];

  const stats=foldTurn(rows);
  assert.equal(stats.mainRequests,5);
  assert.equal(stats.auxiliaryRequests,1);
  assert.equal(stats.coverage.shapedMainRequests,4);
  assert.equal(stats.coverage.contextSamples,5);
  assert.equal(stats.coverage.pricedRequests,5);
  assert.equal(stats.coverage.unknownRequests,1);
  assert.equal(stats.coverage.partialRequests,0);
  // Calls: (1 + 1 + 1 + 2) / 4 = 1.25
  assert.equal(stats.avgCallsPerMainRequest,1.25);
  // Adjacent shaped pairs: (r1, r2) both singleEdit = 1; (r4, r5) r5 has 2 calls = 0 -> 1/2 = 0.5
  assert.equal(stats.consecutiveSingleEditRatio,0.5);
  // Main context tokens only (aux1 500 excluded): (1000+2000+3000+4000+5000)/5 = 3000, max = 5000
  assert.equal(stats.avgContextTokens,3000);
  assert.equal(stats.maxContextTokens,5000);
  // Credits: 0.1 + 0 + 0.2 + 0.4 + 0.5 = 1.2 across 6 total requests
  assert.ok(Math.abs(stats.estimatedCredits-1.2)<1e-12);
  assert.ok(Math.abs(stats.creditsPerRequest-0.2)<1e-12);
  assert.equal(stats.reportedCredits,null);
  // Nudges: 'edit' (1) + 2 = 3 (sanitized:3 ignored)
  assert.equal(stats.nudgeCount,3);
  assert.equal(stats.truncatedChars,1500);
});

test('foldTurn returns null for unobserved shape/context/credits on legacy rows',()=>{
  const stats=foldTurn([
    {type:'usage',scope:'request',source:'gateway',data:{auxiliary:false},eff:{requestId:'legacy-1',pricing:'unknown',estimatedCredits:null,reportedCredits:null,auxiliary:false,contextTokens:null}}
  ]);
  assert.equal(stats.mainRequests,1);
  assert.equal(stats.avgCallsPerMainRequest,null);
  assert.equal(stats.consecutiveSingleEditRatio,null);
  assert.equal(stats.avgContextTokens,null);
  assert.equal(stats.maxContextTokens,null);
  assert.equal(stats.estimatedCredits,null);
  assert.equal(stats.creditsPerRequest,null);
  assert.equal(stats.reportedCredits,null);
  assert.equal(stats.nudgeCount,null);
  assert.equal(stats.truncatedChars,null);
});

test('Gateway single hook deduplicates Anthropic/Responses hops, records missing usage, attributes rules aux to parent turn, and replays journal on restart',async t=>{
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const {mkdir,mkdtemp,rm}=await import('node:fs/promises');
  const {resolve}=await import('node:path');
  const {Store}=await import('../app/core/store.mjs');
  const {Gateway}=await import('../app/services/gateway.mjs');
  const {Sessions}=await import('../app/services/sessions.mjs');
  const {RuntimeLifecycle}=await import('../app/core/lifecycle.mjs');
  const {variantFor}=await import('../app/core/catalog.mjs');

  await mkdir('.runtime/tests',{recursive:true});
  const root=await mkdtemp(resolve('.runtime/tests/eff-usage-gw-'));
  let store=await new Store(root).open();
  const model=normalizeWorkbuddy({id:'deepseek-v4.1-flash',name:'DeepSeek-V4.1-Flash',creditMultiplier:0.11,contextWindow:200_000,reasoning:{supportedEfforts:['low']}},at);
  const selection={modelKey:model.key,identity:model.identity,contextTokens:200_000,reasoning:'low'};
  const variant=variantFor(model,selection);
  await store.mutate(s=>{
    s.projects=[{id:'p1',name:'p1',path:root}];
    s.catalog={workbuddy:{status:'ready',models:[model],account:{balance:1000,unit:'积分',parts:[],exceeded:null,checkin:null,fetchedAt:at,error:null}}};
  });

  class FakeAdapter extends RuntimeLifecycle {
    async prompt(){}
    async close(){this.closed=true;}
  }
  const providers={get:()=>model,account:async()=>store.state.catalog.workbuddy.account};
  const gateway=new Gateway(store,providers,{},{key:'gw-key'});
  gateway.base='http://127.0.0.1:9000';
  gateway.register=async(m,v,sel,rt,sid)=>{
    const scope=`${rt}/${m.source}`,vkey=`${scope}/${v.id}`;
    gateway.variants.set(vkey,{model:m,variant:v,selection:sel,runtimeId:rt});
    if(sid)gateway.bindings.set(`${scope}/${sid}`,{variantKey:vkey,model:m,variant:v,selection:sel,runtimeId:rt});
    return {baseURL:`${gateway.base}/${scope}${sid?`/session/${sid}`:''}/v1`,key:gateway.key,model:v.id};
  };
  gateway.ensureWorker=async()=>({url:'https://worker.invalid',key:'worker-key'});
  let dropUsage=false;
  class Reply extends EventEmitter{
    text='';headers={};
    setHeader(k,v){this.headers[k]=v;}
    writeHead(s,h){this.status=s;Object.assign(this.headers,h);}
    write(t){this.text+=t;return true;}
    end(t=''){this.text+=t;this.writableEnded=true;}
  }
  const submit=async(url,headers,data)=>{
    const res=new Reply();
    const req=Object.assign(Readable.from([Buffer.from(data)]),{method:'POST',url,headers:{host:'127.0.0.1:9000',...headers}});
    await gateway.route(req,res);
    return new Response(res.text,{status:res.status,headers:res.headers});
  };
  gateway.fetchGeneration=async(url,init)=>{
    if(url.startsWith(gateway.base))return submit(new URL(url).pathname,init.headers,init.body);
    if(dropUsage)return new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'no usage'},finish_reason:'stop'}]}),{headers:{'content-type':'application/json'}});
    return new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:100_000,completion_tokens:200}}),{headers:{'content-type':'application/json'}});
  };

  let manager=new Sessions(store,providers,gateway,[{id:'claude',installed:true,status:'ready'},{id:'codex',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter,codex:FakeAdapter}});
  t.after(async()=>{await manager.close();await gateway.close();await store.close();await rm(root,{recursive:true,force:true});});

  const s=await manager.create({projectId:'p1',runtimeId:'claude',selection});
  await manager.prompt(s.id,'hello');
  const run=manager.runs.get(s.id);
  await gateway.register(model,variant,selection,'claude',s.id);

  // Anthropic /messages -> internal /chat/completions counts ONCE
  const resp=await submit(`/claude/workbuddy/session/${s.id}/v1/messages`,{authorization:'Bearer gw-key'},JSON.stringify({model:variant.id,max_tokens:64,messages:[{role:'user',content:'hi'}],tools:[{name:'Read',input_schema:{type:'object',properties:{}}}]}));
  assert.equal(resp.status,200,await resp.text());

  // Missing usage on sent outbound records synthetic unknown row
  dropUsage=true;
  await submit(`/claude/workbuddy/session/${s.id}/v1/messages`,{authorization:'Bearer gw-key'},JSON.stringify({model:variant.id,max_tokens:64,messages:[{role:'user',content:'hi2'}],tools:[{name:'Read',input_schema:{type:'object',properties:{}}}]}));
  dropUsage=false;

  // Auxiliary rules request attributed to parent session & run.id (even after turn ends!)
  manager.agentRules.auxiliary.set('rules-'+s.id,{sessionId:s.id,originTurnId:run.id});
  await gateway.register(model,variant,selection,'codex','rules-'+s.id);
  await submit(`/codex/workbuddy/session/rules-${s.id}/v1/chat/completions`,{authorization:'Bearer gw-key','x-bridge-auxiliary':'1','x-bridge-rules':'1'},JSON.stringify({model:variant.id,messages:[{role:'user',content:'classify'}]}));

  await manager.receive(s,run.adapter,{type:'text',text:'Finished.'});
  await manager.receive(s,run.adapter,{type:'turn-end',status:'completed'});
  for(let i=0;i<200;i++){if(s.status==='completed')break;await new Promise(r=>setTimeout(r,3));}

  const read1=await manager.effRead(s.id);
  assert.equal(read1.session.mainRequests,2);
  assert.equal(read1.session.auxiliaryRequests,1);
  assert.equal(read1.session.coverage.unknownRequests,1);
  assert.equal(read1.session.coverage.pricedRequests,2);
  const expectedCredits=((100_000*0.11*inRate+200*0.11*outRate)/1e6)*2;
  assert.ok(Math.abs(read1.budget.spentCredits-expectedCredits)<1e-9);
  assert.ok(read1.budget.budgetUsedCredits>read1.budget.spentCredits);
  assert.equal(read1.session.credits.hasImputation,true);
  assert.equal(read1.session.credits.syntheticRequests,1);

  // Restart: change rate and reopen store -> stored ledger rows keep original credits (never repriced)
  await store.mutate(st=>{st.eff.rates.workbuddy.inPerM=100;});
  await manager.close();await gateway.close();await store.close();

  store=await new Store(root).open();
  manager=new Sessions(store,providers,null,[{id:'claude',installed:true,status:'ready'}],{constructors:{claude:FakeAdapter}});
  const read2=await manager.effRead(s.id);
  assert.ok(Math.abs(read2.budget.spentCredits-expectedCredits)<1e-9,'replayed credits must not be repriced');
  assert.ok(Math.abs(read2.budget.budgetUsedCredits-read1.budget.budgetUsedCredits)<1e-9,'replayed total must not be repriced');
  assert.equal(read2.session.credits.hasImputation,true);
  assert.equal(read2.session.credits.syntheticRequests,1);
  assert.equal(read2.session.mainRequests,2);
  assert.equal(read2.session.auxiliaryRequests,1);
});
