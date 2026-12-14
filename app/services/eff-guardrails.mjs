import {randomUUID} from 'node:crypto';
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const finiteNonNeg=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const finitePos=value=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:null;
const nonNegInt=value=>Number.isSafeInteger(value)&&value>=0?value:0;
const validIso=value=>typeof value==='string'&&!Number.isNaN(Date.parse(value))?value:null;
// W prices measured 2026-12-14 on deepseek-v4.1-flash at peak hours: a cache miss 1.64 and a hit 0.05 credits per 45K-token request.
export const SOURCE_RATE_DEFAULTS={workbuddy:330,qoder:null};
export const SOURCE_OUT_RATE_DEFAULTS={workbuddy:1580,qoder:null};
export const SOURCE_CACHED_WEIGHT={workbuddy:0.02,qoder:1};
const EFF_SOURCES=['workbuddy','qoder'];
const KNOWN_RUNTIMES=new Set(['claude','kimi','codex','dsh','antigravity']);

export const LOW_BALANCE_THRESHOLD=500;
export const HIGH_MULTIPLIER_THRESHOLD=0.5;
export const DEFAULT_HIGH_MULTIPLIER_BUDGET=300;
export const RATE_ALERT_WINDOW_MS=600_000;
export const RATE_ALERT_THRESHOLD_PER_MIN=10;
export const CALIBRATION_MIN_INTERVAL_MS=300_000;
export const CALIBRATION_MIN_DROP_CREDITS=20;
export const CALIBRATION_MIN_WEIGHTED_IN=100_000;
export const HISTORY_LIMIT_PER_PAIR=100;

function effError(code,message){
  return Object.assign(new Error(message),{code});
}

function defaultRate(source){
  return {
    inPerM:SOURCE_RATE_DEFAULTS[source]??null,
    outPerM:SOURCE_OUT_RATE_DEFAULTS[source]??null,
    updatedAt:null,
    samples:0,
    basis:'split'
  };
}

function normalizeRate(value,source){
  const fallback=defaultRate(source);
  if(!object(value))return fallback;
  // Uncalibrated rows only hold the old mixed default; rows calibrated under the old
  // formula have no split basis. Both are replaced by the measured split defaults.
  // Sources without a cached discount (weight 1) price the same under both formulas and keep their calibration.
  if(nonNegInt(value.samples)===0||(value.basis!=='split'&&(SOURCE_CACHED_WEIGHT[source]??1)!==1))return fallback;
  const inPerM=finitePos(value.inPerM)??fallback.inPerM;
  const outPerM=finiteNonNeg(value.outPerM)??fallback.outPerM;
  return {
    inPerM,
    outPerM,
    updatedAt:validIso(value.updatedAt),
    samples:nonNegInt(value.samples),
    basis:'split'
  };
}

function normalizeSample(sample){
  if(!object(sample))return null;
  if(typeof sample.turnId!=='string'||!sample.turnId)return null;
  const multiplier=finiteNonNeg(sample.multiplier);
  const mainRequests=finitePos(sample.mainRequests);
  const inputSum=finiteNonNeg(sample.inputSum);
  const inputSamples=finitePos(sample.inputSamples);
  if(multiplier===null||mainRequests===null||inputSum===null||inputSamples===null)return null;
  return {
    turnId:sample.turnId,
    endedAt:validIso(sample.endedAt),
    multiplier,
    mainRequests,
    inputSum,
    inputSamples,
    effInputSum:finiteNonNeg(sample.effInputSum),
    auxWeightedIn:finiteNonNeg(sample.auxWeightedIn),
    weightedOut:finiteNonNeg(sample.weightedOut),
    complete:sample.complete===true
  };
}

function parsePairKey(pairKey){
  try{
    const parsed=JSON.parse(pairKey);
    if(Array.isArray(parsed)&&parsed.length===2&&typeof parsed[0]==='string'&&typeof parsed[1]==='string'){
      return parsed;
    }
  }catch{}
  return null;
}

/** Create the default workspace efficiency state. */
export function createEffState(){
  return {
    version:1,
    rates:{
      workbuddy:defaultRate('workbuddy'),
      qoder:defaultRate('qoder')
    },
    history:{}
  };
}

/** Normalize persisted workspace.eff state, filling defaults for older workspaces. */
export function normalizeEffState(value){
  const raw=object(value)?value:{};
  const rawRates=object(raw.rates)?raw.rates:{};
  const rates={};
  for(const source of EFF_SOURCES)rates[source]=normalizeRate(rawRates[source],source);
  const history={};
  if(object(raw.history)){
    for(const [pairKey,sessionMap]of Object.entries(raw.history)){
      if(!parsePairKey(pairKey)||!object(sessionMap))continue;
      const cleanSessions={};
      for(const [sessionId,list]of Object.entries(sessionMap)){
        if(!sessionId||!Array.isArray(list))continue;
        const samples=list.map(normalizeSample).filter(Boolean);
        if(samples.length)cleanSessions[sessionId]=samples;
      }
      if(Object.keys(cleanSessions).length)history[pairKey]=cleanSessions;
    }
  }
  return {version:1,rates,history};
}

function zonedClock(timestamp,timeZone){
  const ms=typeof timestamp==='number'?timestamp:Date.parse(String(timestamp??''));
  if(!Number.isFinite(ms))return null;
  try{
    const parts=new Intl.DateTimeFormat('en-US',{
      timeZone,
      weekday:'short',
      hour:'2-digit',
      minute:'2-digit',
      hour12:false
    }).formatToParts(new Date(ms));
    const map=Object.fromEntries(parts.map(p=>[p.type,p.value]));
    const dayMap={Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6,Sun:7};
    const hour=Number(map.hour)%24;
    const minute=Number(map.minute);
    const day=dayMap[map.weekday];
    if(!day||!Number.isFinite(hour)||!Number.isFinite(minute))return null;
    return {day,minutes:hour*60+minute};
  }catch{
    return null;
  }
}

function parseMinutes(hhmm){
  const m=/^(\d{2}):(\d{2})$/.exec(String(hhmm??''));
  if(!m)return null;
  const h=Number(m[1]),min=Number(m[2]);
  return h>=0&&h<=24&&min>=0&&min<60?h*60+min:null;
}

function inTimeRange(minutes,startStr,endStr){
  const start=parseMinutes(startStr),end=parseMinutes(endStr);
  if(start===null||end===null)return true;
  if(start===end)return true;
  if(start<end)return minutes>=start&&minutes<end;
  return minutes>=start||minutes<end;
}

/** Check whether a Qoder request falls in a promotion or peak window that cannot be confirmed offline. */
export function isUnconfirmedQoderWindow(pricing,startedAt){
  if(!object(pricing))return false;
  if(pricing.limited===true&&pricing.base!==0)return true;
  if(Array.isArray(pricing.windows)&&pricing.windows.length){
    for(const win of pricing.windows){
      const clock=zonedClock(startedAt,win?.timezone);
      if(!clock||inTimeRange(clock.minutes,win?.start,win?.end))return true;
    }
  }
  if(object(pricing.peak)){
    const clock=zonedClock(startedAt,pricing.peak.timezone);
    if(!clock)return true;
    const days=Array.isArray(pricing.peak.days)?pricing.peak.days:[];
    const ranges=Array.isArray(pricing.peak.ranges)?pricing.peak.ranges:[];
    if(days.includes(clock.day)&&ranges.some(([s,e])=>inTimeRange(clock.minutes,s,e)))return true;
  }
  return false;
}

function extractTokens(data){
  const contextTokens=finiteNonNeg(data.prompt_tokens);
  const ua=object(data.usage_accounting)?data.usage_accounting:null;
  if(!ua){
    const inTokens=finiteNonNeg(data.prompt_tokens);
    const outTokens=finiteNonNeg(data.completion_tokens);
    return {contextTokens,inTokens,outTokens,unknownPrompt:inTokens===null,unknownCompletion:outTokens===null,partial:false,localReplay:false};
  }
  const sources=Array.isArray(ua.sources)?ua.sources:[];
  const attempts=nonNegInt(ua.attempts);
  const isLocalReplay=attempts===0&&(sources.length===0||sources.every(s=>s==='local-response-replay'));
  if(isLocalReplay){
    return {contextTokens,inTokens:0,outTokens:0,unknownPrompt:false,unknownCompletion:false,partial:false,localReplay:true};
  }
  const unknownPromptAttempts=nonNegInt(ua.unknown_prompt_attempts);
  const unknownCompletionAttempts=nonNegInt(ua.unknown_completion_attempts);
  const knownPrompt=finiteNonNeg(ua.known_prompt_tokens);
  const knownCompletion=finiteNonNeg(ua.known_completion_tokens);
  const inTokens=knownPrompt??finiteNonNeg(ua.prompt_tokens)??contextTokens;
  const outTokens=knownCompletion??finiteNonNeg(ua.completion_tokens)??finiteNonNeg(data.completion_tokens);
  const allPromptsUnknown=attempts>0&&unknownPromptAttempts>=attempts&&(inTokens===null||inTokens===0);
  const hasUnknownAttempts=unknownPromptAttempts>0||unknownCompletionAttempts>0;
  return {
    contextTokens,
    inTokens:allPromptsUnknown?null:inTokens,
    outTokens,
    unknownPrompt:allPromptsUnknown||inTokens===null,
    unknownCompletion:outTokens===null||(attempts>0&&unknownCompletionAttempts>=attempts),
    partial:!allPromptsUnknown&&inTokens!==null&&hasUnknownAttempts,
    localReplay:false
  };
}

