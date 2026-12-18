/* Pure formatting and state helpers for session budget, preflight estimates,
 * rate alerts, low-balance confirmations and efficiency statistics. */
import {compactTokens} from './tokens.js';

const SOURCE_LABELS={workbuddy:'WorkBuddy',qoder:'Qoder',antigravity:'Antigravity'};

const isNum=v=>typeof v==='number'&&Number.isFinite(v);
const isNonNeg=v=>isNum(v)&&v>=0;
const isPos=v=>isNum(v)&&v>0;

const CREDIT_BASIS_LABELS={
  actual:['实扣','已按实扣计入'],
  actual_plus_estimate:['实扣+待结','已确认实扣 + 待结算估算'],
  estimate:['估算','暂按估算计入'],
  reported:['实报','按上游实报计入'],
  free:['免费','明确免费'],
  unknown:['未知','费用暂不可确定']
};
/** Maps a CreditBasis enum to its short label or detailed explanation. */
export function formatCreditBasis(basis,{detailed=false}={}){
  const pair=CREDIT_BASIS_LABELS[basis];
  return pair?pair[detailed?1:0]:'';
}
const CREDIT_REASONS={
  no_anchor:['缺少起始余额，暂按估算','无起始余额'],
  balance_unavailable:['暂时无法读取余额，暂按估算','余额不可用'],
  stale_balance:['余额快照已过期，暂按估算','余额已过期'],
  settlement_pending:['余额通常延迟 1–3 分钟结算','待结算'],
  concurrent_sessions:['同源有其他会话在运行，无法区分实扣','同源多会话'],
  previous_session_pending:['上一会话可能仍有待结算费用，暂按估算','上会话待结算'],
  unattributed_request:['有无法归属的同源请求，暂按估算','有未归属请求'],
  native_activity:['检测到原生客户端活动，无法区分实扣','有原生客户端活动'],
  account_changed:['账号、套餐或签到状态变化，当前区间无法对账','账号或套餐变化'],
  balance_increased:['余额增加，当前区间无法对账','余额有增加'],
  non_monotonic_snapshot:['余额时间顺序异常，暂按估算','余额时间异常'],
  mixed_turns:['这段余额覆盖多轮，仅提供会话级实扣','多轮合并结算'],
  mixed_segments:['余额跨越预算段，暂按估算','跨预算段'],
  process_restart:['重启期间的余额变化无法归属，暂按估算','重启中断对账'],
  legacy_history:['历史记录缺少对账数据，暂按估算','历史无对账'],
  unpriced_usage:['部分请求缺少有效计价信息','部分无法计价'],
  unsupported_source:['该来源不支持会话余额对账','不支持对账']
};
/** Maps a CreditReason enum to its full or short Chinese explanation. */
export function formatCreditReason(reason,{short=false}={}){
  const pair=CREDIT_REASONS[reason];
  return pair?pair[short?1:0]:'';
}
const IMPUTATION_REASONS={
  reasoning_unknown:'思考用量未知',
  synthetic:'有请求被切断',
  prompt_unknown:'输入用量未知',
  completion_unknown:'输出用量未知',
  partial_attempts:'部分重试缺少用量'
};
/** Joins deduplicated imputation reason labels. */
export function formatImputationReasons(reasons){
  if(!Array.isArray(reasons))return'';
  const seen=[];
  for(const r of reasons){const text=IMPUTATION_REASONS[r];if(text&&!seen.includes(text))seen.push(text);}
  return seen.join('、');
}
/** True when a CreditsView/BudgetView/preflight estimate uses uncalibrated pricing. */
export function isUncalibrated(obj){
  if(obj?.calibration==='uncalibrated')return true;
  return obj?.calibration==='mixed'&&Array.isArray(obj.uncalibratedModelKeys)&&obj.uncalibratedModelKeys.length>0;
}
const DISCREPANCY_CAUSES={
  actual_higher:'实扣明显高于估算，可能原因：该模型缓存命中价或输出价与当前参数不同、思考用量未上报，或存在被切断的请求。',
  estimate_higher:'估算明显高于实扣，可能原因：模型实际折扣更高、思考用量已包含在输出中，或部分中断请求未扣费。'
};
/** Describes a >1.5x actual/estimate discrepancy for chips, menus and efficiency rows. */
export function formatDiscrepancyNote(obj){
  if(obj?.discrepancyWarning!==true)return{warn:false,tone:'normal',shortText:'',detailText:'',causeText:''};
  let direction=obj.discrepancyDirection;
  if(direction!=='actual_higher'&&direction!=='estimate_higher'){
    const actual=obj.actualCredits??obj.observedCredits,est=obj.estimatedCredits;
    direction=isNum(actual)&&isNum(est)&&actual<est?'estimate_higher':'actual_higher';
  }
  const ratio=isPos(obj.discrepancyRatio)?obj.discrepancyRatio:null;
  let tone,shortText;
  if(direction==='estimate_higher'){
    tone='warn';
    shortText=ratio!=null?`估算高于实扣 ${ratio.toFixed(1)}倍`:'实扣低于估算';
  }else{
    tone='danger';
    shortText=ratio!=null?`实扣高于估算 ${ratio.toFixed(1)}倍`:'实扣高于估算';
  }
  const detailText=isNonNeg(obj.comparisonEstimatedCredits)&&isNonNeg(obj.comparisonActualCredits)
    ?`同范围估算 ${formatCredits(obj.comparisonEstimatedCredits)} · 实扣 ${formatCredits(obj.comparisonActualCredits)}`:'';
  return{warn:true,tone,shortText,detailText,causeText:DISCREPANCY_CAUSES[direction]};
}
function creditTagParts(c){
  const hasImp=c?.hasImputation===true,uncal=isUncalibrated(c);
  return{hasImp,uncal,tags:[...(hasImp?['含估计']:[]),...(uncal?['未校准']:[])]};
}
function estimateTitleLine(c,est){
  if(!isNonNeg(est))return'';
  const tags=creditTagParts(c).tags.join('·');
  return`估算：${formatCredits(est)} 积分${tags?`（${tags}）`:''}`;
}
function actualTitleLines(c){
  const lines=[],reasonText=formatCreditReason(c?.reason),recon=c?.reconciliation,actual=c?.actualCredits;
  if(recon==='settled'){
    if(isNum(actual))lines.push(`实扣：${formatCredits(actual)} 积分（已结算）`);
    if(reasonText)lines.push(reasonText);
  }else if(recon==='pending'){
    const observed=c?.observedCredits,pending=c?.pendingCredits;
    if(isNonNeg(observed))lines.push(`已观察实扣：${formatCredits(observed)} 积分${isNonNeg(pending)?`，待结算约 ${formatCredits(pending)} 积分`:''}`);
    else lines.push('实扣：待结算');
    lines.push(reasonText||'余额通常延迟 1–3 分钟结算');
  }else if(recon==='partial'){
    const unrec=c?.unreconciledCredits;
    lines.push(`实扣：已确认 ${isNonNeg(actual)?`${formatCredits(actual)} 积分`:'未知'}${isNonNeg(unrec)?` · 未对账约 ${formatCredits(unrec)} 积分`:''}`);
    if(reasonText)lines.push(reasonText);
  }else if(recon==='unavailable'){
    lines.push(`实扣：暂不可用${reasonText?`（${reasonText}）`:''}`);
  }else if(recon==='not_applicable'){
    const label=c?.basis==='reported'?'上游实报':c?.basis==='free'?'明确免费':(reasonText||'该来源不支持会话余额对账');
    lines.push(`实扣：不适用（${label}）`);
  }else{
    if(isNonNeg(actual))lines.push(`实扣：${formatCredits(actual)} 积分`);
    else lines.push(`实扣：暂不可用${reasonText?`（${reasonText}）`:''}`);
  }
  return lines;
}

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
export function formatBudgetChip({mode='new',preflightBudget=null,preflightEstimate=null,draftBudget=undefined,budget=null}={}){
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
    let title=hasCredits
      ?`本段额度 ${formatBudgetNumber(credits)} 积分${required?'（高倍率模型必设）':''}，点击调整`
      :'未设预算，点击设置每段额度';
    if(isUncalibrated(preflightEstimate))title+='\n当前模型单价未校准';
    return{visible:true,text,tone:'normal',progress:null,required,accentBorder:required,title,limitCredits:hasCredits?credits:null,spentCredits:0,remainingCredits:hasCredits?credits:null};
  }

  if(!budget||budget.state==='unsupported'){
    return{visible:false,text:'',tone:'normal',progress:null,required:false,accentBorder:false,title:'',limitCredits:null,spentCredits:null,remainingCredits:null};
  }
  const required=budget.required===true;
  if(budget.version!==2){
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

  const uncalibrated=isUncalibrated(budget),hasImp=budget.hasImputation===true;
  const disc=formatDiscrepancyNote(budget);
  const basisLabel=formatCreditBasis(budget.basis),basisDetail=formatCreditBasis(budget.basis,{detailed:true});
  const unknown=isPos(budget.coverage?.unknownRequests)?Math.round(budget.coverage.unknownRequests):0;
  if(budget.state==='unset'){
    const text=disc.warn?'预算 不限 · 实扣偏差':'预算 不限';
    const tone=disc.warn?(disc.tone==='danger'?'red':'amber'):'normal';
    const lines=['当前会话未设预算，点击设置每段额度'];
    const estLine=estimateTitleLine(budget,budget.estimatedCredits);
    if(estLine)lines.push(estLine);
    const hasActual=isNonNeg(budget.actualCredits)||isNonNeg(budget.observedCredits)||budget.reconciliation;
    if(hasActual){
      const pseudo={...budget,reconciliation:budget.reconciliation??(isNonNeg(budget.actualCredits)?'settled':'unavailable')};
      lines.push(...actualTitleLines(pseudo));
    }
    if(disc.warn)lines.push('提示：实扣与估算相差超过 1.5 倍，点击查看详情');
    return{visible:true,text,tone,progress:null,required,accentBorder:false,title:lines.join('\n'),limitCredits:null,spentCredits:null,remainingCredits:null,
      basisLabel,reconciliation:budget.reconciliation??null,discrepancyWarning:disc.warn,uncalibrated,hasImputation:hasImp};
  }

  const limit=isPos(budget.limitCredits)?budget.limitCredits:(isPos(budget.grantedCredits)?budget.grantedCredits:null);
  const used=isNonNeg(budget.segmentUsedCredits)?budget.segmentUsedCredits:null;
  const remaining=budget.state==='exhausted'?0:(isNonNeg(budget.remainingCredits)?budget.remainingCredits:(limit!=null&&used!=null?Math.max(0,limit-used):null));
  let text;
  if(budget.state==='exhausted'){
    text=limit!=null&&used!=null?`预算已用完 · ${formatCredits(used)} / ${formatBudgetNumber(limit)}${basisLabel?`（${basisLabel}）`:''}`:'预算已用完';
  }else if(used==null){
    text=limit!=null?`已用 未知 / ${formatBudgetNumber(limit)}`:'已用 未知';
  }else{
    let paren=basisLabel;
    if(budget.basis==='estimate'||budget.basis==='actual_plus_estimate'){
      const suffix=[uncalibrated?'未校准':'',hasImp?'含估计':''].filter(Boolean).join('·');
      if(suffix)paren=paren?`${paren} · ${suffix}`:suffix;
    }
    const base=limit!=null?`已用 ${formatCredits(used)} / ${formatBudgetNumber(limit)}${paren?`（${paren}）`:''}`:`已用 ${formatCredits(used)}${paren?`（${paren}）`:''}`;
    text=disc.warn?`${base} · 偏差大`:base;
  }

  let tone,progress;
  if(budget.state==='exhausted'){
    tone='red';progress=1;
  }else{
    const ratio=limit&&used!=null?used/limit:null;
    progress=ratio!=null?Math.max(0,Math.min(1,ratio)):null;
    tone=(ratio!=null&&ratio>=1)?'red':disc.tone==='danger'?'red':((ratio!=null&&ratio>=0.8)||disc.tone==='warn')?'amber':'normal';
  }

  const lines=[];
  lines.push(limit!=null
    ?`本段额度 ${formatBudgetNumber(limit)} 积分 · 预算已计 ${used!=null?formatCredits(used):'未知'}${basisDetail?`（${basisDetail}）`:''} · 剩余 ${remaining!=null?formatCredits(remaining):'未知'}`
    :`预算已计 ${used!=null?formatCredits(used):'未知'}${basisDetail?`（${basisDetail}）`:''}`);
  const estLine=estimateTitleLine(budget,budget.estimatedCredits);
  if(estLine)lines.push(estLine);
  lines.push(...actualTitleLines(budget));
  if(disc.warn)lines.push('提示：实扣与估算相差超过 1.5 倍，点击查看详情');
  if(unknown>0)lines.push(`有 ${unknown} 个请求缺少真实用量`);
  return{visible:true,text,tone,progress,required,accentBorder:false,title:lines.join('\n'),limitCredits:limit,spentCredits:used,remainingCredits:remaining,
    basisLabel,reconciliation:budget.reconciliation??null,discrepancyWarning:disc.warn,uncalibrated,hasImputation:hasImp};
}

