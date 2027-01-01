import {activeWorkbuddyOffer} from '../../bridges/workbuddy-bridge/src/model-promotions.mjs';
/** Bounded reuse of a verified directory, with one network request per concurrent refresh. */
export class CatalogVerifier {
  constructor(load,{ttlMs=600000,now=Date.now}={}){Object.assign(this,{load,ttlMs,now});this.value=null;this.expires=0;this.pending=null;}
  invalidate(){this.expires=0;this.value=null;}
  async verify(id,name,{requireFree=false,offerId=null}={}){
    if(requireFree||offerId||!this.value||this.now()>=this.expires){
      if(!this.pending)this.pending=Promise.resolve().then(()=>this.load()).then(value=>{this.value=value;this.expires=this.now()+this.ttlMs;return value;}).finally(()=>{this.pending=null;});
      await this.pending;
    }
    const matches=this.value.filter(m=>m.id===id);
    if(matches.length!==1||matches[0].name!==name)throw new Error('WorkBuddy model identity changed; refresh the source and reconfirm the model');
    if(offerId&&activeWorkbuddyOffer(matches[0],this.now())?.id!==offerId)throw new Error('WorkBuddy 限免已失效或无法确认，本次未发送。请刷新并重新选择模型。');
    if(requireFree&&!offerId&&matches[0].creditMultiplier!==0)throw new Error('WorkBuddy 未确认该模型仍为免费，已停止发送。请刷新模型源并重新选择。');
    if((requireFree||offerId)&&this.value.some(m=>m.id===id+'-free'))
      throw new Error('WorkBuddy 同时列出了两个免费模型标识，请刷新并重新确认。');
    return matches[0];
  }
}