/** Bill one gateway request usage event into a LedgerRow (or null for non-request snapshots). */
export function billUsage(event,billing={},rates={},{cachedWeight}={}){
  if(!object(event))return null;
  if(event.type&&event.type!=='usage')return null;
  if(event.scope==='native-session')return null;
  if(event.source&&event.source!=='gateway'&&event.scope!=='request'&&!billing?.requestId)return null;

  const data=object(event.data)?event.data:{};
  const modelKey=billing?.modelKey??data.modelKey??null;
  const source=billing?.source??(typeof modelKey==='string'&&modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null);
  const requestId=billing?.requestId??event.eff?.requestId??event.requestId??null;
  const startedAt=validIso(billing?.startedAt)??validIso(event.at)??null;
  const runtimeId=billing?.runtimeId??data.runtimeId??null;
  const auxiliary=typeof billing?.auxiliary==='boolean'?billing.auxiliary:typeof data.auxiliary==='boolean'?data.auxiliary:event.auxiliary===true;
  const pricingInfo=object(billing?.pricing)?billing.pricing:null;
  const multiplier=finiteNonNeg(billing?.multiplier??pricingInfo?.base);
  const metered=source==='workbuddy'||source==='qoder';
  const tokens=extractTokens(data);

  const promptDetails=object(data.prompt_tokens_details)?data.prompt_tokens_details:null;
  // Gateway usage events carry the provider's count as data.cached_tokens with cache_status 'reported'
  // (see usage-view.mjs cacheUsage); an 'estimated' count is a prefix guess, not an observed cache read.
  const rawCached=finiteNonNeg(promptDetails?.cached_tokens)??(data.cache_status==='reported'?finiteNonNeg(data.cached_tokens):null);
  const cachedTokens=tokens.inTokens===null||rawCached===null?null:Math.min(rawCached,tokens.inTokens);
  const cachedCount=cachedTokens??0;
  const cachedWeightValue=finiteNonNeg(cachedWeight)??SOURCE_CACHED_WEIGHT[source]??1;
  const effectiveIn=tokens.inTokens!==null?tokens.inTokens-cachedCount+cachedCount*cachedWeightValue:null;
  const weightedIn=effectiveIn!==null&&multiplier!==null?effectiveIn*multiplier:null;
  const weightedOut=tokens.outTokens!==null&&multiplier!==null?tokens.outTokens*multiplier:null;
  const reportedCredits=metered?finiteNonNeg(data.credits):null;
  const promoUnconfirmed=source==='qoder'&&(billing?.promoUnconfirmed===true||(pricingInfo?isUnconfirmedQoderWindow(pricingInfo,startedAt):false));
  const isFree=metered&&(multiplier===0||pricingInfo?.free===true);

  let estimatedCredits=null;
  let pricing='unknown';
  let partial=tokens.partial;

  if(tokens.localReplay){
    estimatedCredits=0;
    pricing=isFree?'free':'estimate';
  }else if(reportedCredits!==null){
    pricing='reported';
  }else if(isFree){
    estimatedCredits=0;
    pricing='free';
  }else if(metered&&multiplier!==null&&!promoUnconfirmed&&tokens.inTokens!==null){
    const rate=object(rates?.[source])?rates[source]:null;
    const inPerM=finiteNonNeg(rate?.inPerM);
    const outPerM=finiteNonNeg(rate?.outPerM);
    if(inPerM!==null){
      if(outPerM!==null&&tokens.outTokens===null)partial=true;
      const outCharge=outPerM!==null&&weightedOut!==null?weightedOut*outPerM:0;
      estimatedCredits=(weightedIn*inPerM+outCharge)/1e6;
      pricing='estimate';
    }
  }

  return {
    requestId,
    startedAt,
    modelKey,
    source,
    multiplier,
    weightedIn,
    weightedOut,
    cachedTokens,
    effectiveIn,
    estimatedCredits,
    reportedCredits,
    pricing,
    runtimeId,
    contextTokens:tokens.contextTokens,
    auxiliary,
    ...(partial?{partial:true}:{}),
    ...(promoUnconfirmed?{promoUnconfirmed:true}:{}),
    ...(tokens.localReplay?{localReplay:true}:{})
  };
}

function rowLedger(row){
  return object(row?.eff)?row.eff:row;
}

function isSingleEditShape(shape){
  if(!object(shape)||shape.calls!==1)return false;
  const kinds=object(shape.kinds)?shape.kinds:null;
  if(!kinds||kinds.edit!==1)return false;
  for(const [key,val]of Object.entries(kinds)){
    if(key!=='edit'&&val!==0)return false;
  }
  return true;
}

function nudgeCountFromShape(shape){
  const nudge=shape?.nudge;
  if(Number.isInteger(nudge)&&nudge>0)return nudge;
  if(nudge===true||(typeof nudge==='string'&&nudge.length>0))return 1;
  return 0;
}

function deduplicateUsageRows(rows){
  const result=[];
  const indexById=new Map();
  for(const row of rows){
    if(!object(row))continue;
    if(row.scope==='native-session')continue;
    if(row.type&&row.type!=='usage')continue;
    const eff=rowLedger(row);
    const id=eff?.requestId??row.requestId??null;
    if(!id){
      result.push(row);
      continue;
    }
    if(!indexById.has(id)){
      indexById.set(id,result.length);
      result.push(row);
      continue;
    }
    const prevIdx=indexById.get(id);
    const prevEff=rowLedger(result[prevIdx]);
    // A synthetic placeholder written on timeout/abort is replaced if real usage later arrives.
    if((prevEff?.pricing==='unknown'||prevEff?.synthetic===true)&&(eff?.pricing!=='unknown'||row.data?.prompt_tokens!==undefined)){
      result[prevIdx]=row;
    }
  }
  return result;
}

function attachPairMeta(stats,meta){
  Object.defineProperty(stats,'_effMeta',{value:meta,enumerable:false});
  return stats;
}

/** Fold journal usage rows for a single turn into TurnStats. */
export function foldTurn(rows=[]){
  const uniqueRows=deduplicateUsageRows(Array.isArray(rows)?rows:[]);
  let mainRequests=0,auxiliaryRequests=0;
  let callsSum=0,shapedMainRequests=0;
  let singleEditPairsNum=0,singleEditPairsDenom=0;
  let prevMainShape=null;
  let contextSum=0,contextSamples=0,maxContextTokens=null;
  let effectiveInSum=0,effectiveInSamples=0;
  let estimatedSum=0,hasEstimated=false;
  let reportedSum=0,hasReported=false;
  let totalCost=0,hasCost=false;
  let pricedRequests=0,unknownRequests=0,partialRequests=0;
  let nudgeCount=0,nudgeObserved=false;
  let truncatedChars=0,truncatedObserved=false;

  for(const row of uniqueRows){
    const eff=rowLedger(row);
    const data=object(row.data)?row.data:{};
    const shape=object(data.shape)?data.shape:object(row.shape)?row.shape:null;
    const aux=eff?.auxiliary===true||data.auxiliary===true||row.auxiliary===true;
    if(aux)auxiliaryRequests++;
    else{
      mainRequests++;
      const ctx=finiteNonNeg(eff?.contextTokens??data.prompt_tokens);
      if(ctx!==null){
        contextSum+=ctx;
        contextSamples++;
        maxContextTokens=maxContextTokens===null?ctx:Math.max(maxContextTokens,ctx);
      }
      const effectiveIn=finiteNonNeg(eff?.effectiveIn);
      if(effectiveIn!==null){
        effectiveInSum+=effectiveIn;
        effectiveInSamples++;
      }
      if(shape&&finiteNonNeg(shape.calls)!==null){
        callsSum+=shape.calls;
        shapedMainRequests++;
        if(prevMainShape!==null){
          singleEditPairsDenom++;
          if(isSingleEditShape(prevMainShape)&&isSingleEditShape(shape))singleEditPairsNum++;
        }
        prevMainShape=shape;
      }else{
        prevMainShape=null;
      }
    }

    if(shape){
      if(Object.hasOwn(shape,'nudge')){
        nudgeObserved=true;
        nudgeCount+=nudgeCountFromShape(shape);
      }
      if(object(shape.truncated)&&finiteNonNeg(shape.truncated.chars)!==null){
        truncatedObserved=true;
        truncatedChars+=shape.truncated.chars;
      }
    }

    const pricing=eff?.pricing??'unknown';
    const rep=finiteNonNeg(eff?.reportedCredits);
    const est=finiteNonNeg(eff?.estimatedCredits);
    const cost=rep??est??(pricing==='free'?0:null);
    if(pricing==='unknown'||cost===null){
      unknownRequests++;
    }else{
      if(eff?.partial===true)partialRequests++;
      else pricedRequests++;
      totalCost+=cost;
      hasCost=true;
    }
    if(rep!==null){
      reportedSum+=rep;
      hasReported=true;
    }else if(est!==null){
      estimatedSum+=est;
      hasEstimated=true;
    }else if(pricing==='free'){
      hasEstimated=true;
    }
  }

  const totalRequests=mainRequests+auxiliaryRequests;
  const stats={
    mainRequests,
    auxiliaryRequests,
    avgCallsPerMainRequest:shapedMainRequests>0?callsSum/shapedMainRequests:null,
    consecutiveSingleEditRatio:singleEditPairsDenom>0?singleEditPairsNum/singleEditPairsDenom:null,
    avgContextTokens:contextSamples>0?contextSum/contextSamples:null,
    avgEffectiveIn:effectiveInSamples>0?effectiveInSum/effectiveInSamples:null,
    maxContextTokens,
    estimatedCredits:hasEstimated?estimatedSum:null,
    creditsPerRequest:hasCost&&totalRequests>0?totalCost/totalRequests:null,
    reportedCredits:hasReported?reportedSum:null,
    nudgeCount:nudgeObserved?nudgeCount:null,
    truncatedChars:truncatedObserved?truncatedChars:null,
    coverage:{
      pricedRequests,
      unknownRequests,
      partialRequests,
      shapedMainRequests,
      contextSamples,
      effectiveInSamples
    }
  };
  return attachPairMeta(stats,{
    singleEditPairsNum,
    singleEditPairsDenom,
    callsSum,
    contextSum,
    effectiveInSum,
    totalCost:hasCost?totalCost:null
  });
}

