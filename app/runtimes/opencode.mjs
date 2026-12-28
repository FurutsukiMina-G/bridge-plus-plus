import {access,mkdir,rename,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {KimiAcpAdapter,kimiElicitationQuestions,kimiElicitationResult} from './kimi-acp.mjs';
import {childEnvironment} from '../core/process.mjs';

const isFree=model=>model?.source==='opencode'&&model.tier==='free';
const modelRef=({model,variant})=>isFree(model)?'opencode/'+model.id:'bridgepp/'+variant.id;

export function openCodeSettings({model,variant,session,endpoint,permissionMode}){
  const id=modelRef({model,variant});
  const free=isFree(model),provider=free?'opencode':'bridgepp';
  const policy=(resource,effect)=>({action:'provider.use',resource,effect});
  const permission=(action,effect)=>({action,resource:'*',effect});
  const permissions=permissionMode==='readonly'?
    [permission('*','deny'),...['read','glob','grep'].map(action=>permission(action,'allow')),permission('external_directory','deny')]:
    [permission('*',permissionMode==='auto'?'allow':'ask')];
  const common={model:id,update:'disable',share:'disabled',warming:false,permissions,
    policies:[policy('*','deny'),policy(provider,'allow')],agents:{title:{model:id}}};
  // Bridge++ owns the sidebar title (first user message or an explicit rename).
  // Do not pay for an independent title in the private OpenCode Go session.
  if(model.source==='opencode'&&model.tier==='go')common.agents.title.disabled=true;
  const budget=session.selection.contextBudget;
  if(free){
    if(!/^[A-Za-z0-9_.-]+-free$/.test(model.id)||endpoint)throw new Error('免费模型需要明确的 OpenCode 原生模型标识');
    if(!budget)return common;
    const limit={context:budget,output:Math.min(model.maxOutputTokens??budget,budget)};
    return {...common,providers:{opencode:{models:{[model.id]:{limit}}}}};
  }
  const efforts=(model.reasoning??[]).filter(e=>e!=='none');
  const context=budget??variant.contextWindow??32768;
  const capabilities={tools:true,input:model.images===true?['text','image']:['text'],output:['text'],temperature:false};
  if(efforts.length)capabilities.reasoning={supported:true,effort:efforts};
  const entry={name:model.name,capabilities,limit:{context,output:Math.min(variant.maxTokens??32000,context)}};
  return {...common,providers:{bridgepp:{
    name:'Bridge++',env:['AWB_GATEWAY_KEY'],package:'@opencode/ai/providers/openai-compatible',
    settings:{baseURL:endpoint.baseURL,encoding:'none'},compatibility:{streamUsage:true,reasoningField:'reasoning_content'},
    models:{[variant.id]:entry}
  }}};
}

export function openCodeEnvironment(home,endpoint,dataDir=join(home,'data')){
  const env=childEnvironment();
  for(const key of Object.keys(env)){
    if(/^(OPENCODE|ANTHROPIC_|CLAUDE|OPENAI_|XDG_|AWB_|BUN_|HOME$|USERPROFILE$)/i.test(key))delete env[key];
  }
  // The local snapshot repository path includes both project and workspace hashes.
  // Use Git's process-scoped long path setting, leaving the user's global config untouched.
  if(process.platform==='win32'){
    const index=Number(env.GIT_CONFIG_COUNT??0);
    if(Number.isSafeInteger(index)&&index>=0){
      env.GIT_CONFIG_COUNT=String(index+1);
      env['GIT_CONFIG_KEY_'+index]='core.longpaths';
      env['GIT_CONFIG_VALUE_'+index]='true';
    }
  }
  return {...env,HOME:home,USERPROFILE:home,XDG_DATA_HOME:dataDir,XDG_CACHE_HOME:join(home,'cache'),
    XDG_CONFIG_HOME:join(home,'config'),XDG_STATE_HOME:join(home,'state'),
    OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_CLAUDE_CODE:'1',OPENCODE_DISABLE_PROJECT_CONFIG:'1',
    OPENCODE_DISABLE_LSP_DOWNLOAD:'1',OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',
    ...endpoint?{OPENCODE_DISABLE_FREE_MODELS:'1',AWB_GATEWAY_KEY:endpoint.key}:{}};
}

// ACP companion fields such as q0_custom belong to their parent question.
// Keep the wire values separate from localized choices (e.g. web search consent).
export function openCodeQuestions(params){
  const props=params.requestedSchema?.properties??{};
  return kimiElicitationQuestions(params).filter(q=>!q.id.endsWith('_custom')||!Object.hasOwn(props,q.id.slice(0,-7))).map(q=>{
    const item=props[q.id],variants=item?.oneOf??item?.items?.oneOf??item?.items?.anyOf??item?.anyOf??[];
    const choices=variants.filter(v=>typeof v?.const==='string').map(v=>({label:v.const,description:v.description??(v.title!==v.const?v.title:undefined)}));
    return {...q,question:item?.description??q.question,detail:undefined,
      ...(choices.length?{options:choices,multiSelect:item.type==='array',allowCustom:!!props[q.id+'_custom']}:{})};
  });
}
export function openCodeAnswer(params,choice,answer){
  const properties=params.requestedSchema?.properties??{};
  const wire=answer?.items?.flatMap(item=>{
    if(!item.custom||!Object.hasOwn(properties,item.id+'_custom'))return [item];
    return [{...item,custom:undefined},{id:item.id+'_custom',custom:item.custom}];
  });
  const raw=kimiElicitationQuestions(params);
  for(const q of raw){
    const variants=properties[q.id]?.items?.oneOf;
    if(Array.isArray(variants)){q.options=variants.map(v=>({label:v.const}));q.multiSelect=true;}
  }
  return kimiElicitationResult(raw,choice,wire?{items:wire}:answer,properties);
}

// ACP starts its own in-process server. Keep it separate from the user's desktop
// server, including when creating or resuming a session in the same project.
export class OpenCodeAdapter extends KimiAcpAdapter {
  async start(){
    const home=join(this.dir,'opencode'),legacy=join(home,'data');
    // OpenCode appends "opencode" to the data root. The old duplicate prefix
    // can push Git's snapshot repository over the Windows GIT_DIR limit.
    // Retain the original root for existing sessions, including v1 databases.
    const previous=await access(join(legacy,'opencode/opencode.db')).then(()=>true,error=>{
      if(error.code==='ENOENT')return false;
      throw error;
    });
    const env=openCodeEnvironment(home,this.endpoint,previous?legacy:this.dir);
    const dir=join(env.XDG_CONFIG_HOME,'opencode'),config=join(dir,'opencode.json');
    await mkdir(dir,{recursive:true});
    // Only an environment variable name goes into the native configuration.
    const temp=join(dir,randomUUID()+'.tmp');
    try{
      await writeFile(temp,JSON.stringify(openCodeSettings(this)),{flag:'wx',mode:0o600});
      await rename(temp,config);
    }finally{await rm(temp,{force:true});}
    this.checkOpen();
    await this.connectAcp(this.runtime.executable,['acp'],{cwd:this.project.path,env,exactEnv:true});
  }
  async openSession(result){
    if(result.agentInfo?.name!=='OpenCode'||result.agentInfo.version!=='2.6.7')throw new Error('内置 OpenCode 版本与适配器不匹配，已停止发送');
    const previous=this.session.nativeId,params={cwd:this.project.path,mcpServers:[],...(previous?{sessionId:previous}:{})};
    const resume=result.agentCapabilities?.sessionCapabilities?.resume;
    this.loading=true;
    try{
      const created=await this.rpc.request(previous?(resume?'session/resume':'session/load'):'session/new',params);
      const sessionId=created.sessionId??previous;
      if(!sessionId||previous&&previous!==sessionId)throw new Error('OpenCode 会话标识不匹配');
      const modelId=modelRef(this);
      const selected=created.models?.currentModelId??created.configOptions?.find(c=>c.id==='model')?.currentValue;
      if(selected!==modelId){
        const option=created.configOptions?.find(c=>c.id==='model');
        if(option?.options?.some(m=>m.value===modelId)){
          const reply=await this.rpc.request('session/set_config_option',{sessionId,configId:'model',value:modelId});
          if(reply.configOptions?.find(c=>c.id==='model')?.currentValue!==modelId)throw new Error('OpenCode 模型切换未确认');
        }else throw new Error('OpenCode 未确认所选网关模型，已停止发送');
      }
      if(isFree(this.model)){
        const effort=this.session.selection.reasoning||'default',option=created.configOptions?.find(c=>c.id==='effort');
        if(option?.currentValue!==effort&&(option||effort!=='default')){
          if(!option?.options?.some(o=>o.value===effort))throw new Error('OpenCode 未提供所选思考档位');
          const reply=await this.rpc.request('session/set_config_option',{sessionId,configId:'effort',value:effort});
          if(reply.configOptions?.find(c=>c.id==='effort')?.currentValue!==effort)throw new Error('OpenCode 未确认所选思考档位');
        }
      }
      this.nativeId=sessionId;await this.saveNative(sessionId);
    }finally{this.loading=false;}
  }
  async message(m){
    if(this.loading&&m.method==='session/update')return;
    if(m.method==='session/update'&&m.params?.update?.sessionUpdate==='available_commands_update')return;
    if(m.method==='elicitation/create'&&m.id!==undefined){
      if(this.permissionMode==='readonly'||m.params?.mode!=='form'){
        this.rpc.respond(m.id,{action:'decline'});return;
      }
      const approvalId='opencode:'+randomUUID();
      this.requests.set(approvalId,m);
      await this.emit({type:'question',approvalId,name:'question',data:{questions:openCodeQuestions(m.params)}});return;
    }
    if(m.method==='session/request_permission'&&this.permissionMode==='readonly'){
      this.rpc.respond(m.id,{outcome:{outcome:'cancelled'}});return;
    }
    return super.message(m);
  }
  async approve(id,choice,answer){
    const request=this.requests.get(id);
    if(request?.method!=='elicitation/create')return super.approve(id,choice,answer);
    this.rpc.respond(request.id,openCodeAnswer(request.params,choice,answer));this.requests.delete(id);
  }
  async commands(){return {commands:[],source:'opencode'};}
}
