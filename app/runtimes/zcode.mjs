import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RuntimeLifecycle,CancelledError} from '../core/lifecycle.mjs';
import {launch,RpcProcess} from '../core/process.mjs';
import {nativeNode} from '../services/runtime-paths.mjs';
import {failureText,failureValue} from '../services/failure-details.mjs';
import {zcodeEnvironment} from '../services/zcode-runtime.mjs';
import {commandView} from '../services/slash-commands.mjs';

const providerId='bridgepp';
const policies={ask:'build',readonly:'build',auto:'yolo'};
const runtimePreferences={nativeSearchEnhancementsEnabled:false,toolSearchMode:'off',memoryEnabled:false,
  askUserQuestionAutoResolutionEnabled:false,appControlEnabled:false};
const denied={decision:'deny',reason:'Bridge++ did not authorize this action'};

// On cold resume session.mode can say "build" while the active permission
// service still reports "yolo". Check the runtime's effective settings too.
export function zcodeModeConfirmed(snapshot,mode){
  return snapshot?.session?.mode===mode&&snapshot.settings?.mode?.current===mode&&snapshot.settings?.permission?.mode===mode;
}

// The personal provider file contains only a revocable, route-specific loopback
// credential. The gateway applies the actual upstream model and reasoning level.
export function zcodeProvider(endpoint){
  const modelId=endpoint.model;
  return {schemaVersion:1,config:{
    providerConfigRules:{providerRules:[{providerId,providerName:'Bridge++',config:{
      group:'standard-personal',access:{type:'api-key',apiKey:endpoint.key},
      api:{type:'openai-chat-completions',baseUrl:endpoint.baseURL},personalModelIds:[modelId]}}]},
    modelConfigRules:{providerModelRules:[],manualProviderModelRules:[]},
    defaultModelSelection:{providerId,modelId,options:{reasoningLevel:'disabled'}}
  }};
}

function answerQuestions(questions,answer){
  const pairs=questions.map((q,i)=>{
    const item=answer?.items?.find(row=>row.id===String(i));
    const values=(item?.selected??[]).map(label=>q.options.find(o=>o.label===label)?.value);
    if(!values.length||values.some(v=>!v)||(!q.multiSelect&&values.length!==1))throw new Error('请为每道问题选择有效选项');
    return [q.question,values.join(', ')];
  });
  return {action:'accept',content:{answers:Object.fromEntries(pairs)}};
}

export function zcodeGoal(args){
  if(!args||args==='show')return {action:'show'};
  if(['clear','pause','resume'].includes(args))return {action:args};
  const match=/^(set|replace)(?:\s+([\s\S]+))?$/.exec(args);
  if(match&&!match[2])throw new Error('请在 /goal '+match[1]+' 后输入目标。');
  return {action:match?.[1]??'set',objective:match?.[2]??args};
}