/** Fold an array of TurnStats (or turn row collections) plus unassigned rows into SessionStats. */
export function foldSession(turns=[],unassignedRows=[]){
  const turnStats=[];
  for(const item of Array.isArray(turns)?turns:[]){
    if(!item)continue;
    if(Array.isArray(item))turnStats.push(foldTurn(item));
    else if(Array.isArray(item.rows))turnStats.push(foldTurn(item.rows));
    else if(object(item.stats))turnStats.push(item.stats);
    else if(object(item))turnStats.push(item);
  }
  if(Array.isArray(unassignedRows)&&unassignedRows.length){
    turnStats.push(foldTurn(unassignedRows));
  }

  let mainRequests=0,auxiliaryRequests=0;
  let callsSum=0,shapedMainRequests=0;
  let singleEditPairsNum=0,singleEditPairsDenom=0;
  let contextSum=0,contextSamples=0,maxContextTokens=null;
  let effectiveInSum=0,effectiveInSamples=0;
  let estimatedSum=0,hasEstimated=false;
  let reportedSum=0,hasReported=false;
  let totalCost=0,hasCost=false;
  let pricedRequests=0,unknownRequests=0,partialRequests=0;
  let nudgeCount=0,nudgeObserved=false;
  let truncatedChars=0,truncatedObserved=false;

  for(const t of turnStats){
    mainRequests+=nonNegInt(t.mainRequests);
    auxiliaryRequests+=nonNegInt(t.auxiliaryRequests);
    const cov=object(t.coverage)?t.coverage:{};
    const shaped=nonNegInt(cov.shapedMainRequests);
    const ctxN=nonNegInt(cov.contextSamples);
    const effN=nonNegInt(cov.effectiveInSamples);
    shapedMainRequests+=shaped;
    contextSamples+=ctxN;
    effectiveInSamples+=effN;
    pricedRequests+=nonNegInt(cov.pricedRequests);
    unknownRequests+=nonNegInt(cov.unknownRequests);
    partialRequests+=nonNegInt(cov.partialRequests);

    const meta=t._effMeta;
    if(meta){
      callsSum+=meta.callsSum;
      contextSum+=meta.contextSum;
      const metaEffectiveInSum=finiteNonNeg(meta.effectiveInSum);
      if(metaEffectiveInSum!==null)effectiveInSum+=metaEffectiveInSum;
      singleEditPairsNum+=meta.singleEditPairsNum;
      singleEditPairsDenom+=meta.singleEditPairsDenom;
    }else{
      if(t.avgCallsPerMainRequest!==null&&shaped>0)callsSum+=t.avgCallsPerMainRequest*shaped;
      if(t.avgContextTokens!==null&&ctxN>0)contextSum+=t.avgContextTokens*ctxN;
      if(finiteNonNeg(t.avgEffectiveIn)!==null&&effN>0)effectiveInSum+=t.avgEffectiveIn*effN;
      if(t.consecutiveSingleEditRatio!==null&&shaped>=2){
        const denom=shaped-1;
        singleEditPairsDenom+=denom;
        singleEditPairsNum+=t.consecutiveSingleEditRatio*denom;
      }
    }

    if(finiteNonNeg(t.maxContextTokens)!==null){
      maxContextTokens=maxContextTokens===null?t.maxContextTokens:Math.max(maxContextTokens,t.maxContextTokens);
    }
    if(finiteNonNeg(t.estimatedCredits)!==null){
      estimatedSum+=t.estimatedCredits;
      hasEstimated=true;
    }
    if(finiteNonNeg(t.reportedCredits)!==null){
      reportedSum+=t.reportedCredits;
      hasReported=true;
    }
    if(meta?.totalCost!==undefined&&meta.totalCost!==null){
      totalCost+=meta.totalCost;
      hasCost=true;
    }else if(finiteNonNeg(t.estimatedCredits)!==null||finiteNonNeg(t.reportedCredits)!==null){
      totalCost+=(finiteNonNeg(t.estimatedCredits)??0)+(finiteNonNeg(t.reportedCredits)??0);
      hasCost=true;
    }else if(finiteNonNeg(t.creditsPerRequest)!==null){
      const reqs=nonNegInt(t.mainRequests)+nonNegInt(t.auxiliaryRequests);
      if(reqs>0){totalCost+=t.creditsPerRequest*reqs;hasCost=true;}
    }

    if(finiteNonNeg(t.nudgeCount)!==null){
      nudgeCount+=t.nudgeCount;
      nudgeObserved=true;
    }
    if(finiteNonNeg(t.truncatedChars)!==null){
      truncatedChars+=t.truncatedChars;
      truncatedObserved=true;
    }
  }

  const totalRequests=mainRequests+auxiliaryRequests;
  return {
    mainRequests,
    auxiliaryRequests,
    avgCallsPerMainRequest:shapedMainRequests>0?callsSum/shapedMainRequests:null,
    consecutiveSingleEditRatio:singleEditPairsDenom>0?singleEditPairsNum/singleEditPairsDenom:null,
    avgContextTokens:contextSamples>0?contextSum/contextSamples:null,
    avgEffectiveIn:effectiveInSamples>0?effectiveInSum/effectiveInSamples:null,
    maxContextTokens,
    estimatedCredits:hasEstimated?estimatedSum:null,
    creditsPerRequest:hasCost&&totalRequests>0?totalCost/totalRequests:null,
    reportedCredits:hasReported?reportedSum:null,
    nudgeCount:nudgeObserved?nudgeCount:null,
    truncatedChars:truncatedObserved?truncatedChars:null,
    coverage:{
      pricedRequests,
      unknownRequests,
      partialRequests,
      shapedMainRequests,
      contextSamples,
      effectiveInSamples
    }
  };
}

function accountPartsSignature(parts){
  if(!Array.isArray(parts))return '';
  return JSON.stringify(parts.map(p=>({label:p?.label??null,total:p?.total??null,expiresAt:p?.expiresAt??null})));
}

function validAccountSnapshot(account){
  return object(account)&&!account.error&&typeof account.balance==='number'&&Number.isFinite(account.balance)&&validIso(account.fetchedAt)!==null;
}

/** Calibrate a source's credits-per-1M-weighted-input rate from two clean balance snapshots. */
export function calibrate(previous,accountA,accountB,window={}){
  const prevRate=object(previous)?{
    inPerM:finitePos(previous.inPerM),
    outPerM:finiteNonNeg(previous.outPerM),
    updatedAt:validIso(previous.updatedAt),
    samples:nonNegInt(previous.samples)
  }:{inPerM:null,outPerM:null,updatedAt:null,samples:0};

  if(!validAccountSnapshot(accountA)||!validAccountSnapshot(accountB)){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'invalid_account'};
  }
  const timeA=Date.parse(accountA.fetchedAt),timeB=Date.parse(accountB.fetchedAt);
  const elapsedMs=finiteNonNeg(window?.elapsedMs)??(timeB-timeA);
  if(timeB<=timeA){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'non_monotonic_snapshot'};
  }
  if(window?.polluted||window?.hasUnknown||window?.hasPartial||window?.hasUnconfirmedPromo){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'polluted_window'};
  }
  const sessionCount=Array.isArray(window?.sessions)?window.sessions.length:finiteNonNeg(window?.sessionCount);
  if(window?.multiSession||(sessionCount!==null&&sessionCount>1)){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'multi_session'};
  }
  if(accountB.balance>accountA.balance){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'balance_increased'};
  }
  if(accountPartsSignature(accountA.parts)!==accountPartsSignature(accountB.parts)||
     JSON.stringify(accountA.checkin??null)!==JSON.stringify(accountB.checkin??null)){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'account_changed'};
  }
  if(elapsedMs<CALIBRATION_MIN_INTERVAL_MS){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:false,reason:'interval_too_short'};
  }
  if(sessionCount===0){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:false,reason:'no_activity'};
  }

  const drop=accountA.balance-accountB.balance;
  const weightedIn=finiteNonNeg(window?.weightedIn)??0;
  const weightedOut=finiteNonNeg(window?.weightedOut)??0;
  if(drop<CALIBRATION_MIN_DROP_CREDITS||weightedIn<CALIBRATION_MIN_WEIGHTED_IN){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:false,reason:'below_threshold'};
  }

  const outCharge=prevRate.outPerM!==null?weightedOut*prevRate.outPerM/1e6:0;
  const remaining=drop-outCharge;
  if(!(remaining>0)){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'non_positive_residual'};
  }
  const sample=(remaining*1e6)/weightedIn;
  if(!Number.isFinite(sample)||sample<=0){
    return {accepted:false,rate:prevRate,sample:null,resetAnchor:true,reason:'invalid_sample'};
  }

  if(prevRate.inPerM!==null&&(sample<prevRate.inPerM*0.5||sample>prevRate.inPerM*2)){
    return {accepted:false,rate:prevRate,sample,resetAnchor:true,reason:'outlier'};
  }

  const nextInPerM=prevRate.inPerM!==null?0.8*prevRate.inPerM+0.2*sample:sample;
  return {
    accepted:true,
    sample,
    resetAnchor:true,
    rate:{
      inPerM:nextInPerM,
      outPerM:prevRate.outPerM,
      updatedAt:accountB.fetchedAt,
      samples:prevRate.samples+1,
      basis:'split'
    }
  };
}

function multiplierTier(multiplier){
  if(multiplier===0)return 'free';
  if(multiplier<0.1)return 'micro';
  if(multiplier<0.5)return 'low';
  return 'high';
}

function nearestRank(sorted,percentile){
  const idx=Math.min(sorted.length-1,Math.max(0,Math.ceil((percentile/100)*sorted.length)-1));
  return sorted[idx];
}

function collectHistoryEntries(groups){
  const entries=[];
  if(!object(groups))return entries;
  for(const [pairKey,value]of Object.entries(groups)){
    const pair=parsePairKey(pairKey);
    if(!pair)continue;
    const [modelKey,runtimeId]=pair;
    const source=modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null;
    const list=Array.isArray(value)?value:object(value)?Object.values(value).flat():[];
    for(const raw of list){
      const sample=normalizeSample(raw);
      if(sample&&sample.complete)entries.push({modelKey,source,runtimeId,sample});
    }
  }
  return entries;
}

