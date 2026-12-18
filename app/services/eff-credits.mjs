const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const finiteNonNeg=value=>finite(value)&&value>=0?value:null;
const finitePos=value=>finite(value)&&value>0?value:null;
const validWeight=value=>finite(value)&&value>=0&&value<=1?value:null;
const validScale=value=>finite(value)&&value>=0.1&&value<=10?value:null;
const nonNegInt=value=>Number.isSafeInteger(value)&&value>=0?value:0;
const safeCount=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const positiveInt=value=>Number.isSafeInteger(value)&&value>0?value:null;
const validIso=value=>{
  if(typeof value!=='string'||!value)return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)?new Date(ms).toISOString():null;
};
const CALIBRATIONS=new Set(['measured','learned','uncalibrated']);
const MODEL_BASIS='model-split-v2';

const rateDefaults=(modelKey,fields)=>({
  modelKey,
  identity:null,
  inPerM:fields.inPerM,
  cachedWeight:fields.cachedWeight,
  outPerM:fields.outPerM,
  scale:1,
  calibration:fields.calibration,
  basis:MODEL_BASIS,
  updatedAt:null,
  samples:0,
  seedVersion:fields.seedVersion??1,
  reasoningBilling:fields.reasoningBilling??'in_completion'
});

export const MODEL_RATE_DEFAULTS={
  'workbuddy:deepseek-v4.1-flash':rateDefaults('workbuddy:deepseek-v4.1-flash',{inPerM:330,cachedWeight:0.02,outPerM:1580,calibration:'measured'}),
  // GLM-5.4: 12-18 回归“不计思考”一组（命中价比例 0.216，输出价 0.741×1580≈1171；倍率 1；思考已包含在 completion_tokens 内，逐请求核对）。seedVersion 2 作废旧种子记录。
  'workbuddy:glm-5.4':rateDefaults('workbuddy:glm-5.4',{inPerM:330,cachedWeight:0.216,outPerM:1171,calibration:'measured',seedVersion:2}),
  'workbuddy:kimi-k3.1-pro':rateDefaults('workbuddy:kimi-k3.1-pro',{inPerM:330,cachedWeight:0.2,outPerM:1580,calibration:'uncalibrated'})
};

export const WORKBUDDY_FALLBACK_RATE=rateDefaults(null,{inPerM:330,cachedWeight:0.2,outPerM:1580,calibration:'uncalibrated'});

/** Normalize a persisted per-model rate record, falling back to defaults for invalid fields. */
export function normalizeModelRate(value,defaults){
  const d=object(defaults)?defaults:{};
  const f=WORKBUDDY_FALLBACK_RATE;
  const stored=object(value)?value:{};
  const modelKey=typeof stored.modelKey==='string'&&stored.modelKey
    ?stored.modelKey
    :(typeof d.modelKey==='string'&&d.modelKey?d.modelKey:null);
  const currentIdentity=typeof d.identity==='string'&&d.identity?d.identity:null;
  const storedIdentity=typeof stored.identity==='string'&&stored.identity?stored.identity:null;
  const seedVersion=Number.isSafeInteger(d.seedVersion)&&d.seedVersion>=1
    ?d.seedVersion
    :(Number.isSafeInteger(f.seedVersion)&&f.seedVersion>=1?f.seedVersion:1);
  const storedSeed=Number.isSafeInteger(stored.seedVersion)&&stored.seedVersion>=1?stored.seedVersion:1;
  const identityChanged=currentIdentity!==null&&storedIdentity!==currentIdentity;
  const seedChanged=storedSeed!==seedVersion;
  const inherit=Object.keys(stored).length>0&&!identityChanged&&!seedChanged;

  const inPerM=(inherit?finitePos(stored.inPerM):null)??finitePos(d.inPerM)??finitePos(f.inPerM)??330;
  const outPerM=(inherit?finitePos(stored.outPerM):null)??finitePos(d.outPerM)??finitePos(f.outPerM)??1580;
  const cachedWeight=(inherit?validWeight(stored.cachedWeight):null)??validWeight(d.cachedWeight)??validWeight(f.cachedWeight)??0.2;
  const scale=(inherit?validScale(stored.scale):null)??validScale(d.scale)??validScale(f.scale)??1;
  const defaultCalibration=CALIBRATIONS.has(d.calibration)?d.calibration:(CALIBRATIONS.has(f.calibration)?f.calibration:'uncalibrated');
  const calibration=(inherit&&CALIBRATIONS.has(stored.calibration)?stored.calibration:null)??defaultCalibration;
  const updatedAt=(inherit?validIso(stored.updatedAt):null)??validIso(d.updatedAt);
  const samples=(inherit?safeCount(stored.samples):null)??safeCount(d.samples)??0;
  const reasoningBilling=d.reasoningBilling==='separate'?'separate':'in_completion';

  return {
    modelKey,
    identity:currentIdentity??storedIdentity??null,
    inPerM,
    cachedWeight,
    outPerM,
    scale,
    calibration,
    basis:MODEL_BASIS,
    updatedAt,
    samples,
    seedVersion,
    reasoningBilling
  };
}

/** Resolve the effective model rate for a request. */
export function resolveModelRate({modelKey=null,identity=null,source=null,multiplier=null,modelRates={}}={}){
  const key=typeof modelKey==='string'&&modelKey?modelKey:null;
  const id=typeof identity==='string'&&identity?identity:null;
  const sourceKey=typeof source==='string'&&source
    ?source
    :(key&&key.includes(':')?key.slice(0,key.indexOf(':')):null);
  if(sourceKey!=='workbuddy'||!key||!key.startsWith('workbuddy:')){
    return {rate:null,calibration:'unknown',modelKey:key,identity:id};
  }
  if(finiteNonNeg(multiplier)===0){
    return {rate:null,calibration:'free',modelKey:key,identity:id};
  }
  const base=object(MODEL_RATE_DEFAULTS[key])?MODEL_RATE_DEFAULTS[key]:WORKBUDDY_FALLBACK_RATE;
  const defaults={...base,modelKey:key,identity:id??(typeof base.identity==='string'?base.identity:null)};
  const stored=object(modelRates)?modelRates[key]:null;
  const draft=object(stored)?{...stored,modelKey:key}:{...defaults,modelKey:key};
  const rate=normalizeModelRate(draft,defaults);
  const calibration=CALIBRATIONS.has(rate.calibration)?rate.calibration:'uncalibrated';
  return {rate,calibration,modelKey:key,identity:rate.identity??id??null};
}

