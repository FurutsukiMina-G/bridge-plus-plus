/* Pure formatting and state helpers for session budget, preflight estimates,
 * rate alerts, low-balance confirmations and efficiency statistics. */
import {compactTokens} from './tokens.js';

const SOURCE_LABELS={workbuddy:'WorkBuddy',qoder:'Qoder',antigravity:'Antigravity'};

const isNum=v=>typeof v==='number'&&Number.isFinite(v);
const isNonNeg=v=>isNum(v)&&v>=0;
const isPos=v=>isNum(v)&&v>0;

export function effSourceName(source){
  return SOURCE_LABELS[source]??(typeof source==='string'&&source?source:'');
}

/** Formats spent/estimated credit figures: integer >= 100, 1 decimal >= 10, up to 2 decimals < 10. */
export function formatCredits(value){
  if(!isNum(value))return'';
  if(Math.abs(value)>=100)return String(Math.round(value));
  return String(Number(value.toFixed(Math.abs(value)<10?2:1)));
}

/** Formats a user-chosen budget limit while preserving up to two decimal places. */
export function formatBudgetNumber(value){
  if(!isNum(value))return'';
  return String(Number(value.toFixed(2)));
}

/** Formats an account balance or threshold with comma grouping (e.g. 1,680). */
export function formatBalanceAmount(value){
  if(!isNum(value))return'';
  if(Math.abs(value)>=1000||Number.isInteger(value))return Math.round(value).toLocaleString('en-US');
  return Number(value.toFixed(1)).toLocaleString('en-US');
}

/** Validates the budget popover number input: min 1, finite, at most 2 decimal places. */
export function parseBudgetInput(raw){
  const text=String(raw??'').trim();
  if(!text)return{ok:false,value:null,error:'请输入预算积分'};
  if(!/^\d+(?:\.\d{1,2})?$/.test(text))return{ok:false,value:null,error:'请输入正数，最多两位小数'};
  const value=Number(text);
  if(!Number.isFinite(value)||value<1)return{ok:false,value:null,error:'预算最小为 1 积分'};
  return{ok:true,value,error:null};
}

/** Computes the budget chip state, text, progress bar, color tone and tooltip (C1). */
export function formatBudgetChip({mode='new',preflightBudget=null,draftBudget=undefined,budget=null}={}){
  if(mode==='new'){
    if(!preflightBudget||preflightBudget.supported!==true){
      return{visible:false,text:'',tone:'normal',progress:null,required:false,accentBorder:false,title:'',limitCredits:null,spentCredits:null,remainingCredits:null};
    }
    const required=preflightBudget.required===true;
    const fallback=isPos(preflightBudget.defaultCredits)?preflightBudget.defaultCredits:300;
    const credits=draftBudget===undefined
      ?(required?fallback:null)
      :(required&&draftBudget==null?fallback:draftBudget);
    const hasCredits=isPos(credits);
    const text=hasCredits?`预算 ${formatBudgetNumber(credits)}`:'预算 不限';
    const title=hasCredits
      ?`本段额度 ${formatBudgetNumber(credits)} 积分${required?'（高倍率模型必设）':''}，点击调整`
      :'未设预算，点击设置每段额度';
    return{visible:true,text,tone:'normal',progress:null,required,accentBorder:required,title,limitCredits:hasCredits?credits:null,spentCredits:0,remainingCredits:hasCredits?credits:null};
  }

  if(!budget||budget.state==='unsupported'){
    return{visible:false,text:'',tone:'normal',progress:null,required:false,accentBorder:false,title:'',limitCredits:null,spentCredits:null,remainingCredits:null};
  }
  const required=budget.required===true;
  if(budget.state==='unset'){
    return{visible:true,text:'预算 不限',tone:'normal',progress:null,required,accentBorder:false,title:'当前会话未设预算，点击设置每段额度',limitCredits:null,spentCredits:null,remainingCredits:null};
  }

  const limit=isPos(budget.limitCredits)?budget.limitCredits:(isPos(budget.grantedCredits)?budget.grantedCredits:null);
  const granted=isPos(budget.grantedCredits)?budget.grantedCredits:limit;
  const rawSpent=isNonNeg(budget.spentCredits)?budget.spentCredits:0;
  const segmentBase=granted!=null&&limit!=null&&granted>limit?granted-limit:0;
  const segmentSpent=Math.max(0,rawSpent-segmentBase);
  const remaining=isNonNeg(budget.remainingCredits)
    ?budget.remainingCredits
    :(granted!=null?Math.max(0,granted-rawSpent):(limit!=null?Math.max(0,limit-segmentSpent):0));

  const unknown=isPos(budget.coverage?.unknownRequests)?Math.round(budget.coverage.unknownRequests):0;
  const baseTitle=limit!=null
    ?`本段额度 ${formatBudgetNumber(limit)} 积分 · 已用 ${formatCredits(segmentSpent)}（估算） · 剩余 ${formatCredits(remaining)}`
    :`已用 ${formatCredits(segmentSpent)}（估算）`;
  const title=unknown>0?`${baseTitle}\n有 ${unknown} 个请求无法计价，实际可能更多`:baseTitle;

  if(budget.state==='exhausted'){
    return{visible:true,text:'预算已用完',tone:'red',progress:1,required,accentBorder:false,title,limitCredits:limit,spentCredits:segmentSpent,remainingCredits:0};
  }

  const ratio=limit?segmentSpent/limit:0;
  const tone=ratio>=1?'red':ratio>=0.8?'amber':'normal';
  const progress=Math.max(0,Math.min(1,ratio));
  const text=limit!=null?`已用 ${formatCredits(segmentSpent)} / ${formatBudgetNumber(limit)}`:`已用 ${formatCredits(segmentSpent)}`;
  return{visible:true,text,tone,progress,required,accentBorder:false,title,limitCredits:limit,spentCredits:segmentSpent,remainingCredits:remaining};
}