/** Estimate turn credits and bounds from historical completed turn samples. */
export function estimateTurn(groups,{modelKey=null,runtimeId=null,multiplier=null,inRate=null,outRate=null,pricedAt=null}={}){
  const targetSource=typeof modelKey==='string'&&modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null;
  const targetMult=finiteNonNeg(multiplier);
  const inPerM=finiteNonNeg(inRate);
  const outPerM=finiteNonNeg(outRate);
  const isFree=targetMult===0;
  const entries=collectHistoryEntries(groups);

  let basis='none';
  let matched=[];
  if(modelKey&&runtimeId){
    matched=entries.filter(e=>e.modelKey===modelKey&&e.runtimeId===runtimeId);
    if(matched.length)basis='exact';
  }
  if(!matched.length&&targetSource&&targetMult!==null){
    const tier=multiplierTier(targetMult);
    if(runtimeId){
      matched=entries.filter(e=>e.source===targetSource&&e.runtimeId===runtimeId&&multiplierTier(e.sample.multiplier)===tier);
    }
    if(!matched.length){
      matched=entries.filter(e=>e.source===targetSource&&multiplierTier(e.sample.multiplier)===tier);
    }
    if(matched.length)basis='tier';
  }

  // Sources with a cached-input discount must be estimated from effective (cache-weighted)
  // input only; samples without effInputSum cannot be split and would overstate credits.
  if((SOURCE_CACHED_WEIGHT[targetSource]??1)!==1){
    matched=matched.filter(e=>finiteNonNeg(e.sample.effInputSum)!==null);
  }

  if(!matched.length){
    return {
      status:'no_data',
      basis:'none',
      samples:0,
      lowCredits:null,
      highCredits:null,
      avgMainRequests:null,
      avgInputTokens:null,
      includesAuxiliary:false,
      pricedAt:validIso(pricedAt)
    };
  }

  const avgMainRequests=matched.reduce((n,e)=>n+e.sample.mainRequests,0)/matched.length;
  const avgInputTokens=matched.reduce((n,e)=>n+(finiteNonNeg(e.sample.effInputSum)??e.sample.inputSum)/e.sample.inputSamples,0)/matched.length;

  if((!isFree&&inPerM===null)||targetMult===null){
    return {
      status:'no_data',
      basis,
      samples:matched.length,
      lowCredits:null,
      highCredits:null,
      avgMainRequests,
      avgInputTokens,
      includesAuxiliary:false,
      pricedAt:null
    };
  }

  const canIncludeAux=basis==='exact'&&matched.every(e=>{
    if(e.sample.auxWeightedIn===null)return false;
    if(outPerM!==null&&e.sample.weightedOut===null)return false;
    return true;
  })&&(inPerM!==null||matched.every(e=>e.sample.auxWeightedIn===0));

  const perTurn=matched.map(({sample})=>{
    const avgIn=(finiteNonNeg(sample.effInputSum)??sample.inputSum)/sample.inputSamples;
    const main=isFree?0:(sample.mainRequests*avgIn*targetMult*inPerM)/1e6;
    if(!canIncludeAux)return main;
    const aux=inPerM!==null?(sample.auxWeightedIn*inPerM)/1e6:0;
    const out=outPerM!==null&&sample.weightedOut!==null?(sample.weightedOut*outPerM)/1e6:0;
    return main+aux+out;
  }).sort((a,b)=>a-b);

  return {
    status:'ok',
    basis,
    samples:matched.length,
    lowCredits:nearestRank(perTurn,20),
    highCredits:nearestRank(perTurn,80),
    avgMainRequests,
    avgInputTokens,
    includesAuxiliary:canIncludeAux,
    pricedAt:isFree?validIso(pricedAt):validIso(pricedAt)
  };
}

function catalogModels(catalog,source){
  if(Array.isArray(catalog))return source?catalog.filter(m=>m?.source===source):catalog;
  if(!object(catalog))return [];
  if(source)return Array.isArray(catalog[source]?.models)?catalog[source].models:[];
  return Object.values(catalog).flatMap(entry=>Array.isArray(entry?.models)?entry.models:[]);
}

function findCatalogModel(catalog,modelKey){
  if(typeof modelKey!=='string'||!modelKey)return null;
  const source=modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null;
  return catalogModels(catalog,source).find(m=>m?.key===modelKey)??null;
}

export function isDeepSeekV41Flash(model){
  if(!object(model))return false;
  const id=String(model.id??''),name=String(model.name??'');
  return /\bdeepseek[-_. ]*v?4\.1[-_. ]*flash\b/i.test(id)||/\bdeepseek[-_. ]*v?4\.1[-_. ]*flash\b/i.test(name);
}

export function isKimiFamily(model){
  if(!object(model))return false;
  const id=String(model.id??''),name=String(model.name??'');
  return /^kimi(?:$|[-_. ])/i.test(id)||/^kimi(?:$|[-_. ])/i.test(name);
}

function isRuntimeCompatible(modelKey,model,runtimeId){
  if(!KNOWN_RUNTIMES.has(runtimeId))return false;
  if(modelKey==='native')return !['claude','dsh'].includes(runtimeId);
  if(!model||!model.enabled||model.tools===false)return false;
  if(model.boundRuntime&&runtimeId!==model.boundRuntime)return false;
  if(runtimeId==='claude'&&!['qoder','workbuddy'].includes(model.source))return false;
  if(runtimeId==='dsh'&&!['qoder','workbuddy'].includes(model.source))return false;
  if(runtimeId==='antigravity'&&model.source!=='antigravity')return false;
  return true;
}

function findImplementationDefaultModel(catalog,explicitRuntimeId){
  for(const source of ['workbuddy','qoder']){
    for(const model of catalogModels(catalog,source)){
      if(!model?.enabled||model.tools===false)continue;
      if(!isDeepSeekV41Flash(model))continue;
      if(explicitRuntimeId&&!isRuntimeCompatible(model.key,model,explicitRuntimeId))continue;
      return model;
    }
  }
  return null;
}

/** Resolve default model and runtime pairing for new sessions and preflight. */
export function resolveDefaults({modelKey=null,runtimeId=null,purpose=null,preferences=null}={},catalog={},runtimes=[]){
  const explicitModelKey=typeof modelKey==='string'&&modelKey.trim()?modelKey.trim():null;
  const explicitRuntimeId=typeof runtimeId==='string'&&runtimeId.trim()?runtimeId.trim():null;
  const runtimeList=Array.isArray(runtimes)?runtimes:[];
  if(explicitRuntimeId&&!KNOWN_RUNTIMES.has(explicitRuntimeId)){
    throw effError('EFF_SELECTION_INVALID','未知开发环境：'+explicitRuntimeId);
  }

  let resolvedModelKey=explicitModelKey;
  let model=explicitModelKey&&explicitModelKey!=='native'?findCatalogModel(catalog,explicitModelKey):null;

  if(explicitModelKey&&explicitModelKey!=='native'){
    if(!model||!model.enabled||model.tools===false){
      throw effError('EFF_SELECTION_INVALID','所选模型不在当前可用目录中或不支持工具调用');
    }
  }

  if(!resolvedModelKey&&purpose==='implementation'){
    const candidate=findImplementationDefaultModel(catalog,explicitRuntimeId);
    if(candidate){
      resolvedModelKey=candidate.key;
      model=candidate;
    }
  }

  const needsModelSelection=!resolvedModelKey;
  if(explicitRuntimeId&&resolvedModelKey&&!isRuntimeCompatible(resolvedModelKey,model,explicitRuntimeId)){
    throw effError('EFF_SELECTION_INVALID','所选模型与开发环境不兼容');
  }

  let resolvedRuntimeId=explicitRuntimeId??null;
  if(!resolvedRuntimeId&&resolvedModelKey){
    if(model?.boundRuntime){
      resolvedRuntimeId=model.boundRuntime;
    }else{
      const saved=preferences?.modelDefaults?.[resolvedModelKey]?.runtimeId;
      if(typeof saved==='string'&&isRuntimeCompatible(resolvedModelKey,model,saved)){
        resolvedRuntimeId=saved;
      }else if(model&&['qoder','workbuddy'].includes(model.source)){
        resolvedRuntimeId=isKimiFamily(model)?'kimi':'claude';
      }
    }
  }

  const runtime=resolvedRuntimeId?runtimeList.find(r=>r?.id===resolvedRuntimeId)??null:null;
  const runtimeStatus=runtime?(runtime.status??(runtime.installed?'ready':'missing')):null;
  const runtimeReady=runtimeStatus==='ready';
  const source=model?.source??(resolvedModelKey==='native'?'native':null);
  const multiplier=finiteNonNeg(model?.pricing?.base);
  const budgetSupported=source==='workbuddy'||source==='qoder';
  const budgetRequired=budgetSupported&&multiplier!==null&&multiplier>=HIGH_MULTIPLIER_THRESHOLD;

  return {
    modelKey:resolvedModelKey,
    model,
    runtimeId:resolvedRuntimeId,
    runtimeReady,
    runtimeStatus,
    needsModelSelection,
    budgetSupported,
    budgetRequired,
    defaultBudgetCredits:budgetRequired?DEFAULT_HIGH_MULTIPLIER_BUDGET:null
  };
}

export function isBudgetExhausted(spent,granted){
  if(typeof granted!=='number'||!Number.isFinite(granted))return false;
  if(typeof spent!=='number'||!Number.isFinite(spent))return false;
  return granted<=0?spent>=granted:spent>=granted-1e-12;
}

