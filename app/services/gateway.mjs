import {OpenCodeLoginError} from './opencode-login.mjs';
import {directSource} from './compatible-sources.mjs';
import {createServer} from 'node:http';
import {randomBytes,randomUUID,timingSafeEqual,createHash} from 'node:crypto';
import {ROOT} from './providers.mjs';
import {join} from 'node:path';
import {responsesRoute} from './responses.mjs';
import {recordCodexBaseInstructionsForSession} from './codex-config.mjs';
import {anthropicError,anthropicMessagesRoute,writeAnthropicMessage} from './anthropic-messages.mjs';
import {once} from 'node:events';
import {Agent} from 'undici';
import {BridgeWorkers} from './bridge-workers.mjs';
import {validateSelection} from '../core/catalog.mjs';
import {getRequestEconomy,rewriteRequest,replyEconomy} from './request-economy.mjs';
import {bridgePromptConfig} from './runtime-prompts.mjs';
import {assertSamplingSupported} from './request-settings.mjs';
import {relayCompletion,requestKind,requestReportKind} from './gateway-usage.mjs';
import {textHistory,historyText} from './history-content.mjs';
import {openCodeGoMessages,stripBillingHeader} from './prompt-filters.mjs';
import {publicServiceModel} from './model-service-catalog.mjs';
import {failureDetails,failureText,failureValue} from './failure-details.mjs';
import {loginFields} from '../../bridges/qoderbridge/src/login-failure.mjs';
import {WebSearch,searchQuery,anthropicSearchResponse} from './web-search.mjs';
const equal=(a,b)=>{const x=Buffer.from(a??''),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
// `x-bridge-effort: none,low` → the first listed level the model supports; only light levels are honoured.
const LIGHT_EFFORTS=new Set(['none','minimal','low','medium']);
const BRIDGE_HEADERS_TIMEOUT_MS=1830000;
export const lighterEffort=(header,supported=[])=>String(header??'').split(',').map(s=>s.trim()).find(e=>LIGHT_EFFORTS.has(e)&&supported.includes(e))??null;
export const gatewayAuthorized=(req,key)=>equal(req.headers.authorization,`Bearer ${key}`)&&req.headers.origin===undefined&&/^127\.0\.0\.1:\d+$/.test(req.headers.host??'');

export class Gateway {
  internalKey=randomUUID();
  constructor(store,providers,node,{workerScript=join(ROOT,'app/services/gateway-worker.mjs'),service=null,port=0,key=randomBytes(32).toString('hex'),searchOptions,workerEnv,workerConfigKey,workerIdleMs,canReclaimWorker,workerSweepMs,now}={}){Object.assign(this,{store,providers,node,service,port,key});this.search=new WebSearch(providers,searchOptions);this.variants=new Map();this.bindings=new Map();this.revisions=new Map();this.closed=false;this.controllers=new Set();this.workers=new BridgeWorkers({node,script:workerScript,cwd:ROOT,dataRoot:store.root,loginBackoffDir:providers.loginBackoffDir,metadataOnly:!!service,components:providers.components,catalog:(source,runtimeId)=>this.catalog(source,runtimeId),...(workerEnv?{envFor:workerEnv}:{}),...(workerConfigKey?{configKey:workerConfigKey}:{}),...(workerIdleMs?{idleMs:workerIdleMs}:{}),...(canReclaimWorker?{canReclaim:canReclaimWorker}:{}),...(workerSweepMs?{sweepMs:workerSweepMs}:{}),...(now?{now}:{})});this.children=this.workers.entries;}
  async start(){if(this.closed)throw new Error('Gateway closed');if(this.starting)return this.starting;this.starting=(async()=>{this.server=createServer((req,res)=>{void this.route(req,res).catch(error=>{if(res.destroyed||res.writableEnded)return;const body={error:{code:'gateway_error',message:failureText(error,1200,[this.key])||'模型服务请求失败'}};this.onLocalFailure?.(req,body.error,502);if(!res.headersSent){res.writeHead(502,{'content-type':'application/json'});res.end(JSON.stringify(body));}else{if(String(res.getHeader('content-type')).includes('text/event-stream'))res.write(`data: ${JSON.stringify(body)}\n\n`);res.end();}});});await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(this.port,'127.0.0.1',resolve);});this.base=`http://127.0.0.1:${this.server.address().port}`;})().catch(error=>{this.starting=null;throw error;});return this.starting;}
  catalog(source,runtimeId){
    const scope=`${runtimeId}/${source}`,{batchRules,sanitize}=getRequestEconomy(this.store.state?.preferences);
    return {economy:{batchRules,sanitize},models:[...this.variants.values()].filter(x=>x.model.source===source&&x.runtimeId===runtimeId),revision:this.revisions.get(scope)??0};}
  // ZCode reads an API key from a file. Give it only this session's Chat
  // Completions route and revoke it when the native process goes away.
  zcodeRoutes=new Map();
  zcodeEndpoint(baseURL,model){
    const path=new URL(baseURL).pathname+'/chat/completions', key=randomBytes(32).toString('hex');
    const grant={key,active:false};
    this.zcodeRoutes.set(path,grant);
    return {baseURL,model,key,setActive:(value,mode)=>{grant.active=value===true;grant.readonly=mode==='readonly';},
      revoke:()=>{if(this.zcodeRoutes.get(path)===grant)this.zcodeRoutes.delete(path);}};
  }
  async register(model,variant,selection,runtimeId,sessionId){
    if(runtimeId==='zcode'&&!sessionId)throw new Error('ZCode 需要绑定会话');
    if(this.closed)throw new Error('Gateway closed');if(model.boundRuntime||model.source==='opencode'&&model.tier==='free'||!['qoder','workbuddy'].includes(model.source)&&!directSource(model.source))throw new Error('This source must use its native runtime');bridgePromptConfig(runtimeId);if(sessionId!==undefined&&(typeof sessionId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)))throw new Error('Invalid gateway session');const scope=`${runtimeId}/${model.source}`,key=`${scope}/${variant.id}`,value=structuredClone({model,variant,selection,runtimeId});if(JSON.stringify(this.variants.get(key))!==JSON.stringify(value)){this.variants.set(key,value);this.revisions.set(scope,(this.revisions.get(scope)??0)+1);}if(sessionId)this.bindings.set(`${scope}/${sessionId}`,{variantKey:key,...structuredClone(value)});await this.start();
    const baseURL=`${this.base}/${scope}${sessionId?`/session/${sessionId}`:''}/v1`;
    return runtimeId==='zcode'?this.zcodeEndpoint(baseURL,variant.id):{baseURL,key:this.key,model:variant.id};
  }
  forgetSession({runtimeId,id,selection}){const source=String(selection?.modelKey??'').split(':')[0];this.bindings.delete(`${runtimeId}/${source}/${id}`);if(runtimeId==='zcode')this.zcodeRoutes.delete(`/zcode/${source}/session/${id}/v1/chat/completions`);}
  async ensureWorker(source,runtimeId,{retain=false}={}){
    bridgePromptConfig(runtimeId);
    const worker=await this.workers.ensure(source,runtimeId,{retain});
    try{await this.workers.sync(source,runtimeId,worker);return worker;}
    catch(error){if(retain)this.workers.release(worker);throw error;}
  }
  fetchGeneration(url,init){
    // The default fetch header timer is five minutes. Nonstreaming completions
    // send no headers until the bridge has finished its model request.
    this.generationAgent??=new Agent({headersTimeout:BRIDGE_HEADERS_TIMEOUT_MS});
    return fetch(url,{...init,dispatcher:this.generationAgent,redirect:'error'});
  }
  async searchEndpoint(){if(this.service)throw new Error('对外模型服务不提供搜索接口');await this.start();return {baseURL:this.base+'/search/anthropic/v1',key:this.key};}
  async searchRoute(req,res,send){
    if(req.method!=='POST'){send(405,{error:{code:'method_not_allowed',message:'搜索接口只接受 POST'}});return;}
    if(req.headers['x-api-key']!==undefined&&!equal(req.headers['x-api-key'],this.key)){send(403,{error:{code:'authentication_failed',message:'搜索接口鉴权失败'}});return;}
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>128*1024){send(413,{error:{message:'搜索请求超过大小上限'}});return;}chunks.push(chunk);}let body,query;
    try{body=JSON.parse(Buffer.concat(chunks));query=searchQuery(body);}catch(error){send(400,{error:{code:'invalid_search_query',message:error instanceof SyntaxError?'搜索请求必须是有效 JSON':failureText(error)}});return;}
    const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort(new Error('搜索客户端已断开'));};this.controllers.add(controller);res.once('close',abort);
    try{const result=await this.search.search(query,{preferred:this.lastDshSource,signal:controller.signal});send(200,failureValue(anthropicSearchResponse(query,result),[this.key]));}
    catch(error){if(!res.destroyed){const details=failureDetails({code:error.code??'web_search_failed',message:error.message,automatic_retry:false},error.status??502,[this.key]);send(error.status??502,{error:details,...error.failures?{failures:failureValue(error.failures,[this.key])}:{}});}}
    finally{res.removeListener('close',abort);controller.abort();this.controllers.delete(controller);}
  }
  async claudeRoute(req,res,match){
    const send=(status,value)=>{if(status>=400&&value?.error)this.onLocalFailure?.(req,failureValue(value.error,[this.key]),status);if(!res.destroyed&&!res.writableEnded){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));}};
    const fail=(status,error)=>send(status,anthropicError(status,error,[this.key]));
    if(!gatewayAuthorized(req,this.key)){fail(403,{message:'模型服务鉴权失败'});return;}
    if(!match){fail(404,{message:'Claude Code 模型服务接口不存在'});return;}
    const [,source,sessionId,route]=match,binding=this.bindings.get(`claude/${source}/${sessionId}`);
    if(!binding||this.store.deletingSessions?.has(sessionId)){fail(404,{message:'Unknown application session'});return;}
    if(route==='models'){
      if(req.method!=='GET'){fail(405,{message:'此模型接口不支持该 HTTP 方法'});return;}
      const v=binding.variant;send(200,{object:'list',data:[{id:v.id,object:'model',owned_by:source,context_window:binding.selection.contextBudget??v.contextWindow,reasoning_efforts:v.efforts}]});return;
    }
    if(req.method!=='POST'){fail(405,{message:'此模型接口不支持该 HTTP 方法'});return;}
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>32*1024*1024){fail(413,{message:'Request exceeds 32 MiB'});return;}chunks.push(chunk);}
    const raw=Buffer.concat(chunks).toString('utf8');let body;try{body=JSON.parse(raw);}catch{fail(400,{message:'请求必须是有效 JSON'});return;}
    if(!body||typeof body!=='object'||Array.isArray(body)){fail(400,{message:'请求必须是 JSON 对象'});return;}
    // Claude Code side requests (titles, review, compaction) declare no tools, and the
    // in-process reviewer states `x-bridge-auxiliary:1` explicitly. Same rule as chat/responses.
    const {auxiliary,toolsCount}=requestKind(body,req.headers);
    if(body.model!==binding.variant.id){fail(409,{message:'此会话未选择该模型或参数'});return;}
    // The Anthropic count_tokens response is specified with `input_tokens` only, so this
    // character/4 estimate cannot be marked in the body without inventing a schema field.
    // Callers see it in `x-bridge-count-tokens`, and it is counted for gateway diagnostics.
    if(route==='messages/count_tokens'){this.countTokensEstimates=(this.countTokensEstimates??0)+1;if(!res.destroyed&&!res.writableEnded){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','x-bridge-count-tokens':'estimated=characters/4'});res.end(JSON.stringify({input_tokens:Math.ceil(raw.length/4)}));}return;}
    const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort();};res.once('close',abort);this.controllers.add(controller);
    try{
      if((body.tools??[]).some(tool=>/^web_search_/.test(tool?.type??''))){
        const query=searchQuery(body),result=await this.search.search(query,{preferred:source,signal:controller.signal}),message=anthropicSearchResponse(query,result);
        const searchBlock=message.content.find(block=>block.type==='web_search_tool_result');
        message.model=body.model;message.content=[{type:'server_tool_use',id:searchBlock.tool_use_id,name:'web_search',input:{query}},...message.content];
        message.usage={input_tokens:0,output_tokens:0,server_tool_use:{web_search_requests:1}};
        writeAnthropicMessage(res,failureValue(message,[this.key]),body.stream===true);return;
      }
      const {body:rewritten,...changes}=rewriteRequest(body,'claude','anthropic',getRequestEconomy(this.store.state?.preferences));
      await anthropicMessagesRoute(rewritten,res,(chat,signal)=>this.fetchGeneration(`${this.base}/claude/${source}/session/${sessionId}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${this.key}`,'x-bridge-auxiliary':auxiliary?'1':'0','x-bridge-tool-count':String(toolsCount),'x-bridge-internal':this.internalKey,...(req.headers['x-bridge-review']==='1'?{'x-bridge-review':'1'}:{}),...(typeof req.headers['x-bridge-review-lane']==='string'?{'x-bridge-review-lane':req.headers['x-bridge-review-lane']}:{}),...(typeof req.headers['x-claude-code-request-class']==='string'?{'x-claude-code-request-class':req.headers['x-claude-code-request-class']}:{}),...(req.headers['x-bridge-effort']?{'x-bridge-effort':String(req.headers['x-bridge-effort'])}:{})},body:JSON.stringify({...chat,bridge_economy:changes}),signal}),controller.signal,{images:binding.model.images===true,nudge:changes.nudge,secrets:[this.key],onFailure:(error,status)=>this.onLocalFailure?.(req,failureValue(error,[this.key]),status)});
    }catch(error){if(!res.destroyed)fail(error.status??502,error);}
    finally{res.removeListener('close',abort);controller.abort();this.controllers.delete(controller);}
  }
  async route(req,res){
    res.setHeader('x-should-retry','false');
    if(!this.service&&(req.url??'').startsWith('/claude/')&&!(req.url??'').endsWith('/v1/chat/completions')){
      const path=new URL(req.url??'/', 'http://127.0.0.1').pathname;
      return this.claudeRoute(req,res,/^\/claude\/(qoder|workbuddy|opencode|openai)\/session\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\/v1\/(messages(?:\/count_tokens)?|models)$/.exec(path));
    }
    const send=(status,value)=>{if(status>=400&&value?.error){value={...value,error:failureValue(value.error,[this.key])};this.onLocalFailure?.(req,value.error,status);}res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    const scoped=!this.service&&req.url?.startsWith('/zcode/');
    const grant=scoped?this.zcodeRoutes.get(req.url):null;
    const authorized=scoped?req.method==='POST'&&grant?.active&&gatewayAuthorized(req,grant.key):gatewayAuthorized(req,this.key);
    if(!authorized){send(403,{error:{code:'authentication_failed',message:'模型服务鉴权失败'}});return;}
    if(req.url==='/search/anthropic/v1/messages'&&!this.service)return this.searchRoute(req,res,send);
    const external=this.service&&/^\/(?:(dsh|kimi|codex)\/)?v1\/(models|chat\/completions|responses)$/.exec(req.url??'');
    const match=this.service?(external?[external[0],external[1]??this.service.defaultProfile,this.service.source,undefined,external[2]]:null):/^\/(dsh|kimi|codex|claude|opencode|pi|zcode)\/(qoder|workbuddy|opencode|openai)(?:\/session\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127}))?\/v1\/(models|chat\/completions|responses)$/.exec(req.url??'');if(!match){send(404,{error:{code:'route_not_found',message:'模型服务接口不存在'}});return;}
    const [,runtimeId,source,sessionId,route]=match;const routeBase=this.service?`${this.base}/${runtimeId}/v1`:`${this.base}/${runtimeId}/${source}${sessionId?`/session/${sessionId}`:''}/v1`;
    const binding=sessionId?this.bindings.get(`${runtimeId}/${source}/${sessionId}`):null;
    if(directSource(source)&&!binding){send(404,{error:{message:'缺少当前会话的模型绑定'}});return;}
    if(sessionId&&(!binding||this.store.deletingSessions?.has(sessionId))){send(404,{error:{message:'Unknown application session'}});return;}
    if(route==='models'&&req.method==='GET'&&this.service){const error=await this.emptyCatalogLogin?.();if(error){send(503,{error});return;}}
    if(route==='models'&&req.method==='GET'){const rows=this.catalog(source,runtimeId).models.filter(v=>!binding||`${runtimeId}/${source}/${v.variant.id}`===binding.variantKey);send(200,{object:'list',data:this.service?rows.map(row=>publicServiceModel(row,this.service.name)):rows.map(({variant:v})=>({id:v.id,object:'model',owned_by:source,context_window:binding?.selection.contextBudget??v.contextWindow,reasoning_efforts:v.efforts}))});return;}
    if(!['chat/completions','responses'].includes(route)||req.method!=='POST'){send(405,{error:{code:'method_not_allowed',message:'此模型接口不支持该 HTTP 方法'}});return;}
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>32*1024*1024){send(413,{error:{message:'Request exceeds 32 MiB'}});return;}chunks.push(chunk);}let body;try{body=JSON.parse(Buffer.concat(chunks));}catch{send(400,{error:{message:'Invalid JSON'}});return;}
    if(!body||typeof body!=='object'||Array.isArray(body)){send(400,{error:{message:'JSON object required'}});return;}
    if(scoped&&JSON.stringify(body).includes(grant.key)){
      send(400,{error:{message:'消息包含当前 ZCode 会话的本机凭据，已阻止发送'}});return;
    }
    if(grant?.readonly&&body.tools!=null&&(!Array.isArray(body.tools)||body.tools.some(t=>t?.function?.name!=='Read'))){
      send(403,{error:{message:'ZCode 未应用只读工具限制，已停止发送'}});return;
    }
    // Only requests that declare tools are real agent turns; side requests carry none
    // or forbid tool calls. One rule for chat, Anthropic messages and Codex responses.
    const {auxiliary,toolsCount}=requestKind(body,req.headers);
    // DSH auto-review unconditionally sends temperature:0. Drop that field so
    // reviewers use source defaults; sampling overrides still cannot be forwarded.
    if(runtimeId==='dsh'&&body.temperature===0)delete body.temperature;
    if(!directSource(source)&&['opencode','pi','zcode'].includes(runtimeId))for(const field of ['temperature','top_p','frequency_penalty','presence_penalty'])delete body[field];
    try{if(!directSource(source))assertSamplingSupported(body);}catch(error){send(400,{error:{message:error.message,code:'unsupported_parameter'}});return;}
    let selected=binding??this.variants.get(`${runtimeId}/${source}/${body.model}`);
    if(!selected&&this.service){const error=await this.emptyCatalogLogin?.();if(error){send(503,{error});return;}selected=this.variants.get(`${runtimeId}/${source}/${body.model}`);}
    if(!selected){send(404,{error:{message:'Select an exact discovered model for this runtime'}});return;}
    if(this.service){
      req.bridgeModel=selected.variant.id;
      const effort=body.reasoning_effort??selected.model.defaultReasoning;
      if(effort!=null&&(typeof effort!=='string'||!selected.model.reasoning.includes(effort))){send(400,{error:{message:'不支持此 reasoning_effort；可选值：'+(selected.model.reasoning.join(', ')||'无（请省略）'),code:'unsupported_effort'}});return;}
      selected={...selected,selection:{...selected.selection,reasoning:effort??null}};
      try{const inspect=value=>{if(Array.isArray(value)){for(const part of value)inspect(part);}else if(value&&typeof value==='object'){if(['input_image','image_url','image'].includes(value.type))historyText([value],()=>{},true);else{inspect(value.content);inspect(value.input);}}};inspect(body.messages??body.input);}catch{send(400,{error:{code:'unsupported_content',message:'图片只接受有效的内联 data URL，并遵守媒体大小上限；Bridge++ 不代取远程图片或本地路径。'}});return;}
    }
    if(scoped&&(!grant.active||this.zcodeRoutes.get(req.url)!==grant)){send(403,{error:{message:'ZCode 会话已关闭'}});return;}
    if(binding!==null&&binding.variantKey!==`${runtimeId}/${source}/${body.model}`){send(409,{error:{message:'此会话未选择该模型或参数'}});return;}
    try{validateSelection(this.providers.get(selected.model.key),selected.selection);}catch(error){send(409,{error:{message:error.message}});return;}
    if(res.destroyed)return;
    const turnId=this.requestContext?.(sessionId,req),started=performance.now();
    const settings=getRequestEconomy(this.store.state?.preferences);
    let changes=req.headers['x-bridge-internal']===this.internalKey?body.bridge_economy:null;
    delete body.bridge_economy;
    if(!changes||route==='responses'){
      const rewritten=rewriteRequest(body,runtimeId,route,settings);
      body=rewritten.body;
      changes={nudge:rewritten.nudge,truncated:rewritten.truncated,failedCallId:rewritten.failedCallId};
    }
    if(route==='chat/completions'){
      let history;try{history=textHistory(body.messages,selected.model.images===true);}catch(error){send(400,{error:{message:error.message,code:'unsupported_content'}});return;}
      body.messages=history.messages;
      const filtered=stripBillingHeader(body.messages);
      if(filtered!==body.messages){body.messages=filtered;this.billingHeaderFilterCount=(this.billingHeaderFilterCount??0)+1;}
      if(source==='opencode'&&runtimeId==='opencode'&&!auxiliary)body.messages=openCodeGoMessages(body.messages,binding);
      const omitted=[...new Set([...history.omitted,...(Array.isArray(body.bridge_omitted_media)?body.bridge_omitted_media.filter(t=>typeof t==='string'&&t.length<40):[])])];delete body.bridge_omitted_media;
      if(omitted.length)await this.onUsage?.(sessionId,{type:'notice',source:'gateway',code:'media_omitted',text:'历史记录含媒体内容，当前 bridge 文本通道已保留明确的省略标记；模型没有读取媒体：'+omitted.join(', ')},turnId);
    }
    const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort();};res.once('close',abort);this.controllers.add(controller);
    let leasedWorker,effLease=null,effSent=false,effUsageSeen=false;
    try{
    // Codex sends its built-in developer prompt in the first request; keep that text
    // per Codex version so a later launch can declare apply_patch without changing it.
    if(route==='responses'){if(!this.service&&runtimeId==='codex'&&sessionId)void recordCodexBaseInstructionsForSession(this.store.root,sessionId,body).catch(()=>{});await responsesRoute(body,res,(chat,signal)=>this.fetchGeneration(`${routeBase}/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${this.key}`,'x-bridge-auxiliary':auxiliary?'1':'0','x-bridge-tool-count':String(toolsCount),'x-bridge-internal':this.internalKey,...(req.headers['x-bridge-effort']?{'x-bridge-effort':String(req.headers['x-bridge-effort'])}:{}),...this.service?{'x-bridge-parent':req.bridgeRequestId}:{}},body:JSON.stringify({...chat,bridge_economy:changes}),signal}),controller.signal,{images:selected.model.images===true,onFailure:(error,status)=>this.onLocalFailure?.(req,failureValue(error,[this.key]),status)});return;}
    // An application scope owns several independent conversations (main, subagents, compaction).
    // A client key identifies a conversation only within that scope; absent keys use scoped prefix routing.
    const economy=replyEconomy(body,runtimeId,settings,changes,!auxiliary);
    body.bridge_nudge=!!changes.nudge;
    const reportKind=requestReportKind(runtimeId,auxiliary,this.service?{}:req.headers);
    const review=reportKind==='bridge_review';
    const reviewLane=req.headers['x-bridge-review-lane'];
    if(sessionId){
      body.bridge_scope=createHash('sha256').update(`${runtimeId}/${source}/${sessionId}`).digest('hex');
      if(review){
        const stable=typeof reviewLane==='string'&&/^[a-zA-Z0-9_-]{4,64}$/.test(reviewLane);
        const nonce=stable?reviewLane:randomUUID();
        body.prompt_cache_key=(stable?'review:':'review-once:')+createHash('sha256').update(body.bridge_scope+':review:'+nonce).digest('hex');
      }
      else if(body.prompt_cache_key)body.prompt_cache_key=createHash('sha256').update(body.bridge_scope+':'+body.prompt_cache_key).digest('hex');
    }else delete body.bridge_scope;
    // The user's chosen source controls effort, even if a client SDK omits or rewrites it.
    if(selected.selection.reasoning)body.reasoning_effort=selected.selection.reasoning;else delete body.reasoning_effort;
    // Bridge++'s own small side requests (the Claude Code reviewer) may ask for a lighter effort: only for
    // auxiliary requests, only a level the model supports, taking the first one listed (never a heavier one).
    const lighter=auxiliary?lighterEffort(req.headers['x-bridge-effort'],selected.model.reasoning):null;
    if(lighter)body.reasoning_effort=lighter;
    const includeUsage=body.stream_options?.include_usage===true;
    if(body.stream)body.stream_options={...body.stream_options,include_usage:true};
    if(this.onEffRequest&&!directSource(source)){
      const capOf=value=>Number.isSafeInteger(value)&&value>0?value:null;
      const requestOutputCap=capOf(body.max_completion_tokens)??capOf(body.max_tokens);
      try{
        effLease=this.onEffRequest({bindingId:sessionId??null,turnId:turnId??null,source,runtimeId,modelKey:selected.model.key,pricing:selected.model.pricing,multiplier:selected.model.pricing?.base??null,startedAt:new Date().toISOString(),auxiliary,reportKind,standalone:Boolean(this.service),identity:selected.model.identity??selected.variant?.identity??null,reasoning:typeof selected.selection.reasoning==='string'?selected.selection.reasoning:null,contextWindow:selected.selection.contextBudget??selected.variant?.contextWindow??selected.model.contextMaximum??null,requestOutputCap,modelOutputCap:selected.model.maxOutputTokens??null});
        effLease?.assertCanSend?.();
      }catch(error){
        await effLease?.end?.({sent:false,usageSeen:false});
        send(error.status??402,{error:{code:error.code??'EFF_BUDGET_EXHAUSTED',message:error.message,automatic_retry:false}});
        return;
      }
    }
    if(!directSource(source))leasedWorker=await this.ensureWorker(source,runtimeId,{retain:true});controller.signal.throwIfAborted();
    try{validateSelection(this.providers.get(selected.model.key),selected.selection);}catch(error){send(409,{error:{message:error.message}});return;}
    try{effLease?.assertCanSend?.();}catch(error){send(error.status??402,{error:{code:error.code??'EFF_BUDGET_EXHAUSTED',message:error.message,automatic_retry:false}});return;}
    if(runtimeId==='dsh'&&!directSource(source))this.lastDshSource=source;
    effSent=true;
    effLease?.markSent?.();
    let upstream,upstreamKey;
    if(directSource(source)){
      try{
        const direct=await this.providers.compatible.complete(selected.model,body,controller.signal);
        upstream=direct.response;upstreamKey=direct.key;
      }catch(error){
        if(!(error instanceof OpenCodeLoginError))throw error;
        const local=['missing','untrusted','notReady','unavailable','providerMismatch'].includes(error.state);
        upstream=Response.json({error:{message:error.message,code:local?'opencode_local_unavailable':'opencode_login_required',automatic_retry:false}},{status:local?503:401});
      }
    }else{
      const worker=leasedWorker;upstreamKey=worker.key;
      upstream=await this.fetchGeneration(worker.url+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${worker.key}`,'x-bridge-request-kind':reportKind},body:JSON.stringify(body),signal:controller.signal});
    }
    const requestId=upstream.headers.get(source==='qoder'?'x-qoderbridge-request-id':'x-request-id');
    if(sessionId&&turnId&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId??'')){
      try{await this.onUsage?.(sessionId,{type:'native-event',source:'gateway',name:'gateway/report-request',requestId},turnId);}
      catch{/* Without durable attribution the feedback exporter omits the report. */}
    }
    res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/json','cache-control':'no-store'});
    await relayCompletion(upstream,res,{economy,signal:controller.signal,includeUsage,auxiliary,toolsCount,reportKind,model:body.model,contextWindow:selected.selection.contextBudget??selected.variant.contextWindow,started,sanitizeError:error=>failureValue(error,[this.key,upstreamKey].filter(Boolean)),onReasoningChars:count=>{if(effLease?.bill&&Number.isFinite(count)&&count>0)effLease.bill.reasoningChars+=count;},onUsage:async event=>{
      if(event?.type==='usage'&&event.scope==='request'){
        effUsageSeen=true;
        if(event.shape&&!event.data?.shape)event={...event,data:{...event.data,shape:event.shape}};
      }
      await this.onUsage?.(sessionId,event,turnId,effLease?.bill);
    },
      onNotice:event=>this.onUsage?.(sessionId,review&&event.name==='gateway/output-limit'?{...event,name:'gateway/review-output-limit',auxiliary:true}:event,turnId),
      onSuccess:()=>{if(!review)return this.onSuccess?.(sessionId,turnId);},onFailure:async raw=>{
      const error=failureDetails(raw,upstream.status,[this.key,upstreamKey].filter(Boolean));
      await this.onFailure?.(sessionId,error,turnId);
      await this.onUsage?.(sessionId,{type:'upstream-error',source:'gateway',provider:source,model:selected.model.name??selected.variant.name??body.model,code:error.code,message:error.message,...loginFields(error),...review?{auxiliary:true,requestKind:reportKind}:{},...error.upstream_status?{status:error.upstream_status}:{},...error.reset_at?{resetAt:error.reset_at}:{},...error.request_id?{requestId:error.request_id}:{},retrying:error.automatic_retry!==false},turnId);
      // Native clients may retry SSE errors and Kimi ACP maps provider failure to end_turn.
      // An exhausted decision or a source explicitly forbidding automatic retry is
      // terminal. SDK retries inside the source have already used their own budget.
      if(!review&&(error.automatic_retry===false||['unfinished_turn','model_decision_recovery_exhausted','model_decision_error'].includes(error.code)))return this.onUsage?.(sessionId,{type:'error',source:'gateway',fatal:true,code:error.code,text:error.message},turnId);
    }});
    }finally{await effLease?.end?.({sent:effSent,usageSeen:effUsageSeen});this.workers.release(leasedWorker);controller.abort();this.controllers.delete(controller);res.removeListener('close',abort);}
  }
  async close(){this.closed=true;this.zcodeRoutes.clear();for(const controller of this.controllers)controller.abort();await this.generationAgent?.destroy();await this.workers.close();await this.starting?.catch(()=>{});if(this.server){this.server.closeAllConnections();await new Promise(resolve=>this.server.close(resolve));this.server=null;}}
}