/** Token extraction shared by billing and unknown-usage estimation. */
export function analyzeUsageTokens(data){
  const d=object(data)?data:{};
  const contextTokens=finiteNonNeg(d.prompt_tokens);
  const ua=object(d.usage_accounting)?d.usage_accounting:null;
  if(!ua){
    const inTokens=finiteNonNeg(d.prompt_tokens);
    const outTokens=finiteNonNeg(d.completion_tokens);
    return {
      contextTokens,
      inTokens,
      outTokens,
      unknownPrompt:inTokens===null,
      unknownCompletion:outTokens===null,
      partial:false,
      localReplay:false,
      hasAccounting:false,
      attempts:0,
      unknownPromptAttempts:0,
      unknownCompletionAttempts:0,
      unknownReasoningAttempts:0,
      knownPrompt:null,
      knownCompletion:null,
      allPromptsUnknown:false
    };
  }
  const sources=Array.isArray(ua.sources)?ua.sources:[];
  const attempts=nonNegInt(ua.attempts);
  const isLocalReplay=attempts===0&&(sources.length===0||sources.every(s=>s==='local-response-replay'));
  const unknownPromptAttempts=nonNegInt(ua.unknown_prompt_attempts);
  const unknownCompletionAttempts=nonNegInt(ua.unknown_completion_attempts);
  const unknownReasoningAttempts=nonNegInt(ua.unknown_reasoning_attempts);
  const knownPrompt=finiteNonNeg(ua.known_prompt_tokens);
  const knownCompletion=finiteNonNeg(ua.known_completion_tokens);
  if(isLocalReplay){
    return {
      contextTokens,
      inTokens:0,
      outTokens:0,
      unknownPrompt:false,
      unknownCompletion:false,
      partial:false,
      localReplay:true,
      hasAccounting:true,
      attempts,
      unknownPromptAttempts,
      unknownCompletionAttempts,
      unknownReasoningAttempts,
      knownPrompt,
      knownCompletion,
      allPromptsUnknown:false
    };
  }
  const inTokens=knownPrompt??finiteNonNeg(ua.prompt_tokens)??contextTokens;
  const outTokens=knownCompletion??finiteNonNeg(ua.completion_tokens)??finiteNonNeg(d.completion_tokens);
  const allPromptsUnknown=attempts>0&&unknownPromptAttempts>=attempts&&(inTokens===null||inTokens===0);
  const hasUnknownAttempts=unknownPromptAttempts>0||unknownCompletionAttempts>0;
  return {
    contextTokens,
    inTokens:allPromptsUnknown?null:inTokens,
    outTokens,
    unknownPrompt:allPromptsUnknown||inTokens===null,
    unknownCompletion:outTokens===null||(attempts>0&&unknownCompletionAttempts>=attempts),
    partial:!allPromptsUnknown&&inTokens!==null&&hasUnknownAttempts,
    localReplay:false,
    hasAccounting:true,
    attempts,
    unknownPromptAttempts,
    unknownCompletionAttempts,
    unknownReasoningAttempts,
    knownPrompt,
    knownCompletion,
    allPromptsUnknown
  };
}

const emptyImputation=()=>({reasoningTokens:0,promptTokens:0,completionTokens:0,credits:0,reasons:[],basis:[]});
const pushUnique=(list,item)=>{if(item&&!list.includes(item))list.push(item);};

/** Estimate tokens and credits for unknown usage items on paid WorkBuddy requests. */
export function estimateUnknownUsage({data=null,billing={},rate=null,hints={},synthetic=false}={}){
  const result=emptyImputation();
  const bill=object(billing)?billing:{};
  const source=typeof bill.source==='string'&&bill.source
    ?bill.source
    :(typeof bill.modelKey==='string'&&bill.modelKey.includes(':')?bill.modelKey.slice(0,bill.modelKey.indexOf(':')):null);
  if(source!=='workbuddy')return result;
  const pricingInfo=object(bill.pricing)?bill.pricing:null;
  const multiplier=finiteNonNeg(bill.multiplier??pricingInfo?.base);
  if(finiteNonNeg(object(data)?data.credits:null)!==null)return result;
  if(multiplier===0||pricingInfo?.free===true)return result;
  const d=object(data)?data:{};
  const tokens=analyzeUsageTokens(d);
  if(tokens.localReplay)return result;
  const h=object(hints)?hints:{};
  const reasoningEffort=typeof h.reasoning==='string'?h.reasoning:(typeof bill.reasoning==='string'?bill.reasoning:null);
  const reasoningDisabled=reasoningEffort==='none'||h.reasoningDisabled===true;
  const rawChars=finiteNonNeg(h.reasoningChars)??finiteNonNeg(bill.reasoningChars)??0;
  const reasoningChars=Math.max(0,Math.floor(rawChars));

  const requestCap=positiveInt(h.requestOutputCap);
  const modelCap=positiveInt(h.modelOutputCap);
  let outputCap=32768,capBasis='default_output_cap';
  if(requestCap!==null&&modelCap!==null){
    if(requestCap<=modelCap){outputCap=requestCap;capBasis='request_output_cap';}
    else{outputCap=modelCap;capBasis='model_output_cap';}
  }else if(requestCap!==null){outputCap=requestCap;capBasis='request_output_cap';}
  else if(modelCap!==null){outputCap=modelCap;capBasis='model_output_cap';}

  const contextCap=positiveInt(h.contextWindow);
  const recentPrompt=positiveInt(h.recentPromptTokens);
  let promptUnit=32768,promptBasis='context_fallback';
  if(recentPrompt!==null){promptUnit=recentPrompt;promptBasis='recent_prompt';}
  else if(contextCap!==null){promptUnit=Math.min(contextCap,32768);promptBasis='context_fallback';}
  if(contextCap!==null)promptUnit=Math.min(promptUnit,contextCap);

  let promptAttempts=0;
  if(synthetic)promptAttempts=1;
  else if(tokens.hasAccounting){
    if(tokens.unknownPromptAttempts>0)promptAttempts=tokens.unknownPromptAttempts;
    else if(tokens.unknownPrompt)promptAttempts=tokens.attempts>0?tokens.attempts:1;
  }else if(tokens.unknownPrompt)promptAttempts=1;

  let completionAttempts=0;
  if(synthetic)completionAttempts=1;
  else if(tokens.hasAccounting){
    if(tokens.unknownCompletionAttempts>0)completionAttempts=tokens.unknownCompletionAttempts;
    else if(tokens.unknownCompletion)completionAttempts=tokens.attempts>0?tokens.attempts:1;
  }else if(tokens.unknownCompletion)completionAttempts=1;

  let reasoningTokens=0,reasoningBasis=null;
  if(rate?.reasoningBilling==='separate'&&!synthetic&&!reasoningDisabled){
    const validReasoning=finiteNonNeg(d.reasoning_tokens)!==null;
    const explicitUnknown=Object.hasOwn(d,'reasoning_tokens')&&finiteNonNeg(d.reasoning_tokens)===null;
    const unknownReasoning=tokens.hasAccounting?tokens.unknownReasoningAttempts:0;
    if(!validReasoning&&(explicitUnknown||unknownReasoning>0||reasoningChars>0)){
      const attemptsTotal=tokens.hasAccounting&&tokens.attempts>0?tokens.attempts:1;
      const requested=unknownReasoning>0?unknownReasoning:attemptsTotal;
      const covered=Math.min(requested,completionAttempts);
      const remaining=Math.max(0,requested-covered);
      if(remaining>0){
        const knownCompletion=finiteNonNeg(tokens.outTokens)??0;
        const fallback=Math.min(outputCap,Math.max(256,knownCompletion));
        if(reasoningChars>0){
          const observed=Math.min(outputCap,Math.max(256,Math.ceil(reasoningChars/4)));
          reasoningTokens=observed+Math.max(0,remaining-1)*fallback;
          reasoningBasis='reasoning_chars';
        }else{
          reasoningTokens=remaining*fallback;
          reasoningBasis='reasoning_fallback';
        }
      }
    }
  }

  const promptTokens=promptAttempts*promptUnit;
  const completionTokens=completionAttempts*outputCap;
  result.promptTokens=promptTokens;
  result.completionTokens=completionTokens;
  result.reasoningTokens=reasoningTokens;

  if(synthetic){
    pushUnique(result.reasons,'synthetic');
  }else{
    if(tokens.partial)pushUnique(result.reasons,'partial_attempts');
    if(promptAttempts>0)pushUnique(result.reasons,'prompt_unknown');
    if(completionAttempts>0)pushUnique(result.reasons,'completion_unknown');
    if(reasoningTokens>0&&reasoningBasis)pushUnique(result.reasons,'reasoning_unknown');
  }
  if(promptAttempts>0)pushUnique(result.basis,promptBasis);
  if(completionAttempts>0||reasoningBasis)pushUnique(result.basis,capBasis);
  if(reasoningBasis)pushUnique(result.basis,reasoningBasis);

  if(promptTokens+completionTokens+reasoningTokens<=0){result.credits=0;return result;}
  const r=object(rate)?rate:null;
  const inPerM=r?finiteNonNeg(r.inPerM):null;
  const outPerM=r?finiteNonNeg(r.outPerM):null;
  const scale=(r?validScale(r.scale):null)??1;
  if(multiplier===null||!r||inPerM===null||outPerM===null){result.credits=null;return result;}
  result.credits=((promptTokens*inPerM+(completionTokens+reasoningTokens)*outPerM)*multiplier*scale)/1e6;
  return result;
}