/** Formats the one-line new-session preflight estimate and balance under the controls (C2). */
export function formatPreflightLine(preflight){
  if(!preflight||preflight.needsModelSelection)return'';
  const parts=[];
  const est=preflight.estimate;
  const estTags=[];
  if(est?.hasImputation===true)estTags.push('含估计');
  if(isUncalibrated(est))estTags.push('未校准');
  if(est?.status==='ok'&&isNonNeg(est.lowCredits)&&isNonNeg(est.highCredits)){
    const low=formatCredits(est.lowCredits),high=formatCredits(est.highCredits);
    const range=low===high?low:`${low}–${high}`;
    const samples=isPos(est.samples)?Math.round(est.samples):null;
    const basis=est.basis==='tier'?'同价位':'同模型同环境';
    const inner=[...(samples!=null?[`${basis} ${samples} 轮`]:[]),...estTags].join(' · ');
    const note=inner?`（${inner}）`:'';
    parts.push(`预计每轮 ${range} 积分${note}`);
  }else if(est?.status==='no_data'){
    parts.push(isUncalibrated(est)?'暂无历史可预估（单价未校准）':'暂无历史可预估');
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

/** Builds the compact reconciliation summary block shown at the top of the existing-session budget menu. */
export function formatBudgetMenuSummary(budget,sessionCredits=null){
  const hasBudget=budget&&typeof budget==='object'&&budget.version===2;
  const hasCredits=sessionCredits&&typeof sessionCredits==='object'&&sessionCredits.version===2;
  if(!hasBudget&&!hasCredits)return null;
  const b=budget??{};
  let usedLine=null;
  if(b.state&&b.state!=='unset'){
    const limit=isPos(b.limitCredits)?b.limitCredits:(isPos(b.grantedCredits)?b.grantedCredits:null);
    const used=isNonNeg(b.segmentUsedCredits)?b.segmentUsedCredits:null;
    if(used!=null&&limit!=null)usedLine=`${formatCredits(used)} / ${formatBudgetNumber(limit)} 积分`;
    else if(used!=null)usedLine=`${formatCredits(used)} 积分`;
  }
  const basisLabel=formatCreditBasis(b.basis??sessionCredits?.basis);
  const est=isNonNeg(b.estimatedCredits)?b.estimatedCredits:(isNonNeg(sessionCredits?.estimatedCredits)?sessionCredits.estimatedCredits:null);
  const estimateText=est!=null?`${formatCredits(est)} 积分`:null;
  const uncal=isUncalibrated(b)||isUncalibrated(sessionCredits);
  const hasImp=b.hasImputation===true||sessionCredits?.hasImputation===true;
  const estimateTags=[...(hasImp?['含估计']:[]),...(uncal?['未校准']:[])];
  const recon=b.reconciliation??sessionCredits?.reconciliation??null;
  const reasonText=formatCreditReason(b.reason??sessionCredits?.reason);
  let actualText='暂不可用',actualNote='';
  if(recon==='settled'){
    const actual=b.actualCredits??sessionCredits?.actualCredits;
    actualText=isNonNeg(actual)?`${formatCredits(actual)} 积分（已结算）`:'暂不可用';
    actualNote=reasonText;
  }else if(recon==='pending'){
    const observed=b.observedCredits??sessionCredits?.observedCredits,pending=b.pendingCredits??sessionCredits?.pendingCredits;
    if(isNonNeg(observed)){
      actualText=`已观察 ${formatCredits(observed)} 积分${isNonNeg(pending)?` · 待结算约 ${formatCredits(pending)} 积分`:''}`;
      actualNote=reasonText;
    }else{
      actualText='待结算';
      actualNote=reasonText||'余额通常延迟 1–3 分钟结算';
    }
  }else if(recon==='partial'){
    const actual=b.actualCredits??sessionCredits?.actualCredits,unrec=b.unreconciledCredits??sessionCredits?.unreconciledCredits;
    actualText=`已确认 ${isNonNeg(actual)?`${formatCredits(actual)} 积分`:'未知'}${isNonNeg(unrec)?` · 未对账约 ${formatCredits(unrec)} 积分`:''}`;
    actualNote=reasonText;
  }else if(recon==='unavailable'){
    actualText='暂不可用';
    actualNote=reasonText;
  }else if(recon==='not_applicable'){
    actualText='不适用';
    actualNote=reasonText||'该来源不支持会话余额对账';
  }else{
    const actual=b.actualCredits??sessionCredits?.actualCredits;
    actualText=isNonNeg(actual)?`${formatCredits(actual)} 积分`:'暂不可用';
    actualNote=reasonText;
  }
  let discrepancy=formatDiscrepancyNote(b);
  if(hasCredits&&(sessionCredits.discrepancyWarning===true||(isNonNeg(sessionCredits.comparisonEstimatedCredits)&&isNonNeg(sessionCredits.comparisonActualCredits)))){
    discrepancy=formatDiscrepancyNote(sessionCredits);
  }
  return{usedLine,basisLabel,estimateText,estimateTags,actualText,actualNote,discrepancy,showScopeFoot:recon!=='not_applicable'};
}
/** Formats the exhausted-budget banner copy and continue button label (C3). */
export function formatBudgetExhaustedBanner(budget){
  if(!budget||budget.state!=='exhausted')return{visible:false,text:'',continueLabel:'',limitCredits:null,tone:'normal'};
  const limit=isPos(budget.limitCredits)?budget.limitCredits:(isPos(budget.grantedCredits)?budget.grantedCredits:null);
  const limitText=limit!=null?formatBudgetNumber(limit):null;
  const continueLabel=limitText?`继续（再给 ${limitText}）`:'继续';
  if(budget.version!==2){
    return{
      visible:true,
      text:limitText?`本段预算 ${limitText} 积分已用完，本轮已停下。`:'本段预算已用完，本轮已停下。',
      continueLabel,
      limitCredits:limit,
      tone:'warn'
    };
  }
  const used=isNonNeg(budget.segmentUsedCredits)?formatCredits(budget.segmentUsedCredits):null;
  let inside='';
  if(budget.basis==='actual')inside=used!=null?`实扣 ${used} 积分`:'';
  else if(budget.basis==='actual_plus_estimate')inside=used!=null?`实扣+待结算共 ${used} 积分`:'';
  else if(budget.basis==='estimate'){
    if(used!=null){
      const tags=[...(budget.hasImputation===true?['，含估计']:[]),...(isUncalibrated(budget)?['，未校准']:[])];
      inside=`按估算 ${used} 积分${tags.join('')}`;
    }
  }else if(budget.basis==='reported')inside=used!=null?`上游实报 ${used} 积分`:'';
  else inside='当前费用未知';
  let text;
  if(limitText&&inside)text=`本段预算 ${limitText} 积分已用完（${inside}），本轮已停下。`;
  else if(limitText)text=`本段预算 ${limitText} 积分已用完，本轮已停下。`;
  else if(inside)text=`本段预算已用完（${inside}），本轮已停下。`;
  else text='本段预算已用完，本轮已停下。';
  if(budget.basis==='estimate'&&budget.reason){
    const reasonText=formatCreditReason(budget.reason);
    if(reasonText)text+=`实扣暂不可用：${reasonText}。`;
  }
  if(budget.discrepancyWarning===true)text+='实扣与估算相差超过 1.5 倍，请留意实际余额。';
  return{visible:true,text,continueLabel,limitCredits:limit,tone:'danger'};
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

/** Formats the turn-end credits segment from a version-2 CreditsView, falling back to the legacy estimate. */
export function formatTurnCreditsSegment(reportedCredits,estimatedCredits,turnCredits=null){
  if(turnCredits?.version!==2){
    if(reportedCredits!=null)return null;
    const text=formatTurnEstimatedCredits(reportedCredits,estimatedCredits);
    return text?{text,tone:'normal',title:''}:null;
  }
  const c=turnCredits;
  const est=isNonNeg(c.estimatedCredits)?c.estimatedCredits:(isNonNeg(estimatedCredits)?estimatedCredits:null);
  const tagParts=creditTagParts(c);
  const tagText=tagParts.tags.length?`（${tagParts.tags.join('·')}）`:'';
  const estText=est!=null?`估算 ${formatCredits(est)} 积分${tagText}`:'';
  const reasonText=formatCreditReason(c.reason);
  if(c.basis==='reported'){
    const reported=isNonNeg(c.reportedCredits)?c.reportedCredits:(isNonNeg(reportedCredits)?reportedCredits:null);
    if(reported!=null)return{text:`积分 ${formatCredits(reported)}`,tone:'normal',title:'上游按请求回报的实际扣分'};
  }
  if(c.basis==='free')return{text:'免费',tone:'normal',title:'本轮请求明确免费'};
  const recon=c.reconciliation;
  const disc=formatDiscrepancyNote(c);
  if(recon==='settled'){
    const actual=c.actualCredits;
    if(isNonNeg(actual)){
      const ratioSuffix=disc.warn&&isPos(c.discrepancyRatio)?`（${c.discrepancyRatio.toFixed(1)}倍）`:'';
      const text=[estText,`实扣 ${formatCredits(actual)}${ratioSuffix}`].filter(Boolean).join(' · ');
      const titleParts=[];
      if(est!=null)titleParts.push(`估算 ${formatCredits(est)} 积分${tagText}`);
      titleParts.push(`实扣 ${formatCredits(actual)} 积分（本会话独占窗口内的余额下降）`);
      if(disc.warn){if(disc.detailText)titleParts.push(disc.detailText);if(disc.causeText)titleParts.push(disc.causeText);}
      return{text,tone:disc.warn?disc.tone:'normal',title:titleParts.join('\n')};
    }
    return{text:[estText,'实扣不可用'].filter(Boolean).join(' · '),tone:'normal',title:reasonText||'实扣暂不可用'};
  }
  if(recon==='pending'){
    const observed=c.observedCredits;
    const text=isNonNeg(observed)
      ?[estText,`已观察实扣 ${formatCredits(observed)}（待结算）`].filter(Boolean).join(' · ')
      :[estText,'实扣待结算'].filter(Boolean).join(' · ');
    return{text,tone:'normal',title:reasonText||'余额通常延迟 1–3 分钟结算'};
  }
  if(recon==='partial'){
    const actual=c.actualCredits;
    const text=[estText,`已确认实扣 ${isNonNeg(actual)?formatCredits(actual):'未知'}（部分）`].filter(Boolean).join(' · ');
    const title=[`已确认实扣 ${isNonNeg(actual)?`${formatCredits(actual)} 积分`:'未知'}${isNonNeg(c.unreconciledCredits)?`，未对账约 ${formatCredits(c.unreconciledCredits)} 积分`:''}`,reasonText].filter(Boolean).join('\n');
    return{text,tone:'normal',title};
  }
  if(recon==='unavailable'){
    if(c.reason==='mixed_turns')return{text:estText,tone:'normal',title:'这段余额覆盖多轮，仅提供会话级实扣'};
    return{text:[estText,'实扣不可用'].filter(Boolean).join(' · '),tone:'normal',title:reasonText||'实扣不可用'};
  }
  if(recon==='not_applicable')return{text:estText||'不适用',tone:'normal',title:reasonText};
  if(isNonNeg(c.actualCredits)){
    const text=[estText,`实扣 ${formatCredits(c.actualCredits)}`].filter(Boolean).join(' · ');
    return{text,tone:disc.warn?disc.tone:'normal',title:disc.warn?[disc.detailText,disc.causeText].filter(Boolean).join('\n'):''};
  }
  return estText?{text:estText,tone:'normal',title:reasonText}:null;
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
  if(stats.credits?.version===2)return formatEfficiencyLineV2(stats);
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

function efficiencyActualText(c){
  const recon=c.reconciliation;
  if(recon==='settled')return isNonNeg(c.actualCredits)?`实扣 ${formatCredits(c.actualCredits)} 积分`:'实扣暂不可用';
  if(recon==='pending'){
    if(isNonNeg(c.observedCredits))return`已观察实扣 ${formatCredits(c.observedCredits)} 积分${isNonNeg(c.pendingCredits)?` · 待结算约 ${formatCredits(c.pendingCredits)}`:''}`;
    return'实扣待结算（1–3 分钟延迟）';
  }
  if(recon==='partial'){
    const actual=c.actualCredits,unrec=c.unreconciledCredits;
    return`已确认实扣 ${isNonNeg(actual)?`${formatCredits(actual)} 积分`:'未知'}${isNonNeg(unrec)?` · 未对账约 ${formatCredits(unrec)}`:''}`;
  }
  if(recon==='unavailable')return`实扣暂不可用（${formatCreditReason(c.reason,{short:true})||'原因未知'}）`;
  if(recon==='not_applicable'){
    if(c.basis==='reported'&&isNonNeg(c.reportedCredits)){
      const per=c.totalRequests>0?`（${formatCredits(c.reportedCredits/c.totalRequests)}/请求）`:'';
      return`上游实报 ${formatCredits(c.reportedCredits)} 积分${per}`;
    }
    if(c.basis==='free')return'免费';
    return'实扣不可用（不支持对账）';
  }
  return'实扣暂不可用（原因未知）';
}
function efficiencyActualTip(c){
  const recon=c.reconciliation;
  if(recon==='settled')return'实扣：本会话独占窗口内的余额下降，仅覆盖 Bridge++ 可观测活动。';
  if(recon==='pending')return isNonNeg(c.observedCredits)?'实扣为本会话独占窗口内的余额下降，余额通常延迟 1–3 分钟结算。':'余额通常延迟 1–3 分钟结算。';
  if(recon==='partial')return['已确认实扣为本会话独占窗口内的余额下降，未对账部分仍为估算。',formatCreditReason(c.reason)].filter(Boolean).join('\n');
  if(recon==='unavailable')return formatCreditReason(c.reason)||'实扣暂不可用。';
  if(recon==='not_applicable')return c.basis==='reported'?'上游按请求回报的实际扣分':c.basis==='free'?'本轮请求明确免费':(formatCreditReason(c.reason)||'该来源不支持会话余额对账');
  return formatCreditReason(c.reason)||'实扣暂不可用。';
}
function formatEfficiencyLineV2(stats){
  const c=stats.credits,segments=[];
  const push=(key,text,warn=false,tone=warn?'warn':'normal')=>segments.push({key,text,warn,tone});
  if(isNum(stats.avgCallsPerMainRequest))push('calls',`每请求 ${stats.avgCallsPerMainRequest.toFixed(1)} 个调用`);
  if(isNum(stats.consecutiveSingleEditRatio))push('singleEdit',`连续单改 ${Math.round(stats.consecutiveSingleEditRatio*100)}%`,stats.consecutiveSingleEditRatio>0.3);
  if(isNonNeg(stats.avgContextTokens))push('avgContext',`平均上下文 ${compactTokens(stats.avgContextTokens)}`);
  if(isNonNeg(stats.maxContextTokens))push('maxContext',`峰值 ${compactTokens(stats.maxContextTokens)}`);
  if(c.basis!=='reported'&&c.basis!=='free'&&isNonNeg(c.estimatedCredits)){
    const inner=[];
    if(c.totalRequests>0)inner.push(`${formatCredits(c.estimatedCredits/c.totalRequests)}/请求`);
    if(c.hasImputation===true)inner.push('含估计');
    if(isUncalibrated(c))inner.push('未校准');
    push('creditsEstimate',`估算 ${formatCredits(c.estimatedCredits)} 积分${inner.length?`（${inner.join(' · ')}）`:''}`);
  }
  push('creditsActual',efficiencyActualText(c));
  const disc=formatDiscrepancyNote(c);
  if(c.discrepancyWarning===true&&disc.warn)push('creditsDiscrepancy',disc.shortText,true,disc.tone);
  if(isPos(stats.nudgeCount))push('nudges',`提示 ${Math.round(stats.nudgeCount)} 次`);
  if(isPos(stats.truncatedChars))push('truncated',`截断 ${compactTokens(stats.truncatedChars)} 字`);
  if(!segments.length)return null;
  const text=segments.map(s=>s.text).join(' · ');
  const tips=segments.map(s=>{
    if(s.key==='creditsEstimate')return'估算积分：按模型倍率和当前费率估算的会话总消耗，含估计/未校准时仅供参考。';
    if(s.key==='creditsActual')return efficiencyActualTip(c);
    if(s.key==='creditsDiscrepancy')return[disc.detailText,disc.causeText].filter(Boolean).join('\n');
    return EFF_TOOLTIPS[s.key];
  }).filter(Boolean);
  return{segments,text,fullText:`效率 ${text}`,tooltip:tips.join('\n')};
}
/** Maps top-bar balance state and hints from the active session credits view. */
export function formatTopBalanceMeta(account,source,sessionCredits=null,nowMs=Date.now()){
  const fetchedMs=Date.parse(account?.fetchedAt??'');
  const expired=!!sessionCredits&&Number.isFinite(fetchedMs)&&nowMs-fetchedMs>=300000;
  const stale=!!account?.error||expired;
  const tips=[];
  if(expired)tips.push('余额已超过 5 分钟未更新，点击可手动刷新');
  if(sessionCredits?.reconciliation==='pending')tips.push('当前会话有待结算费用，余额通常延迟 1–3 分钟更新');
  if(sessionCredits?.reason==='concurrent_sessions')tips.push('当前同源有多个会话运行，余额变动无法归属单一会话');
  return{stale,extraTip:tips.join('\n')};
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
