import {randomUUID} from 'node:crypto';
import {MODEL_RATE_DEFAULTS,WORKBUDDY_FALLBACK_RATE,normalizeModelRate,resolveModelRate,calibrateModelRate,estimateUnknownUsage,effectiveLedgerCredits,shouldReplaceUsage,analyzeUsageTokens,accountSignature,validateBalanceWindow,reconcileCreditWindow,compareCredits,buildCreditsView,BALANCE_FRESH_MS,SETTLEMENT_MIN_MS,SETTLEMENT_MAX_MS,BUDGET_BALANCE_POLL_MS} from './eff-credits.mjs';
export {BALANCE_FRESH_MS,SETTLEMENT_MIN_MS,SETTLEMENT_MAX_MS,BUDGET_BALANCE_POLL_MS};
const msOf=value=>{
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value!=='string'||!value)return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)?ms:null;
};
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const finiteNonNeg=value=>finite(value)&&value>=0?value:null;
const finitePos=value=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:null;
const nonNegInt=value=>Number.isSafeInteger(value)&&value>=0?value:0;
const positiveInt=value=>Number.isSafeInteger(value)&&value>0?value:null;
const validIso=value=>typeof value==='string'&&!Number.isNaN(Date.parse(value))?value:null;
// W prices measured 2026-12-14 on deepseek-v4.1-flash at peak hours: a cache miss 1.64 and a hit 0.05 credits per 45K-token request.
export const SOURCE_RATE_DEFAULTS={workbuddy:330,qoder:null};
export const SOURCE_OUT_RATE_DEFAULTS={workbuddy:1580,qoder:null};
export const SOURCE_CACHED_WEIGHT={workbuddy:0.02,qoder:1};
const EFF_SOURCES=['workbuddy','qoder'];
const KNOWN_RUNTIMES=new Set(['claude','kimi','codex','dsh','antigravity','opencode','pi','zcode']);
const KNOWN_CREDIT_REASON_SET=new Set(['account_changed','balance_increased','native_activity','unattributed_request','concurrent_sessions','previous_session_pending','mixed_segments','process_restart','legacy_history','mixed_turns','non_monotonic_snapshot','balance_unavailable','stale_balance','no_anchor','unpriced_usage','settlement_pending','unsupported_source']);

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
  const base={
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
  if(sample.pricingVersion===2){
    const cachedWeight=finite(sample.cachedWeight)&&sample.cachedWeight>=0&&sample.cachedWeight<=1?sample.cachedWeight:1;
    const rateScale=finite(sample.rateScale)&&sample.rateScale>=0.1&&sample.rateScale<=10?sample.rateScale:1;
    const auxCredits=sample.auxCredits===null||sample.auxCredits===undefined?null:finiteNonNeg(sample.auxCredits);
    return {
      ...base,
      pricingVersion:2,
      mainPromptSum:finiteNonNeg(sample.mainPromptSum)??0,
      mainCachedSum:finiteNonNeg(sample.mainCachedSum)??0,
      mainOutputSum:finiteNonNeg(sample.mainOutputSum)??0,
      mainImputedCredits:finiteNonNeg(sample.mainImputedCredits)??0,
      auxCredits,
      modelIdentity:typeof sample.modelIdentity==='string'&&sample.modelIdentity?sample.modelIdentity:null,
      cachedWeight,
      rateScale
    };
  }
  return base;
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

const MODEL_BASIS='model-split-v2';
function normalizeCalibrationWindowRecord(value){
  if(!object(value))return null;
  const windowId=typeof value.windowId==='string'&&value.windowId?value.windowId:null;
  const candidateScale=finitePos(value.candidateScale);
  if(!windowId||candidateScale===null)return null;
  if(value.quality!=='clean'&&value.quality!=='bounded')return null;
  return {
    windowId,
    endedAt:validIso(value.endedAt)??'',
    candidateScale,
    quality:value.quality,
    dropCredits:finiteNonNeg(value.dropCredits)??0,
    imputedShare:finiteNonNeg(value.imputedShare)??0,
    seedVersion:Number.isSafeInteger(value.seedVersion)&&value.seedVersion>=1?value.seedVersion:1
  };
}
function normalizeCalibrationCandidateState(value){
  if(!object(value))return null;
  const byId=new Map();
  for(const raw of Array.isArray(value.windows)?value.windows:[]){
    const w=normalizeCalibrationWindowRecord(raw);
    if(w)byId.set(w.windowId,w);
  }
  const windows=[...byId.values()].sort((a,b)=>(Date.parse(a.endedAt||'')||0)-(Date.parse(b.endedAt||'')||0));
  if(windows.length>7)windows.splice(0,windows.length-7);
  return {
    identity:typeof value.identity==='string'&&value.identity?value.identity:null,
    seedVersion:Number.isSafeInteger(value.seedVersion)&&value.seedVersion>=1?value.seedVersion:1,
    samples:Number.isSafeInteger(value.samples)&&value.samples>=0?value.samples:windows.length,
    lastAppliedWindowId:typeof value.lastAppliedWindowId==='string'&&value.lastAppliedWindowId?value.lastAppliedWindowId:null,
    windows
  };
}
function normalizeModelRatesMap(value){
  const out={};
  if(!object(value))return out;
  for(const [modelKey,raw]of Object.entries(value)){
    if(typeof modelKey!=='string'||!modelKey||!object(raw))continue;
    const base=object(MODEL_RATE_DEFAULTS[modelKey])?MODEL_RATE_DEFAULTS[modelKey]:WORKBUDDY_FALLBACK_RATE;
    out[modelKey]=normalizeModelRate(raw,{...base,modelKey});
  }
  return out;
}
function normalizeCalibrationCandidatesMap(value){
  const out={};
  if(!object(value))return out;
  for(const [modelKey,raw]of Object.entries(value)){
    if(typeof modelKey!=='string'||!modelKey||!object(raw))continue;
    const state=normalizeCalibrationCandidateState(raw);
    if(state)out[modelKey]=state;
  }
  return out;
}

/** Create the default workspace efficiency state. */
export function createEffState(){
  return normalizeEffState({});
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
  return {
    version:2,
    rates,
    modelRates:normalizeModelRatesMap(raw.modelRates),
    calibrationCandidates:normalizeCalibrationCandidatesMap(raw.calibrationCandidates),
    history
  };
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
  return analyzeUsageTokens(data);
}

/** Bill one gateway request usage event into a LedgerRow (or null for non-request snapshots). */
export function billUsage(event,billing={},rates={},options={}){
  if(!object(event))return null;
  if(event.type&&event.type!=='usage')return null;
  if(event.scope==='native-session')return null;
  if(event.source&&event.source!=='gateway'&&event.scope!=='request'&&!billing?.requestId)return null;

  const opts=object(options)?options:{};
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
  const rawCached=finiteNonNeg(promptDetails?.cached_tokens)??(data.cache_status==='reported'?finiteNonNeg(data.cached_tokens):null);
  const cachedTokens=tokens.inTokens===null||rawCached===null?null:Math.min(rawCached,tokens.inTokens);
  const cachedCount=cachedTokens??0;

  const identity=typeof billing?.identity==='string'&&billing.identity?billing.identity:null;
  let inPerM=null,outPerM=null,modelCachedWeight=null,rateScale=1,calibration='unknown',reasoningBilling='in_completion';
  if(source==='workbuddy'){
    const modelDefaults=object(MODEL_RATE_DEFAULTS[modelKey])?MODEL_RATE_DEFAULTS[modelKey]:WORKBUDDY_FALLBACK_RATE;
    const modelRates=object(opts.modelRates)?opts.modelRates:(object(rates?.modelRates)?rates.modelRates:{});
    const resolved=resolveModelRate({modelKey,identity,source:'workbuddy',multiplier,modelRates});
    const explicitModel=object(opts.modelRate)&&finiteNonNeg(opts.modelRate.inPerM)!==null?opts.modelRate:null;
    const byModel=typeof modelKey==='string'&&modelKey&&object(rates?.[modelKey])&&finiteNonNeg(rates[modelKey].inPerM)!==null?rates[modelKey]:null;
    const legacy=object(rates?.workbuddy)?rates.workbuddy:null;
    if(explicitModel){
      inPerM=finiteNonNeg(explicitModel.inPerM);
      outPerM=finiteNonNeg(explicitModel.outPerM);
      modelCachedWeight=(finite(explicitModel.cachedWeight)&&explicitModel.cachedWeight>=0&&explicitModel.cachedWeight<=1?explicitModel.cachedWeight:null)??resolved.rate?.cachedWeight??modelDefaults.cachedWeight??null;
      rateScale=finite(explicitModel.scale)&&explicitModel.scale>=0.1&&explicitModel.scale<=10?explicitModel.scale:1;
      calibration=['measured','learned','uncalibrated'].includes(explicitModel.calibration)?explicitModel.calibration:(resolved.rate?.calibration??modelDefaults.calibration??'uncalibrated');
      reasoningBilling=explicitModel.reasoningBilling==='separate'?'separate':'in_completion';
    }else if(byModel){
      inPerM=finiteNonNeg(byModel.inPerM);
      outPerM=finiteNonNeg(byModel.outPerM);
      modelCachedWeight=(finite(byModel.cachedWeight)&&byModel.cachedWeight>=0&&byModel.cachedWeight<=1?byModel.cachedWeight:null)??resolved.rate?.cachedWeight??modelDefaults.cachedWeight??null;
      rateScale=finite(byModel.scale)&&byModel.scale>=0.1&&byModel.scale<=10?byModel.scale:1;
      calibration=['measured','learned','uncalibrated'].includes(byModel.calibration)?byModel.calibration:(resolved.calibration??modelDefaults.calibration??'uncalibrated');
    }else if(legacy&&finiteNonNeg(legacy.inPerM)!==null){
      inPerM=finiteNonNeg(legacy.inPerM);
      outPerM=finiteNonNeg(legacy.outPerM);
      modelCachedWeight=(finite(legacy.cachedWeight)&&legacy.cachedWeight>=0&&legacy.cachedWeight<=1?legacy.cachedWeight:null)??resolved.rate?.cachedWeight??modelDefaults.cachedWeight??null;
      rateScale=finite(legacy.scale)&&legacy.scale>=0.1&&legacy.scale<=10?legacy.scale:1;
      calibration=['measured','learned','uncalibrated'].includes(legacy.calibration)?legacy.calibration:(modelDefaults.calibration??'uncalibrated');
    }else if(resolved.rate){
      inPerM=resolved.rate.inPerM;
      outPerM=resolved.rate.outPerM;
      modelCachedWeight=resolved.rate.cachedWeight;
      rateScale=resolved.rate.scale;
      calibration=resolved.calibration;
      reasoningBilling=resolved.rate.reasoningBilling==='separate'?'separate':'in_completion';
    }else{
      modelCachedWeight=modelDefaults.cachedWeight??null;
      calibration=resolved.calibration==='free'?'free':(resolved.calibration??'uncalibrated');
    }
  }else if(source==='qoder'){
    const rate=object(rates?.[source])?rates[source]:null;
    inPerM=finiteNonNeg(rate?.inPerM);
    outPerM=finiteNonNeg(rate?.outPerM);
    modelCachedWeight=SOURCE_CACHED_WEIGHT[source]??1;
    calibration='unknown';
  }
  const isFree=metered&&(multiplier===0||pricingInfo?.free===true);
  if(isFree&&source==='workbuddy')calibration='free';

  const explicitWeight=finiteNonNeg(opts.cachedWeight);
  const defaultWeight=finiteNonNeg(modelCachedWeight);
  const cachedWeightValue=explicitWeight!==null?explicitWeight:(defaultWeight!==null?defaultWeight:(SOURCE_CACHED_WEIGHT[source]??1));
  const effectiveIn=tokens.inTokens!==null?tokens.inTokens-cachedCount+cachedCount*cachedWeightValue:null;
  const weightedIn=effectiveIn!==null&&multiplier!==null?effectiveIn*multiplier:null;
  const weightedOut=tokens.outTokens!==null&&multiplier!==null?tokens.outTokens*multiplier:null;
  const reportedCredits=metered?finiteNonNeg(data.credits):null;
  const promoUnconfirmed=source==='qoder'&&(billing?.promoUnconfirmed===true||(pricingInfo?isUnconfirmedQoderWindow(pricingInfo,startedAt):false));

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
    if(inPerM!==null){
      if(outPerM!==null&&tokens.outTokens===null)partial=true;
      const outCharge=outPerM!==null&&weightedOut!==null?weightedOut*outPerM:0;
      estimatedCredits=((weightedIn*inPerM+outCharge)/1e6)*rateScale;
      pricing='estimate';
    }
  }

  const synthetic=opts.synthetic===true;
  const hints=object(opts.hints)?opts.hints:{};
  const billingForEstimate={
    source,
    modelKey,
    multiplier,
    pricing:pricingInfo,
    auxiliary,
    reasoning:typeof billing?.reasoning==='string'?billing.reasoning:null,
    reasoningChars:finiteNonNeg(billing?.reasoningChars)??0
  };
  const hintsForEstimate={...hints};
  if(hintsForEstimate.reasoningChars===undefined&&finiteNonNeg(billing?.reasoningChars)!==null)hintsForEstimate.reasoningChars=billing.reasoningChars;
  if(hintsForEstimate.reasoning===undefined&&typeof billing?.reasoning==='string')hintsForEstimate.reasoning=billing.reasoning;
  let imputation={reasoningTokens:0,promptTokens:0,completionTokens:0,credits:0,reasons:[],basis:[]};
  if(opts.estimateUnknown===true){
    const estimateRate=source==='workbuddy'&&(inPerM!==null||outPerM!==null)
      ?{inPerM,outPerM,cachedWeight:cachedWeightValue,scale:rateScale,reasoningBilling}
      :null;
    imputation=estimateUnknownUsage({data,billing:billingForEstimate,rate:estimateRate,hints:hintsForEstimate,synthetic});
  }
  let estimatedTotalCredits=null;
  if(estimatedCredits!==null){
    estimatedTotalCredits=imputation.credits===null?null:estimatedCredits+imputation.credits;
  }else if(imputation.credits!==null&&imputation.credits>0){
    estimatedTotalCredits=imputation.credits;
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
    ...(tokens.localReplay?{localReplay:true}:{}),
    ...(synthetic?{synthetic:true}:{}),
    pricingVersion:2,
    identity,
    cachedWeight:cachedWeightValue,
    rateScale,
    calibration,
    billablePromptTokens:tokens.inTokens,
    billableOutputTokens:tokens.outTokens,
    imputation,
    imputedCredits:imputation.credits,
    estimatedTotalCredits,
    hasImputation:imputation.reasons.length>0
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
    if(shouldReplaceUsage(prevEff,eff)){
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
  let imputedSum=0,hasUnpricedImputation=false,hasImputationAny=false;
  let estimatedTotalSum=0,hasEstimatedTotal=false;
  let imputedRequests=0,syntheticRequests=0,unknownReasoningRequests=0,missingUsageRequests=0;
  const imputationReasons=[];
  const uncalibratedModelKeys=new Set();
  const calibrationValues=new Set();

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

    const effObj=object(eff)?eff:{};
    const imp=object(effObj.imputation)?effObj.imputation:{};
    const reasons=Array.isArray(imp.reasons)?imp.reasons.filter(r=>typeof r==='string'):[];
    const impCreditsRaw=effObj.imputedCredits;
    const impCredits=finiteNonNeg(impCreditsRaw);
    const hasRowImputation=effObj.hasImputation===true||reasons.length>0||(impCredits!==null&&impCredits>0);
    if(hasRowImputation){hasImputationAny=true;imputedRequests++;}
    if(impCreditsRaw===null&&reasons.length>0)hasUnpricedImputation=true;
    else if(impCredits!==null)imputedSum+=impCredits;
    for(const reason of reasons)if(!imputationReasons.includes(reason))imputationReasons.push(reason);
    if(effObj.synthetic===true)syntheticRequests++;
    if(reasons.includes('reasoning_unknown'))unknownReasoningRequests++;
    if(effObj.synthetic===true||pricing==='unknown')missingUsageRequests++;
    const effectiveTotal=effectiveLedgerCredits(effObj);
    if(effectiveTotal!==null){estimatedTotalSum+=effectiveTotal;hasEstimatedTotal=true;}
    if(typeof effObj.calibration==='string'&&effObj.calibration)calibrationValues.add(effObj.calibration);
    if(effObj.calibration==='uncalibrated'&&typeof effObj.modelKey==='string'&&effObj.modelKey)uncalibratedModelKeys.add(effObj.modelKey);
  }

  const totalRequests=mainRequests+auxiliaryRequests;
  const stats={
    mainRequests,
    auxiliaryRequests,
    totalRequests,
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
    },
    imputedCredits:hasUnpricedImputation?null:imputedSum,
    estimatedTotalCredits:hasEstimatedTotal?estimatedTotalSum:null,
    hasImputation:hasImputationAny,
    imputationReasons:[...imputationReasons],
    imputedRequests,
    syntheticRequests,
    unknownReasoningRequests,
    missingUsageRequests,
    calibration:calibrationValues.size===0?null:(calibrationValues.size===1?[...calibrationValues][0]:'mixed'),
    uncalibratedModelKeys:[...uncalibratedModelKeys].sort()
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
  let imputedSum=0,hasUnpricedImputation=false,hasImputationAny=false;
  let estimatedTotalSum=0,hasEstimatedTotal=false;
  let imputedRequests=0,syntheticRequests=0,unknownReasoningRequests=0,missingUsageRequests=0;
  const imputationReasons=[];
  const uncalibratedModelKeys=new Set();
  const calibrationValues=new Set();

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

    const turnHasImp=t.hasImputation===true;
    if(turnHasImp)hasImputationAny=true;
    imputedRequests+=nonNegInt(t.imputedRequests);
    syntheticRequests+=nonNegInt(t.syntheticRequests);
    unknownReasoningRequests+=nonNegInt(t.unknownReasoningRequests);
    missingUsageRequests+=nonNegInt(t.missingUsageRequests);
    if(Array.isArray(t.imputationReasons))for(const reason of t.imputationReasons)if(typeof reason==='string'&&!imputationReasons.includes(reason))imputationReasons.push(reason);
    if(t.imputedCredits===null&&(turnHasImp||(Array.isArray(t.imputationReasons)&&t.imputationReasons.length>0)))hasUnpricedImputation=true;
    else{const imp=finiteNonNeg(t.imputedCredits);if(imp!==null)imputedSum+=imp;}
    if(finiteNonNeg(t.estimatedTotalCredits)!==null){estimatedTotalSum+=t.estimatedTotalCredits;hasEstimatedTotal=true;}
    if(typeof t.calibration==='string'&&t.calibration)calibrationValues.add(t.calibration);
    if(Array.isArray(t.uncalibratedModelKeys))for(const key of t.uncalibratedModelKeys)if(typeof key==='string'&&key)uncalibratedModelKeys.add(key);
  }

  const totalRequests=mainRequests+auxiliaryRequests;
  const concreteCalibrations=new Set([...calibrationValues].filter(value=>value!=='mixed'));
  const calibration=calibrationValues.has('mixed')||concreteCalibrations.size>1?'mixed':(concreteCalibrations.size===1?[...concreteCalibrations][0]:null);
  return {
    mainRequests,
    auxiliaryRequests,
    totalRequests,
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
    },
    imputedCredits:hasUnpricedImputation?null:imputedSum,
    estimatedTotalCredits:hasEstimatedTotal?estimatedTotalSum:null,
    hasImputation:hasImputationAny,
    imputationReasons:[...imputationReasons],
    imputedRequests,
    syntheticRequests,
    unknownReasoningRequests,
    missingUsageRequests,
    calibration,
    uncalibratedModelKeys:[...uncalibratedModelKeys].sort()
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
  if(object(window)&&window.mode==='model-v2'){
    return calibrateModelRate({
      previous:object(previous)?previous:null,
      candidates:window.candidates??previous?.candidates??null,
      accountA,
      accountB,
      window
    });
  }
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
export function estimateTurn(groups,{modelKey=null,runtimeId=null,multiplier=null,inRate=null,outRate=null,pricedAt=null,cachedWeight=null,rateScale=null,scale=null,identity=null,modelRate=null}={}){
  const targetSource=typeof modelKey==='string'&&modelKey.includes(':')?modelKey.slice(0,modelKey.indexOf(':')):null;
  const targetMult=finiteNonNeg(multiplier);
  const inPerM=finiteNonNeg(inRate);
  const outPerM=finiteNonNeg(outRate);
  const isFree=targetMult===0;
  const entries=collectHistoryEntries(groups);

  let targetWeight=null;
  if(object(modelRate)&&finite(modelRate.cachedWeight)&&modelRate.cachedWeight>=0&&modelRate.cachedWeight<=1)targetWeight=modelRate.cachedWeight;
  if(finite(cachedWeight)&&cachedWeight>=0&&cachedWeight<=1)targetWeight=cachedWeight;
  if(targetWeight===null){
    if(targetSource==='workbuddy'){
      const base=object(MODEL_RATE_DEFAULTS[modelKey])?MODEL_RATE_DEFAULTS[modelKey]:WORKBUDDY_FALLBACK_RATE;
      targetWeight=base.cachedWeight;
    }else{
      targetWeight=1;
    }
  }
  let targetScale=1;
  if(object(modelRate)&&finite(modelRate.scale)&&modelRate.scale>=0.1&&modelRate.scale<=10)targetScale=modelRate.scale;
  const explicitScale=finite(rateScale)?rateScale:(finite(scale)?scale:null);
  if(explicitScale!==null&&explicitScale>=0.1&&explicitScale<=10)targetScale=explicitScale;
  const targetIdentity=typeof identity==='string'&&identity
    ?identity
    :(object(modelRate)&&typeof modelRate.identity==='string'&&modelRate.identity?modelRate.identity:null);

  const legacyCompatible=isFree||Math.abs(targetWeight-0.02)<1e-12||Math.abs(targetWeight-1)<1e-12;
  const validEntries=entries.filter(entry=>{
    const sample=entry.sample;
    if(sample.pricingVersion===2){
      if(targetIdentity&&sample.modelIdentity&&sample.modelIdentity!==targetIdentity)return false;
      return true;
    }
    if(!legacyCompatible)return false;
    if((SOURCE_CACHED_WEIGHT[targetSource]??1)!==1&&finiteNonNeg(sample.effInputSum)===null)return false;
    return true;
  });

  let basis='none';
  let matched=[];
  if(modelKey&&runtimeId){
    matched=validEntries.filter(e=>e.modelKey===modelKey&&e.runtimeId===runtimeId);
    if(matched.length)basis='exact';
  }
  if(!matched.length&&targetSource&&targetMult!==null){
    const tier=multiplierTier(targetMult);
    if(runtimeId){
      matched=validEntries.filter(e=>e.source===targetSource&&e.runtimeId===runtimeId&&multiplierTier(e.sample.multiplier)===tier);
    }
    if(!matched.length){
      matched=validEntries.filter(e=>e.source===targetSource&&multiplierTier(e.sample.multiplier)===tier);
    }
    if(matched.length)basis='tier';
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

  const sampleAvgInput=({sample})=>{
    if(sample.pricingVersion===2){
      const prompt=finiteNonNeg(sample.mainPromptSum)??0;
      const cached=Math.min(finiteNonNeg(sample.mainCachedSum)??0,prompt);
      const samples=finitePos(sample.inputSamples)??1;
      return (prompt-cached+cached*targetWeight)/samples;
    }
    return (finiteNonNeg(sample.effInputSum)??sample.inputSum)/sample.inputSamples;
  };
  const avgMainRequests=matched.reduce((n,e)=>n+e.sample.mainRequests,0)/matched.length;
  const avgInputTokens=matched.reduce((n,e)=>n+sampleAvgInput(e),0)/matched.length;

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

  const legacyCanIncludeAux=({sample})=>{
    if(sample.auxWeightedIn===null)return false;
    if(outPerM!==null&&sample.weightedOut===null)return false;
    return inPerM!==null||sample.auxWeightedIn===0;
  };
  const sampleCanIncludeAux=({sample})=>{
    if(sample.pricingVersion===2)return finiteNonNeg(sample.auxCredits)!==null;
    return legacyCanIncludeAux({sample});
  };
  const canIncludeAux=basis==='exact'&&matched.every(sampleCanIncludeAux);

  const perTurn=matched.map(entry=>{
    const {sample}=entry;
    if(sample.pricingVersion===2){
      const prompt=finiteNonNeg(sample.mainPromptSum)??0;
      const cached=Math.min(finiteNonNeg(sample.mainCachedSum)??0,prompt);
      const effectiveIn=prompt-cached+cached*targetWeight;
      const output=finiteNonNeg(sample.mainOutputSum)??0;
      const main=isFree?0:((effectiveIn*(inPerM??0)+output*(outPerM??0))*targetMult*targetScale)/1e6;
      if(basis!=='exact')return main;
      const imputed=finiteNonNeg(sample.mainImputedCredits)??0;
      const aux=finiteNonNeg(sample.auxCredits);
      return main+imputed+(aux??0);
    }
    const avgIn=(finiteNonNeg(sample.effInputSum)??sample.inputSum)/sample.inputSamples;
    const main=isFree?0:(sample.mainRequests*avgIn*targetMult*inPerM)/1e6;
    if(basis!=='exact'||!legacyCanIncludeAux({sample}))return main;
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
  if(modelKey==='native')return !['claude','dsh','opencode','pi','zcode'].includes(runtimeId);
  if(!model||!model.enabled||model.tools===false)return false;
  if(model.boundRuntime&&runtimeId!==model.boundRuntime)return false;
  if(['claude','zcode'].includes(runtimeId)&&!['qoder','workbuddy','opencode','openai'].includes(model.source))return false;
  if(runtimeId==='dsh'&&!['qoder','workbuddy','opencode','openai'].includes(model.source))return false;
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
      }else if(model&&['qoder','workbuddy','opencode','openai'].includes(model.source)){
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
    version:2,
    budget:null,
    estimatedCredits:0,
    imputedCredits:0,
    revision:0,
    lastUsageId:null,
    lastTurnId:null,
    stats:null,
    lastTurn:null,
    rateAlertAt:null,
    samplesByPair:{},
    reconciliation:{version:2,closedWindows:[],openWindow:null,legacyUntilUsageId:null,lastReason:null}
  };
}

export class EffGuardrails {
  constructor({store,providers,now=Date.now,newId=randomUUID,cancel=null,isBusy=null,getRun=null,getRuntimes=null,isClosed=null,trackBackground=null}={}){
    this.store=store;
    this.providers=providers;
    this.now=now;
    this.newId=newId;
    this.cancel=cancel;
    this.isBusy=isBusy;
    this.getRun=getRun;
    this.getRuntimes=getRuntimes;
    this.isClosed=isClosed;
    this.trackBackground=trackBackground;
    this.hydrated=new Map();
    this.hydrating=new Map();
    this.calibration=new Map();
    this.sampling=new Map();
    this.sourceWindows=new Map();
    this.creditQueues=new Map();
    this.pendingTasks=new Set();
    this.closedNotified=false;
    this.closedSignal=new Promise(resolve=>{this.resolveClosed=resolve;});
  }

  notifyClosed(){
    if(this.closedNotified)return;
    this.closedNotified=true;
    this.resolveClosed();
  }

  async readCalibrationAccount(source,opts=undefined){
    if(this.closedNotified||this.isClosed?.())return null;
    const request=Promise.resolve().then(()=>opts===undefined?this.providers.account(source):this.providers.account(source,opts));
    return Promise.race([request,this.closedSignal]);
  }

  trackEffTask(promise){
    const task=Promise.resolve(promise);
    this.pendingTasks.add(task);
    task.then(()=>this.pendingTasks.delete(task),()=>this.pendingTasks.delete(task));
    if(typeof this.trackBackground==='function')this.trackBackground(task);
    return task;
  }

  isEffIdle(){
    return this.pendingTasks.size===0&&this.creditQueues.size===0&&this.sampling.size===0;
  }

  async whenEffIdle(limit=50){
    for(let round=0;round<limit;round++){
      const pending=[...this.pendingTasks,...this.creditQueues.values(),...this.sampling.values()];
      if(pending.length)await Promise.allSettled(pending);
      await Promise.resolve();
      if(this.isEffIdle())return true;
    }
    return this.isEffIdle();
  }

  safeModel(modelKey){
    if(typeof modelKey!=='string'||!modelKey||modelKey==='native')return null;
    try{return this.providers?.get?.(modelKey)??null;}catch{return null;}
  }

  ensureSessionEff(session){
    if(!object(session.eff)){
      session.eff=defaultSessionEff();
      return session.eff;
    }
    const eff=session.eff;
    const wasLegacy=eff.version!==2;
    if(wasLegacy)eff.version=2;
    if(!Object.hasOwn(eff,'budget'))eff.budget=null;
    if(!object(eff.budget))eff.budget=null;
    if(typeof eff.estimatedCredits!=='number'||!Number.isFinite(eff.estimatedCredits))eff.estimatedCredits=0;
    if(typeof eff.imputedCredits!=='number'||!Number.isFinite(eff.imputedCredits))eff.imputedCredits=0;
    if(!Number.isSafeInteger(eff.revision)||eff.revision<0)eff.revision=0;
    if(!object(eff.samplesByPair))eff.samplesByPair={};
    if(!object(eff.reconciliation)){
      eff.reconciliation={version:2,closedWindows:[],openWindow:null,legacyUntilUsageId:null,lastReason:wasLegacy?'legacy_history':null};
    }else{
      const rec=eff.reconciliation;
      rec.version=2;
      if(!Array.isArray(rec.closedWindows))rec.closedWindows=[];
      const seenIds=new Set();
      rec.closedWindows=rec.closedWindows.filter(window=>{
        if(!object(window))return false;
        const id=typeof window.id==='string'&&window.id?window.id:null;
        if(!id)return true;
        if(seenIds.has(id))return false;
        seenIds.add(id);
        return true;
      });
      if(!Object.hasOwn(rec,'openWindow'))rec.openWindow=null;
      if(!Object.hasOwn(rec,'legacyUntilUsageId'))rec.legacyUntilUsageId=null;
      if(!Object.hasOwn(rec,'lastReason'))rec.lastReason=wasLegacy?'legacy_history':null;
      else if(wasLegacy&&!rec.lastReason)rec.lastReason='legacy_history';
    }
    if(object(eff.budget)){
      const limit=finiteNonNeg(eff.budget.limitCredits);
      const granted=finiteNonNeg(eff.budget.grantedCredits);
      if(finiteNonNeg(eff.budget.baseCredits)===null){
        eff.budget.baseCredits=granted!==null&&limit!==null?Math.max(0,granted-limit):0;
      }
      if(eff.budget.exhaustedEmitted===undefined){
        eff.budget.exhaustedEmitted=eff.budget.blockedTurnId!==null&&eff.budget.blockedTurnId!==undefined;
      }
    }
    return eff;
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

  sourceWindowState(source='workbuddy'){
    if(!source)return null;
    let state=this.sourceWindows.get(source);
    if(!state){
      state={
        lastSnapshot:null,
        ownerSessionId:null,
        owners:new Set(),
        activeRuns:new Set(),
        inFlight:new Map(),
        pendingOwners:new Map(),
        activityGeneration:0,
        pollutedReasons:new Set(),
        lastActivityAt:null,
        lastAcceptedSnapshotAt:null,
        anchor:null,
        openObservation:null,
        affectedSessions:new Set(),
        ownerActivity:new Map(),
        lastProcessedKey:null,
        lastError:null
      };
      this.sourceWindows.set(source,state);
    }
    return state;
  }

  runSourceOf(session,run){
    const key=run?.startSelection?.modelKey??session?.selection?.modelKey??null;
    if(typeof key!=='string'||!key.includes(':'))return null;
    return key.slice(0,key.indexOf(':'));
  }

  sessionSegmentId(sessionId){
    if(!sessionId)return null;
    try{
      const session=this.store.session(sessionId);
      return session?.eff?.budget?.segmentId??null;
    }catch{return null;}
  }

  noteRunStarted(session,run){
    if(!session?.id||!run)return;
    const source=this.runSourceOf(session,run);
    run._effSource=source;
    if(source!=='workbuddy')return;
    const state=this.sourceWindowState('workbuddy');
    state.activeRuns.add(session.id);
    state.owners.add(session.id);
    state.affectedSessions.add(session.id);
    state.activityGeneration++;
    const nowMs=this.now();
    state.lastActivityAt=nowMs;
    state.ownerActivity.set(session.id,nowMs);
    if(state.anchor&&!state.anchor.sessionId&&state.owners.size===1)state.anchor.sessionId=session.id;
    if(state.anchor&&state.anchor.sessionId===session.id)state.anchor.segmentId=this.sessionSegmentId(session.id);
  }

  noteRunFinished(session,run){
    if(!session?.id||!run)return;
    const source=run._effSource??this.runSourceOf(session,run);
    if(source!=='workbuddy')return;
    const state=this.sourceWindowState('workbuddy');
    state.activeRuns.delete(session.id);
    state.activityGeneration++;
    const nowMs=this.now();
    state.lastActivityAt=nowMs;
    state.ownerActivity.set(session.id,nowMs);
  }

  markReconciliationPolluted(source,reason='unattributed_request'){
    if(source!=='workbuddy')return;
    const state=this.sourceWindowState('workbuddy');
    const raw=typeof reason==='string'&&reason?reason:'unattributed_request';
    const normalized=KNOWN_CREDIT_REASON_SET.has(raw)
      ?raw
      :(/native/i.test(raw)?'native_activity':
        /concurrent/i.test(raw)?'concurrent_sessions':
        /account|signature|package/i.test(raw)?'account_changed':
        'unattributed_request');
    state.pollutedReasons.add(normalized);
    state.activityGeneration++;
  }

  noteRequestSent(bill,parentSessionId,turnId=null){
    if(!object(bill)||!bill.requestId||bill.source!=='workbuddy')return;
    const state=this.sourceWindowState('workbuddy');
    if(state.inFlight.has(bill.requestId))return;
    const nowMs=this.now();
    const nowIso=new Date(nowMs).toISOString();
    const sessionId=typeof parentSessionId==='string'&&parentSessionId&&!this.store.deletingSessions?.has(parentSessionId)?parentSessionId:null;
    const standalone=bill.standalone===true||!sessionId;
    const owner=standalone?null:sessionId;
    const anchor=state.anchor;
    if(anchor&&!state.openObservation&&state.inFlight.size===0){
      const anchorAt=msOf(anchor.observedAt??anchor.fetchedAt??anchor.readStartedAt);
      if(anchorAt!==null&&nowMs-anchorAt>BALANCE_FRESH_MS){
        state.anchor=null;
        state.owners.clear();
        if(owner)state.owners.add(owner);
      }
    }
    const meta={
      requestId:bill.requestId,
      source:'workbuddy',
      sessionId:owner,
      turnId:turnId??null,
      auxiliary:bill.auxiliary===true,
      reportKind:bill.reportKind??null,
      standalone,
      modelKey:bill.modelKey??null,
      multiplier:finiteNonNeg(bill.multiplier),
      startedAt:validIso(bill.startedAt)??nowIso,
      sentAt:nowIso,
      completedAt:null,
      usageSeen:false,
      estimatedCredits:null,
      pricing:null,
      synthetic:false,
      segmentId:owner?this.sessionSegmentId(owner):null
    };
    state.inFlight.set(bill.requestId,meta);
    state.activityGeneration++;
    state.lastActivityAt=nowMs;
    if(owner){
      state.owners.add(owner);
      state.affectedSessions.add(owner);
      state.pendingOwners.set(owner,(state.pendingOwners.get(owner)??0)+1);
      state.ownerActivity.set(owner,nowMs);
      if(state.anchor&&!state.anchor.sessionId&&state.owners.size===1)state.anchor.sessionId=owner;
    }else{
      this.markReconciliationPolluted('workbuddy','unattributed_request');
    }
  }

  noteRequestFinished(bill,parentSessionId,turnId=null,result={}){
    if(!object(bill)||!bill.requestId||bill.source!=='workbuddy')return;
    const state=this.sourceWindowState('workbuddy');
    const meta=state.inFlight.get(bill.requestId);
    if(!meta)return;
    const nowMs=this.now();
    meta.completedAt=new Date(nowMs).toISOString();
    meta.completedAtMs=nowMs;
    meta.usageSeen=meta.usageSeen||result?.usageSeen===true;
    if(meta.turnId===null&&turnId)meta.turnId=turnId;
    state.activityGeneration++;
    state.lastActivityAt=nowMs;
    if(meta.sessionId){
      state.affectedSessions.add(meta.sessionId);
      state.ownerActivity.set(meta.sessionId,nowMs);
    }
  }

  trackLedgerMeta(session,ledgerRow,turnId=null){
    if(!object(ledgerRow)||ledgerRow.source!=='workbuddy'||typeof ledgerRow.requestId!=='string'||!ledgerRow.requestId)return;
    const state=this.sourceWindowState('workbuddy');
    const nowMs=this.now();
    let meta=state.inFlight.get(ledgerRow.requestId);
    if(!meta){
      const sessionId=session?.id&&!this.store.deletingSessions?.has(session.id)?session.id:null;
      const sentMs=msOf(ledgerRow.startedAt)??nowMs;
      meta={
        requestId:ledgerRow.requestId,
        source:'workbuddy',
        sessionId,
        turnId:turnId??null,
        auxiliary:ledgerRow.auxiliary===true,
        reportKind:null,
        standalone:!sessionId,
        modelKey:ledgerRow.modelKey??null,
        multiplier:finiteNonNeg(ledgerRow.multiplier),
        startedAt:validIso(ledgerRow.startedAt)??new Date(nowMs).toISOString(),
        sentAt:new Date(sentMs).toISOString(),
        completedAt:null,
        usageSeen:false,
        estimatedCredits:null,
        pricing:null,
        synthetic:false,
        segmentId:sessionId?this.sessionSegmentId(sessionId):null
      };
      state.inFlight.set(ledgerRow.requestId,meta);
      state.activityGeneration++;
      state.lastActivityAt=nowMs;
      if(sessionId){
        state.owners.add(sessionId);
        state.affectedSessions.add(sessionId);
        state.pendingOwners.set(sessionId,(state.pendingOwners.get(sessionId)??0)+1);
        state.ownerActivity.set(sessionId,nowMs);
      }else{
        this.markReconciliationPolluted('workbuddy','unattributed_request');
      }
    }
    const effective=effectiveLedgerCredits(ledgerRow);
    meta.estimatedCredits=effective!==null?effective:null;
    meta.pricing=ledgerRow.pricing??null;
    meta.synthetic=ledgerRow.synthetic===true;
    meta.modelKey=ledgerRow.modelKey??meta.modelKey;
    if(meta.sessionId)state.affectedSessions.add(meta.sessionId);
  }

  clearSessionOpenWindow(sessionIds=[]){
    for(const sessionId of new Set(sessionIds)){
      if(!sessionId)continue;
      let session;
      try{session=this.store.session(sessionId);}catch{continue;}
      if(!session||this.store.deletingSessions?.has(sessionId))continue;
      const rec=this.ensureSessionEff(session).reconciliation;
      if(rec&&rec.openWindow){rec.openWindow=null;}
    }
  }

  ensureReconciliation(session){
    const eff=this.ensureSessionEff(session);
    if(!object(eff.reconciliation))eff.reconciliation={version:2,closedWindows:[],openWindow:null,lastReason:null};
    if(!Array.isArray(eff.reconciliation.closedWindows))eff.reconciliation.closedWindows=[];
    return eff.reconciliation;
  }

  recordClosedWindow(session,closed){
    const rec=this.ensureReconciliation(session);
    rec.closedWindows.push(closed);
    rec.openWindow=null;
    rec.lastReason=null;
  }

  async submitModelCalibration({session=null,hydrated=null,windowMetas=[],observation=null,anchor=null,snapshot=null,windowId=null,endedAt=null}={}){
    if(!hydrated||!observation||!windowId)return null;
    const coveredIds=new Set([...(Array.isArray(observation.coveredRequestIds)?observation.coveredRequestIds:[]),...windowMetas.map(meta=>meta?.requestId).filter(Boolean)]);
    const rows=[];
    for(const entry of hydrated.seenIds?.values?.()??[]){
      const row=entry?.row;
      const e=object(row?.eff)?row.eff:null;
      const id=e?.requestId??row?.id??null;
      if(id&&coveredIds.has(id))rows.push(row);
    }
    if(!rows.length)return null;
    let requestCount=0,syntheticCount=0,unknownCount=0,imputedSum=0,imputedUnknown=false,estimatedTotalSum=0,unscaledSum=0,weightedInSum=0,directReported=0;
    let weightedInOk=true;
    const paidModels=new Set();
    const estimatedRows=[];
    for(const row of rows){
      const e=object(row?.eff)?row.eff:null;
      if(!e)continue;
      const free=e.pricing==='free'||e.localReplay===true||finiteNonNeg(e.multiplier)===0;
      if(free)continue;
      requestCount++;
      if(e.synthetic===true)syntheticCount++;
      const imp=finiteNonNeg(e.imputedCredits);
      const hasImp=e.hasImputation===true||(object(e.imputation)&&Array.isArray(e.imputation.reasons)&&e.imputation.reasons.length>0)||(imp!==null&&imp>0);
      if(hasImp){unknownCount++;if(imp===null)imputedUnknown=true;else imputedSum+=imp;}
      const modelKey=typeof e.modelKey==='string'&&e.modelKey?e.modelKey:null;
      const reported=finiteNonNeg(e.reportedCredits);
      if(reported!==null){
        directReported+=reported;
        if(e.auxiliary!==true&&modelKey)paidModels.add(modelKey);
        continue;
      }
      if(modelKey)paidModels.add(modelKey);
      estimatedRows.push(e);
      const total=finiteNonNeg(e.estimatedTotalCredits);
      if(total!==null){
        estimatedTotalSum+=total;
        unscaledSum+=total/(finitePos(e.rateScale)??1);
      }
      const wi=finiteNonNeg(e.weightedIn);
      if(wi===null)weightedInOk=false;else weightedInSum+=wi;
    }
    if(!requestCount||!paidModels.size)return null;
    if(paidModels.size>1)return {accepted:false,candidateAccepted:false,reason:'mixed_models'};
    const modelKey=[...paidModels][0];
    if(!estimatedRows.length||estimatedRows.some(e=>finiteNonNeg(e.estimatedTotalCredits)===null)){
      return {accepted:false,candidateAccepted:false,reason:imputedUnknown?'excessive_imputation':'invalid_scale'};
    }
    const identities=new Set();
    for(const row of rows){
      const e=object(row?.eff)?row.eff:null;
      if(!e||e.pricing==='free'||e.localReplay===true)continue;
      if((e.modelKey??modelKey)!==modelKey)continue;
      if(typeof e.identity==='string'&&e.identity)identities.add(e.identity);
    }
    if(identities.size>1)return {accepted:false,candidateAccepted:false,reason:'identity_changed'};
    let windowIdentity=identities.size===1?[...identities][0]:null;
    if(!windowIdentity){
      try{windowIdentity=this.safeModel(modelKey)?.identity??null;}catch{windowIdentity=null;}
    }
    const stateEff=object(this.store.state.eff)?this.store.state.eff:{};
    const modelRates=object(stateEff.modelRates)?stateEff.modelRates:{};
    const candidatesMap=object(stateEff.calibrationCandidates)?stateEff.calibrationCandidates:{};
    const previous=object(modelRates[modelKey])?modelRates[modelKey]:null;
    const candidates=object(candidatesMap[modelKey])?candidatesMap[modelKey]:null;
    const seedVersion=Number.isSafeInteger(previous?.seedVersion)&&previous.seedVersion>=1
      ?previous.seedVersion
      :(Number.isSafeInteger(candidates?.seedVersion)&&candidates.seedVersion>=1?candidates.seedVersion:1);
    const anchorMs=msOf(anchor?.readStartedAt??anchor?.observedAt??anchor?.fetchedAt);
    const snapMs=msOf(snapshot?.readStartedAt??snapshot?.observedAt??snapshot?.fetchedAt);
    const elapsedMs=anchorMs!==null&&snapMs!==null?snapMs-anchorMs:null;
    const dropRaw=finiteNonNeg(observation.actualCredits)??0;
    const window={
      mode:'model-v2',
      windowId,
      endedAt:validIso(endedAt)??validIso(snapshot?.observedAt)??validIso(snapshot?.readStartedAt)??null,
      modelKey,
      identity:windowIdentity,
      seedVersion,
      dropCredits:dropRaw-directReported,
      elapsedMs,
      weightedIn:weightedInOk?weightedInSum:0,
      baseEstimateCredits:unscaledSum,
      estimatedTotalCredits:estimatedTotalSum,
      imputedCredits:imputedUnknown?null:imputedSum,
      requestCount,
      syntheticCount,
      unknownCount,
      settled:true,
      hasImputation:unknownCount>0
    };
    let result;
    try{result=calibrateModelRate({previous,candidates,accountA:null,accountB:null,window});}catch{return null;}
    if(!result||(!result.accepted&&!result.candidateAccepted&&result.reason!=='identity_changed'))return result??null;
    try{
      await this.store.mutate(state=>{
        state.eff=normalizeEffState(state.eff);
        if(result.accepted){
          state.eff.modelRates[modelKey]=result.rate;
          state.eff.calibrationCandidates[modelKey]=result.candidates;
        }else if(result.candidateAccepted){
          state.eff.calibrationCandidates[modelKey]=result.candidates;
        }else if(result.reason==='identity_changed'&&(previous||candidates)){
          state.eff.modelRates[modelKey]=result.rate;
          state.eff.calibrationCandidates[modelKey]=result.candidates;
        }
      });
    }catch{}
    return result;
  }

  setOpenWindowSummary(sessionIds,summary){
    for(const sessionId of new Set(sessionIds)){
      if(!sessionId)continue;
      let session;
      try{session=this.store.session(sessionId);}catch{continue;}
      if(!session||this.store.deletingSessions?.has(sessionId))continue;
      const rec=this.ensureReconciliation(session);
      rec.openWindow=summary?{...summary}:null;
      rec.lastReason=summary?.reason??null;
    }
  }

  resetWindowState(state,snapshot,{clearPollution=true,keepLaterMetas=false}={}){
    const anchor={...snapshot,sessionId:null,segmentId:null,activityGeneration:state.activityGeneration};
    const kept=new Map();
    if(keepLaterMetas){
      const anchorObs=msOf(snapshot.observedAt)??0;
      for(const [id,meta] of state.inFlight){
        if((msOf(meta.sentAt)??0)>=anchorObs){
          kept.set(id,meta);
        }
      }
    }
    state.inFlight=kept;
    const owners=new Set();
    const pending=new Map();
    for(const meta of kept.values()){
      if(meta.sessionId){owners.add(meta.sessionId);pending.set(meta.sessionId,(pending.get(meta.sessionId)??0)+1);}
    }
    for(const id of state.activeRuns)owners.add(id);
    if(clearPollution)state.pollutedReasons.clear();
    state.owners=owners;
    state.pendingOwners=pending;
    if(owners.size===1)anchor.sessionId=[...owners][0];
    if(anchor.sessionId)anchor.segmentId=this.sessionSegmentId(anchor.sessionId);
    anchor.activityGeneration=state.activityGeneration;
    state.anchor=anchor;
    state.ownerSessionId=anchor.sessionId??null;
    state.openObservation=null;
    state.lastSnapshot=snapshot;
    state.lastAcceptedSnapshotAt=this.now();
    state.affectedSessions=new Set(owners);
  }

  async observeAccountSnapshot({source,account,readStartedAt=null,observedAt=null,origin='account'}={}){
    if(source!=='workbuddy')return {accepted:false,reason:'unsupported_source'};
    const previous=this.creditQueues.get(source)??Promise.resolve();
    const task=previous.catch(()=>{}).then(()=>this.observeAccountSnapshotCore({source,account,readStartedAt,observedAt,origin}));
    this.creditQueues.set(source,task);
    this.trackEffTask(task);
    task.finally(()=>{if(this.creditQueues.get(source)===task)this.creditQueues.delete(source);}).catch(()=>{});
    return task;
  }

  async observeAccountSnapshotCore({source,account,readStartedAt=null,observedAt=null,origin='account'}){
    const state=this.sourceWindowState('workbuddy');
    const nowMs=this.now();
    if(!object(account)||account.error||finiteNonNeg(account.balance)===null){
      state.lastError=account?.error??'balance_unavailable';
      return {accepted:false,reason:'balance_unavailable'};
    }
    const obs=validIso(observedAt)??validIso(account.fetchedAt)??new Date(nowMs).toISOString();
    const read=validIso(readStartedAt)??obs;
    const sig=accountSignature(account);
    const snapshot={
      source:'workbuddy',
      balance:account.balance,
      unit:account.unit??null,
      parts:Array.isArray(account.parts)?account.parts.map(part=>({...part})):[],
      checkin:account.checkin?{...account.checkin}:null,
      fetchedAt:account.fetchedAt??null,
      error:null,
      readStartedAt:read,
      observedAt:obs,
      accountSignature:sig
    };
    const key=[source,obs,read,snapshot.fetchedAt,snapshot.balance,sig].join('|');
    if(state.lastProcessedKey===key)return {accepted:false,deduped:true};
    if(state.lastSnapshot&&state.lastSnapshot.fetchedAt&&snapshot.fetchedAt&&state.lastSnapshot.fetchedAt===snapshot.fetchedAt&&state.lastSnapshot.balance===snapshot.balance&&state.lastSnapshot.accountSignature===sig){
      return {accepted:false,deduped:true};
    }
    const incomingEnd=msOf(snapshot.observedAt)??nowMs;
    const lastEnd=state.lastSnapshot?msOf(state.lastSnapshot.observedAt):null;
    if(state.lastSnapshot&&lastEnd!==null&&incomingEnd<lastEnd){
      return {accepted:false,stale:true,reason:'non_monotonic_snapshot'};
    }
    state.lastProcessedKey=key;
    const snapshotReadMs=msOf(snapshot.readStartedAt)??incomingEnd;

    const canRecover=state.pollutedReasons.size>0&&state.activeRuns.size===0&&
      state.lastActivityAt!==null&&snapshotReadMs-state.lastActivityAt>=SETTLEMENT_MAX_MS;
    if(canRecover){
      const affected=[...state.affectedSessions];
      this.resetWindowState(state,snapshot,{clearPollution:true,keepLaterMetas:false});
      this.setOpenWindowSummary(affected,null);
      await this.notifyReconciliationUpdated(affected);
      return {accepted:true,recovered:true};
    }

    if(!state.anchor){
      if(state.pollutedReasons.size>0){
        const affected=[...state.affectedSessions];
        this.setOpenWindowSummary(affected,{status:'unavailable',reason:[...state.pollutedReasons][0],asOf:snapshot.observedAt});
        await this.notifyReconciliationUpdated(affected);
        return {accepted:false,reason:[...state.pollutedReasons][0]};
      }
      this.resetWindowState(state,snapshot,{clearPollution:false,keepLaterMetas:false});
      state.affectedSessions.clear();
      return {accepted:true,anchorSet:true};
    }

    const anchor=state.anchor;
    let previousPending=false;
    const anchorMs=msOf(anchor.observedAt??anchor.fetchedAt??anchor.readStartedAt);
    const currentOwners=new Set(state.owners);
    if(anchorMs!==null){
      for(const [ownerId,lastMs] of state.ownerActivity){
        if(lastMs===null||lastMs===undefined)continue;
        if(currentOwners.has(ownerId))continue;
        if(ownerId===anchor.sessionId)continue;
        if(lastMs>=anchorMs-SETTLEMENT_MAX_MS&&lastMs<=incomingEnd)previousPending=true;
      }
    }
    const segmentValues=[];
    for(const meta of state.inFlight.values()){
      segmentValues.push(meta.segmentId??null);
    }
    if(!segmentValues.length)segmentValues.push(anchor.segmentId??null);
    const rows=[];
    for(const meta of state.inFlight.values()){
      rows.push({
        requestId:meta.requestId,
        completedAt:meta.completedAt,
        estimatedCredits:meta.estimatedCredits,
        pricing:meta.pricing,
        synthetic:meta.synthetic,
        turnId:meta.turnId,
        auxiliary:meta.auxiliary,
        sessionId:meta.sessionId
      });
    }
    const validation=validateBalanceWindow({
      anchor,
      snapshot,
      owners:state.owners,
      pollutedReasons:state.pollutedReasons,
      previousPending,
      segmentIds:segmentValues,
      nowMs
    });
    const observation=reconcileCreditWindow({
      anchor,
      snapshot,
      rows,
      previousObservation:state.openObservation,
      nowMs,
      eligible:validation.eligible,
      reason:validation.reason
    });
    const affected=[...new Set([...state.affectedSessions,...state.owners,...state.activeRuns])];
    state.lastSnapshot=snapshot;
    state.lastAcceptedSnapshotAt=nowMs;

    if(observation.status==='settled'){
      const ownerId=anchor.sessionId??(state.owners.size===1?[...state.owners][0]:null);
      const coveredIds=new Set(observation.coveredRequestIds??[]);
      const windowMetas=[...state.inFlight.values()].filter(meta=>coveredIds.size===0||coveredIds.has(meta.requestId));
      if(ownerId){
        let session=null;
        try{session=this.store.session(ownerId);}catch{session=null;}
        if(session&&!this.store.deletingSessions?.has(ownerId)){
          const closed={
            id:this.newId(),
            source:'workbuddy',
            segmentId:anchor.segmentId??null,
            turnIds:[...new Set(windowMetas.map(meta=>meta.turnId).filter(Boolean))],
            requestIds:[...new Set([...observation.coveredRequestIds, ...windowMetas.map(meta=>meta.requestId).filter(Boolean)])],
            startedAt:anchor.observedAt??anchor.fetchedAt??new Date(nowMs).toISOString(),
            endedAt:snapshot.observedAt??snapshot.readStartedAt??new Date(nowMs).toISOString(),
            estimatedCredits:observation.estimatedCredits,
            actualCredits:observation.actualCredits,
            modelKeys:[...new Set(windowMetas.map(meta=>meta.modelKey).filter(Boolean))],
            status:'settled'
          };
          const hydrated=await this.hydrateSession(session);
          const before=this.computeCreditView(session,hydrated,nowMs);
          this.recordClosedWindow(session,closed);
          const budget=object(session.eff.budget)?session.eff.budget:null;
          if(budget&&closed.segmentId&&budget.segmentId&&closed.segmentId!==budget.segmentId){
            const after=this.computeCreditView(session,hydrated,nowMs);
            const delta=(finiteNonNeg(after.budgetUsedCredits)??0)-(finiteNonNeg(before.budgetUsedCredits)??0);
            if(Math.abs(delta)>1e-12){
              budget.baseCredits=(finiteNonNeg(budget.baseCredits)??0)+delta;
              budget.grantedCredits=(finiteNonNeg(budget.grantedCredits)??0)+delta;
            }
          }
          try{await this.submitModelCalibration({session,hydrated,windowMetas,observation,anchor,snapshot,windowId:closed.id,endedAt:closed.endedAt});}catch{}
        }
      }
      const closedAffected=[...new Set([...affected,ownerId].filter(Boolean))];
      this.resetWindowState(state,snapshot,{clearPollution:true,keepLaterMetas:true});
      this.setOpenWindowSummary(closedAffected,null);
      await this.notifyReconciliationUpdated(closedAffected,{cause:'balance',windowTurnIds:windowMetas.map(meta=>meta.turnId).filter(Boolean),windowSegmentId:anchor.segmentId??null});
      return {accepted:true,observation,closed:true};
    }

    if(observation.status==='pending'){
      state.openObservation=observation;
      const ownerId=anchor.sessionId??(state.owners.size===1?[...state.owners][0]:null);
      if(ownerId){
        const requestIds=rows.map(row=>row.requestId).filter(Boolean);
        const turnIds=[...new Set(rows.map(row=>row.turnId).filter(Boolean))];
        const summary={
          source:'workbuddy',
          status:'pending',
          reason:observation.reason,
          observedCredits:observation.observedCredits,
          pendingCredits:observation.pendingCredits,
          chargeCredits:observation.chargeCredits,
          estimatedCredits:observation.estimatedCredits,
          asOf:observation.asOf,
          settlementExpectedAt:observation.settlementExpectedAt,
          requestIds,
          turnIds,
          segmentId:anchor.segmentId??null,
          sessionId:ownerId
        };
        let session=null;
        try{session=this.store.session(ownerId);}catch{session=null;}
        if(session&&!this.store.deletingSessions?.has(ownerId)){
          const hydrated=await this.hydrateSession(session);
          const before=this.computeCreditView(session,hydrated,nowMs);
          this.setOpenWindowSummary([ownerId],summary);
          const budget=object(session.eff.budget)?session.eff.budget:null;
          if(budget&&summary.segmentId&&budget.segmentId&&summary.segmentId!==budget.segmentId){
            const after=this.computeCreditView(session,hydrated,nowMs);
            const delta=(finiteNonNeg(after.budgetUsedCredits)??0)-(finiteNonNeg(before.budgetUsedCredits)??0);
            if(Math.abs(delta)>1e-12){
              budget.baseCredits=(finiteNonNeg(budget.baseCredits)??0)+delta;
              budget.grantedCredits=(finiteNonNeg(budget.grantedCredits)??0)+delta;
            }
          }
        }else{
          this.setOpenWindowSummary([ownerId],summary);
        }
        await this.notifyReconciliationUpdated([ownerId],{cause:'balance',windowTurnIds:turnIds,windowSegmentId:anchor.segmentId??null});
      }
      return {accepted:true,observation};
    }

    const reason=observation.reason;
    const invalidation=reason==='account_changed'||reason==='balance_increased'||reason==='mixed_segments';
    if(invalidation){
      const summary={status:'unavailable',reason,estimatedCredits:observation.estimatedCredits,asOf:snapshot.observedAt,requestIds:[],turnIds:[...new Set(rows.map(row=>row.turnId).filter(Boolean))],segmentId:anchor.segmentId??null};
      this.setOpenWindowSummary(affected,summary);
      this.resetWindowState(state,snapshot,{clearPollution:true,keepLaterMetas:false});
      state.openObservation=null;
      await this.notifyReconciliationUpdated(affected,{cause:'balance'});
      return {accepted:true,invalidated:reason,observation};
    }
    if(reason==='concurrent_sessions'||reason==='unattributed_request'||reason==='native_activity'||reason==='previous_session_pending'||reason==='mixed_segments'||reason==='process_restart'){
      if(reason)state.pollutedReasons.add(reason);
      const summary={status:'unavailable',reason:reason??'balance_unavailable',estimatedCredits:observation.estimatedCredits,asOf:snapshot.observedAt,requestIds:[],turnIds:[...new Set(rows.map(row=>row.turnId).filter(Boolean))],segmentId:anchor.segmentId??null};
      this.setOpenWindowSummary(affected,summary);
      state.openObservation=observation;
      await this.notifyReconciliationUpdated(affected,{cause:'balance'});
      return {accepted:true,observation};
    }
    const summary={status:'unavailable',reason:reason??'balance_unavailable',estimatedCredits:observation.estimatedCredits,asOf:snapshot.observedAt,requestIds:[],turnIds:[...new Set(rows.map(row=>row.turnId).filter(Boolean))],segmentId:anchor.segmentId??null};
    this.setOpenWindowSummary(affected,summary);
    await this.notifyReconciliationUpdated(affected,{cause:'balance'});
    return {accepted:true,observation};
  }

  async notifyReconciliationUpdated(sessionIds=[],{cause='balance',windowTurnIds=null,windowSegmentId=null,turnId=null}={}){
    for(const sessionId of new Set(sessionIds)){
      if(!sessionId||this.store.deletingSessions?.has(sessionId))continue;
      let session;
      try{session=this.store.session(sessionId);}catch{continue;}
      if(!session)continue;
      const eventTurnId=turnId??(Array.isArray(windowTurnIds)&&windowTurnIds.length===1?windowTurnIds[0]:null);
      await this.recomputeCredits(session,{run:null,turnId:eventTurnId,cause,emit:true,windowTurnIds,windowSegmentId});
    }
  }

  emitEff(type,sessionId,turnId=null,payload={}){
    const at=new Date(this.now()).toISOString();
    let revision=payload.revision;
    if(!Number.isSafeInteger(revision)){
      try{revision=this.store.session(sessionId)?.eff?.revision??0;}catch{revision=0;}
    }
    this.store.emit('event',{
      type,
      sessionId,
      ...(turnId?{turnId}:{}),
      at,
      revision,
      ...payload
    });
  }

  async hydrateSession(session){
    if(!session)return null;
    if(this.hydrated.has(session.id))return this.hydrated.get(session.id);
    if(this.hydrating.has(session.id))return this.hydrating.get(session.id);

    const task=(async()=>{
      const wasLegacy=object(session.eff)&&session.eff.version!==2;
      const eff=this.ensureSessionEff(session);
      const rec=object(eff.reconciliation)?eff.reconciliation:null;
      const hadOpenWindow=Boolean(rec&&rec.openWindow!==null&&rec.openWindow!==undefined);
      if(hadOpenWindow){
        rec.openWindow=null;
        rec.lastReason='process_restart';
      }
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
          if(shouldReplaceUsage(existing.row.eff,rowEff)){
            existing.row=row;
            existing.index=i;
            if(ev.turnId)existing.turnId=ev.turnId;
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
      let totalImputed=0;
      if(orderedUsage.length>0){
        for(const entry of orderedUsage){
          const e=object(entry.row.eff)?entry.row.eff:{};
          const rep=finiteNonNeg(e.reportedCredits);
          const est=finiteNonNeg(e.estimatedCredits);
          const legacy=rep??est??(e.pricing==='free'?0:null);
          if(legacy!==null)totalCredits+=legacy;
          const imp=finiteNonNeg(e.imputedCredits);
          if(imp!==null)totalImputed+=imp;
        }
      }else{
        const existingCredits=finiteNonNeg(eff.estimatedCredits);
        const existingImputed=finiteNonNeg(eff.imputedCredits);
        if(existingCredits!==null)totalCredits=existingCredits;
        if(existingImputed!==null)totalImputed=existingImputed;
      }

      const nowMs=this.now();
      const rateRows=[];
      for(const entry of orderedUsage){
        const c=ledgerCost(entry.row.eff);
        const ts=Date.parse(entry.row.eff?.startedAt??entry.row.at??'');
        if(c!==null&&c>0&&Number.isFinite(ts)&&nowMs-ts<RATE_ALERT_WINDOW_MS){
          rateRows.push({atMs:ts,credits:c,requestId:entry.row.eff?.requestId??entry.row.id??null});
        }
      }

      eff.estimatedCredits=totalCredits;
      eff.imputedCredits=totalImputed;
      eff.stats=sessionStats;
      const lastTid=turnOrder.at(-1)??eff.lastTurnId??null;
      eff.lastTurnId=lastTid;
      eff.lastTurn=lastTid&&turns.has(lastTid)?{turnId:lastTid,stats:foldTurn(turns.get(lastTid))}:null;
      if(orderedUsage.length)eff.lastUsageId=orderedUsage.at(-1).row.id??eff.lastUsageId;

      const state={seenIds,turns,turnOrder,unassigned,rateRows};
      if(hadOpenWindow||wasLegacy){
        try{await this.store.mutate(()=>{});}catch{}
      }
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
    for(const state of this.sourceWindows.values()){
      state.owners.delete(sessionId);
      state.activeRuns.delete(sessionId);
      state.pendingOwners.delete(sessionId);
      state.affectedSessions.delete(sessionId);
      state.ownerActivity.delete(sessionId);
      for(const [id,meta] of [...state.inFlight]){
        if(meta.sessionId===sessionId)state.inFlight.delete(id);
      }
      if(state.anchor?.sessionId===sessionId){
        state.anchor=null;
        state.openObservation=null;
        state.pollutedReasons.add('previous_session_pending');
      }
    }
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

  hydratedRows(hydrated,turnId=null){
    if(!hydrated)return [];
    if(turnId!==null&&turnId!==undefined)return [...(hydrated.turns?.get(turnId)??[])];
    const rows=[];
    for(const tid of hydrated.turnOrder??[])for(const row of hydrated.turns?.get(tid)??[])rows.push(row);
    for(const row of hydrated.unassigned??[])rows.push(row);
    return rows;
  }

  computeCreditView(session,hydrated=this.hydrated.get(session?.id)??null,nowMs=this.now()){
    const eff=object(session?.eff)?session.eff:defaultSessionEff();
    const rec=object(eff.reconciliation)?eff.reconciliation:{closedWindows:[],openWindow:null};
    const closedWindows=Array.isArray(rec.closedWindows)?rec.closedWindows:[];
    const openWindow=object(rec.openWindow)?rec.openWindow:null;
    const rows=this.hydratedRows(hydrated);
    const source=session?sessionSource(session):null;
    const legacyRaw=!rows.length&&!closedWindows.length&&!openWindow?finiteNonNeg(eff.estimatedCredits):null;
    const legacyCredits=legacyRaw&&legacyRaw>0?legacyRaw:null;
    const baseReason=typeof rec.lastReason==='string'?rec.lastReason:null;
    const sessionCredits=buildCreditsView({rows,closedWindows,openWindow,legacyCredits,reason:baseReason,scope:'session',nowMs,source});
    const turnCredits=new Map();
    const turnIds=new Set([...(hydrated?.turnOrder??[])]);
    for(const w of closedWindows)for(const tid of w.turnIds??[])turnIds.add(tid);
    for(const tid of turnIds){
      const turnRows=this.hydratedRows(hydrated,tid);
      if(!turnRows.length&&!closedWindows.some(w=>(w.turnIds??[]).includes(tid)))continue;
      const view=buildCreditsView({rows:turnRows,closedWindows,openWindow,reason:baseReason,scope:'turn',nowMs,source,turnId:tid});
      turnCredits.set(tid,view);
    }
    let segmentCredits=null;
    const budget=object(eff.budget)?eff.budget:null;
    if(budget&&typeof budget.segmentId==='string'){
      const segRows=rows.filter(row=>{
        const e=rowLedger(row);
        return (e?.segmentId??row?.segmentId??null)===budget.segmentId;
      });
      const segClosed=closedWindows.filter(w=>(w.segmentId??null)===budget.segmentId);
      const segOpen=openWindow&&(openWindow.segmentId??null)===budget.segmentId?openWindow:null;
      segmentCredits=buildCreditsView({rows:segRows,closedWindows:segClosed,openWindow:segOpen,reason:baseReason,scope:'segment',nowMs,source,segmentId:budget.segmentId});
    }
    return {
      sessionCredits,
      turnCredits,
      segmentCredits,
      budgetUsedCredits:sessionCredits.budgetUsedCredits
    };
  }

  createBudgetSegment(session,limitCredits){
    const eff=this.ensureSessionEff(session);
    const hydrated=this.hydrated.get(session.id)??null;
    const views=this.computeCreditView(session,hydrated,this.now());
    const baseCredits=finiteNonNeg(views.budgetUsedCredits)??0;
    return {
      segmentId:this.newId(),
      limitCredits,
      baseCredits,
      grantedCredits:baseCredits+limitCredits,
      blockedTurnId:null,
      exhaustedEmitted:false
    };
  }

  async recomputeCredits(session,{run=null,turnId=null,cause='usage',segmentId=null,emit=true,windowTurnIds=null,windowSegmentId=null}={}){
    if(!session)return null;
    const eff=this.ensureSessionEff(session);
    const hydrated=this.hydrated.get(session.id)??await this.hydrateSession(session);
    const nowMs=this.now();
    const views=this.computeCreditView(session,hydrated,nowMs);
    const rows=this.hydratedRows(hydrated);
    if(rows.length>0){
      let legacySum=0,imputedSum=0;
      for(const row of rows){
        const e=rowLedger(row);
        if(!object(e))continue;
        const rep=finiteNonNeg(e.reportedCredits);
        const est=finiteNonNeg(e.estimatedCredits);
        const legacy=rep??est??(e.pricing==='free'?0:null);
        if(legacy!==null)legacySum+=legacy;
        const imp=finiteNonNeg(e.imputedCredits);
        if(imp!==null)imputedSum+=imp;
      }
      eff.estimatedCredits=legacySum;
      eff.imputedCredits=imputedSum;
    }
    const sessionRaw=foldSession(hydrated.turnOrder.map(tid=>foldTurn(hydrated.turns.get(tid))),hydrated.unassigned);
    const sessionStats={...sessionRaw,credits:views.sessionCredits};
    eff.stats=sessionStats;
    const buildTurn=tid=>{
      const raw=foldTurn(hydrated.turns.get(tid)??[]);
      const credits=views.turnCredits.get(tid)??buildCreditsView({rows:this.hydratedRows(hydrated,tid),closedWindows:eff.reconciliation?.closedWindows??[],openWindow:eff.reconciliation?.openWindow??null,reason:eff.reconciliation?.lastReason??null,scope:'turn',nowMs,source:sessionSource(session),turnId:tid});
      return {...raw,credits};
    };
    if(eff.lastTurnId)eff.lastTurn={turnId:eff.lastTurnId,stats:buildTurn(eff.lastTurnId)};

    const budget=object(eff.budget)?eff.budget:null;
    let emitExhausted=false,exhaustedCause=null;
    if(budget){
      const used=views.budgetUsedCredits;
      const exhausted=used!==null&&isBudgetExhausted(used,budget.grantedCredits);
      if(exhausted&&budget.exhaustedEmitted!==true){
        budget.exhaustedEmitted=true;
        const allowedCause=['usage','synthetic','balance','hydrate','before_send'].includes(cause)?cause:'usage';
        const activeRun=(run&&!run.terminal)?run:(this.getRun?.(session.id)??null);
        const current=activeRun&&!activeRun.terminal?activeRun:null;
        let cancelRun=null;
        if(allowedCause==='balance'){
          const segOk=!windowSegmentId||!budget.segmentId||windowSegmentId===budget.segmentId;
          const turns=Array.isArray(windowTurnIds)?windowTurnIds:[];
          if(current&&segOk&&turns.length===1&&turns.includes(current.id))cancelRun=current;
          budget.blockedTurnId=cancelRun?cancelRun.id:(turns.length===1?turns[0]:(current?.id??turnId??'unknown'));
        }else{
          if(run&&!run.terminal&&(!turnId||run.id===turnId))cancelRun=run;
          else if(current&&turnId&&current.id===turnId)cancelRun=current;
          budget.blockedTurnId=turnId??run?.id??current?.id??'unknown';
        }
        if(cancelRun&&!cancelRun.budgetStopPending)cancelRun.budgetStopPending=true;
        if(cancelRun&&!cancelRun.terminal&&!cancelRun.cancelled&&!cancelRun.budgetCancelScheduled){
          cancelRun.budgetCancelScheduled=true;
          const cancelTask=Promise.resolve().then(()=>this.cancel?.(session.id,{reason:'budget',expectedTurnId:cancelRun.id})).catch(()=>{});
          this.trackEffTask(cancelTask);
        }
        emitExhausted=true;
        exhaustedCause=allowedCause;
      }else if(exhausted&&(budget.blockedTurnId===null||budget.blockedTurnId===undefined)){
        const active=this.getRun?.(session.id);
        budget.blockedTurnId=turnId??run?.id??(active&&!active.terminal?active.id:null)??'unknown';
      }
    }
    let revision=eff.revision??0;
    if(emit)revision=eff.revision=(eff.revision??0)+1;
    await this.store.mutate(()=>{
      eff.version=2;
      eff.stats=sessionStats;
      eff.lastTurn=eff.lastTurn;
    });
    if(emit){
      const statsForTurn=turnId&&hydrated.turns.has(turnId)?buildTurn(turnId):null;
      this.emitEff('eff:turn-stats',session.id,turnId??undefined,{revision,stats:statsForTurn,sessionStats});
      if(budget)this.emitEff('eff:budget-updated',session.id,turnId,{revision,budget:this.budgetView(session)});
      if(emitExhausted)this.emitEff('eff:budget-exhausted',session.id,turnId,{revision,budget:this.budgetView(session),code:'EFF_BUDGET_EXHAUSTED',cause:exhaustedCause});
    }
    return {
      views,
      revision,
      exhausted:Boolean(budget&&views.budgetUsedCredits!==null&&isBudgetExhausted(views.budgetUsedCredits,budget.grantedCredits))
    };
  }

  async enforceBudget(session,{run=null,turnId=null,cause='before_send',segmentId=null}={}){
    if(!session)return false;
    const eff=this.ensureSessionEff(session);
    if(!object(eff.budget))return false;
    const hydrated=this.hydrated.get(session.id)??await this.hydrateSession(session);
    const views=this.computeCreditView(session,hydrated,this.now());
    const budget=eff.budget;
    const used=views.budgetUsedCredits;
    const exhausted=(budget.blockedTurnId!==null&&budget.blockedTurnId!==undefined)||budget.exhaustedEmitted===true||(used!==null&&isBudgetExhausted(used,budget.grantedCredits));
    if(!exhausted)return false;
    if(budget.exhaustedEmitted!==true){
      const allowedCause=['usage','synthetic','balance','hydrate','before_send'].includes(cause)?cause:'before_send';
      await this.recomputeCredits(session,{run,turnId,cause:allowedCause,segmentId,emit:true});
    }else if(budget.blockedTurnId===null||budget.blockedTurnId===undefined){
      budget.blockedTurnId=turnId??run?.id??'unknown';
    }
    return true;
  }

  budgetView(session){
    const source=sessionSource(session);
    const metered=source==='workbuddy'||source==='qoder';
    const eff=object(session?.eff)?session.eff:defaultSessionEff();
    const coverage=eff.stats?.coverage??{pricedRequests:0,unknownRequests:0,partialRequests:0,shapedMainRequests:0,contextSamples:0};
    const hydrated=this.hydrated.get(session?.id)??null;
    const views=session?.id?this.computeCreditView(session,hydrated,this.now()):null;
    const sessionCredits=views?.sessionCredits??buildCreditsView({});
    const budget=object(eff.budget)?eff.budget:null;
    const commonCreditFields=credits=>({
      estimatedCredits:credits.estimatedCredits,
      actualCredits:credits.actualCredits,
      observedCredits:credits.observedCredits,
      pendingCredits:credits.pendingCredits,
      unreconciledCredits:credits.unreconciledCredits,
      basis:credits.basis,
      reconciliation:credits.reconciliation,
      reason:credits.reason,
      calibration:credits.calibration,
      uncalibratedModelKeys:credits.uncalibratedModelKeys,
      hasImputation:credits.hasImputation,
      discrepancyWarning:credits.discrepancyWarning,
      asOf:credits.asOf,
      settlementExpectedAt:credits.settlementExpectedAt
    });
    if(!metered){
      return {
        state:'unsupported',
        limitCredits:null,
        grantedCredits:null,
        spentCredits:eff.estimatedCredits??0,
        remainingCredits:null,
        blockedTurnId:null,
        coverage,
        version:2,
        segmentId:null,
        baseCredits:null,
        budgetUsedCredits:null,
        segmentUsedCredits:null,
        ...commonCreditFields(sessionCredits)
      };
    }
    if(!budget){
      return {
        state:'unset',
        limitCredits:null,
        grantedCredits:null,
        spentCredits:eff.estimatedCredits??0,
        remainingCredits:null,
        blockedTurnId:null,
        coverage,
        version:2,
        segmentId:null,
        baseCredits:null,
        budgetUsedCredits:sessionCredits.budgetUsedCredits,
        segmentUsedCredits:null,
        ...commonCreditFields(sessionCredits)
      };
    }
    const limitCredits=finitePos(budget.limitCredits);
    const grantedCredits=finiteNonNeg(budget.grantedCredits);
    const baseCredits=finiteNonNeg(budget.baseCredits)??(grantedCredits!==null&&limitCredits!==null?Math.max(0,grantedCredits-limitCredits):0);
    const segmentId=typeof budget.segmentId==='string'&&budget.segmentId?budget.segmentId:null;
    const blockedTurnId=budget.blockedTurnId??null;
    const used=sessionCredits.budgetUsedCredits;
    const budgetUsedCredits=used;
    const segmentUsedCredits=used!==null?Math.max(0,used-baseCredits):null;
    const remainingCredits=used!==null&&grantedCredits!==null?Math.max(0,grantedCredits-used):null;
    const exhausted=blockedTurnId!==null||budget.exhaustedEmitted===true||(used!==null&&grantedCredits!==null&&isBudgetExhausted(used,grantedCredits));
    const segmentCredits=views?.segmentCredits??sessionCredits;
    return {
      state:exhausted?'exhausted':'active',
      limitCredits:limitCredits??budget.limitCredits??null,
      grantedCredits:grantedCredits??budget.grantedCredits??null,
      spentCredits:eff.estimatedCredits??0,
      remainingCredits,
      blockedTurnId,
      coverage,
      version:2,
      segmentId,
      baseCredits,
      budgetUsedCredits,
      segmentUsedCredits,
      ...commonCreditFields(segmentCredits)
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
    const hydrated=await this.hydrateSession(session);
    const eff=this.ensureSessionEff(session);
    const nowMs=this.now();
    const views=this.computeCreditView(session,hydrated,nowMs);
    const source=sessionSource(session);
    const rawSession=foldSession(hydrated.turnOrder.map(tid=>foldTurn(hydrated.turns.get(tid))),hydrated.unassigned);
    const sessionStats={...rawSession,credits:views.sessionCredits};
    const turnView=(tid,credits)=>{
      const raw=foldTurn(hydrated.turns.get(tid)??[]);
      return {stats:{...raw,credits},credits};
    };
    const turns=(hydrated.turnOrder??[]).map(tid=>{
      const credits=views.turnCredits.get(tid)??buildCreditsView({rows:this.hydratedRows(hydrated,tid),closedWindows:eff.reconciliation?.closedWindows??[],openWindow:eff.reconciliation?.openWindow??null,reason:eff.reconciliation?.lastReason??null,scope:'turn',nowMs,source,turnId:tid});
      return {turnId:tid,credits};
    });
    let lastTurn=null;
    const lastTid=eff.lastTurnId&&hydrated.turns.has(eff.lastTurnId)?eff.lastTurnId:null;
    if(lastTid){
      const credits=views.turnCredits.get(lastTid)??buildCreditsView({rows:this.hydratedRows(hydrated,lastTid),closedWindows:eff.reconciliation?.closedWindows??[],openWindow:eff.reconciliation?.openWindow??null,reason:eff.reconciliation?.lastReason??null,scope:'turn',nowMs,source,turnId:lastTid});
      const stats=turnView(lastTid,credits).stats;
      lastTurn={turnId:lastTid,stats};
    }else if(eff.lastTurn?.turnId){
      const credits=views.turnCredits.get(eff.lastTurn.turnId)??null;
      lastTurn={turnId:eff.lastTurn.turnId,stats:{...(eff.lastTurn.stats??foldTurn([])),...(credits?{credits}:{})}};
    }
    return {
      sessionId:session.id,
      budget:this.budgetView(session),
      session:sessionStats,
      lastTurn,
      turns,
      revision:eff.revision??0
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
      const eff=this.ensureSessionEff(session);
      await this.store.mutate(()=>{eff.budget=null;});
      await this.recomputeCredits(session,{cause:'hydrate',emit:false});
      eff.revision=(eff.revision??0)+1;
      await this.store.mutate(()=>{eff.revision=eff.revision;});
      const next=this.budgetView(session);
      this.emitEff('eff:budget-updated',session.id,null,{budget:next,revision:eff.revision});
      return next;
    }
    const valid=validateLimitCredits(limitCredits);
    if(!metered){
      throw effError('EFF_UNMETERED_SOURCE','该模型来源不可按积分计价，无法设置预算');
    }
    const newBudget=this.createBudgetSegment(session,valid);
    await this.store.mutate(()=>{
      const eff=this.ensureSessionEff(session);
      eff.budget=newBudget;
    });
    await this.recomputeCredits(session,{cause:'hydrate',emit:true});
    return this.budgetView(session);
  }

  openRequest(meta={}){
    const bindingId=meta.bindingId??null;
    const isRules=typeof bindingId==='string'&&bindingId.startsWith('rules-');
    const parentId=isRules?bindingId.slice(6):bindingId;
    const requestId=this.newId();
    const startedAt=validIso(meta.startedAt)??new Date(this.now()).toISOString();
    const safeModel=typeof meta.modelKey==='string'&&meta.modelKey&&meta.modelKey!=='native'?this.safeModel(meta.modelKey):null;
    const bill={
      requestId,
      startedAt,
      modelKey:meta.modelKey??null,
      source:meta.source??null,
      multiplier:finiteNonNeg(meta.multiplier??meta.pricing?.base),
      pricing:object(meta.pricing)?meta.pricing:null,
      runtimeId:meta.runtimeId??null,
      auxiliary:Boolean(meta.auxiliary||isRules),
      reportKind:meta.reportKind??null,
      standalone:Boolean(meta.standalone),
      identity:typeof meta.identity==='string'&&meta.identity?meta.identity:(safeModel?.identity??null),
      reasoning:typeof meta.reasoning==='string'?meta.reasoning:null,
      contextWindow:positiveInt(meta.contextWindow)??positiveInt(safeModel?.contextMaximum),
      requestOutputCap:positiveInt(meta.requestOutputCap),
      modelOutputCap:positiveInt(meta.modelOutputCap)??positiveInt(safeModel?.maxOutputTokens),
      reasoningChars:0
    };

    let session=null;
    if(!meta.standalone&&parentId&&!this.store.deletingSessions?.has(parentId)){
      try{session=this.store.session(parentId);}catch{session=null;}
    }

    const cal=this.calibrationState(bill.source);
    if(meta.standalone||!session){
      this.markCalibrationPolluted(bill.source,'unattributed_request');
      this.markReconciliationPolluted(bill.source,'unattributed_request');
      return {
        bill,
        assertCanSend(){},
        markSent:()=>{this.markReconciliationPolluted(bill.source,'unattributed_request');},
        async end(){}
      };
    }

    const run=this.getRun?.(session.id)??null;
    const attributedTurnId=isRules?(meta.turnId??null):(run&&(!meta.turnId||run.id===meta.turnId)?run.id:null);
    if(!isRules&&!attributedTurnId){
      this.markCalibrationPolluted(bill.source,'no_active_run');
      this.markReconciliationPolluted(bill.source,'unattributed_request');
    }

    if(cal){
      cal.inFlight++;
      cal.activityGen++;
      cal.activeSessions.add(session.id);
    }

    let ended=false;
    let sentMarked=false;
    return {
      bill,
      markSent:()=>{
        if(sentMarked)return;
        sentMarked=true;
        this.noteRequestSent(bill,session.id,attributedTurnId);
      },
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
          if(eff.budget.exhaustedEmitted===true){
            throw effError('EFF_BUDGET_EXHAUSTED','本段积分预算已用完');
          }
          const view=this.budgetView(session);
          if(view.state==='exhausted'||isBudgetExhausted(view.budgetUsedCredits,eff.budget.grantedCredits)){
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
        if(sent){
          this.noteRequestFinished(bill,session.id,attributedTurnId,{sent,usageSeen});
          if(!usageSeen&&!this.store.deletingSessions?.has(session.id)){
            await this.recordSyntheticMissingUsage(session,attributedTurnId,bill);
          }
        }
      }
    };
  }

  usageHints(hydrated,bill={}){
    const modelKey=bill?.modelKey??null;
    const aux=Boolean(bill?.auxiliary);
    const requestId=bill?.requestId??null;
    const rows=[];
    if(hydrated){
      for(const tid of hydrated.turnOrder??[]){
        for(const row of hydrated.turns?.get(tid)??[])rows.push(row);
      }
      for(const row of hydrated.unassigned??[])rows.push(row);
    }
    const recent=[];
    for(const row of rows){
      const entry=rowLedger(row);
      if(!object(entry)||entry.synthetic===true)continue;
      if(entry.requestId&&requestId&&entry.requestId===requestId)continue;
      if(entry.modelKey!==modelKey)continue;
      if(Boolean(entry.auxiliary)!==aux)continue;
      const ctx=finiteNonNeg(entry.contextTokens);
      if(ctx===null||ctx<=0)continue;
      recent.push(ctx);
    }
    const last=recent.slice(-3);
    return {
      recentPromptTokens:last.length?Math.max(...last):null,
      contextWindow:positiveInt(bill?.contextWindow),
      requestOutputCap:positiveInt(bill?.requestOutputCap),
      modelOutputCap:positiveInt(bill?.modelOutputCap),
      reasoningChars:finiteNonNeg(bill?.reasoningChars)??0,
      ...(typeof bill?.reasoning==='string'?{reasoning:bill.reasoning}:{})
    };
  }

  billOptionsFor(modelKey,bill,hints){
    const modelRates=object(this.store.state.eff?.modelRates)?this.store.state.eff.modelRates:{};
    const resolved=resolveModelRate({
      modelKey,
      identity:bill?.identity??null,
      source:bill?.source??null,
      multiplier:finiteNonNeg(bill?.multiplier??bill?.pricing?.base),
      modelRates
    });
    return {
      estimateUnknown:true,
      hints,
      ...(resolved.rate?{modelRate:resolved.rate}:{modelRates})
    };
  }

  async writeLedgerRow(session,hydrated,{turnId=null,run=null,ledgerRow,eventPayload,existing=null,cause='usage'}){
    const eff=this.ensureSessionEff(session);
    const oldEff=existing?.row?.eff??null;
    const legacyContribution=row=>{
      if(!object(row))return 0;
      const rep=finiteNonNeg(row.reportedCredits);
      if(rep!==null)return rep;
      const est=finiteNonNeg(row.estimatedCredits);
      if(est!==null)return est;
      return row.pricing==='free'?0:0;
    };
    if(ledgerRow.segmentId===undefined||ledgerRow.segmentId===null){
      const state=this.sourceWindows.get('workbuddy');
      const meta=ledgerRow.requestId?state?.inFlight.get(ledgerRow.requestId):null;
      ledgerRow.segmentId=meta?.segmentId??oldEff?.segmentId??(typeof eff.budget?.segmentId==='string'?eff.budget.segmentId:null);
    }

    const cal=this.calibrationState(ledgerRow.source);
    if(cal){
      if(existing&&oldEff){
        const oldEligible=!oldEff.promoUnconfirmed&&finiteNonNeg(oldEff.multiplier)>0&&oldEff.weightedIn!==null;
        if(oldEligible){
          cal.weightedIn-=finiteNonNeg(oldEff.weightedIn)??0;
          if(oldEff.weightedOut!==null)cal.weightedOut-=finiteNonNeg(oldEff.weightedOut)??0;
        }
      }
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

    const written=await this.store.event(session.id,{
      ...eventPayload,
      eff:ledgerRow,
      ...(turnId?{turnId}:{})
    });
    if(!written)return null;
    eff.lastUsageId=written.id;
    this.trackLedgerMeta(session,ledgerRow,turnId);

    const reqId=ledgerRow.requestId??written.id;
    const rowRecord={...written,eff:ledgerRow};
    if(existing){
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

    const nowMs=this.now();
    const rowTs=Date.parse(ledgerRow.startedAt??written.at??'')||nowMs;
    const cost=legacyContribution(ledgerRow);
    const rateReqId=ledgerRow.requestId??written.id;
    hydrated.rateRows=(hydrated.rateRows??[]).filter(r=>r.requestId!==rateReqId);
    if(cost>0)hydrated.rateRows.push({atMs:rowTs,credits:cost,requestId:rateReqId});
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

    await this.recomputeCredits(session,{run,turnId,cause:ledgerRow.synthetic?'synthetic':cause,emit:true});
    return written;
  }

  async recordSyntheticMissingUsage(session,turnId,bill){
    const hydrated=await this.hydrateSession(session);
    if(!hydrated)return null;
    if(bill.requestId&&hydrated.seenIds.has(bill.requestId))return null;
    const liveRun=this.getRun?.(session.id)??null;
    const run=liveRun&&liveRun.id===turnId?liveRun:null;
    const hints=this.usageHints(hydrated,bill);
    const options={...this.billOptionsFor(bill.modelKey,bill,hints),synthetic:true};
    const eventPayload={
      type:'usage',
      scope:'request',
      source:'gateway',
      data:{model:bill.modelKey,auxiliary:Boolean(bill.auxiliary)}
    };
    const ledgerRow=billUsage(eventPayload,bill,this.store.state.eff?.rates,options);
    if(!ledgerRow)return null;
    const cal=this.calibrationState(bill.source);
    if(cal)cal.hasUnknown=true;
    return this.writeLedgerRow(session,hydrated,{turnId,run,ledgerRow,existing:null,eventPayload,cause:'synthetic'});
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
        auxiliary:Boolean(event.data?.auxiliary??event.auxiliary),
        identity:model?.identity??null,
        reasoning:typeof session.selection?.reasoning==='string'?session.selection.reasoning:null,
        contextWindow:positiveInt(model?.contextMaximum),
        requestOutputCap:null,
        modelOutputCap:positiveInt(model?.maxOutputTokens),
        reasoningChars:0
      };
    }

    const hints=this.usageHints(hydrated,effectiveBill);
    const ledgerRow=billUsage(event,effectiveBill,this.store.state.eff?.rates,this.billOptionsFor(effectiveBill.modelKey,effectiveBill,hints));
    if(!ledgerRow)return null;

    let existing=null;
    if(ledgerRow.requestId&&hydrated.seenIds.has(ledgerRow.requestId)){
      existing=hydrated.seenIds.get(ledgerRow.requestId);
      if(!shouldReplaceUsage(existing.row.eff,ledgerRow))return null;
    }
    const cleanEvent={...event};
    delete cleanEvent.effBilling;
    return this.writeLedgerRow(session,hydrated,{turnId,run,ledgerRow,existing,eventPayload:cleanEvent,cause:'usage'});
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
    if(uniqueRows.some(r=>{
      const e=rowLedger(r);
      return e?.synthetic===true||e?.partial===true||e?.localReplay===true||e?.pricing==='unknown';
    }))return null;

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

    let mainPromptSum=0,mainCachedSum=0,mainOutputSum=0,mainImputedCredits=0;
    for(const r of mainRows){
      const e=rowLedger(r);
      const prompt=finiteNonNeg(e?.billablePromptTokens)??finiteNonNeg(e?.contextTokens);
      const output=finiteNonNeg(e?.billableOutputTokens);
      if(prompt===null||output===null)return null;
      mainPromptSum+=prompt;
      mainCachedSum+=finiteNonNeg(e?.cachedTokens)??0;
      mainOutputSum+=output;
      mainImputedCredits+=finiteNonNeg(e?.imputedCredits)??0;
    }
    let auxCredits=0;
    for(const r of auxRows){
      const value=effectiveLedgerCredits(r.eff);
      if(value===null){auxCredits=null;break;}
      auxCredits+=value;
    }

    const identities=new Set(mainRows.map(r=>rowLedger(r)?.identity).filter(v=>typeof v==='string'&&v));
    const modelIdentity=identities.size===1?[...identities][0]
      :(identities.size===0&&typeof startSel.identity==='string'&&startSel.identity?startSel.identity:null);
    const weights=new Set(mainRows.map(r=>rowLedger(r)?.cachedWeight).filter(v=>finite(v)&&v>=0&&v<=1));
    const modelDefault=source==='workbuddy'
      ?(object(MODEL_RATE_DEFAULTS[modelKey])?MODEL_RATE_DEFAULTS[modelKey]:WORKBUDDY_FALLBACK_RATE)
      :null;
    const cachedWeight=weights.size===1?[...weights][0]:(modelDefault?.cachedWeight??1);
    const scales=new Set(mainRows.map(r=>rowLedger(r)?.rateScale).filter(v=>finite(v)&&v>=0.1&&v<=10));
    const rateScale=scales.size===1?[...scales][0]:1;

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
        complete:true,
        pricingVersion:2,
        mainPromptSum,
        mainCachedSum,
        mainOutputSum,
        mainImputedCredits,
        auxCredits,
        modelIdentity,
        cachedWeight,
        rateScale
      }
    };
  }

  async finishTurn(session,run,status){
    if(!session||!run)return;
    const hydrated=await this.hydrateSession(session);
    const turnRows=hydrated.turns.get(run.id)??[];
    const turnStats=foldTurn(turnRows);
    const nowIso=new Date(this.now()).toISOString();
    const historyEntry=status==='completed'?this.buildHistorySample(session,run,turnRows,turnStats,nowIso):null;

    await this.store.mutate(state=>{
      const eff=this.ensureSessionEff(session);
      eff.lastTurnId=run.id;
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
    await this.recomputeCredits(session,{run,turnId:run.id,cause:'usage',emit:true});
  }

  sampleSource(source,{sessionId=null}={}){
    if(!EFF_SOURCES.includes(source)||typeof this.providers?.account!=='function')return Promise.resolve(null);
    if(this.sampling.has(source))return this.sampling.get(source);
    const task=this.sampleSourceOne(source,sessionId).finally(()=>{
      if(this.sampling.get(source)===task)this.sampling.delete(source);
    });
    this.sampling.set(source,task);
    this.trackEffTask(task);
    return task;
  }

  async sampleSourceOne(source,sessionId=null){
    const cal=this.calibrationState(source);
    if(!cal||cal.inFlight>0)return null;
    const nowMs=this.now();
    const cached=this.store.state.catalog?.[source]?.account??null;
    const observeFresh=async(account,readStartedAt)=>{
      if(!validAccountSnapshot(account))return;
      try{
        await this.observeAccountSnapshot({source,account,readStartedAt,observedAt:new Date(this.now()).toISOString(),origin:'account'});
      }catch{}
    };

    if(!cal.anchor){
      if(validAccountSnapshot(cached)&&nowMs-Date.parse(cached.fetchedAt)<CALIBRATION_MIN_INTERVAL_MS){
        this.resetCalibrationWindow(source,cached);
        return null;
      }
      let fresh=null;
      const readStartedAt=new Date(this.now()).toISOString();
      try{fresh=await this.readCalibrationAccount(source,{force:true});}catch{return null;}
      if(validAccountSnapshot(fresh)){
        await observeFresh(fresh,readStartedAt);
        this.resetCalibrationWindow(source,fresh);
      }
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
      const readStartedAt=new Date(this.now()).toISOString();
      try{fresh=await this.readCalibrationAccount(source,{force:true});}catch{this.resetCalibrationWindow(source,null);return null;}
      await observeFresh(fresh,readStartedAt);
      this.resetCalibrationWindow(source,validAccountSnapshot(fresh)?fresh:null);
      return null;
    }

    if(cal.activeSessions.size===0){
      let fresh=null;
      const readStartedAt=new Date(this.now()).toISOString();
      try{fresh=await this.readCalibrationAccount(source);}catch{return null;}
      if(validAccountSnapshot(fresh)){
        await observeFresh(fresh,readStartedAt);
        this.resetCalibrationWindow(source,fresh);
      }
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
    const accountReadStartedAt=new Date(this.now()).toISOString();
    try{accountB=await this.readCalibrationAccount(source,{force:true});}catch{return null;}
    if(!validAccountSnapshot(accountB))return null;
    await observeFresh(accountB,accountReadStartedAt);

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
    let calibration='unknown';
    let inPerM=null,outPerM=null,cachedWeight=null,rateScale=null;
    let hasImputation=false;
    const history=this.store.state.eff?.history??{};
    if(resolved.modelKey){
      for(const [pairKey,sessionMap]of Object.entries(object(history)?history:{})){
        let parsed=null;
        try{parsed=JSON.parse(pairKey);}catch{}
        if(!Array.isArray(parsed)||parsed[0]!==resolved.modelKey)continue;
        for(const list of Object.values(object(sessionMap)?sessionMap:{})){
          if(!Array.isArray(list))continue;
          for(const sample of list){
            if(sample?.pricingVersion===2&&(finiteNonNeg(sample.mainImputedCredits)??0)>0)hasImputation=true;
          }
        }
      }
    }
    if(!resolved.modelKey||!EFF_SOURCES.includes(source)){
      estimate=estimateTurn({},{});
      calibration=finiteNonNeg(model?.pricing?.base)===0?'free':'unknown';
    }else if(source==='workbuddy'){
      const modelRates=object(this.store.state.eff?.modelRates)?this.store.state.eff.modelRates:{};
      const mult=finiteNonNeg(model?.pricing?.base);
      const resolvedRate=resolveModelRate({modelKey:resolved.modelKey,identity:model?.identity??null,source:'workbuddy',multiplier:mult,modelRates});
      const rate=resolvedRate.rate;
      calibration=resolvedRate.calibration;
      inPerM=rate?.inPerM??null;
      outPerM=rate?.outPerM??null;
      cachedWeight=rate?.cachedWeight??null;
      rateScale=rate?.scale??null;
      estimate=estimateTurn(history,{
        modelKey:resolved.modelKey,
        runtimeId:resolved.runtimeId,
        multiplier:mult,
        inRate:inPerM,
        outRate:outPerM,
        cachedWeight,
        rateScale,
        identity:model?.identity??null,
        pricedAt:null
      });
    }else{
      const rate=this.store.state.eff?.rates?.[source]??null;
      const mult=finiteNonNeg(model?.pricing?.base);
      inPerM=finiteNonNeg(rate?.inPerM);
      outPerM=finiteNonNeg(rate?.outPerM);
      calibration=mult===0?'free':'unknown';
      const promoUnconfirmed=isUnconfirmedQoderWindow(model?.pricing,new Date(this.now()).toISOString());
      estimate=estimateTurn(history,{
        modelKey:resolved.modelKey,
        runtimeId:resolved.runtimeId,
        multiplier:promoUnconfirmed?null:mult,
        inRate:inPerM,
        outRate:outPerM,
        cachedWeight:1,
        rateScale:1,
        pricedAt:rate?.updatedAt??null
      });
    }
    estimate={
      ...estimate,
      calibration,
      modelKey:resolved.modelKey??null,
      inPerM,
      outPerM,
      cachedWeight,
      rateScale,
      hasImputation,
      pricingVersion:2
    };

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