/** Effective total credits for a ledger row, preferring direct reported credits. */
export function effectiveLedgerCredits(row){
  const eff=object(row?.eff)?row.eff:row;
  if(!object(eff))return null;
  const reported=finiteNonNeg(eff.reportedCredits);
  if(reported!==null)return reported;
  const total=finiteNonNeg(eff.estimatedTotalCredits);
  if(total!==null)return total;
  const estimated=finiteNonNeg(eff.estimatedCredits);
  if(estimated!==null){
    if(eff.imputedCredits===undefined)return estimated;
    const imputed=finiteNonNeg(eff.imputedCredits);
    if(imputed!==null)return estimated+imputed;
    return null;
  }
  const imputed=finiteNonNeg(eff.imputedCredits);
  if(imputed!==null&&imputed>0)return imputed;
  if(eff.pricing==='free')return 0;
  return null;
}

const usageRank=eff=>{
  if(!object(eff))return 0;
  if(eff.synthetic===true)return 1;
  const reported=finiteNonNeg(eff.reportedCredits);
  if(reported!==null||eff.pricing==='reported')return 4;
  if(eff.partial===true||eff.pricing==='unknown'||eff.pricing===undefined)return 2;
  if(eff.pricing==='estimate'||eff.pricing==='free')return 3;
  return finiteNonNeg(eff.estimatedCredits)!==null?3:2;
};

/** True when next should replace previous for the same requestId. */
export function shouldReplaceUsage(previous,next){
  const prev=object(previous?.eff)?previous.eff:previous;
  const nextEff=object(next?.eff)?next.eff:next;
  if(!object(nextEff))return false;
  if(!object(prev))return true;
  return usageRank(nextEff)>usageRank(prev);
}

export const BALANCE_FRESH_MS=300_000;
export const SETTLEMENT_MIN_MS=60_000;
export const SETTLEMENT_MAX_MS=180_000;
export const BUDGET_BALANCE_POLL_MS=300_000;

const CREDIT_REASON_PRIORITY=[
  'account_changed','balance_increased','native_activity','unattributed_request','concurrent_sessions',
  'previous_session_pending','mixed_segments','process_restart','legacy_history','mixed_turns',
  'non_monotonic_snapshot','balance_unavailable','stale_balance','no_anchor','unpriced_usage',
  'settlement_pending','unsupported_source'
];
const KNOWN_CREDIT_REASONS=new Set(CREDIT_REASON_PRIORITY);

const parseTime=value=>{
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value==='string'&&value){
    const ms=Date.parse(value);
    return Number.isFinite(ms)?ms:null;
  }
  return null;
};

const listValues=value=>{
  if(value===null||value===undefined)return [];
  if(value instanceof Map)return [...value.keys()];
  if(value instanceof Set)return [...value];
  if(Array.isArray(value))return value;
  if(typeof value==='string')return [value];
  if(typeof value==='object'&&typeof value[Symbol.iterator]==='function')return [...value];
  return [];
};

const normalizeCreditReason=raw=>{
  if(typeof raw!=='string'||!raw)return 'unattributed_request';
  if(KNOWN_CREDIT_REASONS.has(raw))return raw;
  if(/native/i.test(raw))return 'native_activity';
  if(/unattributed|no_active|standalone/i.test(raw))return 'unattributed_request';
  if(/concurrent/i.test(raw))return 'concurrent_sessions';
  if(/account|signature|package/i.test(raw))return 'account_changed';
  return 'unattributed_request';
};

const chooseCreditReason=reasons=>{
  for(const candidate of CREDIT_REASON_PRIORITY)if(reasons.has(candidate))return candidate;
  return reasons.size?[...reasons][0]:null;
};

/** Stable normalized account identity signature; remaining and balance are excluded. */
export function accountSignature(account){
  if(!object(account))return '';
  const parts=Array.isArray(account.parts)?[...account.parts].filter(p=>object(p)).map(p=>({
    label:typeof p.label==='string'?p.label:null,
    total:finite(p.total)?p.total:null,
    expiresAt:typeof p.expiresAt==='string'?p.expiresAt:(finite(p.expiresAt)?p.expiresAt:null)
  })).sort((a,b)=>{
    const ka=JSON.stringify([a.label,a.total,a.expiresAt]);
    const kb=JSON.stringify([b.label,b.total,b.expiresAt]);
    return ka<kb?-1:ka>kb?1:0;
  }):[];
  const checkin=object(account.checkin)?{
    today:typeof account.checkin.today==='boolean'?account.checkin.today:(account.checkin.today??null),
    daily:finite(account.checkin.daily)?account.checkin.daily:null,
    streak:finite(account.checkin.streak)?account.checkin.streak:null
  }:null;
  return JSON.stringify({unit:typeof account.unit==='string'?account.unit:null,parts,checkin});
}

