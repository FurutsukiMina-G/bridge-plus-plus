import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {GO_BASE,goSessionHeaders} from './opencode-login.mjs';
import {fingerprint,modelKey} from '../core/catalog.mjs';

export const directSource=id=>id==='opencode'||id==='openai';
const bases={go:GO_BASE,free:'https://opencode.ai/inference/openai/v1'};
const positive=n=>Number.isSafeInteger(n)&&n>0?n:null;
const validId=id=>typeof id==='string'&&id.length>0&&id.length<=512&&!/[\s\x00-\x1f\x7f]/.test(id);
export function apiBase(value){
  let url;
  try{if(typeof value!=='string'||value.length>2048)throw new Error();url=new URL(value);}catch{throw new Error('请填写完整的 API Base URL，通常以 /v1 结尾');}
  if(url.username||url.password||/[?#]/.test(value)||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
    throw new Error('仅允许 HTTPS 或本机 HTTP 地址，请勿在地址中填写凭据、查询参数或片段');
  return url.href.replace(/\/+$/,'').replace(/\/(?:chat\/completions|models)$/,'');
}
export function compatibleModel(raw,tier,baseURL){
  if(!validId(raw?.id)||raw.type&&raw.type!=='chat'&&raw.type!=='model')return null;
  const native=tier!=='custom',source=native?'opencode':'openai';
  if(native&&(!raw.api?.['chat-completions']||(tier==='free')!==raw.id.endsWith('-free')))return null;
  const name=(typeof raw.name==='string'&&raw.name)||raw.id;
  const context=positive(raw.limit?.context??raw.context_window??raw.context_length??raw.max_context_length);
  const maxOutputTokens=positive(raw.limit?.output??raw.max_output_tokens??raw.max_completion_tokens);
  const capabilities=raw.capabilities,efforts=capabilities?.reasoning?.effort??raw.reasoning_efforts;
  const reasoning=Array.isArray(efforts)?[...new Set(efforts.filter(e=>typeof e==='string'&&/^[a-z0-9_-]{1,32}$/i.test(e)))]:[];
  const tools=capabilities?.tools?.supported??raw.supports_tool_calls,inputs=raw.modalities?.input;
  const images=Array.isArray(inputs)?inputs.some(v=>/^image(\/|$)/.test(v)):typeof raw.supports_images==='boolean'?raw.supports_images:null;
  const id=raw.id,identity=fingerprint({source,tier,baseURL,id,name,canonical:raw.canonical_id,owner:raw.owned_by,revision:raw.revision??raw.version,context,maxOutputTokens,reasoning,tools,images});
  return {source,tier,...tier==='free'?{boundRuntime:'opencode'}:{},key:modelKey(source,native?tier+':'+id:id),id,name:native?(tier==='go'?'Go · ':'免费 · ')+name:name,enabled:true,
    identity,reasoning,defaultReasoning:null,tools:typeof tools==='boolean'?tools:null,images,maxOutputTokens,pricing:null,
    contexts:context?[{id:'native',kind:'native',tokens:context,label:'上游窗口'}]:[],contextMaximum:context,raw};
}
async function readCatalog(response,key){
  if(!response.ok)throw new Error('模型目录请求失败（HTTP '+response.status+'），请检查地址和密钥');
  const decoder=new TextDecoder();let text='',size=0;
  for await(const chunk of response.body){
    if((size+=chunk.length)>8*1024*1024)throw new Error('模型目录超过 8 MB');
    text+=decoder.decode(chunk,{stream:true});
  }
  text+=decoder.decode();
  let rows;try{rows=JSON.parse(text);}catch{throw new Error('模型目录不是有效 JSON，可手动填写模型 ID');}
  rows=rows?.data??rows?.models??rows;
  if(!Array.isArray(rows)||rows.length>10000)throw new Error('模型目录格式不支持，可手动填写模型 ID');
  // Never persist a reflected authorization value, even inside vendor metadata.
  const metadata=JSON.stringify(rows,(name,value)=>/^(?:api[-_]?key|authorization|password|secret|access[-_]?token|refresh[-_]?token|cookie)$/i.test(name)?undefined:value);
  return JSON.parse(metadata).map(row=>typeof row==='string'?{id:row}:row).filter(row=>!key||!JSON.stringify(row).includes(key));
}
const headers=key=>key?{authorization:'Bearer '+key}:{};
export class CompatibleSources {
  constructor({directory,vault,fetchImpl=fetch,env=process.env,goLogin=null}){
    Object.assign(this,{directory,vault,fetchImpl,env,goLogin});this.settings={};
  }
  async init(){
    const file=this.file=join(this.directory,'compatible.json');
    try{this.settings=JSON.parse(await readFile(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw new Error('模型源设置读取失败，未覆盖原配置');}
    return this;
  }
  view(){
    const {opencode={},openai={}}=this.settings;
    const mode=opencode.secret?'manual':this.env.OPENCODE_GO_API_KEY?'environment':'local';
    return {opencode:{hasKey:mode!=='local',mode,login:mode==='local'?this.goLogin?.view()??null:null},openai:{baseURL:openai.baseURL??'',modelIds:openai.modelIds??[],hasKey:!!openai.secret}};
  }
  async detectLogin(){
    if(this.view().opencode.mode==='local')await this.goLogin?.probe();
  }
  async configure(source,{baseURL,modelIds='',apiKey='',clearKey=false}){
    if(!directSource(source)||typeof apiKey!=='string'||apiKey.length>8192||/[\r\n\0]/.test(apiKey))throw new Error('模型源或密钥格式错误');
    const old=this.settings[source]??{},next={};
    if(source==='openai'){
      next.baseURL=apiBase(baseURL);
      if(typeof modelIds!=='string'||modelIds.length>16384)throw new Error('模型 ID 列表过长');
      next.modelIds=[...new Set(modelIds.split(/[,\s，]+/).filter(Boolean))];
      if(!next.modelIds.every(validId))throw new Error('模型 ID 无效');
    }
    if(apiKey.trim()){
      if(!await this.vault?.isAsyncEncryptionAvailable())throw new Error('系统密钥加密不可用，未保存');
      next.secret=(await this.vault.encryptStringAsync(apiKey.trim())).toString('base64');
    }else if(!clearKey&&next.baseURL===old.baseURL&&old.secret)next.secret=old.secret;
    const settings={...this.settings,[source]:next};
    await mkdir(this.directory,{recursive:true});
    const tmp=this.file+'.'+randomUUID();
    await writeFile(tmp,JSON.stringify(settings),{mode:0o600});
    await rename(tmp,this.file);
    this.settings=settings;
  }
  async connection(tier){
    const custom=tier==='custom',settings=this.settings[custom?'openai':'opencode']??{};
    const baseURL=custom?apiBase(settings.baseURL):bases[tier];
    if(!baseURL)throw new Error('未知 OpenCode 模型分组');
    let key='';
    if(tier!=='free'){
      try{key=settings.secret?(await this.vault.decryptStringAsync(Buffer.from(settings.secret,'base64'))).result:custom?'':this.env.OPENCODE_GO_API_KEY??'';}
      catch{throw new Error('系统无法解密该密钥，请在模型源设置中重新填写');}
    }
    return {key,baseURL};
  }
  async list(tier){
    // The public Go/free directories need neither a saved key nor OAuth material.
    const {key,baseURL}=tier==='custom'?await this.connection(tier):{key:'',baseURL:bases[tier]};
    if(!baseURL)throw new Error('未知 OpenCode 模型分组');
    const manual=tier==='custom'&&this.settings.openai.modelIds;
    let rows;
    if(manual?.length)rows=manual.map(id=>({id}));
    else {
      const response=await this.fetchImpl(baseURL+'/models',{headers:headers(key),redirect:'error',credentials:'omit',signal:AbortSignal.timeout(30000)});
      rows=await readCatalog(response,key);
    }
    const seen=new Set(),models=[];
    for(const row of rows){
      const model=compatibleModel(row,tier,baseURL);
      if(model&&!seen.has(model.key)){models.push(model);seen.add(model.key);}
    }
    return models;
  }
  async catalog(source){
    if(source==='openai')return this.list('custom');
    if(source!=='opencode')throw new Error('未知模型来源');
    const [results]=await Promise.all([Promise.allSettled([this.list('go'),this.list('free')]),this.detectLogin()]);
    const models=results.flatMap(row=>row.status==='fulfilled'?row.value:[]);
    if(!models.length)throw results.find(row=>row.status==='rejected')?.reason??new Error('OpenCode 未返回兼容模型');
    const missing=['Go','免费'].filter((_,i)=>!results[i].value?.length);
    this.warning=missing.length?missing.join('、')+'目录暂不可用，请稍后刷新':null;
    return models;
  }
  async complete(model,body,signal){
    if(model.tier==='free')throw new Error('免费模型仅在 OpenCode 原生运行环境中提供');
    const {baseURL,key}=await this.connection(model.tier);
    const current=compatibleModel(model.raw,model.tier,baseURL);
    if(!current||current.identity!==model.identity||current.id!==model.id||current.key!==model.key)throw new Error('模型源已变化，请刷新并重新选择模型');
    const local=model.tier==='go'&&!key;
    if(local&&!this.goLogin)throw new Error('请在本机 OpenCode 登录，或配置 Go API Key');
    const payload={model:model.id};
    for(const field of ['messages','tools','tool_choice','parallel_tool_calls','stream','stream_options','max_tokens','max_completion_tokens','reasoning_effort','response_format','temperature','top_p','stop','frequency_penalty','presence_penalty']){
      if(body[field]!=null)payload[field]=body[field];
    }
    if(!payload.stream)delete payload.stream_options;
    if(model.maxOutputTokens)for(const field of ['max_tokens','max_completion_tokens'])if(payload[field]>model.maxOutputTokens)payload[field]=model.maxOutputTokens;
    const response=local
      ?await this.goLogin.send(payload,{signal,fetchImpl:this.fetchImpl,session:body.bridge_scope})
      :await this.fetchImpl(baseURL+'/chat/completions',{method:'POST',headers:{...headers(key),...model.tier==='go'?goSessionHeaders(body.bridge_scope):{},'content-type':'application/json'},body:JSON.stringify(payload),signal,redirect:'error',credentials:'omit'});
    if(!response.ok){
      // Do not forward untrusted HTML, proxy credentials or a reflected Authorization header.
      await response.body?.cancel().catch(()=>{});
      const status=response.status,message=local&&[401,403].includes(status)?'OpenCode Go 登录不可用，请在本机确认账号和套餐后刷新模型源':({401:'模型源密钥无效或已失效',403:'无权使用所选模型',404:'模型或接口不存在',429:'达到模型源的请求或用量限制'})[status]??'模型源拒绝了请求';
      return {response:Response.json({error:{message:message+'（HTTP '+status+'）',code:'upstream_http_'+status,automatic_retry:false}},{status}),key};
    }
    return {response,key};
  }
}