export function validateLimitCredits(value){
  if(typeof value!=='number'||!Number.isFinite(value)||value<=0){
    throw effError('EFF_BUDGET_INVALID','预算额度必须是正有限数字');
  }
  const scaled=value*100;
  if(Math.abs(scaled-Math.round(scaled))>1e-6||Math.round(scaled)<1){
    throw effError('EFF_BUDGET_INVALID','预算额度最多保留两位小数');
  }
  return Math.round(scaled)/100;
}

function sessionSource(session){
  const key=session?.selection?.modelKey;
  if(typeof key!=='string'||!key)return null;
  if(key==='native')return 'native';
  return key.includes(':')?key.slice(0,key.indexOf(':')):null;
}

function ledgerCost(eff){
  if(!object(eff))return null;
  const rep=finiteNonNeg(eff.reportedCredits);
  if(rep!==null)return rep;
  const est=finiteNonNeg(eff.estimatedCredits);
  if(est!==null)return est;
  return eff.pricing==='free'?0:null;
}

function defaultSessionEff(){
  return {
    version:1,
    budget:null,
    estimatedCredits:0,
    lastUsageId:null,
    lastTurnId:null,
    stats:null,
    lastTurn:null,
    rateAlertAt:null,
    samplesByPair:{}
  };
}

export class EffGuardrails {
  constructor({store,providers,now=Date.now,newId=randomUUID,cancel=null,isBusy=null,getRun=null,getRuntimes=null,isClosed=null}={}){
    this.store=store;
    this.providers=providers;
    this.now=now;
    this.newId=newId;
    this.cancel=cancel;
    this.isBusy=isBusy;
    this.getRun=getRun;
    this.getRuntimes=getRuntimes;
    this.isClosed=isClosed;
    this.hydrated=new Map();
    this.hydrating=new Map();
    this.calibration=new Map();
    this.sampling=new Map();
  }

  safeModel(modelKey){
    if(typeof modelKey!=='string'||!modelKey||modelKey==='native')return null;
    try{return this.providers?.get?.(modelKey)??null;}catch{return null;}
  }

  ensureSessionEff(session){
    if(!object(session.eff)){
      session.eff=defaultSessionEff();
    }else{
      if(session.eff.version!==1)session.eff.version=1;
      if(!object(session.eff.budget))session.eff.budget=null;
      if(typeof session.eff.estimatedCredits!=='number'||!Number.isFinite(session.eff.estimatedCredits))session.eff.estimatedCredits=0;
      if(!object(session.eff.samplesByPair))session.eff.samplesByPair={};
    }
    return session.eff;
  }

  calibrationState(source){
    if(!source||!EFF_SOURCES.includes(source))return null;
    let state=this.calibration.get(source);
    if(!state){
      state={
        anchor:null,
        activityGen:0,
        activeSessions:new Set(),
        polluted:false,
        hasUnknown:false,
        hasPartial:false,
        hasUnconfirmedPromo:false,
        weightedIn:0,
        weightedOut:0,
        inFlight:0
      };
      this.calibration.set(source,state);
    }
    return state;
  }

  markCalibrationPolluted(source,reason='polluted'){
    const state=this.calibrationState(source);
    if(!state)return;
    state.polluted=true;
    state.activityGen++;
    state.pollutedReason=reason;
  }

  resetCalibrationWindow(source,anchor=null){
    const state=this.calibrationState(source);
    if(!state)return;
    state.anchor=anchor;
    state.activeSessions.clear();
    state.polluted=false;
    state.hasUnknown=false;
    state.hasPartial=false;
    state.hasUnconfirmedPromo=false;
    state.weightedIn=0;
    state.weightedOut=0;
  }

  emitEff(type,sessionId,turnId=null,payload={}){
    const at=new Date(this.now()).toISOString();
    this.store.emit('event',{
      type,
      sessionId,
      ...(turnId?{turnId}:{}),
      at,
      ...payload
    });
  }

  async hydrateSession(session){
    if(!session)return null;
    if(this.hydrated.has(session.id))return this.hydrated.get(session.id);
    if(this.hydrating.has(session.id))return this.hydrating.get(session.id);

    const task=(async()=>{
      const eff=this.ensureSessionEff(session);
      let events=[];
      try{events=await this.store.events(session.id);}catch{events=[];}

      const seenIds=new Map();
      const turns=new Map();
      const turnOrder=[];
      const unassigned=[];
      const orderedUsage=[];

      for(let i=0;i<events.length;i++){
        const ev=events[i];
        if(!ev||ev.type!=='usage'||ev.scope==='native-session')continue;
        if(ev.source!=='gateway'&&!ev.eff&&ev.scope!=='request')continue;

        let rowEff=object(ev.eff)?ev.eff:null;
        if(!rowEff){
          const d=object(ev.data)?ev.data:{};
          const rep=finiteNonNeg(d.credits);
          rowEff={
            requestId:ev.id,
            startedAt:validIso(ev.at),
            modelKey:null,
            source:null,
            multiplier:null,
            weightedIn:null,
            weightedOut:null,
            estimatedCredits:null,
            reportedCredits:rep,
            pricing:rep!==null?'reported':'unknown',
            runtimeId:null,
            contextTokens:finiteNonNeg(d.prompt_tokens),
            auxiliary:d.auxiliary===true||ev.auxiliary===true
          };
        }
        const row={...ev,eff:rowEff};
        const reqId=rowEff.requestId??ev.id;
        if(reqId&&seenIds.has(reqId)){
          const existing=seenIds.get(reqId);
          if((existing.row.eff?.pricing==='unknown'||existing.row.eff?.synthetic===true)&&(rowEff.pricing!=='unknown'||ev.data?.prompt_tokens!==undefined)){
            existing.row=row;
            existing.index=i;
          }
          continue;
        }
        const entry={row,index:i,turnId:ev.turnId??null};
        if(reqId)seenIds.set(reqId,entry);
        orderedUsage.push(entry);
      }

      for(const entry of orderedUsage){
        const tid=entry.turnId;
        if(tid){
          if(!turns.has(tid)){turns.set(tid,[]);turnOrder.push(tid);}
          turns.get(tid).push(entry.row);
        }else{
          unassigned.push(entry.row);
        }
      }

      const turnStatsList=turnOrder.map(tid=>foldTurn(turns.get(tid)));
      const sessionStats=foldSession(turnStatsList,unassigned);

      let totalCredits=0;
      const cpIdx=eff.lastUsageId?events.findIndex(e=>e?.id===eff.lastUsageId):-1;
      if(cpIdx>=0&&typeof eff.estimatedCredits==='number'&&Number.isFinite(eff.estimatedCredits)){
        totalCredits=eff.estimatedCredits;
        for(const entry of orderedUsage){
          if(entry.index>cpIdx){
            const c=ledgerCost(entry.row.eff);
            if(c!==null)totalCredits+=c;
          }
        }
      }else{
        for(const entry of orderedUsage){
          const c=ledgerCost(entry.row.eff);
          if(c!==null)totalCredits+=c;
        }
      }

      const nowMs=this.now();
      const rateRows=[];
      for(const entry of orderedUsage){
        const c=ledgerCost(entry.row.eff);
        const ts=Date.parse(entry.row.eff?.startedAt??entry.row.at??'');
        if(c!==null&&c>0&&Number.isFinite(ts)&&nowMs-ts<RATE_ALERT_WINDOW_MS){
          rateRows.push({atMs:ts,credits:c});
        }
      }

      eff.estimatedCredits=totalCredits;
      eff.stats=sessionStats;
      const lastTid=turnOrder.at(-1)??eff.lastTurnId??null;
      eff.lastTurnId=lastTid;
      eff.lastTurn=lastTid&&turns.has(lastTid)?{turnId:lastTid,stats:foldTurn(turns.get(lastTid))}:null;
      if(orderedUsage.length)eff.lastUsageId=orderedUsage.at(-1).row.id??eff.lastUsageId;

      const state={seenIds,turns,turnOrder,unassigned,rateRows};
      this.hydrated.set(session.id,state);
      return state;
    })().finally(()=>{
      this.hydrating.delete(session.id);
    });

    this.hydrating.set(session.id,task);
    return task;
  }

  forgetSession(sessionId){
    this.hydrated.delete(sessionId);
    this.hydrating.delete(sessionId);
  }

  markFreshSession(sessionId){
    this.hydrated.set(sessionId,{seenIds:new Map(),turns:new Map(),turnOrder:[],unassigned:[],rateRows:[]});
  }

  needsGate(modelKey,confirmLowBalance=false){
    if(confirmLowBalance===true||!modelKey||modelKey==='native')return false;
    const model=this.safeModel(modelKey);
    if(!model||!EFF_SOURCES.includes(model.source))return false;
    return typeof model.pricing?.base==='number'&&model.pricing.base>0;
  }

  budgetView(session){
    const source=sessionSource(session);
    const metered=source==='workbuddy'||source==='qoder';
    const eff=object(session?.eff)?session.eff:defaultSessionEff();
    const coverage=eff.stats?.coverage??{pricedRequests:0,unknownRequests:0,partialRequests:0,shapedMainRequests:0,contextSamples:0};
    if(!metered){
      return {
        state:'unsupported',
        limitCredits:null,
        grantedCredits:null,
        spentCredits:eff.estimatedCredits??0,
        remainingCredits:null,
        blockedTurnId:null,
        coverage
      };
    }
    if(!object(eff.budget)){
      return {
        state:'unset',
        limitCredits:null,
        grantedCredits:null,
        spentCredits:eff.estimatedCredits??0,
        remainingCredits:null,
        blockedTurnId:null,
        coverage
      };
    }
    const spentCredits=eff.estimatedCredits??0;
    const grantedCredits=eff.budget.grantedCredits;
    const limitCredits=eff.budget.limitCredits;
    const blockedTurnId=eff.budget.blockedTurnId??null;
    const remainingCredits=Math.max(0,grantedCredits-spentCredits);
    const exhausted=blockedTurnId!==null||isBudgetExhausted(spentCredits,grantedCredits);
    return {
      state:exhausted?'exhausted':'active',
      limitCredits,
      grantedCredits,
      spentCredits,
      remainingCredits,
      blockedTurnId,
      coverage
    };
  }