/** Validate whether a balance snapshot pair can form a clean single-owner window. */
export function validateBalanceWindow({anchor=null,snapshot=null,owners=null,pollutedReasons=null,previousPending=false,segmentIds=null,nowMs=null}={}){
  const reasons=new Set();
  const a=object(anchor)?anchor:null;
  const s=object(snapshot)?snapshot:null;
  if(!a||!s)reasons.add('balance_unavailable');
  if(a&&finiteNonNeg(a.balance)===null)reasons.add('balance_unavailable');
  if(s&&finiteNonNeg(s.balance)===null)reasons.add('balance_unavailable');
  if(s?.error)reasons.add('balance_unavailable');
  if(a?.error)reasons.add('balance_unavailable');

  if(a&&s){
    const anchorTime=parseTime(a.observedAt)??parseTime(a.fetchedAt)??parseTime(a.readStartedAt);
    const snapshotTime=parseTime(s.observedAt)??parseTime(s.readStartedAt)??parseTime(s.fetchedAt);
    const snapshotRead=parseTime(s.readStartedAt)??parseTime(s.fetchedAt)??snapshotTime;
    if(anchorTime===null||snapshotTime===null||snapshotRead===null)reasons.add('non_monotonic_snapshot');
    const now=parseTime(nowMs);
    if(now!==null&&anchorTime!==null&&anchorTime>now)reasons.add('non_monotonic_snapshot');
    if(now!==null&&snapshotTime!==null&&snapshotTime>now)reasons.add('non_monotonic_snapshot');
    if(now!==null&&snapshotRead!==null&&snapshotRead>now)reasons.add('non_monotonic_snapshot');
    if(anchorTime!==null&&snapshotTime!==null&&snapshotTime<=anchorTime)reasons.add('non_monotonic_snapshot');
    if(anchorTime!==null&&snapshotRead!==null&&snapshotRead<anchorTime)reasons.add('non_monotonic_snapshot');

    const signatureOf=item=>{
      if('parts'in item||'unit'in item||'checkin'in item)return accountSignature(item);
      if(typeof item.accountSignature==='string'&&item.accountSignature)return item.accountSignature;
      return null;
    };
    const sigA=signatureOf(a),sigS=signatureOf(s);
    if(sigA&&sigS&&sigA!==sigS)reasons.add('account_changed');
    if(typeof a.source==='string'&&typeof s.source==='string'&&a.source!==s.source)reasons.add('account_changed');
    if(typeof a.sessionId==='string'&&typeof s.sessionId==='string'&&a.sessionId!==s.sessionId)reasons.add('account_changed');
    if(anchorTime!==null&&snapshotTime!==null){
      const parts=Array.isArray(a.parts)?a.parts:(Array.isArray(s.parts)?s.parts:[]);
      for(const part of parts){
        if(!object(part))continue;
        const expires=parseTime(part.expiresAt);
        if(expires!==null&&expires>anchorTime&&expires<=snapshotTime)reasons.add('account_changed');
      }
    }
    if(finiteNonNeg(a.balance)!==null&&finiteNonNeg(s.balance)!==null&&s.balance>a.balance+1e-9)reasons.add('balance_increased');
  }

  const ownerIds=new Set();
  const ownerItems=owners instanceof Map?[...owners.keys()]:listValues(owners);
  for(const owner of ownerItems){
    if(typeof owner==='string'&&owner)ownerIds.add(owner);
    else if(object(owner)&&typeof owner.sessionId==='string'&&owner.sessionId)ownerIds.add(owner.sessionId);
  }
  if(ownerIds.size>1)reasons.add('concurrent_sessions');
  if(a&&typeof a.sessionId==='string'&&a.sessionId&&ownerIds.size>0&&[...ownerIds].some(id=>id!==a.sessionId))reasons.add('concurrent_sessions');

  for(const raw of listValues(pollutedReasons))reasons.add(normalizeCreditReason(raw));
  if(previousPending===true||(typeof previousPending==='number'&&Number.isFinite(previousPending)&&previousPending>0))reasons.add('previous_session_pending');
  else if(previousPending&&typeof previousPending==='object'){
    const size=previousPending instanceof Set||previousPending instanceof Map?previousPending.size:(Array.isArray(previousPending)?previousPending.length:Object.keys(previousPending).length);
    if(size>0)reasons.add('previous_session_pending');
  }
  const segments=new Set();
  for(const raw of listValues(segmentIds))segments.add(raw===null||raw===undefined||raw===''?'__null__':String(raw));
  if(segments.size>1)reasons.add('mixed_segments');

  if(reasons.size){
    return {eligible:false,reason:chooseCreditReason(reasons),dropCredits:null};
  }
  return {eligible:true,reason:null,dropCredits:a.balance-s.balance};
}

const rowLedgerOf=row=>object(row?.eff)?row.eff:row;
const rowRequestId=row=>{
  const e=rowLedgerOf(row);
  if(typeof row?.requestId==='string'&&row.requestId)return row.requestId;
  if(typeof e?.requestId==='string'&&e.requestId)return e.requestId;
  if(typeof row?.id==='string'&&row.id)return row.id;
  return null;
};
const rowEstimate=row=>{
  const e=rowLedgerOf(row);
  const total=effectiveLedgerCredits(e);
  if(total!==null)return total;
  const direct=finiteNonNeg(e?.estimatedCredits)??finiteNonNeg(row?.estimatedCredits)??finiteNonNeg(row?.chargeCredits);
  return direct??0;
};
const rowCompletedMs=row=>{
  const e=rowLedgerOf(row);
  return parseTime(row?.completedAt??row?.finishedAt??row?.endedAt??e?.completedAt??e?.finishedAt??e?.endedAt);
};
/** Classify a settled balance window for model calibration evidence. */
export function classifyCalibrationWindow(window){
  const w=object(window)?window:{};
  const pollutedReasons=Array.isArray(w.pollutedReasons)?w.pollutedReasons:[];
  const sessions=Array.isArray(w.sessions)?[...new Set(w.sessions.filter(s=>typeof s==='string'))]:[];
  const multi=w.multiSession===true||w.multiOwner===true||sessions.length>1||(finiteNonNeg(w.sessionCount)??1)>1||w.polluted===true||pollutedReasons.length>0||w.externalActivity===true||w.external===true||w.nativeActivity===true||w.unattributed===true||w.unattributedRequest===true;
  let mixed=w.mixedModels===true||w.mixedModel===true||(finiteNonNeg(w.paidModelCount)??0)>1||(finiteNonNeg(w.modelCount)??0)>1;
  for(const list of [w.paidModels,w.models,w.modelKeys,w.usedModels]){
    if(!Array.isArray(list))continue;
    const unique=new Set(list.filter(x=>typeof x==='string'&&x));
    if(unique.size>1)mixed=true;
  }
  const base={eligible:false,quality:'insufficient',reason:null,imputedShare:null,syntheticShare:null};

  if(mixed)return {...base,quality:'polluted',reason:'mixed_models'};
  if(multi){
    let reason='polluted_window';
    if(pollutedReasons.includes('native_activity')||w.nativeActivity===true||w.externalActivity===true||w.external===true)reason='native_activity';
    else if(pollutedReasons.includes('unattributed_request')||w.unattributed===true||w.unattributedRequest===true)reason='unattributed_request';
    else if(sessions.length>1||(finiteNonNeg(w.sessionCount)??1)>1||w.multiSession===true||w.multiOwner===true||pollutedReasons.includes('concurrent_sessions'))reason='multi_session';
    return {...base,quality:'polluted',reason};
  }
  if(w.balanceIncreased===true||(finite(w.dropCredits)&&w.dropCredits<0)||(finite(w.actualDrop)&&w.actualDrop<0)||(finite(w.drop)&&w.drop<0)){
    return {...base,reason:'balance_increased'};
  }
  if(w.accountChanged===true)return {...base,reason:'account_changed'};
  if(w.settled===false||w.unsettled===true||w.settlementPending===true||(typeof w.status==='string'&&w.status&&w.status!=='settled')){
    return {...base,reason:'unsettled_window'};
  }
  if(finiteNonNeg(w.elapsedMs)!==null&&w.elapsedMs<300000){
    return {...base,reason:'interval_too_short'};
  }
  const dropValue=finite(w.dropCredits)?w.dropCredits:(finite(w.actualDrop)?w.actualDrop:(finite(w.drop)?w.drop:(finiteNonNeg(w.actualCredits))));
  if(dropValue!==null&&dropValue<20)return {...base,reason:'below_threshold'};
  if(finiteNonNeg(w.weightedIn)!==null&&w.weightedIn<100000)return {...base,reason:'below_threshold'};

  const requestCount=finiteNonNeg(w.requestCount);
  const syntheticCount=finiteNonNeg(w.syntheticCount)??0;
  const estimatedTotal=finiteNonNeg(w.estimatedTotalCredits)??finiteNonNeg(w.baseEstimateCredits);
  const imputedRaw=w.imputedCredits;
  const unknownCount=finiteNonNeg(w.unknownCount)??0;
  const hasImputation=w.hasImputation===true||unknownCount>0||syntheticCount>0||(imputedRaw!==undefined&&imputedRaw!==null&&finiteNonNeg(imputedRaw)>0);
  let imputedShare=0;
  let syntheticShare=0;
  if(estimatedTotal!==null&&estimatedTotal>0)imputedShare=imputedRaw===null?null:(finiteNonNeg(imputedRaw)??0)/estimatedTotal;
  else if(hasImputation)imputedShare=null;
  if(requestCount!==null&&requestCount>0)syntheticShare=syntheticCount/requestCount;
  else syntheticShare=syntheticCount>0?null:0;

  if(!hasImputation)return {...base,eligible:true,quality:'clean',reason:null,imputedShare,syntheticShare};
  if(imputedShare===null||syntheticShare===null||imputedRaw===null){
    return {...base,quality:'insufficient',reason:'excessive_imputation',imputedShare,syntheticShare};
  }
  if(imputedShare<=0.25+1e-12&&syntheticShare<=0.05+1e-12){
    return {...base,eligible:true,quality:'bounded',reason:null,imputedShare,syntheticShare};
  }
  return {...base,quality:'insufficient',reason:'excessive_imputation',imputedShare,syntheticShare};
}