export class ZCodeAdapter extends RuntimeLifecycle {
  requests=new Map();
  tools=new Map();
  running=false;
  async start(){
    const {runtime,project,endpoint,variant,session}=this;
    if(!endpoint?.revoke||endpoint.model!==variant?.id||!Object.hasOwn(policies,this.permissionMode))
      throw new Error('缺少 ZCode 会话的模型绑定或授权设置');
    const home=join(this.dir,'zcode'),node=nativeNode();
    await mkdir(home,{recursive:true});
    this.temp=await mkdtemp(join(tmpdir(),'bridgepp-zcode-'));
    const file=join(this.temp,'provider_config.json');
    try{
      await writeFile(file,JSON.stringify(zcodeProvider(endpoint)),{mode:0o600,flag:'wx'});
      this.checkOpen();
      const env=zcodeEnvironment(home,runtime.executable,file);
      const child=launch(node.command,[...node.args,runtime.executable,'app-server','--cwd',project.path],
        {cwd:project.path,env,exactEnv:true});
      const rpc=this.rpc=new RpcProcess(child,{timeoutMs:60000,maxEventBytes:32*1024*1024});
      rpc.on('message',m=>this.enqueue(()=>this.closed?undefined:this.message(m)));
      rpc.on('closed',error=>{
        endpoint.revoke();
        if(!this.closed)void this.cleanUp();
        if(!this.closed&&this.running)void this.enqueue(()=>this.fail(error));
      });
      await rpc.request('runtime/capabilities');
      const previous=session.nativeId,mode=policies[this.permissionMode];
      const model=this.modelSelection={providerId,modelId:endpoint.model,options:{reasoningLevel:'disabled'}};
      // A ZCode allowlist can also grant permission. Never include mutating
      // tools in this list, even for an interactive approval session.
      const common={workspace:{workspacePath:project.path,workspaceKey:session.id},mcpServers:[],
        ...(this.permissionMode==='readonly'?{toolAllowlist:['Read']}:{})};
      const opened=previous?await rpc.request('session/resume',{...common,sessionId:previous}):
        await rpc.request('session/create',{...common,model,mode,persistence:'immediate',titleGenerationEnabled:false});
      this.checkOpen();
      const current=opened?.session,sessionId=current?.sessionId;
      if(typeof sessionId!=='string'||!sessionId||previous&&sessionId!==previous)throw new Error('ZCode 会话标识不匹配');
      if(current.model?.providerId!==providerId||current.model.modelId!==model.modelId)throw new Error('ZCode 未确认所选模型，已停止发送');
      if(!zcodeModeConfirmed(opened,mode)){
        if(!previous)throw new Error('ZCode 未应用请求的授权模式');
        const changed=await rpc.request('session/setMode',{sessionId,mode});
        if(changed?.session?.sessionId!==sessionId||!zcodeModeConfirmed(changed,mode))throw new Error('ZCode 未确认授权模式变更，已停止发送');
      }
      this.nativeId=sessionId;
      const result=await rpc.request('session/subscribe',{sessionId,deliveryKind:'desktop-continuous',includeSnapshot:false,
        ...(Number.isSafeInteger(opened.runtime?.eventSeq)?{afterSeq:opened.runtime.eventSeq}:{})});
      if(result?.sessionId!==sessionId)throw new Error('ZCode 事件订阅与当前会话不匹配');
      this.checkOpen();
      await this.saveNative(sessionId);
      this.availableCommands=Array.isArray(opened.slashCommands)?opened.slashCommands:[];
      await this.emit({type:'commands',...this.commandView()});
      await this.emit({type:'notice',text:'ZCode CLI '+(runtime.version??'')+' · 已连接。'});
    }catch(error){
      await this.close();
      throw this.safeError(error);
    }finally{
      if(this.closed)await this.cleanUp();
    }
  }
  safeError(error){
    if(error?.name==='AbortError')return new CancelledError();
    const text=failureText(error,900,[this.endpoint.key]);
    return Object.assign(new Error(text||'ZCode 通信失败'),error?.rpcRejected?{rpcRejected:true}:{});
  }
  async prompt(text,attachments=[]){
    if(attachments.length)throw new Error('ZCode 当前仅支持文本输入');
    await this.ensureStarted();
    if(this.running)throw new Error('ZCode 正在处理上一条消息');
    this.beginTurn();
    try{
      const reply=await this.rpc.request('session/send',{sessionId:this.nativeId,content:text,modelSelection:this.modelSelection,inputId:this.inputId});
      if(!reply?.accepted||reply.sessionId!==this.nativeId)throw new Error('ZCode 未接受当前会话消息');
    }catch(error){
      this.running=false;this.endpoint.setActive(false);
      throw this.safeError(error);
    }
  }
  beginTurn(command=null){
    this.running=true;this.text='';this.turnId=null;this.inputId=randomUUID();this.command=command;
    this.endpoint.setActive(true,this.permissionMode);
  }
  commandView(){return commandView('zcode',this.session.selection.modelKey,this.availableCommands);}
  async commands(){await this.ensureStarted();this.checkOpen();return this.commandView();}
  async executeCommand(command,args,line,attachments=[]){
    if(attachments.length)throw new Error('ZCode 斜杠命令只支持文字。');
    if(!['goal','compact','usage'].includes(command.name)){
      await this.prompt(line);return {pending:true};
    }
    await this.ensureStarted();this.checkOpen();
    if(this.running)throw new Error('ZCode 正在处理上一条消息');
    const sessionId=this.nativeId;
    const notice=text=>this.emit({type:'notice',source:'commands',text});
    if(command.name==='usage'){
      if(args)throw new Error('用法：/usage');
      const stats=await this.rpc.request('session/usage',{sessionId});
      if(stats?.sessionId!==sessionId)throw new Error('ZCode 未返回当前会话的用量。');
      const count=n=>Number.isFinite(n)?n:'未知';
      await notice('ZCode 会话 · 请求 '+count(stats.modelRequestCount)+' · 输入 '+count(stats.inputTokens)+' · 输出 '+count(stats.outputTokens)+' · 缓存读取 '+count(stats.cacheReadTokens));
      return {pending:false};
    }
    const goal=command.name==='goal';
    const params=goal?zcodeGoal(args):args?{instructions:args}:{};
    this.beginTurn(command.name);
    try{
      const reply=await this.rpc.request(goal?'session/goal':'session/compact',{sessionId,inputId:this.inputId,...params});
      if(reply?.compact?.state==='already_running')throw new Error('ZCode 正在压缩，未重复提交。');
      const pending=goal?reply?.startedTurn===true:reply?.compact?.state==='accepted';
      const text=failureText(reply?.response,2000,[this.endpoint.key]);
      if(text)await notice(text);
      if(!pending&&!text)throw new Error('未收到 ZCode 的命令执行结果。');
      if(!pending){this.running=false;this.endpoint.setActive(false);}
      return {pending};
    }catch(error){
      this.running=false;this.endpoint.setActive(false);throw this.safeError(error);
    }
  }
  async hostRequest({id,method,params:p={}}){
    if(method==='session/requestRuntimePreferences')return this.rpc.respond(id,runtimePreferences);
    if(method==='session/readReplyLanguage')return this.rpc.respond(id,{language:null});
    const question=method==='interaction/requestUserInput';
    if(!question&&method!=='interaction/requestPermission')return this.rpc.reject(id);
    if(!this.running||p.sessionId!==this.nativeId||this.permissionMode==='readonly'||(p.turnId&&this.turnId&&p.turnId!==this.turnId))
      return this.rpc.respond(id,question?{action:'decline'}:denied);
    if(question&&(!Array.isArray(p.questions)||!p.questions.length||p.questions.some(q=>!Array.isArray(q.options)||!q.options.length)))
      return this.rpc.respond(id,{action:'decline'});
    const approvalId='zcode:'+randomUUID();
    this.requests.set(approvalId,{id,questions:question?p.questions:null,toolId:p.toolCallId});
    const data=question?{questions:p.questions.map((q,i)=>({...q,id:String(i),allowCustom:false}))}:
      {toolName:p.toolName,input:p.input,reason:p.input?.command??p.input?.file_path??p.reason,riskLevel:p.riskLevel,explanation:p.reason};
    await this.emit({type:question?'question':'approval',approvalId,name:p.toolName??'ZCode',data:failureValue(data,[this.endpoint.key]),choices:['approve','reject']});
  }
  async approve(id,choice,answer){
    const pending=this.requests.get(id);
    if(!pending||!this.running)throw new Error('ZCode 审批已经结束');
    if(!['approve','reject'].includes(choice))throw new Error('ZCode 仅支持单次决定');
    const yes=choice==='approve';
    const result=pending.questions?(yes?answerQuestions(pending.questions,answer):{action:'decline'}):(yes?{decision:'allow'}:denied);
    this.rpc.respond(pending.id,result);this.requests.delete(id);
    if(!yes)await this.finishTool(pending.toolId,false,'已拒绝');
  }
  async finishTool(toolId,success,content){
    const name=this.tools.get(toolId);
    if(!name)return;
    this.tools.delete(toolId);
    const data={status:success?'completed':'failed',...content?{content:failureText(content,32000,[this.endpoint.key])}:{}};
    await this.emit({type:'tool-end',toolId,name,data});
  }
  async message(m){
    if(m.id!=null)return this.hostRequest(m);
    const e=m.params;
    if(m.method!=='session/event'||!this.running||e?.sessionId!==this.nativeId)return;
    const p=e.payload??{},toolId=p.toolCallId;
    if(e.type==='turn.started'){
      // A goal mutation has its own control-only turn. The agent starts a
      // second, target-bound turn with a new inputId, sometimes before the RPC reply.
      if(p.executionKind==='controlOnly')return;
      if(this.command==='goal'&&p.targetId&&!this.turnId&&p.inputId)this.inputId=p.inputId;
      if(p.inputId&&p.inputId!==this.inputId)return;
      this.turnId=e.turnId;return;
    }
    if(!this.turnId||e.turnId&&e.turnId!==this.turnId)return;
    if(e.type==='model.streaming'){
      if(p.kind==='tool_call'){
        this.tools.set(toolId,p.toolName);
        return this.emit({type:'tool-start',toolId,name:p.toolName,data:failureValue(p.input,[this.endpoint.key])});
      }
      if(!['text_delta','reasoning_delta'].includes(p.kind)||!p.delta)return;
      const text=String(p.delta).replaceAll(this.endpoint.key,'[redacted]');
      const type=p.kind==='text_delta'?'text':'thinking';
      if(type==='text')this.text+=text;
      return this.emit({type,text});
    }
    if(e.type==='tool.updated'){
      if(p.kind==='result')return this.finishTool(toolId,p.result?.success===true,p.result?.content);
      if(p.kind==='progress'&&(p.stdoutTail||p.stderrTail))
        return this.emit({type:'tool-output',toolId,name:this.tools.get(toolId),text:failureText(p.stdoutTail||p.stderrTail,8000,[this.endpoint.key])});
      if(p.kind==='batch')for(const id of p.toolCallIds??[])await this.finishTool(id,p.errorCount===0);
      return;
    }
    if(e.type==='turn.failed')return this.fail(p.error??'ZCode 本轮执行失败');
    if(e.type!=='turn.completed')return;
    if(p.inputId&&p.inputId!==this.inputId)return;
    if(p.resultType==='cancelled')return this.finish('interrupted');
    if(p.resultType!=='success')return this.fail('ZCode 未完成本轮任务（'+(p.resultType??'未知原因')+'）');
    if(!this.text&&typeof p.response==='string'&&p.response)await this.emit({type:'text',text:p.response.replaceAll(this.endpoint.key,'[redacted]')});
    return this.finish('completed');
  }
  async finish(status){
    this.running=false;this.endpoint.setActive(false);this.requests.clear();this.tools.clear();
    await this.emit({type:'turn-end',status,promptAdmission:'accepted'});
  }
  async fail(error){
    if(!this.running||this.closed)return;
    await this.emit({type:'error',text:this.safeError(error).message});
    await this.finish('failed');
  }
  async cancel(){
    this.endpoint.setActive(false);
    if(this.running&&this.nativeId&&!this.rpc?.closedError)
      await this.rpc.request('session/stop',{sessionId:this.nativeId},3000);
  }
  async cleanUp(){
    if(this.temp)await rm(this.temp,{recursive:true,force:true,maxRetries:4,retryDelay:100}).catch(()=>{});
  }
  async close(){
    if(this.closing)return this.closing;
    this.closed=true;this.ready=false;this.endpoint.revoke();
    this.closing=(async()=>{
      for(const pending of this.requests.values()){
        try{this.rpc.respond(pending.id,pending.questions?{action:'cancel'}:denied);}catch{}
      }
      this.requests.clear();
      await this.cancel().catch(()=>{});
      this.running=false;this.tools.clear();
      try{await this.rpc?.close();}finally{await this.cleanUp();}
    })();
    return this.closing;
  }
}