/** Formats the one-line new-session preflight estimate and balance under the controls (C2). */
export function formatPreflightLine(preflight){
  if(!preflight||preflight.needsModelSelection)return'';
  const parts=[];
  const est=preflight.estimate;
  if(est?.status==='ok'&&isNonNeg(est.lowCredits)&&isNonNeg(est.highCredits)){
    const low=formatCredits(est.lowCredits),high=formatCredits(est.highCredits);
    const range=low===high?low:`${low}–${high}`;
    const samples=isPos(est.samples)?Math.round(est.samples):null;
    const basis=est.basis==='tier'?'同价位':'同模型同环境';
    const note=samples!=null?`（${basis} ${samples} 轮）`:'';
    parts.push(`预计每轮 ${range} 积分${note}`);
  }else if(est?.status==='no_data'){
    parts.push('暂无历史可预估');
  }

  const bal=preflight.balance;
  if(bal&&bal.state!=='not_applicable'){
    const src=effSourceName(bal.source);
    if(bal.state==='unavailable'){
      parts.push(src?`${src} 余额未知`:'余额未知');
    }else if(isNum(bal.amount)){
      parts.push(`${src?`${src} `:''}余额 ${formatBalanceAmount(bal.amount)}`);
    }
  }
  return parts.join(' · ');
}

/** Formats the exhausted-budget banner copy and continue button label (C3). */
export function formatBudgetExhaustedBanner(budget){
  if(!budget||budget.state!=='exhausted')return{visible:false,text:'',continueLabel:'',limitCredits:null};
  const limit=isPos(budget.limitCredits)?budget.limitCredits:(isPos(budget.grantedCredits)?budget.grantedCredits:null);
  const limitText=limit!=null?formatBudgetNumber(limit):null;
  return{
    visible:true,
    text:limitText?`本段预算 ${limitText} 积分已用完，本轮已停下。`:'本段预算已用完，本轮已停下。',
    continueLabel:limitText?`继续（再给 ${limitText}）`:'继续',
    limitCredits:limit
  };
}

/** Formats the rate alert warning toast text (C4). */
export function formatRateAlert(payload){
  const rate=payload?.creditsPerMinute;
  if(!isNum(rate))return'';
  const minutes=isPos(payload?.windowMs)?Math.round(payload.windowMs/60000):10;
  return`积分消耗较快：最近 ${minutes} 分钟平均 ${rate.toFixed(1)} 积分/分钟`;
}

/** Identifies a low-balance confirmation response returned inside a normal IPC result (C5). */
export function isLowBalanceConfirmation(result){
  return!!result&&typeof result==='object'&&result.status==='confirmation_required'&&result.code==='EFF_LOW_BALANCE';
}