const calibrationMedian=values=>{
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  const mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
};
const normalizeCandidateWindow=value=>{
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
};
const normalizeCandidateState=(value,fallbackIdentity,fallbackSeed)=>{
  const src=object(value)?value:(Array.isArray(value)?{windows:value}:{});
  const rawWindows=Array.isArray(src.windows)?src.windows:(Array.isArray(src.items)?src.items:Array.isArray(src.candidates)?src.candidates:[]);
  const windows=rawWindows.map(normalizeCandidateWindow).filter(Boolean);
  const identity=typeof src.identity==='string'&&src.identity?src.identity:(typeof fallbackIdentity==='string'&&fallbackIdentity?fallbackIdentity:null);
  const seedVersion=Number.isSafeInteger(src.seedVersion)&&src.seedVersion>=1?src.seedVersion:(Number.isSafeInteger(fallbackSeed)&&fallbackSeed>=1?fallbackSeed:1);
  const samples=Number.isSafeInteger(src.samples)&&src.samples>=0?src.samples:windows.length;
  const lastAppliedWindowId=typeof src.lastAppliedWindowId==='string'&&src.lastAppliedWindowId?src.lastAppliedWindowId:null;
  return {identity,seedVersion,samples,lastAppliedWindowId,windows};
};

/** Calibrate one model's aggregate scale from clean/bounded balance windows. */
export function calibrateModelRate({previous=null,candidates=null,accountA=null,accountB=null,window=null}={}){
  const w=object(window)?window:{};
  const modelKey=typeof w.modelKey==='string'&&w.modelKey?w.modelKey:(typeof previous?.modelKey==='string'?previous.modelKey:null);
  const baseDefaults=object(MODEL_RATE_DEFAULTS[modelKey])?MODEL_RATE_DEFAULTS[modelKey]:WORKBUDDY_FALLBACK_RATE;
  const windowIdentity=typeof w.identity==='string'&&w.identity?w.identity:(typeof previous?.identity==='string'&&previous.identity?previous.identity:null);
  const defaults={...baseDefaults,modelKey,identity:windowIdentity};
  const usablePrevious=object(previous)&&previous.basis!=='split'?previous:null;
  let rate=normalizeModelRate(usablePrevious&&object(usablePrevious)?usablePrevious:{...defaults,modelKey},defaults);
  const windowSeed=Number.isSafeInteger(w.seedVersion)&&w.seedVersion>=1?w.seedVersion:rate.seedVersion;
  const prevIdentity=typeof usablePrevious?.identity==='string'&&usablePrevious.identity?usablePrevious.identity:null;
  const candidateIdentity=typeof candidates?.identity==='string'&&candidates.identity?candidates.identity:(Array.isArray(candidates)?null:null);
  const identityMismatch=(windowIdentity!==null&&prevIdentity!==null&&windowIdentity!==prevIdentity)||(windowIdentity!==null&&candidateIdentity!==null&&windowIdentity!==candidateIdentity);
  const seedMismatch=Number.isSafeInteger(usablePrevious?.seedVersion)&&usablePrevious.seedVersion>=1&&usablePrevious.seedVersion!==windowSeed;
  let state=normalizeCandidateState(candidates,windowIdentity,windowSeed);
  if(identityMismatch||seedMismatch){
    const fresh=normalizeModelRate({...defaults,modelKey,identity:windowIdentity,scale:1,calibration:baseDefaults.calibration??'uncalibrated',samples:0,updatedAt:null,seedVersion:windowSeed},defaults);
    return {
      accepted:false,
      candidateAccepted:false,
      rate:fresh,
      candidates:{identity:windowIdentity,seedVersion:windowSeed,samples:0,lastAppliedWindowId:null,windows:[]},
      sample:null,
      resetAnchor:true,
      reason:'identity_changed'
    };
  }
  state.identity=windowIdentity??state.identity;
  state.seedVersion=windowSeed;
  const windowId=typeof w.windowId==='string'&&w.windowId?w.windowId:(typeof w.id==='string'&&w.id?w.id:null);
  if(windowId&&state.windows.some(item=>item.windowId===windowId)){
    return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:null,resetAnchor:false,reason:'duplicate_window'};
  }

  const invalidAccount=account=>!object(account)||account.error||finiteNonNeg(account.balance)===null||validIso(account.fetchedAt)===null;
  let drop=finite(w.dropCredits)!==null?w.dropCredits:(finite(w.actualDrop)!==null?w.actualDrop:finiteNonNeg(w.actualCredits));
  let elapsed=finiteNonNeg(w.elapsedMs);
  let accountsOk=true;
  if(accountA!==null||accountB!==null){
    if(invalidAccount(accountA)||invalidAccount(accountB)){
      accountsOk=false;
    }else{
      const timeA=Date.parse(accountA.fetchedAt),timeB=Date.parse(accountB.fetchedAt);
      if(timeB<=timeA){
        return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:null,resetAnchor:true,reason:'non_monotonic_snapshot'};
      }
      if(elapsed===null)elapsed=timeB-timeA;
      drop=finiteNonNeg(accountA.balance)-finiteNonNeg(accountB.balance);
      if(accountSignature(accountA)!==accountSignature(accountB)){
        return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:null,resetAnchor:true,reason:'account_changed'};
      }
    }
  }
  if(!accountsOk)return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:null,resetAnchor:true,reason:'invalid_account'};
  const unscaledEstimate=finiteNonNeg(w.baseEstimateCredits)??finiteNonNeg(w.estimatedTotalCredits);
  let candidateScale=null;
  if(drop!==null&&unscaledEstimate!==null&&unscaledEstimate>0&&Number.isFinite(drop/unscaledEstimate))candidateScale=drop/unscaledEstimate;
  const evaluation={
    ...w,
    dropCredits:drop,
    elapsedMs:elapsed,
    weightedIn:w.weightedIn,
    baseEstimateCredits:w.baseEstimateCredits,
    estimatedTotalCredits:w.estimatedTotalCredits,
    imputedCredits:w.imputedCredits,
    requestCount:w.requestCount,
    syntheticCount:w.syntheticCount,
    unknownCount:w.unknownCount
  };
  const classification=classifyCalibrationWindow(evaluation);
  if(!classification.eligible){
    const hard=false;
    return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:candidateScale,resetAnchor:hard?true:(classification.reason==='interval_too_short'||classification.reason==='below_threshold'?false:true),reason:classification.reason};
  }
  if(unscaledEstimate===null||unscaledEstimate<=0||candidateScale===null||candidateScale<0.1||candidateScale>10){
    return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'invalid_scale'};
  }
  const endedAt=validIso(w.endedAt)??validIso(accountB?.fetchedAt)??validIso(accountA?.fetchedAt)??validIso(w.startedAt)??'';
  const candidateW=normalizeCandidateWindow({
    windowId:windowId??`w-${endedAt||state.windows.length+1}`,
    endedAt,
    candidateScale,
    quality:classification.quality,
    dropCredits:drop,
    imputedShare:classification.imputedShare??0,
    seedVersion:windowSeed
  });
  if(!candidateW){
    return {accepted:false,candidateAccepted:false,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'invalid_scale'};
  }
  const windows=[...state.windows.filter(item=>item.windowId!==candidateW.windowId),candidateW]
    .sort((a,b)=>Date.parse(a.endedAt||'')-Date.parse(b.endedAt||''));
  if(windows.length>7)windows.splice(0,windows.length-7);
  state={...state,identity:windowIdentity??state.identity,seedVersion:windowSeed,windows};
  state.samples=windows.length;

  if(windows.length<5){
    return {accepted:false,candidateAccepted:true,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'pending_evidence'};
  }
  const median=calibrationMedian(windows.map(item=>item.candidateScale));
  const consistent=windows.filter(item=>median>0&&Math.abs(item.candidateScale-median)/median<=0.2+1e-12);
  if(!median||consistent.length<3){
    state.samples=windows.length;
    return {accepted:false,candidateAccepted:true,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'insufficient_consensus'};
  }
  const cleanCount=consistent.filter(item=>item.quality==='clean').length;
  if(cleanCount<2){
    state.samples=consistent.length;
    return {accepted:false,candidateAccepted:true,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'insufficient_clean_samples'};
  }
  const target=calibrationMedian(consistent.map(item=>item.candidateScale));
  const oldScale=finitePos(rate.scale)??1;
  let nextScale;
  if(target/oldScale>2||target/oldScale<0.5)nextScale=target;
  else nextScale=0.8*oldScale+0.2*target;
  if(!finite(nextScale)||nextScale<0.1||nextScale>10){
    state.samples=consistent.length;
    return {accepted:false,candidateAccepted:true,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'invalid_scale'};
  }
  const latest=windows[windows.length-1];
  const lastApplied=latest?.windowId??candidateW.windowId;
  if(state.lastAppliedWindowId===lastApplied){
    state.samples=consistent.length;
    return {accepted:false,candidateAccepted:true,rate,candidates:state,sample:candidateScale,resetAnchor:true,reason:'duplicate_window'};
  }
  state={...state,lastAppliedWindowId:lastApplied,samples:consistent.length};
  const updatedRate={
    ...rate,
    scale:nextScale,
    calibration:'learned',
    updatedAt:validIso(latest?.endedAt)??rate.updatedAt??null,
    samples:consistent.length
  };
  return {
    accepted:true,
    candidateAccepted:true,
    rate:updatedRate,
    candidates:state,
    sample:candidateScale,
    resetAnchor:true,
    reason:null
  };
}