  validateCreateBudget(selection,budgetCredits){
    const model=selection?.modelKey&&selection.modelKey!=='native'?this.safeModel(selection.modelKey):null;
    const source=model?.source??(selection?.modelKey==='native'?'native':null);
    const metered=source==='workbuddy'||source==='qoder';
    const mult=finiteNonNeg(model?.pricing?.base);
    const required=metered&&mult!==null&&mult>=HIGH_MULTIPLIER_THRESHOLD;

    if(budgetCredits===null){
      if(required)throw effError('EFF_BUDGET_REQUIRED','高倍率付费模型必须设置积分预算');
      return null;
    }
    if(budgetCredits===undefined){
      return required?DEFAULT_HIGH_MULTIPLIER_BUDGET:null;
    }
    const valid=validateLimitCredits(budgetCredits);
    if(!metered)throw effError('EFF_UNMETERED_SOURCE','该模型来源不可按积分计价，无法设置预算');
    return valid;
  }

  validateRebindBudget(session,selection){
    const model=selection?.modelKey&&selection.modelKey!=='native'?this.safeModel(selection.modelKey):null;
    const source=model?.source??(selection?.modelKey==='native'?'native':null);
    const metered=source==='workbuddy'||source==='qoder';
    const mult=finiteNonNeg(model?.pricing?.base);
    if(object(session?.eff?.budget)&&!metered){
      throw effError('EFF_UNMETERED_SOURCE','已设置预算的会话不能切换到不可按积分计价的来源');
    }
    if(metered&&mult!==null&&mult>=HIGH_MULTIPLIER_THRESHOLD&&!object(session?.eff?.budget)){
      throw effError('EFF_BUDGET_REQUIRED','绑定到高倍率模型前请先设置积分预算');
    }
  }

  readAccountSnapshot(source){
    if(!EFF_SOURCES.includes(source))return {state:'not_applicable',account:null};
    const account=this.store.state.catalog?.[source]?.account??null;
    const valid=validAccountSnapshot(account);
    const ageMs=valid?this.now()-Date.parse(account.fetchedAt):Infinity;
    const fresh=valid&&ageMs<CALIBRATION_MIN_INTERVAL_MS;
    if(!fresh&&!this.isClosed?.()&&typeof this.providers?.account==='function'){
      void Promise.resolve().then(()=>this.providers.account(source)).catch(()=>{});
    }
    if(!valid){
      return {state:'unavailable',account:null};
    }
    return {state:fresh?'fresh':'stale',account};
  }

  gateSync(_op,binding={},confirmLowBalance=false){
    const modelKey=binding?.modelKey??binding?.selection?.modelKey??null;
    if(!modelKey||modelKey==='native')return {ok:true,balanceState:'not_applicable'};
    const model=binding?.model??this.safeModel(modelKey);
    if(!model||!EFF_SOURCES.includes(model.source))return {ok:true,balanceState:'not_applicable'};
    if(!(typeof model.pricing?.base==='number'&&model.pricing.base>0))return {ok:true,balanceState:'not_applicable'};

    const {state,account}=this.readAccountSnapshot(model.source);
    if(!account){
      return {ok:true,balanceState:'unavailable'};
    }
    if(account.balance<LOW_BALANCE_THRESHOLD){
      if(confirmLowBalance===true){
        return {ok:true,balanceState:state,balance:account.balance};
      }
      return {
        ok:false,
        confirmation:{
          status:'confirmation_required',
          code:'EFF_LOW_BALANCE',
          source:model.source,
          balance:account.balance,
          threshold:LOW_BALANCE_THRESHOLD
        }
      };
    }
    return {ok:true,balanceState:state,balance:account.balance};
  }

  async gate(op,binding={},confirmLowBalance=false){
    return this.gateSync(op,binding,confirmLowBalance);
  }

  async read(sessionId){
    const session=this.store.sessionForRequest(sessionId);
    await this.hydrateSession(session);
    const eff=this.ensureSessionEff(session);
    return {
      sessionId:session.id,
      budget:this.budgetView(session),
      session:eff.stats?structuredClone(eff.stats):foldSession([],[]),
      lastTurn:eff.lastTurn?structuredClone(eff.lastTurn):null
    };
  }

  async setBudget(sessionId,limitCredits){
    const session=this.store.sessionForRequest(sessionId);
    await this.hydrateSession(session);
    if(this.isBusy?.(sessionId)){
      throw effError('EFF_SESSION_BUSY','会话正在使用中，请先停止或等待当前操作完成再修改预算');
    }
    const view=this.budgetView(session);
    if(view.state==='exhausted'){
      throw effError('EFF_BUDGET_EXHAUSTED','本段积分预算已用完，请先点“继续”续额');
    }
    const source=sessionSource(session);
    const metered=source==='workbuddy'||source==='qoder';
    const model=session.selection?.modelKey&&session.selection.modelKey!=='native'?this.safeModel(session.selection.modelKey):null;
    const mult=finiteNonNeg(model?.pricing?.base);

    if(limitCredits===null){
      if(metered&&mult!==null&&mult>=HIGH_MULTIPLIER_THRESHOLD){
        throw effError('EFF_BUDGET_REQUIRED','高倍率付费模型不能清除预算');
      }
      await this.store.mutate(()=>{
        this.ensureSessionEff(session).budget=null;
      });
    }else{
      const valid=validateLimitCredits(limitCredits);
      if(!metered){
        throw effError('EFF_UNMETERED_SOURCE','该模型来源不可按积分计价，无法设置预算');
      }
      await this.store.mutate(()=>{
        const eff=this.ensureSessionEff(session);
        const spent=eff.estimatedCredits??0;
        eff.budget={
          limitCredits:valid,
          grantedCredits:spent+valid,
          blockedTurnId:null
        };
      });
    }
    const next=this.budgetView(session);
    this.emitEff('eff:budget-updated',session.id,null,{budget:next});
    return next;
  }

  openRequest(meta={}){
    const bindingId=meta.bindingId??null;
    const isRules=typeof bindingId==='string'&&bindingId.startsWith('rules-');
    const parentId=isRules?bindingId.slice(6):bindingId;
    const requestId=this.newId();
    const startedAt=validIso(meta.startedAt)??new Date(this.now()).toISOString();
    const bill={
      requestId,
      startedAt,
      modelKey:meta.modelKey??null,
      source:meta.source??null,
      multiplier:finiteNonNeg(meta.multiplier??meta.pricing?.base),
      pricing:object(meta.pricing)?meta.pricing:null,
      runtimeId:meta.runtimeId??null,
      auxiliary:Boolean(meta.auxiliary||isRules),
      reportKind:meta.reportKind??null
    };

    let session=null;
    if(!meta.standalone&&parentId&&!this.store.deletingSessions?.has(parentId)){
      try{session=this.store.session(parentId);}catch{session=null;}
    }

    const cal=this.calibrationState(bill.source);
    if(meta.standalone||!session){
      this.markCalibrationPolluted(bill.source,'unattributed_request');
      return {bill,assertCanSend(){},async end(){}};
    }

    const run=this.getRun?.(session.id)??null;
    const attributedTurnId=isRules?(meta.turnId??null):(run&&(!meta.turnId||run.id===meta.turnId)?run.id:null);
    if(!isRules&&!attributedTurnId){
      this.markCalibrationPolluted(bill.source,'no_active_run');
    }

    if(cal){
      cal.inFlight++;
      cal.activityGen++;
      cal.activeSessions.add(session.id);
    }

    let ended=false;
    return {
      bill,
      assertCanSend:()=>{
        const liveRun=this.getRun?.(session.id);
        if(liveRun?.budgetStopPending){
          throw effError('EFF_BUDGET_EXHAUSTED','本段积分预算已用完');
        }
        const eff=session.eff;
        if(object(eff?.budget)){
          if(eff.budget.blockedTurnId!==null&&eff.budget.blockedTurnId!==undefined){
            throw effError('EFF_BUDGET_EXHAUSTED','本段积分预算已用完');
          }
          if(isBudgetExhausted(eff.estimatedCredits??0,eff.budget.grantedCredits)){
            throw effError('EFF_BUDGET_EXHAUSTED','本段积分预算已用完');
          }
        }
      },
      end:async({sent=false,usageSeen=false}={})=>{
        if(ended)return;
        ended=true;
        if(cal){
          cal.inFlight=Math.max(0,cal.inFlight-1);
          cal.activityGen++;
        }
        if(sent&&!usageSeen&&!this.store.deletingSessions?.has(session.id)){
          await this.recordSyntheticMissingUsage(session,attributedTurnId,bill);
        }
      }
    };
  }

  async recordSyntheticMissingUsage(session,turnId,bill){
    const hydrated=await this.hydrateSession(session);
    if(!hydrated||hydrated.seenIds.has(bill.requestId))return null;
    const synthetic={
      requestId:bill.requestId,
      startedAt:bill.startedAt,
      modelKey:bill.modelKey,
      source:bill.source,
      multiplier:bill.multiplier,
      weightedIn:null,
      weightedOut:null,
      estimatedCredits:null,
      reportedCredits:null,
      pricing:'unknown',
      runtimeId:bill.runtimeId,
      contextTokens:null,
      auxiliary:Boolean(bill.auxiliary),
      synthetic:true
    };
    const cal=this.calibrationState(bill.source);
    if(cal)cal.hasUnknown=true;

    let written;
    try{
      written=await this.store.event(session.id,{
        type:'usage',
        scope:'request',
        source:'gateway',
        data:{model:bill.modelKey,auxiliary:Boolean(bill.auxiliary)},
        eff:synthetic,
        ...(turnId?{turnId}:{})
      });
    }catch{return null;}

    const entry={row:{...written,eff:synthetic},index:Infinity,turnId:turnId??null};
    hydrated.seenIds.set(bill.requestId,entry);
    if(turnId){
      if(!hydrated.turns.has(turnId)){hydrated.turns.set(turnId,[]);hydrated.turnOrder.push(turnId);}
      hydrated.turns.get(turnId).push(entry.row);
    }else{
      hydrated.unassigned.push(entry.row);
    }
    const eff=this.ensureSessionEff(session);
    eff.lastUsageId=written.id;
    eff.stats=foldSession(hydrated.turnOrder.map(tid=>foldTurn(hydrated.turns.get(tid))),hydrated.unassigned);
    if(turnId&&eff.lastTurnId===turnId){
      const turnStats=foldTurn(hydrated.turns.get(turnId));
      eff.lastTurn={turnId,stats:turnStats};
      this.emitEff('eff:turn-stats',session.id,turnId,{stats:turnStats,sessionStats:eff.stats});
    }
    return written;
  }

