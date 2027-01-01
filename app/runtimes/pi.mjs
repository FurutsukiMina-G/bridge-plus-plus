import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {RuntimeLifecycle} from '../core/lifecycle.mjs';
import {launch,childEnvironment,JsonLines,stopProcess} from '../core/process.mjs';
import {nativeNode} from '../services/runtime-paths.mjs';
import {failureText} from '../services/failure-details.mjs';
import {commandView} from '../services/slash-commands.mjs';

export function piSettings({variant,model,session,endpoint}){
  const contextWindow=session.selection.contextBudget??variant.contextWindow??32768;
  return {providers:{bridgepp:{baseUrl:endpoint.baseURL,api:'openai-completions',apiKey:'$AWB_GATEWAY_KEY',
    compat:{supportsDeveloperRole:false,supportsStore:false,supportsUsageInStreaming:true,maxTokensField:'max_tokens'},
    models:[{id:variant.id,name:model.name,input:model.images===true?['text','image']:['text'],contextWindow,
      maxTokens:Math.min(variant.maxTokens,contextWindow-1),reasoning:false}]}}};
}
export class PiAdapter extends RuntimeLifecycle{
  pending=new Map();
  approvals=new Map();
  get reportsPromptAdmission(){return true;}
  send(body){
    if(this.closed||!this.child?.stdin.writable)throw new Error('Pi 连接已关闭');
    this.child.stdin.write(JSON.stringify(body)+'\n');
  }
  request(type,fields={},timeout=45000){
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('Pi RPC 超时 · '+type));},timeout);
      this.pending.set(id,{resolve,reject,timer});
      try{this.send({...fields,type,id});}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }
  async start(){
    const node=nativeNode(),home=join(this.dir,'pi'),sessions=join(home,'sessions');
    await mkdir(sessions,{recursive:true});
    await writeFile(join(home,'models.json'),JSON.stringify(piSettings(this)),{mode:0o600});
    await writeFile(join(home,'settings.json'),JSON.stringify({retry:{enabled:false}}),{mode:0o600});
    const env=childEnvironment();
    for(const key of Object.keys(env))if(/^(PI_|ANTHROPIC_|CLAUDE|OPENAI_|OPENCODE|AWB_)/i.test(key))delete env[key];
    Object.assign(env,node.env,{PI_CODING_AGENT_DIR:home,AWB_GATEWAY_KEY:this.endpoint.key});
    const args=[...node.args,this.runtime.executable,'--mode','rpc','--offline','--no-approve','--no-extensions','--no-mcp',
      '--provider','bridgepp','--model',this.variant.id,'--session-dir',sessions,'--session-id',this.session.id];
    if(this.permissionMode==='readonly')args.push('--tools','read,grep,find,ls');
    else if(this.permissionMode!=='auto')args.push('--extension',join(import.meta.dirname,'pi-permissions.mjs'));
    this.checkOpen();
    const child=this.child=(this.launchProcess??launch)(node.command,args,{cwd:this.project.path,env,exactEnv:true});
    const lines=new JsonLines(72*1024*1024);
    let stderr='';
    child.stderr.on('data',data=>{stderr=(stderr+data).slice(-1200);});
    const fail=error=>{this.rejectAll(error);if(this.closed)return;this.ready=false;this.starting=null;void this.enqueue(()=>this.finish(error.message));};
    child.on('error',fail);child.stdin.on('error',fail);
    child.once('close',code=>fail(new Error('Pi 已退出（'+code+'）'+failureText(stderr,800,[this.endpoint.key]))));
    lines.on('fault',error=>{fail(error);void stopProcess(child);});
    lines.on('message',message=>{
      if(message.type==='response'){
        const p=this.pending.get(message.id);if(!p)return;
        this.pending.delete(message.id);clearTimeout(p.timer);
        if(message.success)p.resolve(message.data);else p.reject(new Error(failureText(message.error,800,[this.endpoint.key])||'Pi 拒绝请求'));
      }else void this.enqueue(()=>this.closed?undefined:this.message(message));
    });
    child.stdout.on('data',chunk=>lines.push(chunk));child.stdout.once('end',()=>lines.end());
    try{
      const state=await this.request('get_state');
      if(state.model?.provider!=='bridgepp'||state.model.id!==this.variant.id||state.sessionId!==this.session.id||this.session.nativeId&&state.sessionId!==this.session.nativeId)throw new Error('Pi 未确认所选模型或会话，已停止发送');
      await this.readCommands();
      if(!['readonly','auto'].includes(this.permissionMode)&&!this.availableCommands.some(c=>c.name==='bridgepp-permissions'))
        throw new Error('Pi 权限扩展未加载，已停止发送');
      await this.saveNative(state.sessionId);
      await this.emit({type:'commands',...this.commandView()});
      await this.emit({type:'notice',text:'Pi · RPC 已连接'});
    }catch(error){await this.close();throw error;}
  }
  commandView(){return commandView('pi',this.session.selection.modelKey,this.availableCommands);}
  async readCommands(){
    const result=await this.request('get_commands');
    if(!Array.isArray(result?.commands))throw new Error('Pi 命令列表格式无效');
    this.availableCommands=result.commands;
  }
  async commands(){
    const warm=this.ready;
    await this.ensureStarted();this.checkOpen();
    if(warm&&!this.running)await this.readCommands();
    return this.commandView();
  }
  async executeCommand(command,args,line,attachments=[]){
    if(!['compact','session'].includes(command.name)){
      await this.prompt(line,attachments);return {pending:true};
    }
    if(attachments.length)throw new Error('Pi 本地命令不支持附件，请单独发送。');
    await this.ensureStarted();this.checkOpen();
    let text;
    if(command.name==='compact'){
      const compact=await this.request('compact',args?{customInstructions:args}:{},1800000).catch(error=>{
        if(/nothing to compact \(session too small\)/i.test(error.message))return null;
        throw error;
      });
      if(compact===null){
        await this.emit({type:'notice',source:'commands',text:'Pi 会话内容较少，当前无需压缩。'});
        return {pending:false};
      }
      const before=compact?.tokensBefore,after=compact?.estimatedTokensAfter;
      text='Pi 已压缩上下文'+(Number.isFinite(before)&&Number.isFinite(after)?'（'+before+' → 约 '+after+' tokens）':'。');
    }else{
      if(args)throw new Error('用法：/session');
      const stats=await this.request('get_session_stats');
      const count=n=>Number.isFinite(n)?n:'未知';
      text='Pi 会话 · 消息 '+count(stats.totalMessages)+' · 工具调用 '+count(stats.toolCalls)+' · 输入 '+count(stats.tokens?.input)+' · 输出 '+count(stats.tokens?.output)+' · 上下文 '+count(stats.contextUsage?.tokens)+' / '+count(stats.contextUsage?.contextWindow);
    }
    await this.emit({type:'notice',source:'commands',text});
    return {pending:false};
  }
  async prompt(text,attachments=[]){
    await this.ensureStarted();this.checkOpen();
    const images=await Promise.all(attachments.map(async a=>{
      if(a.kind!=='image')throw new Error('Pi 暂只支持图片附件');
      return {type:'image',mimeType:a.mime,data:(await readFile(a.path)).toString('base64')};
    }));
    this.running=true;this.cancelled=false;this.failure=null;
    try{
      const response=await this.request('prompt',{message:text,...images.length?{images}:{}});
      if(response?.disposition==='handled')void this.enqueue(()=>this.finish());
      return {promptAdmission:'accepted'};
    }catch(error){this.running=false;throw error;}
  }
  async message(m){
    if(m.type==='extension_ui_request'){
      if(m.method!=='confirm'||!this.running){this.send({type:'extension_ui_response',id:m.id,cancelled:true});return;}
      const approvalId='pi:'+randomUUID();this.approvals.set(approvalId,m.id);
      let data;try{data=JSON.parse(m.message);}catch{data={message:m.message};}
      return this.emit({type:'approval',approvalId,name:m.title,data,choices:['approve','reject']});
    }
    if(!this.running)return;
    if(m.type==='message_update'){
      const e=m.assistantMessageEvent;
      if(e?.type==='text_delta'||e?.type==='thinking_delta')return this.emit({type:e.type==='text_delta'?'text':'thinking',text:e.delta});
    }
    if(m.type==='message_end'&&m.message?.role==='assistant'){
      const {stopReason,errorMessage}=m.message;
      if(stopReason==='error')this.failure=failureText(errorMessage,1000,[this.endpoint.key])||'Pi 请求失败';
      if(['aborted','length'].includes(stopReason))this.cancelled=true;
    }
    const type={tool_execution_start:'tool-start',tool_execution_update:'tool-output',tool_execution_end:'tool-end'}[m.type];
    if(type)return this.emit({type,toolId:m.toolCallId,name:m.toolName,data:m.args??m.result??m.partialResult});
    if(m.type==='agent_settled')await this.finish(this.failure);
  }
  async finish(error){
    if(!this.running||this.closed)return;
    this.running=false;this.approvals.clear();
    if(error&&!this.cancelled)await this.emit({type:'error',text:error});
    await this.emit({type:'turn-end',status:this.cancelled?'interrupted':error?'failed':'completed',promptAdmission:'accepted'});
  }
  async approve(id,choice){
    const native=this.approvals.get(id);if(!native)throw new Error('授权已过期');
    this.send({type:'extension_ui_response',id:native,confirmed:choice==='approve'});this.approvals.delete(id);
  }
  async cancel(){this.cancelled=true;for(const id of this.approvals.keys())await this.approve(id,'reject');if(this.running)await this.request('abort');}
  rejectAll(error){for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();}
  async close(){this.closed=true;this.ready=false;this.running=false;this.approvals.clear();this.rejectAll(new Error('Pi 已关闭'));await stopProcess(this.child);}
}