const rowAllFree=row=>{
  const e=rowLedgerOf(row);
  if(!object(e))return true;
  if(e.pricing==='free'||e.localReplay===true)return true;
  if(finiteNonNeg(e.multiplier)===0)return true;
  return false;
};

/** Reconcile one balance window using delayed-settlement grouping. */
export function reconcileCreditWindow({anchor=null,snapshot=null,rows=[],previousObservation=null,nowMs=null,eligible=false,reason=null}={}){
  const allRows=Array.isArray(rows)?rows:[];
  const uniqueRows=[];
  const byId=new Map();
  for(const row of allRows){
    if(!object(row))continue;
    const id=rowRequestId(row);
    if(id){
      if(byId.has(id))uniqueRows[byId.get(id)]=row;
      else{byId.set(id,uniqueRows.length);uniqueRows.push(row);}
    }else uniqueRows.push(row);
  }
  const estimatedCredits=uniqueRows.reduce((sum,row)=>sum+rowEstimate(row),0);
  const a=object(anchor)?anchor:null;
  const s=object(snapshot)?snapshot:null;
  const unavailable=why=>({
    status:'unavailable',
    actualCredits:null,
    observedCredits:null,
    pendingCredits:null,
    estimatedCredits,
    chargeCredits:null,
    coveredRequestIds:[],
    reason:why,
    asOf:null,
    settlementExpectedAt:null
  });
  if(!eligible)return unavailable(reason??'balance_unavailable');
  if(!a||!s)return unavailable('balance_unavailable');
  const balanceA=finiteNonNeg(a.balance),balanceB=finiteNonNeg(s.balance);
  if(balanceA===null||balanceB===null||s.error)return unavailable('balance_unavailable');
  const T=parseTime(s.readStartedAt)??parseTime(s.observedAt)??parseTime(s.fetchedAt);
  if(T===null)return unavailable('non_monotonic_snapshot');
  const now=parseTime(nowMs);
  if(now!==null&&T>now)return unavailable('non_monotonic_snapshot');
  const D=balanceA-balanceB;
  if(D<-1e-9)return unavailable('balance_increased');
  if(uniqueRows.length===0&&D>1e-9)return unavailable('unattributed_request');

  const asOf=validIso(s.observedAt)??validIso(s.readStartedAt)??validIso(s.fetchedAt);
  const previous=object(previousObservation)?previousObservation:null;
  const sameSnapshot=Boolean(previous&&previous.asOf&&previous.asOf===asOf);
  if(sameSnapshot&&previous.status==='settled')return {...previous,coveredRequestIds:[...(previous.coveredRequestIds??[])]};

  let Em=0,Eu=0,Er=0,lastFinish=null;
  for(const row of uniqueRows){
    const estimate=rowEstimate(row);
    const completed=rowCompletedMs(row);
    if(completed!==null&&(lastFinish===null||completed>lastFinish))lastFinish=completed;
    if(completed===null||completed>T-SETTLEMENT_MIN_MS)Er+=estimate;
    else if(completed>T-SETTLEMENT_MAX_MS)Eu+=estimate;
    else Em+=estimate;
  }
  const freshMature=uniqueRows.length>0&&uniqueRows.every(row=>{
    const completed=rowCompletedMs(row);
    return completed!==null&&completed<=T-SETTLEMENT_MAX_MS;
  });
  const allFree=uniqueRows.length>0&&uniqueRows.every(rowAllFree);
  const settlementExpectedAt=lastFinish===null?null:new Date(lastFinish+SETTLEMENT_MAX_MS).toISOString();

  if(freshMature&&!sameSnapshot&&(D>1e-9||allFree)){
    return {
      status:'settled',
      actualCredits:D,
      observedCredits:D,
      pendingCredits:0,
      estimatedCredits,
      chargeCredits:D,
      coveredRequestIds:uniqueRows.map(rowRequestId).filter(Boolean),
      reason:null,
      asOf,
      settlementExpectedAt:null
    };
  }
  if(uniqueRows.length===0){
    return {
      status:'settled',
      actualCredits:0,
      observedCredits:0,
      pendingCredits:0,
      estimatedCredits:0,
      chargeCredits:0,
      coveredRequestIds:[],
      reason:null,
      asOf,
      settlementExpectedAt:null
    };
  }
  const coveredUncertain=Math.min(Eu,Math.max(0,D-Em));
  const pendingCredits=Eu-coveredUncertain+Er;
  const chargeCredits=Math.max(D,Em)+pendingCredits;
  const pendingReason=(D<=1e-9&&!allFree)||Eu+Er>0?'settlement_pending':null;
  return {
    status:'pending',
    actualCredits:null,
    observedCredits:D,
    pendingCredits,
    estimatedCredits,
    chargeCredits,
    coveredRequestIds:[],
    reason:pendingReason,
    asOf,
    settlementExpectedAt
  };
}