/** Formats the low-balance confirmation dialog title, body and button labels (C5). */
export function formatLowBalanceDialog(result,modelName){
  const threshold=isPos(result?.threshold)?result.threshold:500;
  const source=effSourceName(result?.source)||'账户';
  const balance=isNum(result?.balance)?formatBalanceAmount(result.balance):'未知';
  const model=modelName||result?.modelName||result?.modelKey||'当前模型';
  return{
    title:`余额低于 ${formatBalanceAmount(threshold)}`,
    body:`${source} 余额只剩 ${balance} 积分。仍要用 ${model} 发送吗？`,
    cancelText:'取消',
    confirmText:'仍然发送'
  };
}

/** Turn-end estimated credits segment: only shown when actual reported credits are absent (C6). */
export function formatTurnEstimatedCredits(reportedCredits,estimatedCredits){
  if(reportedCredits!=null||!isNonNeg(estimatedCredits))return'';
  return`≈估算 ${formatCredits(estimatedCredits)} 积分`;
}

const EFF_TOOLTIPS={
  calls:'每请求调用数：平均每次主请求发出的工具调用次数，越高说明合并度越好。',
  singleEdit:'连续单改：相邻两次主回复都只做单次编辑的比例，超过 30% 时标为琥珀色提醒。',
  avgContext:'平均上下文：本会话主请求的平均输入上下文大小（含缓存）。',
  maxContext:'峰值：本会话单次主请求达到的最大输入上下文。',
  credits:'估算积分：按模型倍率和当前费率估算的会话总消耗及平均每请求消耗。',
  nudges:'提示次数：检测到连续单次操作或重复失败时，向模型注入合并提醒的次数。',
  truncated:'截断字数：超大工具结果省略中间内容后累计省下的字符数。'
};

/** Formats the session efficiency line shown below the session total row (C6). */
export function formatEfficiencyLine(stats){
  if(!stats||typeof stats!=='object')return null;
  const segments=[];
  if(isNum(stats.avgCallsPerMainRequest)){
    segments.push({key:'calls',text:`每请求 ${stats.avgCallsPerMainRequest.toFixed(1)} 个调用`,warn:false});
  }
  if(isNum(stats.consecutiveSingleEditRatio)){
    segments.push({
      key:'singleEdit',
      text:`连续单改 ${Math.round(stats.consecutiveSingleEditRatio*100)}%`,
      warn:stats.consecutiveSingleEditRatio>0.3
    });
  }
  if(isNonNeg(stats.avgContextTokens)){
    segments.push({key:'avgContext',text:`平均上下文 ${compactTokens(stats.avgContextTokens)}`,warn:false});
  }
  if(isNonNeg(stats.maxContextTokens)){
    segments.push({key:'maxContext',text:`峰值 ${compactTokens(stats.maxContextTokens)}`,warn:false});
  }
  if(isNonNeg(stats.estimatedCredits)){
    const per=isNonNeg(stats.creditsPerRequest)?`（${formatCredits(stats.creditsPerRequest)}/请求）`:'';
    segments.push({key:'credits',text:`估算 ${formatCredits(stats.estimatedCredits)} 积分${per}`,warn:false});
  }
  if(isPos(stats.nudgeCount)){
    segments.push({key:'nudges',text:`提示 ${Math.round(stats.nudgeCount)} 次`,warn:false});
  }
  if(isPos(stats.truncatedChars)){
    segments.push({key:'truncated',text:`截断 ${compactTokens(stats.truncatedChars)} 字`,warn:false});
  }
  if(!segments.length)return null;
  const text=segments.map(s=>s.text).join(' · ');
  const tooltip=segments.map(s=>EFF_TOOLTIPS[s.key]).join('\n');
  return{segments,text,fullText:`效率 ${text}`,tooltip};
}

/** Maps EFF IPC error codes to user-facing messages. */
export function effErrorMessage(error,context=''){
  const code=error?.code;
  if(code==='EFF_SESSION_BUSY'){
    return context==='continue'?'上一轮还在收尾，稍后再点':'运行中不能改额度，本轮结束后再改';
  }
  if(code==='EFF_RESUME_UNAVAILABLE')return'这个会话的上下文已经续不上，请新开会话';
  if(code==='EFF_BUDGET_REQUIRED')return'这个模型倍率较高，必须设预算';
  return error?.message||'操作失败';
}