  async recordUsage(session,runOrNull,event,bill=null){
    const turnId=runOrNull?.id??event?.turnId??null;
    return this.recordUsageCore(session,{run:runOrNull,turnId,event,bill});
  }

  async recordAuxUsage(parentId,event,bill=null,originTurnId=null){
    if(!parentId||this.store.deletingSessions?.has(parentId))return null;
    let session;
    try{session=this.store.session(parentId);}catch{return null;}
    const activeRun=this.getRun?.(parentId);
    const run=activeRun&&originTurnId&&activeRun.id===originTurnId?activeRun:null;
    return this.recordUsageCore(session,{run,turnId:originTurnId??null,event:{...event,auxiliary:true,data:{...event?.data,auxiliary:true}},bill});
  }

  async recordLateUsage(sessionId,event,bill=null,turnId=null){
    if(!sessionId||this.store.deletingSessions?.has(sessionId))return null;
    if(!event||event.type!=='usage'||event.scope!=='request')return null;
    const d=object(event.data)?event.data:null;
    if(!d||(finiteNonNeg(d.prompt_tokens)===null&&finiteNonNeg(d.completion_tokens)===null&&finiteNonNeg(d.credits)===null&&!object(d.usage_accounting)))return null;
    let session;
    try{session=this.store.session(sessionId);}catch{return null;}
    return this.recordUsageCore(session,{run:null,turnId:turnId??null,event,bill});
  }

  async recordUsageCore(session,{run=null,turnId=null,event,bill=null}){
    if(!session||this.store.deletingSessions?.has(session.id))return null;
    if(!event||event.type!=='usage'||event.scope==='native-session')return null;
    const hydrated=await this.hydrateSession(session);

    let effectiveBill=bill;
    if(!effectiveBill){
      const model=this.safeModel(session.selection?.modelKey);
      effectiveBill={
        requestId:event.eff?.requestId??event.requestId??null,
        startedAt:event.at??new Date(this.now()).toISOString(),
        modelKey:session.selection?.modelKey??null,
        source:model?.source??sessionSource(session),
        multiplier:finiteNonNeg(model?.pricing?.base),
        pricing:model?.pricing??null,
        runtimeId:session.runtimeId??null,
        auxiliary:Boolean(event.data?.auxiliary??event.auxiliary)
      };
    }

    const ledgerRow=billUsage(event,effectiveBill,this.store.state.eff?.rates);
    if(!ledgerRow)return null;

    if(ledgerRow.requestId&&hydrated.seenIds.has(ledgerRow.requestId)){
      const existing=hydrated.seenIds.get(ledgerRow.requestId);
      if(existing.row.eff?.pricing!=='unknown'&&existing.row.eff?.synthetic!==true){
        return null;
      }
    }

    const eff=this.ensureSessionEff(session);
    const cost=ledgerCost(ledgerRow)??0;
    const projected=(eff.estimatedCredits??0)+cost;
    const newlyExhausted=object(eff.budget)&&(eff.budget.blockedTurnId===null||eff.budget.blockedTurnId===undefined)&&isBudgetExhausted(projected,eff.budget.grantedCredits);
    if(newlyExhausted&&run&&!run.terminal){
      run.budgetStopPending=true;
    }

    const cal=this.calibrationState(ledgerRow.source);
    if(cal){
      cal.activityGen++;
      cal.activeSessions.add(session.id);
      if(ledgerRow.pricing==='unknown'&&!ledgerRow.localReplay)cal.hasUnknown=true;
      if(ledgerRow.partial)cal.hasPartial=true;
      if(ledgerRow.promoUnconfirmed)cal.hasUnconfirmedPromo=true;
      if(!ledgerRow.promoUnconfirmed&&finiteNonNeg(ledgerRow.multiplier)>0&&ledgerRow.weightedIn!==null){
        cal.weightedIn+=ledgerRow.weightedIn;
        if(ledgerRow.weightedOut!==null)cal.weightedOut+=ledgerRow.weightedOut;
      }
    }

    const cleanEvent={...event};
    delete cleanEvent.effBilling;
    const written=await this.store.event(session.id,{
      ...cleanEvent,
      eff:ledgerRow,
      ...(turnId?{turnId}:{})
    });
    if(!written)return null;

    const reqId=ledgerRow.requestId??written.id;
    const rowRecord={...written,eff:ledgerRow};
    if(hydrated.seenIds.has(reqId)){
      const existing=hydrated.seenIds.get(reqId);
      existing.row=rowRecord;
      const list=existing.turnId?hydrated.turns.get(existing.turnId):hydrated.unassigned;
      if(list){
        const idx=list.findIndex(r=>(r.eff?.requestId??r.id)===reqId);
        if(idx>=0)list[idx]=rowRecord;
      }
    }else{
      const entry={row:rowRecord,index:Infinity,turnId:turnId??null};
      hydrated.seenIds.set(reqId,entry);
      if(turnId){
        if(!hydrated.turns.has(turnId)){hydrated.turns.set(turnId,[]);hydrated.turnOrder.push(turnId);}
        hydrated.turns.get(turnId).push(rowRecord);
      }else{
        hydrated.unassigned.push(rowRecord);
      }
    }

    eff.estimatedCredits=projected;
    eff.lastUsageId=written.id;
    eff.stats=foldSession(hydrated.turnOrder.map(tid=>foldTurn(hydrated.turns.get(tid))),hydrated.unassigned);

    const nowMs=this.now();
    const rowTs=Date.parse(ledgerRow.startedAt??written.at??'')||nowMs;
    if(cost>0){
      hydrated.rateRows.push({atMs:rowTs,credits:cost});
    }
    hydrated.rateRows=hydrated.rateRows.filter(r=>nowMs-r.atMs<RATE_ALERT_WINDOW_MS&&r.atMs<=nowMs+60_000);
    const creditsInWindow=hydrated.rateRows.reduce((sum,r)=>sum+r.credits,0);
    const creditsPerMinute=creditsInWindow/10;
    const lastAlertMs=eff.rateAlertAt?Date.parse(eff.rateAlertAt):NaN;
    const cooldownOk=!Number.isFinite(lastAlertMs)||nowMs-lastAlertMs>=RATE_ALERT_WINDOW_MS;
    if(creditsPerMinute>RATE_ALERT_THRESHOLD_PER_MIN&&cooldownOk){
      const alertAt=new Date(nowMs).toISOString();
      await this.store.mutate(()=>{eff.rateAlertAt=alertAt;});
      this.emitEff('eff:rate-alert',session.id,turnId,{
        creditsPerMinute,
        creditsInWindow,
        windowMs:RATE_ALERT_WINDOW_MS,
        threshold:RATE_ALERT_THRESHOLD_PER_MIN
      });
    }

    if(object(eff.budget)&&ledgerRow.pricing!=='unknown'){
      this.emitEff('eff:budget-updated',session.id,turnId,{budget:this.budgetView(session)});
    }

    if(turnId&&eff.lastTurnId===turnId&&(!run||run.terminal)){
      const turnStats=foldTurn(hydrated.turns.get(turnId));
      eff.lastTurn={turnId,stats:turnStats};
      await this.store.mutate(()=>{
        eff.lastTurn={turnId,stats:turnStats};
        eff.stats=eff.stats;
      });
      this.emitEff('eff:turn-stats',session.id,turnId,{stats:turnStats,sessionStats:eff.stats});
    }

    if(newlyExhausted){
      const blockedTid=turnId??eff.lastTurnId??'unknown';
      await this.store.mutate(()=>{
        eff.budget.blockedTurnId=blockedTid;
        eff.estimatedCredits=projected;
        eff.lastUsageId=written.id;
        eff.stats=eff.stats;
      });
      this.emitEff('eff:budget-exhausted',session.id,turnId,{
        budget:this.budgetView(session),
        code:'EFF_BUDGET_EXHAUSTED'
      });
      if(run&&!run.terminal&&!run.cancelled&&!run.budgetCancelScheduled){
        run.budgetCancelScheduled=true;
        queueMicrotask(()=>{
          void this.cancel?.(session.id,{reason:'budget',expectedTurnId:run.id})?.catch?.(()=>{});
        });
      }
    }

    return written;
  }