/** Compare estimated vs actual credits for the 1.5x discrepancy warning contract. */
export function compareCredits(estimated,actual){
  const e=finite(estimated)?estimated:null;
  const a=finite(actual)?actual:null;
  if(e===null||a===null){
    return {
      comparisonEstimatedCredits:e,
      comparisonActualCredits:a,
      differenceCredits:null,
      discrepancyRatio:null,
      discrepancyWarning:false,
      discrepancyDirection:null
    };
  }
  const differenceCredits=a-e;
  let discrepancyDirection=null;
  if(differenceCredits>1e-12)discrepancyDirection='actual_higher';
  else if(differenceCredits<-1e-12)discrepancyDirection='estimate_higher';
  let discrepancyRatio=null;
  let discrepancyWarning=false;
  if(e===0&&a===0){
    discrepancyWarning=false;
  }else if(e===0||a===0){
    discrepancyWarning=true;
  }else{
    const hi=Math.max(e,a),lo=Math.min(e,a);
    discrepancyRatio=lo>0?hi/lo:null;
    discrepancyWarning=discrepancyRatio!==null&&Number.isFinite(discrepancyRatio)&&discrepancyRatio>1.5+1e-12;
  }
  return {
    comparisonEstimatedCredits:e,
    comparisonActualCredits:a,
    differenceCredits,
    discrepancyRatio,
    discrepancyWarning,
    discrepancyDirection
  };
}

