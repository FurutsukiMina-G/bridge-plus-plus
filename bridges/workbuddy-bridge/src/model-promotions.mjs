// Only retain public pricing metadata for this exact model. Never copy the
// account, other agent configuration or UI actions from /v3/config.
export function workbuddyOffers(id,promotions){
  const offers=[];
  if(!Array.isArray(promotions)||id.endsWith('-paid'))return offers;
  for(const p of promotions){
    if(p?.enabled!==true||p.kind!=='discount'||p.discount?.factor!==0||!Array.isArray(p.modelIds)||!p.modelIds.includes(id))continue;
    if(typeof p.id!=='string'||!/^[-a-z0-9._]{1,128}$/i.test(p.id))continue;
    const {validFrom,validUntil,timezone}=p.schedule??{};
    if(![validFrom,validUntil].every(d=>typeof d==='string'&&/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(d)&&Number.isFinite(Date.parse(d))))continue;
    if(Date.parse(validFrom)>=Date.parse(validUntil)||typeof timezone!=='string')continue;
    const conditions=p.matchers??[];
    if(!Array.isArray(conditions))continue;
    const ranges=[];
    let quotaLimited=false;
    const supported=conditions.every(rule=>{
      if(!rule||Object.keys(rule).length!==1)return false;
      if(rule.limit_authorized===false){quotaLimited=true;return true;}
      const {start,end}=rule.date_range??{};
      if(![start,end].every(d=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d))||start>end)return false;
      ranges.push({start,end});return true;
    });
    if(!supported)continue;
    offers.push({id:p.id,modelId:id,factor:0,validFrom,validUntil,timezone,ranges,quotaLimited,priority:Number.isFinite(p.priority)?p.priority:0});
  }
  return offers.sort((a,b)=>b.priority-a.priority);
}
export function activeWorkbuddyOffer(model,at=Date.now()){
  const now=new Date(at);
  if(!Array.isArray(model?.modelPromotions)||!Number.isFinite(now.getTime())||model.id.endsWith('-paid'))return null;
  return model.modelPromotions.find(p=>{
    if(p?.modelId!==model.id||p.factor!==0||!(Date.parse(p.validFrom)<=now.getTime()&&now.getTime()<Date.parse(p.validUntil)))return false;
    try{
      const today=new Intl.DateTimeFormat('sv-SE',{timeZone:p.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
      return p.ranges.every(({start,end})=>start<=today&&today<=end);
    }catch{return false;}
  })??null;
}

// The SDK can label an answer with a free tier suffix (observed on Hy4.1).
// Bind only to the exact selection and a current zero-rate catalog record.
// A JSON caller cannot supply the symbol or turn a paid model into a free one.
const responseAlias=Symbol('verified WorkBuddy response identity');
const freeModels=new Map([['hy4.1-flash','Hy4.1 flash'],['deepseek-v4.1-flash','DeepSeek-V4.1-Flash'],['glm-5.3-flash','GLM-5.3-Flash']]);
export function bindVerifiedResponse(request,live,at=Date.now()){
  if(!live||request.model!==live.id||!freeModels.has(live.id)||freeModels.get(live.id)!==live.name)return;
  if(live.creditMultiplier===0||activeWorkbuddyOffer(live,at))request[responseAlias]=live.id+'-free';
}
export function isVerifiedFreeResponse(model,request){return model===request.model+'-free'&&request[responseAlias]===model;}