  buildHistorySample(session,run,turnRows,turnStats,endedAt){
    const startSel=run.startSelection??{
      modelKey:session.selection?.modelKey??null,
      runtimeId:session.runtimeId??null,
      multiplier:null
    };
    const modelKey=startSel.modelKey;
    const runtimeId=startSel.runtimeId;
    const source=typeof modelKey==='string'&&modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null;
    if(!source||!EFF_SOURCES.includes(source)||!runtimeId)return null;
    if(turnStats.mainRequests<=0||turnStats.coverage.contextSamples!==turnStats.mainRequests)return null;

    const uniqueRows=deduplicateUsageRows(turnRows);
    const mainRows=uniqueRows.filter(r=>!(rowLedger(r)?.auxiliary===true||r.data?.auxiliary===true||r.auxiliary===true));
    if(mainRows.length!==turnStats.mainRequests)return null;
    if(mainRows.some(r=>rowLedger(r)?.partial===true||rowLedger(r)?.localReplay===true))return null;

    const multiplier=finiteNonNeg(startSel.multiplier??mainRows[0]?.eff?.multiplier);
    if(multiplier===null)return null;

    const auxRows=uniqueRows.filter(r=>rowLedger(r)?.auxiliary===true||r.data?.auxiliary===true||r.auxiliary===true);
    let auxWeightedIn=0;
    if(auxRows.length>0){
      const allSameSourceAndComplete=auxRows.every(r=>{
        const e=rowLedger(r);
        return e?.source===source&&!e.partial&&finiteNonNeg(e.weightedIn)!==null;
      });
      if(!allSameSourceAndComplete)auxWeightedIn=null;
      else auxWeightedIn=auxRows.reduce((s,r)=>s+rowLedger(r).weightedIn,0);
    }

    let weightedOut=0;
    const allSameOut=uniqueRows.every(r=>{
      const e=rowLedger(r);
      return e?.source===source&&!e.partial&&finiteNonNeg(e.weightedOut)!==null;
    });
    if(!allSameOut)weightedOut=null;
    else weightedOut=uniqueRows.reduce((s,r)=>s+rowLedger(r).weightedOut,0);

    const contextSamples=turnStats.coverage.contextSamples;
    const inputSum=turnStats.avgContextTokens*contextSamples;
    const effInputSum=finiteNonNeg(turnStats.avgEffectiveIn)!==null?turnStats.avgEffectiveIn*contextSamples:null;
    return {
      pairKey:JSON.stringify([modelKey,runtimeId]),
      sample:{
        turnId:run.id,
        endedAt,
        multiplier,
        mainRequests:turnStats.mainRequests,
        inputSum,
        inputSamples:turnStats.coverage.contextSamples,
        ...(effInputSum!==null?{effInputSum}:{}),
        auxWeightedIn,
        weightedOut,
        complete:true
      }
    };
  }

  async finishTurn(session,run,status){
    if(!session||!run)return;
    const hydrated=await this.hydrateSession(session);
    const turnRows=hydrated.turns.get(run.id)??[];
    const turnStats=foldTurn(turnRows);
    const sessionStats=foldSession(hydrated.turnOrder.map(tid=>foldTurn(hydrated.turns.get(tid))),hydrated.unassigned);
    const nowIso=new Date(this.now()).toISOString();
    const historyEntry=status==='completed'?this.buildHistorySample(session,run,turnRows,turnStats,nowIso):null;

    await this.store.mutate(state=>{
      const eff=this.ensureSessionEff(session);
      eff.lastTurnId=run.id;
      eff.lastTurn={turnId:run.id,stats:turnStats};
      eff.stats=sessionStats;
      if(run.budgetStopPending&&object(eff.budget)&&(eff.budget.blockedTurnId===null||eff.budget.blockedTurnId===undefined)){
        eff.budget.blockedTurnId=run.id;
      }
      if(historyEntry){
        state.eff=normalizeEffState(state.eff);
        const pairMap=(state.eff.history[historyEntry.pairKey]??={});
        const list=(pairMap[session.id]??=[]);
        const idx=list.findIndex(item=>item.turnId===run.id);
        if(idx>=0)list[idx]=historyEntry.sample;
        else list.push(historyEntry.sample);

        // Keep at most HISTORY_LIMIT_PER_PAIR completed samples per (modelKey, runtimeId) pair.
        const all=[];
        for(const [sid,arr]of Object.entries(pairMap)){
          for(const s of arr)all.push({sid,s,ts:Date.parse(s.endedAt||'')||0});
        }
        if(all.length>HISTORY_LIMIT_PER_PAIR){
          all.sort((a,b)=>a.ts-b.ts);
          const dropCount=all.length-HISTORY_LIMIT_PER_PAIR;
          const dropSet=new Set(all.slice(0,dropCount).map(item=>item.s));
          for(const [sid,arr]of Object.entries(pairMap)){
            const kept=arr.filter(s=>!dropSet.has(s));
            if(kept.length)pairMap[sid]=kept;
            else delete pairMap[sid];
          }
        }
      }
    });

    this.emitEff('eff:turn-stats',session.id,run.id,{stats:turnStats,sessionStats});
  }

  sampleSource(source,{sessionId=null}={}){
    if(!EFF_SOURCES.includes(source)||typeof this.providers?.account!=='function')return Promise.resolve(null);
    if(this.sampling.has(source))return this.sampling.get(source);
    const task=this.sampleSourceOne(source,sessionId).finally(()=>{
      if(this.sampling.get(source)===task)this.sampling.delete(source);
    });
    this.sampling.set(source,task);
    return task;
  }

  async sampleSourceOne(source,sessionId=null){
    const cal=this.calibrationState(source);
    if(!cal||cal.inFlight>0)return null;
    const nowMs=this.now();
    const cached=this.store.state.catalog?.[source]?.account??null;

    if(!cal.anchor){
      if(validAccountSnapshot(cached)&&nowMs-Date.parse(cached.fetchedAt)<CALIBRATION_MIN_INTERVAL_MS){
        this.resetCalibrationWindow(source,cached);
        return null;
      }
      let fresh=null;
      try{fresh=await this.providers.account(source,{force:true});}catch{return null;}
      if(validAccountSnapshot(fresh))this.resetCalibrationWindow(source,fresh);
      return null;
    }

    const anchorMs=Date.parse(cal.anchor.fetchedAt);
    const elapsedMs=nowMs-anchorMs;
    const dirty=cal.polluted||cal.hasUnknown||cal.hasPartial||cal.hasUnconfirmedPromo||
      cal.activeSessions.size>1||(sessionId&&cal.activeSessions.size===1&&!cal.activeSessions.has(sessionId));

    if(elapsedMs<CALIBRATION_MIN_INTERVAL_MS){
      if(dirty)this.resetCalibrationWindow(source,null);
      return null;
    }

    if(dirty){
      let fresh=null;
      try{fresh=await this.providers.account(source,{force:true});}catch{this.resetCalibrationWindow(source,null);return null;}
      this.resetCalibrationWindow(source,validAccountSnapshot(fresh)?fresh:null);
      return null;
    }

    if(cal.activeSessions.size===0){
      let fresh=null;
      try{fresh=await this.providers.account(source);}catch{return null;}
      if(validAccountSnapshot(fresh))this.resetCalibrationWindow(source,fresh);
      return null;
    }

    const genBefore=cal.activityGen;
    const windowSnap={
      sessions:[...cal.activeSessions],
      weightedIn:cal.weightedIn,
      weightedOut:cal.weightedOut,
      polluted:cal.polluted,
      hasUnknown:cal.hasUnknown,
      hasPartial:cal.hasPartial,
      hasUnconfirmedPromo:cal.hasUnconfirmedPromo,
      elapsedMs
    };

    let accountB=null;
    try{accountB=await this.providers.account(source,{force:true});}catch{return null;}
    if(!validAccountSnapshot(accountB))return null;

    if(cal.activityGen!==genBefore||cal.inFlight>0||cal.polluted){
      this.resetCalibrationWindow(source,accountB);
      return null;
    }

    const prevRate=this.store.state.eff?.rates?.[source]??defaultRate(source);
    const result=calibrate(prevRate,cal.anchor,accountB,windowSnap);
    if(result.accepted){
      await this.store.mutate(state=>{
        state.eff=normalizeEffState(state.eff);
        state.eff.rates[source]=result.rate;
      });
      this.resetCalibrationWindow(source,accountB);
    }else if(result.resetAnchor){
      this.resetCalibrationWindow(source,accountB);
    }
    return result;
  }

  async preflight(args={}){
    const {modelKey=null,runtimeId=null,purpose=null}=object(args)?args:{};
    const resolved=resolveDefaults(
      {modelKey,runtimeId,purpose,preferences:this.store.state.preferences},
      this.store.state.catalog,
      this.getRuntimes?.()??[]
    );
    const model=resolved.model;
    let selection=null;
    if(resolved.modelKey==='native'){
      selection={modelKey:'native'};
    }else if(resolved.modelKey&&model){
      selection={
        modelKey:model.key,
        identity:model.identity,
        contextTokens:model.defaultContextTokens??model.contextMaximum??null,
        ...(model.defaultReasoning?{reasoning:model.defaultReasoning}:{})
      };
    }

    const source=model?.source??(resolved.modelKey==='native'?'native':null);
    let balance;
    if(!source||!EFF_SOURCES.includes(source)){
      balance={source,amount:null,fetchedAt:null,state:'not_applicable'};
    }else{
      const snap=this.readAccountSnapshot(source);
      if(snap.account){
        balance={source,amount:snap.account.balance,fetchedAt:snap.account.fetchedAt,state:snap.state};
      }else{
        balance={source,amount:null,fetchedAt:null,state:'unavailable'};
      }
    }

    let estimate;
    if(!resolved.modelKey||!EFF_SOURCES.includes(source)){
      estimate=estimateTurn({},{});
    }else{
      const rate=this.store.state.eff?.rates?.[source]??null;
      const mult=finiteNonNeg(model?.pricing?.base);
      const promoUnconfirmed=source==='qoder'&&isUnconfirmedQoderWindow(model?.pricing,new Date(this.now()).toISOString());
      estimate=estimateTurn(this.store.state.eff?.history,{
        modelKey:resolved.modelKey,
        runtimeId:resolved.runtimeId,
        multiplier:promoUnconfirmed?null:mult,
        inRate:rate?.inPerM??null,
        outRate:rate?.outPerM??null,
        pricedAt:rate?.updatedAt??null
      });
    }

    return {
      selection,
      runtimeId:resolved.runtimeId,
      runtimeReady:resolved.runtimeReady,
      needsModelSelection:resolved.needsModelSelection,
      budget:{
        required:resolved.budgetRequired,
        defaultCredits:resolved.defaultBudgetCredits,
        supported:resolved.budgetSupported
      },
      balance,
      estimate
    };
  }
}