/** Build the version-2 public CreditsView for a session, turn or budget segment scope. */
export function buildCreditsView({rows=[],closedWindows=[],openWindow=null,legacyCredits=null,reason=null,scope='session',nowMs=null,source=null,turnId=null,segmentId=null}={}){
  const allRows=Array.isArray(rows)?rows:[];
  const uniqueRows=[];
  const indexById=new Map();
  for(const row of allRows){
    if(!object(row))continue;
    const id=rowRequestId(row);
    if(id&&indexById.has(id)){
      const idx=indexById.get(id);
      if(shouldReplaceUsage(rowLedgerOf(uniqueRows[idx]),rowLedgerOf(row)))uniqueRows[idx]=row;
    }else{
      if(id)indexById.set(id,uniqueRows.length);
      uniqueRows.push(row);
    }
  }
  const effOf=row=>{const e=rowLedgerOf(row);return object(e)?e:{};};
  const turnOf=row=>row?.turnId??row?.eff?.turnId??null;
  const segmentOf=row=>effOf(row).segmentId??row?.segmentId??null;

  let effectTurnId=turnId;
  if(scope==='turn'&&!effectTurnId){
    const turnSet=new Set(uniqueRows.map(turnOf).filter(Boolean));
    if(turnSet.size===1)effectTurnId=[...turnSet][0];
  }
  let scopedRows=uniqueRows;
  if(scope==='turn'&&effectTurnId)scopedRows=uniqueRows.filter(row=>turnOf(row)===effectTurnId);
  if(scope==='segment'&&segmentId!==null&&segmentId!==undefined)scopedRows=uniqueRows.filter(row=>segmentOf(row)===segmentId);

  let viewSource=typeof source==='string'&&source?source:null;
  if(!viewSource){
    const sources=new Set(scopedRows.map(row=>effOf(row).source).filter(s=>typeof s==='string'&&s));
    if(sources.size===1)viewSource=[...sources][0];
    else if(sources.size>1)viewSource='mixed';
  }

  const allWindows=(Array.isArray(closedWindows)?closedWindows:[]).filter(object);
  let mixedWindow=false;
  const relevantClosed=[];
  const rowIds=new Set(scopedRows.map(rowRequestId).filter(Boolean));
  for(const w of allWindows){
    if(scope==='turn'){
      if(!effectTurnId)continue;
      const turns=Array.isArray(w.turnIds)?w.turnIds:[];
      const requests=Array.isArray(w.requestIds)?w.requestIds:[];
      const byTurn=turns.includes(effectTurnId);
      const byRequest=requests.some(id=>rowIds.has(id));
      if(!byTurn&&!byRequest)continue;
      if(turns.length>1){mixedWindow=true;continue;}
      if(turns.length===1&&turns[0]!==effectTurnId){mixedWindow=true;continue;}
      relevantClosed.push(w);
    }else if(scope==='segment'&&segmentId!==null&&segmentId!==undefined){
      if((w.segmentId??null)!==segmentId)continue;
      relevantClosed.push(w);
    }else{
      relevantClosed.push(w);
    }
  }

  let open=object(openWindow)?openWindow:null;
  if(open){
    if(scope==='turn'&&effectTurnId){
      const turns=Array.isArray(open.turnIds)?open.turnIds:[];
      const requests=Array.isArray(open.requestIds)?open.requestIds:[];
      const touches=turns.includes(effectTurnId)||requests.some(id=>rowIds.has(id));
      if(!touches)open=null;
      else if(turns.length>1){mixedWindow=true;open=null;}
      else if(turns.length===1&&turns[0]!==effectTurnId){mixedWindow=true;open=null;}
    }else if(scope==='segment'&&segmentId!==null&&segmentId!==undefined){
      if((open.segmentId??null)!==segmentId)open=null;
    }
  }
  const openRelevant=Boolean(open);
  const openStatus=open?.status??null;
  const openPending=openRelevant&&openStatus==='pending'&&finiteNonNeg(open.chargeCredits)!==null;
  const openUnavailable=openRelevant&&openStatus==='unavailable';

  const closedRequestIds=new Set();
  let closedActual=0,hasClosed=false,closedEstimated=0,hasClosedEstimated=false;
  for(const w of relevantClosed){
    if(w.status&&w.status!=='settled')continue;
    hasClosed=true;
    const actual=finiteNonNeg(w.actualCredits);
    if(actual!==null)closedActual+=actual;
    const estimate=finiteNonNeg(w.estimatedCredits);
    if(estimate!==null){closedEstimated+=estimate;hasClosedEstimated=true;}
    for(const id of Array.isArray(w.requestIds)?w.requestIds:[])if(typeof id==='string')closedRequestIds.add(id);
  }
  const openRequestIds=new Set(openPending&&Array.isArray(open?.requestIds)?open.requestIds:[]);

  let knownSum=0,hasKnown=false,reportedSum=0,hasReported=false,imputedSum=0,hasUnpricedImputation=false;
  let estimatedSum=0,hasEstimated=false,unpricedRows=0;
  let hasImputation=false,imputedRequests=0,syntheticRequests=0,unknownReasoningRequests=0,missingUsageRequests=0;
  let coveredRows=0,uncoveredCount=0,uncoveredSum=0,uncoveredUnpriced=0;
  let comparisonEstimatedSum=0,comparisonEstimatedKnown=false,comparisonCoveredCount=0;
  const reasons=[];
  const calibrationValues=new Set();
  const uncalibrated=new Set();

  for(const row of scopedRows){
    const e=effOf(row);
    const id=rowRequestId(row);
    const reported=finiteNonNeg(e.reportedCredits);
    if(reported!==null){reportedSum+=reported;hasReported=true;}
    const est=finiteNonNeg(e.estimatedCredits);
    let known=null;
    if(reported!==null)known=reported;
    else if(est!==null)known=est;
    else if(e.pricing==='free'||finiteNonNeg(e.multiplier)===0||e.localReplay===true)known=0;
    if(known!==null){knownSum+=known;hasKnown=true;}
    const total=effectiveLedgerCredits(e);
    if(total!==null){estimatedSum+=total;hasEstimated=true;}
    else unpricedRows++;
    const impRaw=e.imputedCredits;
    const imp=finiteNonNeg(impRaw);
    const impReasons=object(e.imputation)&&Array.isArray(e.imputation.reasons)?e.imputation.reasons.filter(r=>typeof r==='string'):[];
    const rowHasImp=e.hasImputation===true||impReasons.length>0||(imp!==null&&imp>0);
    if(rowHasImp){hasImputation=true;imputedRequests++;}
    if(e.hasImputation===true||impReasons.length>0||(imp!==null&&imp>0)){
      if(impRaw===null&&impReasons.length>0)hasUnpricedImputation=true;
      else if(imp!==null)imputedSum+=imp;
    }
    for(const r of impReasons)if(!reasons.includes(r))reasons.push(r);
    if(e.synthetic===true)syntheticRequests++;
    if(impReasons.includes('reasoning_unknown'))unknownReasoningRequests++;
    if(e.synthetic===true||e.pricing==='unknown')missingUsageRequests++;
    if(typeof e.calibration==='string'&&e.calibration)calibrationValues.add(e.calibration);
    if(e.calibration==='uncalibrated'&&typeof e.modelKey==='string'&&e.modelKey)uncalibrated.add(e.modelKey);
    const inClosed=Boolean(id&&closedRequestIds.has(id));
    const inOpen=openPending&&Boolean(id&&openRequestIds.has(id));
    if(inClosed){
      coveredRows++;
      comparisonCoveredCount++;
      if(total!==null){comparisonEstimatedSum+=total;comparisonEstimatedKnown=true;}
    }else if(!inOpen){
      uncoveredCount++;
      if(total===null)uncoveredUnpriced++;
      else uncoveredSum+=total;
    }
  }

  let calibration='unknown';
  if(calibrationValues.size===1)calibration=[...calibrationValues][0];
  else if(calibrationValues.size>1)calibration='mixed';
  const uncalibratedModelKeys=[...uncalibrated].sort();
  const imputedCredits=hasUnpricedImputation?null:imputedSum;
  let estimatedCredits=hasEstimated?estimatedSum:null;
  let knownCredits=hasKnown?knownSum:null;
  let unreconciledCredits=uncoveredUnpriced>0?null:uncoveredSum;
  const pendingCharge=openPending?finiteNonNeg(open.chargeCredits)??0:0;
  const hasPriceableAmount=hasEstimated||hasClosed||openPending||hasKnown;
  let budgetUsedCredits;
  if(uncoveredUnpriced>0&&!hasPriceableAmount)budgetUsedCredits=null;
  else budgetUsedCredits=closedActual+uncoveredSum+pendingCharge;
  const legacy=finiteNonNeg(legacyCredits);
  if(scopedRows.length===0&&!hasClosed&&!openRelevant&&legacy!==null){
    estimatedCredits=legacy;
    knownCredits=legacy;
    unreconciledCredits=legacy;
    budgetUsedCredits=legacy;
  }
  const actualCredits=hasClosed?closedActual:null;
  let observedCredits=hasClosed?closedActual:null;
  const openObserved=openPending?finiteNonNeg(open.observedCredits):null;
  if(openPending&&openObserved!==null)observedCredits=(observedCredits??0)+openObserved;
  let pendingCredits=null;
  if(openPending)pendingCredits=finiteNonNeg(open.pendingCredits);
  else if(hasClosed)pendingCredits=0;

  const rowAllFreeCheck=scopedRows.length>0&&scopedRows.every(rowAllFree);
  let basis='unknown';
  if(scopedRows.length===0&&!hasClosed&&!openRelevant){
    basis=legacy!==null?'estimate':'unknown';
  }else if(rowAllFreeCheck){
    basis='free';
  }else if(hasClosed){
    const hasMore=uncoveredCount>0||openPending||pendingCharge>0||(openObserved??0)>0;
    basis=hasMore?'actual_plus_estimate':'actual';
  }else if(openPending){
    basis=(openObserved??0)>0?'actual_plus_estimate':'estimate';
  }else{
    const priced=scopedRows.length-unpricedRows;
    if(priced<=0)basis='unknown';
    else{
      const allReported=scopedRows.every(row=>{
        if(rowAllFree(row))return true;
        const e=effOf(row);
        return finiteNonNeg(e.reportedCredits)!==null||e.pricing==='reported';
      });
      basis=allReported?'reported':'estimate';
    }
  }

  let reconciliation='unavailable';
  if(viewSource==='qoder')reconciliation='not_applicable';
  else if(rowAllFreeCheck&&!hasClosed&&!openPending)reconciliation='not_applicable';
  else if(mixedWindow)reconciliation='unavailable';
  else if(openUnavailable)reconciliation=hasClosed?'partial':'unavailable';
  else if(hasClosed&&uncoveredCount>0)reconciliation='partial';
  else if(openPending)reconciliation='pending';
  else if(hasClosed)reconciliation='settled';
  else reconciliation='unavailable';

  const candidates=new Set();
  const addCandidate=value=>{if(typeof value==='string'&&value)candidates.add(value);};
  if(reason)addCandidate(reason);
  if(mixedWindow)addCandidate('mixed_turns');
  if((openPending||openUnavailable)&&open?.reason)addCandidate(open.reason);
  if(uncoveredUnpriced>0)addCandidate('unpriced_usage');
  if(reconciliation==='unavailable'&&candidates.size===0&&scopedRows.length>0&&viewSource==='workbuddy')addCandidate('no_anchor');
  let mainReason=candidates.size?chooseCreditReason(candidates):null;
  if(reconciliation==='settled')mainReason=null;
  if(viewSource==='qoder')mainReason=typeof reason==='string'&&reason?reason:'unsupported_source';

  let comparisonEstimatedCredits=null,comparisonActualCredits=null;
  if(hasClosed&&comparisonCoveredCount>0&&comparisonEstimatedKnown){
    comparisonEstimatedCredits=comparisonEstimatedSum;
    comparisonActualCredits=closedActual;
  }else if(hasClosed&&scopedRows.length===0){
    comparisonEstimatedCredits=hasClosedEstimated?closedEstimated:0;
    comparisonActualCredits=closedActual;
  }
  const compared=compareCredits(comparisonEstimatedCredits,comparisonActualCredits);

  let asOf=null;
  if(hasClosed){
    for(const w of relevantClosed){
      const end=validIso(w.endedAt);
      if(end&&(!asOf||Date.parse(end)>Date.parse(asOf)))asOf=end;
    }
  }
  if(openPending&&validIso(open.asOf)&&(!asOf||Date.parse(open.asOf)>Date.parse(asOf)))asOf=validIso(open.asOf);
  const settlementExpectedAt=openPending?validIso(open.settlementExpectedAt):null;
  const settlementDelayMs=openPending?SETTLEMENT_MAX_MS:null;

  return {
    version:2,
    estimatedCredits:finite(estimatedCredits)?estimatedCredits:null,
    knownCredits:finite(knownCredits)?knownCredits:null,
    imputedCredits:finite(imputedCredits)?imputedCredits:null,
    reportedCredits:hasReported?reportedSum:null,
    actualCredits:finite(actualCredits)?actualCredits:null,
    observedCredits:finite(observedCredits)?observedCredits:null,
    pendingCredits:finite(pendingCredits)?pendingCredits:null,
    unreconciledCredits:finite(unreconciledCredits)?unreconciledCredits:null,
    budgetUsedCredits:finite(budgetUsedCredits)?budgetUsedCredits:null,
    basis,
    reconciliation,
    reason:mainReason,
    calibration,
    uncalibratedModelKeys,
    hasImputation,
    imputationReasons:reasons,
    imputedRequests,
    syntheticRequests,
    unknownReasoningRequests,
    missingUsageRequests,
    coveredRequests:coveredRows,
    totalRequests:scopedRows.length,
    comparisonEstimatedCredits:compared.comparisonEstimatedCredits,
    comparisonActualCredits:compared.comparisonActualCredits,
    differenceCredits:compared.differenceCredits,
    discrepancyRatio:compared.discrepancyRatio,
    discrepancyWarning:compared.discrepancyWarning,
    discrepancyDirection:compared.discrepancyDirection,
    asOf:asOf??null,
    settlementExpectedAt:settlementExpectedAt??null,
    settlementDelayMs
  };
}
