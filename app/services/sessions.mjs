import {randomUUID} from 'node:crypto';
import {mkdir,readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {variantFor,validateSelection} from '../core/catalog.mjs';
import {CancelledError} from '../core/lifecycle.mjs';
import {DshHost} from './dsh-host.mjs';
import {DshAdapter} from '../runtimes/dsh.mjs';
import {KimiAcpAdapter} from '../runtimes/kimi-acp.mjs';
import {CodexAdapter,connectCodexDeletion} from '../runtimes/codex.mjs';
import {AntigravityAdapter} from '../runtimes/antigravity.mjs';
import {OpenCodeAdapter} from '../runtimes/opencode.mjs';
import {ZCodeAdapter} from '../runtimes/zcode.mjs';
import {PiAdapter} from '../runtimes/pi.mjs';
import {ClaudeAdapter} from '../runtimes/claude.mjs';
import {taskIntent,planEntries,unfinishedTask,taskContinuationPrompt,budgetContinuationPrompt,TASK_CONTINUATION_LIMIT} from './turn-completion.mjs';
import {EffGuardrails,resolveDefaults,BUDGET_BALANCE_POLL_MS} from './eff-guardrails.mjs';
export {BUDGET_BALANCE_POLL_MS};
import {processIdentity,sameProcess} from './process-identity.mjs';
import {validatePermissionMode,migratePermissionMode,sessionPermissionView} from './runtime-permissions.mjs';
import {redactMedia,MediaClaimError} from './media.mjs';
import {assertRuntimeReady} from './runtime-availability.mjs';
import {failureText,failureValue,runtimeReason} from './failure-details.mjs';
import {resolveSessionReferences} from './session-references.mjs';
import {interjectCapability,queuedBatch} from './session-input.mjs';
import {AgentRules,rulesPrefix} from './agent-rules.mjs';
import {commandKey,commandView,slashInput,findCommand,commandConflict} from './slash-commands.mjs';
import {runtimeIdlePolicy} from './startup-preferences.mjs';
import {validId} from '../core/store.mjs';
import {codexSessionHome} from './codex-config.mjs';
import {isDshSessionId,removeSessionFiles,sessionFilePath} from './session-files.mjs';

const defaults={opencode:OpenCodeAdapter,pi:PiAdapter,zcode:ZCodeAdapter,dsh:DshAdapter,kimi:KimiAcpAdapter,codex:CodexAdapter,claude:ClaudeAdapter,antigravity:AntigravityAdapter};
const failureSources={qoder:'Qoder',workbuddy:'WorkBuddy',opencode:'OpenCode',openai:'OpenAI 兼容 API'};
async function hasClaudeNativeRecord(configDir,id){
  const root=join(configDir,'projects');let entries;
  try{entries=await readdir(root,{withFileTypes:true});}catch{return false;}
  for(const entry of entries){if(!entry.isDirectory())continue;try{await stat(join(root,entry.name,`${id}.jsonl`));return true;}catch{}}
  return false;
}
export class Sessions {
  constructor(store,providers,gateway,runtimes,{constructors=defaults,identifyProcess=processIdentity,media,capabilities,runtimeReady,now=Date.now,adapterIdleMs=600000,adapterMaxIdle=4,adapterSweepMs=60000,commandTimeoutMs=15000,startupPolicy=null,dshNativeOpen=()=>false,createCodexDeletionClient,setTimer=null,clearTimer=null,setTimeout:setTimeoutOption=null,clearTimeout:clearTimeoutOption=null,timers=null}={}){
    this.media=media;this.capabilities=capabilities;this.runtimeReady=runtimeReady;this.now=now;this.adapterIdleMs=adapterIdleMs;this.adapterMaxIdle=adapterMaxIdle;this.startupPolicy=startupPolicy;this.dshNativeOpen=dshNativeOpen;this.dshWindowClaims=0;this.dshLastUsed=0;this.recycleSoonTimer=null;this.recycleSoonAt=Infinity;
    this.inputLocks=new Map();this.sendingQueue=new Set();this.draining=new Set();
    this.commandTimeoutMs=Math.min(15000,Math.max(1,commandTimeoutMs));this.commandFlights=new Map();this.adapterFlights=new Map();
    this.createCodexDeletionClient=createCodexDeletionClient;this.deletionQueue=Promise.resolve();this.adapterClosings=new Map();
    Object.assign(this,{store,providers,gateway,runtimes,constructors,identifyProcess});this.adapters=new Map();this.adapterUsed=new Map();this.runs=new Map();this.rebinding=new Set();this.permissionChanging=new Set();this.external=new Map();this.closed=false;this.adapterTimer=setInterval(()=>{void this.recycleAdapters().catch(()=>{});},adapterSweepMs);this.adapterTimer.unref();
    this._setTimer=setTimer??setTimeoutOption??timers?.setTimeout??timers?.set??setTimeout;
    this._clearTimer=clearTimer??clearTimeoutOption??timers?.clearTimeout??timers?.clear??clearTimeout;
    this.budgetPollTimers=new Map();
    this.budgetPollInFlight=new Map();
    this.lastAccountReadAt=new Map();
    this.accountSnapshotSeq=0;
    this.budgetPollError=null;
    this.effTasks=new Set();
    this.closeSignal=new Promise(resolve=>{this.resolveClose=resolve;});
    this.eff=new EffGuardrails({store,providers,now,newId:randomUUID,cancel:(id,opts)=>this.cancel(id,opts),isBusy:id=>this.adapterBusy(this.store.session(id),this.adapters.get(id)),getRun:id=>this.runs.get(id),getRuntimes:()=>this.runtimes,isClosed:()=>this.closed,trackBackground:task=>this.trackEff(task)});
    this.onAccountSnapshot=payload=>this.noteAccountSnapshotSeen(payload);
    if(this.providers&&typeof this.providers.on==='function')this.providers.on('account-snapshot',this.onAccountSnapshot);
    this.agentRules=new AgentRules(store,{providers,gateway,recordAuxUsage:(parentId,event,bill,originTurnId)=>this.eff.recordAuxUsage(parentId,event,bill,originTurnId),getOriginTurnId:parentId=>this.runs.get(parentId)?.id??null});
    for(const session of store.state?.sessions??[])if(Number.isSafeInteger(session.nativeClientPid)&&session.nativeClientPid>0){try{process.kill(session.nativeClientPid,0);this.external.set(session.id,{restoredPid:session.nativeClientPid});const src=session.selection?.modelKey?.split(':')[0];if(['qoder','workbuddy'].includes(src))this.eff.markReconciliationPolluted(src,'native_activity');}catch(error){if(error.code!=='ESRCH'){this.external.set(session.id,{restoredPid:session.nativeClientPid});const src=session.selection?.modelKey?.split(':')[0];if(['qoder','workbuddy'].includes(src))this.eff.markReconciliationPolluted(src,'native_activity');}}}
    if(gateway){
      gateway.requestContext=id=>this.agentRules.originTurnId(id)??this.runs.get(id)?.id;
      gateway.onEffRequest=meta=>this.eff.openRequest(meta);
      gateway.onUsage=async(id,event,turnId,bill)=>{
        if(await this.agentRules.acceptUsage(id,event,bill))return;
        const run=this.runs.get(id);
        if(run&&run.id===turnId&&!run.terminal)return this.receive(this.store.session(id),run.adapter,event,bill);
        if(event?.type==='usage'&&event.scope==='request')return this.eff.recordLateUsage(id,event,bill,turnId);
      };
      gateway.onSuccess=(id,turnId)=>gateway.onUsage(id,{type:'native-event',source:'gateway',name:'gateway/request-completed'},turnId);
    }
  }
  trackEff(promise){
    const task=Promise.resolve(promise);
    this.effTasks.add(task);
    task.then(()=>this.effTasks.delete(task),()=>this.effTasks.delete(task));
    task.catch(()=>{});
    return task;
  }
  isEffIdle(){
    return this.effTasks.size===0&&(typeof this.eff?.isEffIdle!=='function'||this.eff.isEffIdle());
  }
  async whenEffIdle(limit=50){
    for(let round=0;round<limit;round++){
      const pending=[...this.effTasks];
      if(pending.length)await Promise.allSettled(pending);
      if(typeof this.eff?.whenEffIdle==='function')await this.eff.whenEffIdle(limit);
      await Promise.resolve();
      if(this.isEffIdle())return true;
    }
    return this.isEffIdle();
  }
  touchAdapter(id){
    if(this.adapters.has(id)){
      const t=this.now();
      this.adapterUsed.set(id,t);
      try{if(this.store.session(id)?.runtimeId==='dsh')this.dshLastUsed=t;}catch{}
    }
  }
  touchDsh(){this.dshLastUsed=this.now();}
  claimDshWindow(){
    this.assertDshAvailable();
    this.dshWindowClaims++;this.touchDsh();
    for(const s of this.store.state.sessions)if(s.runtimeId==='dsh'){const src=s.selection?.modelKey?.split(':')[0];if(['qoder','workbuddy'].includes(src)){this.eff.markCalibrationPolluted(src,'dsh_native_window');this.eff.markReconciliationPolluted(src,'native_activity');}}
    let released=false;
    return ()=>{if(!released){released=true;this.dshWindowClaims--;this.touchDsh();this.applyStartupPolicy();}};
  }
  scheduleQuickRecycle(delayMs){
    if(this.closed)return;
    const wait=Math.max(50,Number(delayMs)||0),target=this.now()+wait;
    if(this.recycleSoonTimer&&this.recycleSoonAt<=target)return;
    clearTimeout(this.recycleSoonTimer);
    this.recycleSoonAt=target;
    this.recycleSoonTimer=setTimeout(()=>{this.recycleSoonTimer=null;this.recycleSoonAt=Infinity;void this.recycleAdapters().catch(()=>{});},wait);
    this.recycleSoonTimer.unref?.();
  }
  isWorkerBusy(source,runtimeId){
    if(runtimeId==='dsh'&&(this.dshWindowClaims||this.dshNativeOpen()))return true;
    for(const s of this.store.state.sessions){
      if(s.runtimeId===runtimeId&&s.selection?.modelKey?.startsWith(source+':')&&this.adapterBusy(s,this.adapters.get(s.id)))return true;
    }
    return false;
  }
  adapterBusy(session,adapter){
    return this.store.deletingSessions?.has(session.id)||Boolean(this.sessionBusyReason(session,adapter));
  }
  sessionBusyReason(session,adapter=this.adapters.get(session.id)){
    const id=session.id;
    if(this.nativeBusy(id))return '原生完整界面还开着，请先关闭';
    if(this.runs.get(id)?.approvals?.size||adapter?.requests?.size||session.status==='waiting')return '正在等待你的审批或回答';
    if(this.runs.has(id)||adapter?.running||['running','starting','stopping'].includes(session.status))return '会话正在运行，请先停止';
    if(session.queue?.length)return '还有排队消息，请先取回或发送';
    if(this.rebinding.has(id)||this.permissionChanging.has(id)||session.selectionNext)return '会话有待应用的设置，请先处理';
    if(this.adapterFlights.has(id)||this.adapterClosings.has(id)||this.commandFlights.has(id)||this.inputLocks.has(id)||this.draining.has(id))return '会话正在使用，请稍后重试';
    return null;
  }
  applyStartupPolicy(){
    if(this.closed)return;
    void this.recycleAdapters().catch(()=>{});
  }
  async recycleAdapters(){
    if(this.closed)return;
    if(typeof this.startupPolicy!=='function'){
      const candidates=[];for(const [id,adapter]of this.adapters){const session=this.store.session(id);if(session.runtimeId==='dsh'||session.runtimeId==='codex'&&session.selection.modelKey==='native'||this.adapterBusy(session,adapter))continue;candidates.push({id,adapter,used:this.adapterUsed.get(id)??0});}candidates.sort((a,b)=>a.used-b.used);const remove=new Set(candidates.filter(row=>this.now()-row.used>this.adapterIdleMs).map(row=>row.id));for(const row of candidates){if(candidates.length-remove.size<=this.adapterMaxIdle)break;remove.add(row.id);}for(const row of candidates)if(remove.has(row.id)&&this.canRecycleAdapter(row))await this.retireAdapter(row.id).catch(()=>{});
      return;
    }
    const prefs=this.startupPolicy(),now=this.now(),byRuntime=new Map();
    let nextWake=Infinity;
    for(const [id,adapter]of this.adapters){
      const session=this.store.session(id);
      if(session.runtimeId==='codex'&&session.selection.modelKey==='native'||this.adapterBusy(session,adapter))continue;
      const list=byRuntime.get(session.runtimeId)??[];
      list.push({id,adapter,used:this.adapterUsed.get(id)??0});
      byRuntime.set(session.runtimeId,list);
    }
    for(const [runtimeId,candidates]of byRuntime){
      const policy=runtimeIdlePolicy(prefs,runtimeId);
      candidates.sort((a,b)=>a.used-b.used);
      const remove=new Set(candidates.filter(row=>now-row.used>policy.idleMs).map(row=>row.id));
      if(policy.keepWarm){
        for(const row of candidates){if(candidates.length-remove.size<=policy.maxIdle)break;remove.add(row.id);}
      }else{
        for(const row of candidates)if(!remove.has(row.id))nextWake=Math.min(nextWake,policy.idleMs-(now-row.used)+250);
      }
      for(const row of candidates){
        if(!remove.has(row.id))continue;
        if(!this.canRecycleAdapter(row))continue;
        await this.retireAdapter(row.id).catch(()=>{});
      }
    }
    const dshPolicy=runtimeIdlePolicy(prefs,'dsh');
    if(!this.closed&&!this.dshDeleting&&!dshPolicy.keepWarm&&this.dsh&&!this.dshWindowClaims&&!this.dshNativeOpen()){
      const hasDshActivity=this.store.state.sessions.some(s=>s.runtimeId==='dsh'&&(this.adapters.has(s.id)||this.adapterBusy(s)));
      if(!hasDshActivity){
        const idle=now-this.dshLastUsed;
        if(idle>dshPolicy.idleMs){
          await this.stopDshHost();
        }
        else nextWake=Math.min(nextWake,dshPolicy.idleMs-idle+250);
      }
    }
    if(Number.isFinite(nextWake))this.scheduleQuickRecycle(nextWake);
  }
  canRecycleAdapter({id,adapter,used}){
    return !this.closed&&this.adapters.get(id)===adapter&&(this.adapterUsed.get(id)??0)===used&&!this.adapterBusy(this.store.session(id),adapter);
  }
  async retireAdapter(id){
    if(this.adapterClosings.has(id))return this.adapterClosings.get(id);
    const adapter=this.adapters.get(id);
    if(!adapter)return;
    this.adapterUsed.delete(id);
    const closing=Promise.resolve().then(()=>adapter.close()).then(()=>{
      if(this.adapters.get(id)===adapter)this.adapters.delete(id);
    }).finally(()=>this.adapterClosings.delete(id));
    this.adapterClosings.set(id,closing);
    return closing;
  }
  assertDshAvailable(){if(this.dshDeleting)throw new Error('DSH 正在清理会话，请稍后重试');}
  async stopDshHost(){
    if(!this.dshClosing&&this.dsh){
      const host=this.dsh;
      this.dshClosing=Promise.resolve().then(()=>host.close()).then(()=>{if(this.dsh===host)this.dsh=null;}).finally(()=>{this.dshClosing=null;});
    }
    await this.dshClosing;
  }
  async deleteSessions(sessionIds){
    if(!Array.isArray(sessionIds)||sessionIds.length<1||sessionIds.length>1000||!Array.from(sessionIds).every(validId)){
      throw new Error('请选择 1–1000 个有效会话');
    }
    if(this.closed)throw new Error('工作区正在关闭');
    const ids=[...new Set(sessionIds)],rows=[],errors=new Map(),locked=this.store.deletingSessions;
    const byId=new Map(this.store.state.sessions.map(row=>[row.id,row])),caseConflicts=new Set();
    if(process.platform==='win32'){
      const seen=new Set();
      for(const id of byId.keys()){
        const key=id.toLowerCase();
        if(seen.has(key))caseConflicts.add(key);
        seen.add(key);
      }
    }
    for(const id of ids){
      const session=byId.get(id);
      const reason=locked.has(id)?'会话正在删除，请稍后重试':!session?'会话不存在':caseConflicts.has(id.toLowerCase())?'会话标识与其他会话的文件名冲突':this.sessionBusyReason(session);
      if(reason)errors.set(id,reason);
      else{locked.add(id);rows.push(session);}
    }
    const task=this.deletionQueue.then(()=>this.deleteLockedSessions(rows,errors));
    this.deletionQueue=task.catch(()=>{});
    try{
      const {deleted,warnings}=await task;
      return {deleted,failed:ids.filter(id=>errors.has(id)).map(id=>({id,error:errors.get(id)})),warnings};
    }finally{for(const {id} of rows)locked.delete(id);}
  }
  async deleteLockedSessions(rows,errors){
    const ready=[],deleted=[],warnings=[];
    const dshRows=rows.filter(row=>row.runtimeId==='dsh'&&isDshSessionId(row.nativeId));
    let dshHost,codexClient;
    const codexDeletion=()=>codexClient??=this.connectCodexDeletion();
    this.dshDeleting=dshRows.length>0;
    try{
      if(dshRows.length)dshHost=await this.prepareDshDeletion(dshRows,errors);
      for(const session of rows){
        const {id}=session;
        if(errors.has(id))continue;
        try{
          await this.retireAdapter(id);
          this.gateway?.forgetSession?.(session);
          await sessionFilePath(this.store.root,['sessions',id+'.jsonl']);
          await this.store.prepareSessionDeletion(id);
          ready.push(session);
        }catch{errors.set(id,'无法关闭会话或保存日志，请稍后重试');}
      }
      if(!ready.length)return {deleted,warnings};
      const plans=ready.map(session=>this.deletionPlan(session));
      try{await this.store.removeSessions(ready.map(row=>row.id),plans);}
      catch{
        for(const {id} of ready)errors.set(id,'无法保存会话索引，请稍后重试');
        return {deleted,warnings};
      }
      for(const plan of plans){
        const {id}=plan;
        deleted.push(id);
        this.media?.forgetSession?.(id);
        this.eff.forgetSession(id);
        const problems=await this.cleanDeletedSession(plan,dshHost,codexDeletion);
        if(problems.length)warnings.push({id,warning:problems.join('，')});
      }
      return {deleted,warnings};
    }finally{
      this.dshDeleting=false;
      await codexClient?.then(client=>client.close()).catch(()=>{});
    }
  }
  async prepareDshDeletion(rows,errors){
    try{
      if(this.dshWindowClaims||this.dshNativeOpen())throw new Error('原生完整界面还开着，请先关闭');
      await this.dshClosing;
      const host=this.dsh;
      if(!host)return null;
      const nativeBusy=new Set();
      if(host.flight||host.origin){
        const {items}=await host.rpc('session/list',{_request:{}});
        if(!Array.isArray(items))throw new Error('无法确认 DSH 会话状态，请稍后重试');
        for(const item of items){
          const inbox=item.projections?.values?.inbox;
          if(item.running||inbox?.['next-step']?.length||inbox?.['next-turn']?.length)nativeBusy.add(item.sessionId);
        }
      }
      for(const row of rows)if(nativeBusy.has(row.nativeId))errors.set(row.id,'DSH 原生会话正在运行或有排队消息');
      if(rows.every(row=>errors.has(row.id)))return null;
      if(host.origin&&typeof host.deleteSession==='function')return host;
      if(nativeBusy.size||this.store.state.sessions.some(row=>row.runtimeId==='dsh'&&this.sessionBusyReason(row))){
        throw new Error('DSH 宿主还有会话正在使用，请稍后重试');
      }
      for(const [id,adapter] of this.adapters)if(adapter.host===host||this.store.session(id).runtimeId==='dsh')await this.retireAdapter(id);
      await this.stopDshHost();
    }catch(error){
      const message=['原生完整界面还开着，请先关闭','DSH 宿主还有会话正在使用，请稍后重试'].includes(error.message)?error.message:'无法确认 DSH 宿主空闲或已退出，请稍后重试';
      for(const {id} of rows)if(!errors.has(id))errors.set(id,message);
    }
    return null;
  }
  async connectCodexDeletion(){
    const executable=this.runtimes.find(row=>row.id==='codex')?.executable;
    if(!executable)throw new Error('Codex executable unavailable');
    const home=await sessionFilePath(this.store.root,['engines','codex','home']);
    return connectCodexDeletion({executable,home,createClient:this.createCodexDeletionClient});
  }
  deletionPlan(session){
    const {id,runtimeId,nativeId,projectId,nativeHome}=session;
    const project=this.store.state.projects.find(row=>row.id===session.projectId);
    const source=String(session.selection?.modelKey??'').split(':')[0];
    const pending=['files'];
    if(runtimeId==='dsh'&&isDshSessionId(nativeId))pending.push('dsh');
    if(runtimeId==='codex'&&nativeId&&['qoder','workbuddy','opencode','openai'].includes(source)&&codexSessionHome(session,this.store.root)){
      pending.push('codex');
    }
    return {id,runtimeId,nativeId:pending.length>1?nativeId:null,projectId,projectPath:project?.path??null,
      nativeHome:nativeHome==='bridge'?'bridge':null,source:['qoder','workbuddy','opencode','openai'].includes(source)?source:null,pending};
  }
  async resumeSessionCleanup(){
    const task=this.deletionQueue.then(async()=>{
      const plans=[...(this.store.state.sessionCleanup??[])],errors=new Map(),warnings=[];
      const dshPlans=plans.filter(row=>row.pending.includes('dsh')&&row.runtimeId==='dsh'&&isDshSessionId(row.nativeId));
      this.dshDeleting=dshPlans.length>0;
      let codexClient;
      try{
        const dshHost=dshPlans.length?await this.prepareDshDeletion(dshPlans,errors):null;
        for(const plan of plans){
          const problems=errors.has(plan.id)?[errors.get(plan.id)]:
            await this.cleanDeletedSession(plan,dshHost,()=>codexClient??=this.connectCodexDeletion());
          if(problems.length)warnings.push({id:plan.id,warning:problems.join('，')});
        }
        return warnings;
      }finally{
        this.dshDeleting=false;
        await codexClient?.then(client=>client.close()).catch(()=>{});
      }
    });
    this.deletionQueue=task.catch(()=>{});
    return task;
  }
  async cleanDeletedSession(plan,dshHost,codexDeletion){
    const {id,runtimeId,nativeId,projectPath,pending}=plan,problems=[];
    const sameId=(left,right)=>typeof left==='string'&&typeof right==='string'&&(process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right);
    if(this.store.state.sessions.some(row=>sameId(row.id,id)||nativeId&&row.runtimeId===runtimeId&&sameId(row.nativeId,nativeId))){
      return ['清理归属与仍存在的会话冲突，已保留计划'];
    }
    const complete=async stages=>{
      try{await this.store.completeSessionCleanup(id,stages);}catch{problems.push('无法保存清理进度');}
    };
    const dsh=pending.includes('dsh')&&runtimeId==='dsh'&&isDshSessionId(nativeId);
    if(dsh&&dshHost){
      try{await dshHost.deleteSession(nativeId);await complete(['dsh']);}catch{problems.push('DSH 原生会话删除失败');}
    }
    if(pending.includes('codex')){
      if(runtimeId!=='codex'||!validId(nativeId)||plan.nativeHome!=='bridge'||!['qoder','workbuddy','opencode','openai'].includes(plan.source)){
        problems.push('无法核实 Codex 网关线程归属');
      }else try{await (await codexDeletion()).deleteThread(nativeId);await complete(['codex']);}catch{problems.push('Codex 网关线程删除失败');}
    }
    if(pending.includes('files')||dsh&&!dshHost){
      const errors=await removeSessionFiles(this.store.root,plan,projectPath,{dshDeleted:!dsh||!!dshHost});
      problems.push(...errors);
      if(!errors.length)await complete(['files',...dsh&&!dshHost?['dsh']:[]]);
    }
    return problems;
  }
  ensureReady(runtimeId){return assertRuntimeReady(this.runtimes.find(r=>r.id===runtimeId),this.runtimeReady?.(runtimeId));}
  validate(runtimeId,selection){
    if(!selection||typeof selection.modelKey!=='string')throw new Error('请选择模型');
    if(['pi','opencode','zcode'].includes(runtimeId)&&selection.modelKey==='native')throw new Error('请选择已接入的模型源和模型');
    if(runtimeId==='claude'&&selection.modelKey==='native')throw new Error('Claude Code 在 Bridge++ 里只使用 Qoder CN / WorkBuddy / OpenCode / OpenAI 兼容模型，不使用 Claude 模型');
    if(selection.modelKey==='native')return {...selection};
    const model=this.providers.get(selection.modelKey);
    if(runtimeId==='claude'&&!['qoder','workbuddy','opencode','openai'].includes(model.source))throw new Error('Claude Code 在 Bridge++ 里只使用 Qoder CN / WorkBuddy / OpenCode / OpenAI 兼容模型，不使用 Claude 模型');
    if(runtimeId==='zcode'&&!['qoder','workbuddy','opencode','openai'].includes(model.source))throw new Error('ZCode 需要选择工作台支持的网关模型');
    if(model.source==='opencode'&&model.tier==='free'&&runtimeId!=='opencode')throw new Error('OpenCode 免费模型仅支持 OpenCode 运行环境');
    if(model.boundRuntime&&runtimeId!==model.boundRuntime)throw new Error('Antigravity 来源的 Gemini 仅由 Antigravity 执行，请选择 Antigravity 后端');
    if(runtimeId==='antigravity'&&model.source!=='antigravity')throw new Error('Antigravity 使用其独立 Gemini 模型源，请选择该来源或原生模型');
    const selected=validateSelection(model,selection);
    if(model.tools===false)throw new Error('此模型源明确不支持工具调用，无法用于 agent 会话');
    return model.source==='antigravity'?{...selected,nativeModel:model.id,modelSource:'antigravity'}:selected;
  }
  async create({projectId,runtimeId,selection,title,recordRules,budgetCredits,purpose,confirmLowBalance=false}){
    if(this.closed)throw new Error('工作区正在关闭');this.store.project(projectId);
    if(!selection?.modelKey||!runtimeId){
      const resolved=resolveDefaults({modelKey:selection?.modelKey,runtimeId,purpose,preferences:this.store.state.preferences},this.store.state.catalog,this.runtimes);
      if(!resolved.modelKey)throw Object.assign(new Error('请选择模型'),{code:'EFF_SELECTION_INVALID'});
      if(!resolved.runtimeId)throw Object.assign(new Error('请选择开发工具环境'),{code:'EFF_SELECTION_INVALID'});
      runtimeId=resolved.runtimeId;
      if(!selection){
        selection={modelKey:resolved.modelKey,...(resolved.model?{identity:resolved.model.identity,contextTokens:resolved.model.defaultContextTokens??resolved.model.contextMaximum??null,...(resolved.model.defaultReasoning?{reasoning:resolved.model.defaultReasoning}:{})}:{})};
      }
    }
    const runtime=this.runtimes.find(r=>r.id===runtimeId);if(!runtime)throw new Error('请选择开发工具环境');
    this.ensureReady(runtimeId);
    selection=this.validate(runtimeId,selection);
    const limitCredits=this.eff.validateCreateBudget(selection,budgetCredits);
    const gated=this.eff.gateSync('create',{modelKey:selection.modelKey,selection},confirmLowBalance===true);
    if(!gated.ok)return gated.confirmation;
    const preference=this.store.state.preferences.runtimes[runtimeId]??{};
    const saved=runtimeId==='codex'&&selection.modelKey==='native'&&Object.hasOwn(preference,'nativePermissionMode')?preference.nativePermissionMode:preference.permissionMode;
    const resolved=migratePermissionMode(runtime,selection,saved??runtime.permissions?.default??null);
    const permissionMode=validatePermissionMode(runtime,resolved.mode,selection);
    const session={id:randomUUID(),projectId,runtimeId,selection,permissionMode,title:typeof title==='string'&&title.trim()?title.trim().slice(0,100):'新会话',status:'idle',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),nativeId:null,
      eff:{version:2,budget:null,estimatedCredits:0,imputedCredits:0,revision:0,lastUsageId:null,lastTurnId:null,stats:null,lastTurn:null,rateAlertAt:null,samplesByPair:{},reconciliation:{version:2,closedWindows:[],openWindow:null,legacyUntilUsageId:null,lastReason:null}}};
    if(limitCredits!==null)session.eff.budget=this.eff.createBudgetSegment(session,limitCredits);
    if(resolved.migration)session.permissionMigration=resolved.migration;
    if(recordRules===false)session.recordRules=false;
    await this.store.mutate(s=>{s.sessions.unshift(session);});
    this.eff.markFreshSession(session.id);
    return session;
  }
  async adapter(session,run){
    this.store.sessionForRequest(session.id);
    if(session.runtimeId==='dsh')this.assertDshAvailable();
    if(run?.cancelled||this.closed)throw new CancelledError();
    let flight=this.adapterFlights.get(session.id);if(!flight){flight=this.createAdapter(session,run);this.adapterFlights.set(session.id,flight);void flight.finally(()=>{if(this.adapterFlights.get(session.id)===flight)this.adapterFlights.delete(session.id);}).catch(()=>{});}return flight;
  }
  async createAdapter(session,run){
    if(this.adapterClosings.has(session.id))await this.adapterClosings.get(session.id);
    this.ensureReady(session.runtimeId);
    session.selection=this.validate(session.runtimeId,session.selection);
    if(run?.cancelled||this.closed)throw new CancelledError();
    const cached=this.adapters.get(session.id);if(cached&&!cached.closed&&!cached.rpc?.closedError){this.touchAdapter(session.id);return cached;}
    if(cached){this.adapters.delete(session.id);await cached.close().catch(()=>{});}
    const runtime=this.runtimes.find(r=>r.id===session.runtimeId);if(!runtime?.installed)throw new Error('Native runtime is unavailable');
    const project=this.store.project(session.projectId),dir=join(this.store.root,'sessions',session.id);await mkdir(dir,{recursive:true});
    let model,variant,endpoint;
    if(session.selection.modelKey!=='native'){
      model=this.providers.get(session.selection.modelKey);
      if(model.source!=='antigravity'&&!(model.source==='opencode'&&model.tier==='free')){variant=variantFor(model,session.selection);endpoint=await this.gateway.register(model,variant,session.selection,session.runtimeId,session.id);}
    }
    if(run?.cancelled||this.closed)throw new CancelledError();
    let adapter;
    const emit=event=>this.receive(session,adapter,event);
    const saveNative=async(nativeId,metadata={})=>{await this.store.mutate(()=>{session.nativeId=nativeId;for(const key of ['nativeHome','rulesVersion'])if(Object.hasOwn(metadata,key))session[key]=metadata[key];});};
    const resolved=migratePermissionMode(runtime,session.selection,session.permissionMode),permissionMode=validatePermissionMode(runtime,resolved.mode,session.selection);
    if(resolved.migration){await this.store.mutate(()=>{session.permissionMode=permissionMode;session.permissionMigration=resolved.migration;});await this.store.event(session.id,{type:'notice',source:'permissions',text:resolved.migration.reason});}
    const options={runtime,project,session,dir,mediaDir:join(this.store.root,'media/sessions',session.id),model,variant,endpoint,selection:session.selection,permissionMode,emit,saveNative,agentRules:this.agentRules};
    if(session.runtimeId==='claude')options.configDir=join(this.store.root,'engines/claude-code/config');
    if(session.runtimeId==='dsh'){
      if(!model)throw new Error('DSH 统一会话需选择已接入的模型源；原生模型可在完整界面使用。');
      await this.dshClosing;
      if(run?.cancelled||this.closed)throw new CancelledError();
      this.dsh??=new DshHost(this.store,runtime,{gateway:this.gateway});this.dshLastUsed=this.now();options.host=this.dsh;
    }
    adapter=new this.constructors[session.runtimeId](options);this.adapters.set(session.id,adapter);this.touchAdapter(session.id);return adapter;
  }
  runtimeCommands(runtimeId,modelKey,projectId){
    if(!this.runtimes.some(r=>r.id===runtimeId))throw new Error('未知执行环境');
    const projects=this.store.state.projects??[];
    const project=projectId??(projects.length===1?projects[0].id:null);
    const cached=project&&this.store.state.commandCatalogs?.[commandKey(runtimeId,modelKey)+':'+project];
    if(cached)return commandView(runtimeId,modelKey,cached.commands);
    const base=commandView(runtimeId,modelKey,[],{cold:true});
    return {...base,stale:base.source==='native'};
  }
  async cacheCommands(session,view){
    const value={runtimeId:session.runtimeId,source:view.source,commands:view.commands,note:view.note??null,stale:false},key=commandKey(session.runtimeId,session.selection.modelKey)+':'+session.projectId;
    const changed=JSON.stringify(session.commandCatalog?.view)!==JSON.stringify(value);
    await this.store.mutate(state=>{state.commandCatalogs??={};state.commandCatalogs[key]=value;session.commandCatalog={modelKey:session.selection.modelKey,view:value};});
    if(changed)this.store.emit('event',{type:'commands',sessionId:session.id,runtimeId:session.runtimeId});return structuredClone(value);
  }
  async commands(id){
    if(this.closed)throw new Error('工作区正在关闭');const session=this.store.sessionForRequest(id);
    const fallback=()=>{
      const {runtimeId,selection:{modelKey},projectId}=session;
      const cached=session.commandCatalog?.modelKey===modelKey?session.commandCatalog.view:null;
      return {...(cached?commandView(runtimeId,modelKey,cached.commands):this.runtimeCommands(runtimeId,modelKey,projectId)),stale:true};
    };
    const base=commandView(session.runtimeId,session.selection.modelKey);
    if(base.source!=='native')return this.cacheCommands(session,base);
    if(this.nativeBusy(id)||this.rebinding.has(id)||this.permissionChanging.has(id))return fallback();
    let flight=this.commandFlights.get(id);
    if(!flight){const selection=JSON.stringify(session.selection);if(!session.nativeId)session.rulesPending=true;flight=(async()=>{const adapter=await this.adapter(session);if(typeof adapter.commands!=='function')throw new Error('执行环境未提供命令列表');const view=await adapter.commands();if(this.closed||JSON.stringify(session.selection)!==selection||this.adapters.get(id)!==adapter)throw new Error('会话执行环境已经改变');return this.cacheCommands(session,view);})();this.commandFlights.set(id,flight);void flight.finally(()=>{if(this.commandFlights.get(id)===flight)this.commandFlights.delete(id);}).catch(()=>{});}
    let timer;try{return await Promise.race([flight,new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('命令列表握手超时')),this.commandTimeoutMs);})]);}catch{return fallback();}finally{clearTimeout(timer);}
  }
  receive(session,adapter,event,bill=null){
    if(this.store.deletingSessions?.has(session.id))return Promise.resolve();
    if(event.type==='commands'){if(!this.closed&&this.adapters.get(session.id)===adapter)return this.cacheCommands(session,event);return Promise.resolve();}
    if(event.type==='usage'&&adapter?.endpoint&&event.source!=='gateway')return Promise.resolve();
    const run=this.runs.get(session.id);
    if(!run||run.terminal||run.adapter!==adapter||this.adapters.get(session.id)!==adapter)return Promise.resolve();
    const task=run.events.then(async()=>{
      if(run.terminal)return;
      if(!run.cancelled&&run.fromQueue&&!run.queueDispatched){
        if(adapter.reportsPromptAdmission&&event.type==='turn-end')await this.settleQueueAdmission(session,run,event.promptAdmission??'unknown');
        else if(!adapter.reportsPromptAdmission&&['thinking','text','tool-start','usage','plan','approval','question','turn-end'].includes(event.type))await this.settleQueueAdmission(session,run,'accepted');
      }
      if(event.type==='usage'&&event.scope!=='native-session'&&(event.source==='gateway'||event.effBilling||bill)){
        run.stats.requests++;
        await this.eff.recordUsage(session,run,event,event.effBilling??bill);
        return;
      }
      // Counted before the cancelled guard: an interrupted turn still sent this request.
      if(event.type==='usage')run.stats.requests++;
      if(run.cancelled)return;
      if(event.type==='steer-consumed'){
        await this.store.mutate(()=>{session.pendingSteers=(session.pendingSteers??[]).filter(row=>row.id!==event.steerId);});return;
      }
      if(event.type==='steer-state'){
        const row=session.pendingSteers?.find(row=>row.id===event.steerId);
        if(row&&event.state==='failed'){
          try{await this.returnSteer(session,row,event.manual===true);}
          catch{await this.store.event(session.id,{type:'notice',source:'queue',turnId:run.id,text:'插话附件未能回到待发目录，原记录已保留。'});}
        }
        else if(row)await this.store.mutate(()=>{row.state=event.state;});
      }
      if(event.type==='media-output'){
        if(!this.media)return;
        try{const attachment=await this.media.importOutput(session,event);await this.store.mutate(()=>{session.mediaAttachments??=[];session.mediaAttachments.push(attachment);});await this.store.event(session.id,{...attachment,type:'media',turnId:run.id});run.hasMedia=true;}
        catch(error){await this.store.event(session.id,{type:'notice',turnId:run.id,text:'输出媒体未保存：'+error.message});}
        return;
      }
      event=redactMedia(event);
      if(event.type==='upstream-error')run.stats.failedRequests++;
      if(event.name==='llm/retry-started')run.stats.corrections++;
      if(event.type==='error'||event.type==='turn-end'&&event.status!=='completed')event=failureValue(event,[adapter?.endpoint?.key]);
      if(event.type==='upstream-error'&&!event.auxiliary)run.upstreamFailure={kind:'upstream',code:event.code,message:failureText(event.message),...(event.origin==='account'?{origin:event.origin,login_state:event.login_state,automatic_retry:false}:{}),...(event.resetAt?{resetAt:event.resetAt}:{}),source:failureSources[event.provider]};
      if(event.source==='gateway'&&event.name==='gateway/request-completed')run.upstreamFailure=null;
      if(event.type==='error'){event={...event,text:failureText(event.text)};if(event.data?.willRetry!==true)run.runtimeFailure=runtimeReason(event.text);}
      if(event.type==='turn-end'){
        if(event.nativeTurn!==undefined){if(run.endedNativeTurns.has(event.nativeTurn))return;run.endedNativeTurns.add(event.nativeTurn);}
        await this.endNative(session,run,event);return;
      }
      if(event.type==='tool-start')run.tailText='';
      if(event.type==='text')run.tailText=(run.tailText+(event.text??'')).slice(-50000);
      if(event.type==='content-replace'&&event.channel==='text')run.tailText=String(event.text??'').slice(-50000);
      if(event.type==='plan')run.plan=planEntries(event.data);
      if(event.source==='gateway'&&event.name==='gateway/output-limit'){
        run.outputLimited=true;
        await this.store.event(session.id,{type:'notice',source:'output-limit',turnId:run.id,text:'模型到达单次输出上限，已保留生成内容；本轮不标记完成，也不自动重试，可手动继续。'});
      }
      if(run.outputLimited&&session.runtimeId==='codex'&&event.type==='error'&&/^Incomplete response returned, reason: max_output_tokens[.\s]*$/.test(event.text??''))event={...event,type:'notice',source:'output-limit'};
      if(event.type==='error'&&event.data?.willRetry!==true)run.hasError=true;
      if(event.type==='approval'||event.type==='question'){
        run.approvals.add(event.approvalId);await this.store.mutate(()=>{session.status='waiting';});
      }else if(event.type==='approval-resolved'&&event.approvalId){
        run.approvals.delete(event.approvalId);await this.store.mutate(()=>{session.status=run.approvals.size?'waiting':'running';});
      }
      await this.store.event(session.id,{...event,turnId:run.id});
      if(event.type==='error'&&event.source==='gateway'&&event.fatal===true)await this.finish(session,run,'failed');
    });
    run.events=task.catch(()=>{});return task;
  }
  async endNative(session,run,event){
    if(run.budgetStopPending){await this.finish(session,run,'interrupted',event);return;}
    const limited=run.outputLimited&&!run.hasError&&['completed','failed'].includes(event.status);
    const status=limited?'interrupted':event.status??'failed';
    if(limited)event={...event,retainAdapter:true};
    if(status==='completed'&&event.nativeCarry?.length){
      run.tailText='';run.plan=[];
      await this.store.event(session.id,{type:'notice',source:'queue',turnId:run.id,text:'DSH 已接管尚未使用的插话，将在原生下一轮继续；仍归入当前任务，Bridge++ 不会重复发送。'});return;
    }
    // Every native runtime must deliver a result. Only bridged runtimes may use
    // semantic continuation; a denied native operation must never be retried.
    if(status==='completed'){
      if(run.upstreamFailure){await this.store.event(session.id,{type:'error',source:'task-completion',code:'unfinished_task',turnId:run.id,text:run.upstreamFailure.message});await this.finish(session,run,'failed',event);return;}
      if(run.hasError){await this.finish(session,run,'failed',event);return;}
      const issue=run.command?null:unfinishedTask({intent:run.intent,text:run.tailText|| (run.hasMedia?'Generated media artifact returned.':''),plan:run.plan});
      if(issue){
        if(session.queue?.length){
          await this.finish(session,run,'paused',{...event,reason:{kind:'unfinished',code:'unfinished_task',message:'模型停下了，还有未完成的工作；先发送用户排队的消息。',pending:issue.pending}});return;
        }
        if(issue.canContinue&&run.adapter.endpoint&&session.runtimeId!=='antigravity'&&run.continuations<TASK_CONTINUATION_LIMIT&&!run.approvals.size){
          const attempt=++run.continuations;run.tailText='';
          await this.store.event(session.id,{type:'notice',source:'task-completion',turnId:run.id,text:`原生回复仍是阶段性进展${issue.pending?`，还有 ${issue.pending} 项计划未完成`:''}，继续原任务（${attempt}/${TASK_CONTINUATION_LIMIT}）。`,data:{reason:issue.reason,attempt,limit:TASK_CONTINUATION_LIMIT}});
          await this.store.mutate(()=>{session.status='running';});
          // Do not await a new native prompt from inside its old event callback.
          // Each adapter retains its native session, selected model and approvals.
          run.continuing=Promise.resolve().then(async()=>{
            if(run.terminal||run.cancelled||this.closed||this.runs.get(session.id)!==run)return;
            await run.adapter.prompt(taskContinuationPrompt(attempt,issue));
          }).catch(async error=>{
            if(run.terminal||run.cancelled)return;
            await this.receive(session,run.adapter,{type:'error',source:'task-completion',text:'续作原生任务失败：'+error.message});
            await this.receive(session,run.adapter,{type:'turn-end',status:'failed'});
          });
          return;
        }
        if(issue.canContinue){
          await this.finish(session,run,'paused',{...event,reason:{kind:'unfinished',code:'unfinished_task',message:'模型停下了，还有未完成的工作。发送“继续”可以接着做。',pending:issue.pending}});return;
        }
        await this.store.event(session.id,{type:'error',source:'task-completion',code:'unfinished_task',turnId:run.id,text:issue.reason==='missing_result'?'原生后端结束时没有返回任务结果，本轮未完成。':'原生后端仍有未完成工作，有界续作已停止；本轮未标记为完成。'});
        await this.finish(session,run,'failed',{...event,reason:{kind:'unfinished',code:'unfinished_task',message:issue.reason==='missing_result'?'原生后端结束时没有返回任务结果，本轮未完成。':'原生后端仍有未完成工作，有界续作已停止。'}});return;
      }
    }
    await this.finish(session,run,status,event);
  }
  // Balance is read only after a turn ends, and only when nothing else is
  // running on the same source, so a refresh never competes with a live session.
  scheduleAccountRefresh(session){
    if(this.closed||typeof this.providers?.account!=='function')return;
    const source=session?.selection?.modelKey?.split(':')[0];
    if(!['qoder','workbuddy'].includes(source))return;
    for(const [id,run]of this.runs)if(id!==session.id&&!run.terminal&&this.store.session(id).selection?.modelKey?.split(':')[0]===source)return;
    this.trackEff(this.eff.sampleSource(source,{sessionId:session.id}));
  }
  noteAccountSnapshotSeen(payload){
    if(!payload||typeof payload!=='object')return;
    this.accountSnapshotSeq++;
    const source=payload.source;
    if(typeof source==='string'&&source){
      const raw=payload.readStartedAt??payload.observedAt??payload.account?.fetchedAt;
      const ms=typeof raw==='string'?Date.parse(raw):(typeof raw==='number'?raw:NaN);
      if(Number.isFinite(ms)){
        const prev=this.lastAccountReadAt.get(source);
        if(prev===undefined||ms>prev)this.lastAccountReadAt.set(source,ms);
      }
    }
    if(this.eff&&typeof this.eff.observeAccountSnapshot==='function'){
      this.trackEff(this.eff.observeAccountSnapshot(payload));
    }
  }
  runSource(run,sessionId){
    if(run&&typeof run._effSource==='string'&&run._effSource)return run._effSource;
    const key=run?.startSelection?.modelKey??null;
    if(typeof key==='string'&&key.includes(':'))return key.slice(0,key.indexOf(':'));
    try{
      const current=this.store.session(sessionId)?.selection?.modelKey;
      return typeof current==='string'&&current.includes(':')?current.slice(0,current.indexOf(':')):null;
    }catch{return null;}
  }
  hasBudgetedActiveRun(source='workbuddy'){
    if(source!=='workbuddy')return false;
    for(const [sessionId,run] of this.runs){
      if(!run||run.terminal)continue;
      if(this.runSource(run,sessionId)!==source)continue;
      let session=null;
      try{session=this.store.session(sessionId);}catch{session=null;}
      const budget=session?.eff?.budget;
      if(session&&!this.store.deletingSessions?.has(sessionId)&&budget&&typeof budget==='object'&&typeof budget.limitCredits==='number'&&Number.isFinite(budget.limitCredits)&&budget.limitCredits>0)return true;
    }
    return false;
  }
  scheduleBudgetPollAt(source,dueMs){
    if(source!=='workbuddy'||this.closed||!this.hasBudgetedActiveRun(source))return;
    this.clearBudgetPollTimer(source);
    const delay=Math.max(0,dueMs-this.now());
    const tick=()=>{
      this.budgetPollTimers.delete(source);
      if(this.closed||!this.hasBudgetedActiveRun(source))return;
      this.trackEff(this.runBudgetBalancePoll(source));
    };
    const handle=this._setTimer(tick,delay);
    if(handle&&typeof handle.unref==='function')handle.unref();
    this.budgetPollTimers.set(source,handle);
  }
  scheduleBudgetPollTick(source='workbuddy'){
    if(source!=='workbuddy'||this.closed||this.budgetPollTimers.has(source)||!this.hasBudgetedActiveRun(source))return;
    this.scheduleBudgetPollAt(source,this.now()+BUDGET_BALANCE_POLL_MS);
  }
  syncBudgetBalancePoll(source='workbuddy'){
    if(source!=='workbuddy')return;
    if(this.closed||!this.hasBudgetedActiveRun(source)){this.clearBudgetPollTimer(source);return;}
    this.scheduleBudgetPollTick(source);
  }
  clearBudgetPollTimer(source='workbuddy'){
    if(!this.budgetPollTimers.has(source))return;
    const handle=this.budgetPollTimers.get(source);
    this.budgetPollTimers.delete(source);
    try{this._clearTimer(handle);}catch{}
  }
  async runBudgetBalancePoll(source='workbuddy'){
    if(this.closed||!this.hasBudgetedActiveRun(source))return;
    const nowMs=this.now();
    if(this.budgetPollInFlight.get(source)){
      this.scheduleBudgetPollAt(source,nowMs+BUDGET_BALANCE_POLL_MS);
      return;
    }
    const last=this.lastAccountReadAt.get(source);
    if(last!==undefined&&nowMs-last<BUDGET_BALANCE_POLL_MS-15000){
      this.scheduleBudgetPollAt(source,last+BUDGET_BALANCE_POLL_MS);
      return;
    }
    if(typeof this.providers?.account!=='function')return;
    this.budgetPollInFlight.set(source,true);
    const readStartedMs=nowMs;
    this.scheduleBudgetPollAt(source,readStartedMs+BUDGET_BALANCE_POLL_MS);
    const seq=this.accountSnapshotSeq;
    const readStartedAt=new Date(readStartedMs).toISOString();
    let snapshot=null;
    try{
      snapshot=await Promise.race([Promise.resolve().then(()=>this.providers.account(source,{force:true})),this.closeSignal]);
      const existing=this.lastAccountReadAt.get(source);
      if(existing===undefined||readStartedMs>existing)this.lastAccountReadAt.set(source,readStartedMs);
    }catch(error){
      this.budgetPollError=error?.message??String(error);
    }finally{
      this.budgetPollInFlight.delete(source);
      if(!this.closed&&this.hasBudgetedActiveRun(source)&&!this.budgetPollTimers.has(source)){
        this.scheduleBudgetPollAt(source,readStartedMs+BUDGET_BALANCE_POLL_MS);
      }
    }
    if(snapshot&&this.accountSnapshotSeq===seq){
      try{
        await this.eff.observeAccountSnapshot({source,account:snapshot,readStartedAt,observedAt:new Date(this.now()).toISOString(),origin:'account'});
      }catch{}
    }
  }
  finish(session,run,status,event={}){
    if(run.finishing)return run.finishing;run.terminal=true;
    run.finishing=(async()=>{
    try{
    if(!['completed','paused'].includes(status)&&run.adapter?.retractSteers){
      const removed=await run.adapter.retractSteers().catch(()=>[]);
      for(const id of removed){const row=session.pendingSteers?.find(row=>row.id===id);if(row){await this.returnSteer(session,row);await this.store.event(session.id,{type:'steer-state',steerId:id,state:'failed',reason:'本轮未完成，插话已撤回到 Bridge++ 队列。',turnId:run.id});}}
    }
    if(run.budgetStopPending||run.budgetStopped){
      status='interrupted';
      event={...event,reason:{kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'}};
    }
    let reason;
    if(status!=='completed'){
      reason=run.budgetStopPending||run.budgetStopped?{kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'}:run.cancelled?(run.cancelReason??{kind:'cancelled',message:'用户已停止本轮任务。'}):run.upstreamFailure??event.reason??run.runtimeFailure??(run.outputLimited?{kind:'unfinished',code:'output_limit',message:'模型到达单次输出上限，本轮未完成。'}:runtimeReason(null));
      reason={...reason,kind:['upstream','cancelled','runtime','unfinished'].includes(reason?.kind)?reason.kind:'runtime',message:failureText(reason.message??reason)||'原生后端未完成本轮任务，未提供具体原因。',...(reason.code?{code:failureText(reason.code,100)}:{})};
    }
    for(const approvalId of run.approvals)await this.store.event(session.id,{type:'approval-resolved',approvalId,choice:'expired',turnId:run.id});run.approvals.clear();
    if(run.adapter?.reportsPromptAdmission&&session.queueDispatch?.turnId===run.id&&session.queueDispatch.state==='submitted'){
      await this.settleQueueAdmission(session,run,'unknown');
    }
    await this.store.event(session.id,{...event,type:'turn-end',status,...reason?{reason}:{},turnId:run.id,stats:{...run.stats,continuations:run.continuations}});
    await this.eff.finishTurn(session,run,status);
    await this.store.mutate(()=>{session.status=status;session.updatedAt=new Date().toISOString();if(reason&&status!=='paused')session.lastFailure={kind:reason.kind,...reason.code?{code:reason.code}:{},message:reason.message,...reason.origin==='account'?{origin:reason.origin,login_state:reason.login_state,automatic_retry:false}:{},...reason.resetAt?{resetAt:reason.resetAt}:{},...reason.source?{source:reason.source}:{},at:session.updatedAt};else delete session.lastFailure;});
    }catch(error){
      status='failed';session.status=status;
      this.store.emit('event',{type:'error',sessionId:session.id,turnId:run.id,id:randomUUID(),at:new Date().toISOString(),text:'会话记录无法保存：'+error.message});throw error;
    }finally{
    try{
    if(['completed','paused'].includes(status))this.touchAdapter(session.id);if(!['completed','paused'].includes(status)&&!(status==='interrupted'&&event.retainAdapter===true)&&this.adapters.get(session.id)===run.adapter)void this.retireAdapter(session.id).catch(()=>{});
    if(typeof this.startupPolicy==='function'&&!session.queue?.length){const policy=runtimeIdlePolicy(this.startupPolicy(),session.runtimeId);if(!policy.keepWarm)this.scheduleQuickRecycle(policy.idleMs+500);}
    // A queued selection is applied before any queued message starts the next turn.
    if(session.selectionNext){
      const queued={...session.selectionNext};delete queued.requestedAt;await this.store.mutate(()=>{delete session.selectionNext;});
      try{await this.applyRebind(session,this.validate(session.runtimeId,queued));await this.store.event(session.id,{type:'notice',source:'session',text:'已应用排队的新参数。'});}
      catch(error){await this.store.event(session.id,{type:'notice',source:'session',text:'排队的新参数没有应用：'+failureText(error)});}
    }
    if(session.queue?.length){
      if(['completed','paused'].includes(status)&&!this.closed)this.scheduleQueue(session.id);
      else await this.store.event(session.id,{type:'notice',source:'queue',text:`本轮未完成，排队的 ${session.queue.length} 条消息没有发送。`});
    }
    if(!session.queue?.length&&!this.closed)this.scheduleAccountRefresh(session);
    }finally{if(this.runs.get(session.id)===run){this.runs.delete(session.id);this.eff.noteRunFinished(session,run);this.syncBudgetBalancePoll('workbuddy');}}
    }
    })();return run.finishing;
  }
  inputLock(id,task){const next=(this.inputLocks.get(id)??Promise.resolve()).catch(()=>{}).then(task);this.inputLocks.set(id,next);void next.finally(()=>{if(this.inputLocks.get(id)===next)this.inputLocks.delete(id);}).catch(()=>{});return next;}
  async queueInput(session,text,attachmentIds,{note,attachments,references}={}){
    if(!attachments&&attachmentIds.length){if(!this.media||!this.capabilities)throw new Error('媒体服务不可用');attachments=this.media.validateClaim(session,attachmentIds,await this.capabilities(session.runtimeId,session.selection)).map(a=>this.media.public(a));}
    const row={id:randomUUID(),text,attachments:attachments??[],...references?.length?{references}:{},at:new Date().toISOString()};
    await this.store.mutate(()=>{session.queue??=[];session.queue.push(row);});
    if(!this.runs.has(session.id)&&['completed','paused'].includes(session.status))this.scheduleQueue(session.id);
    return {delivery:'queue',id:row.id,...note?{note}:{}};
  }
  async dequeue(id,queueId){this.store.sessionForRequest(id);return this.inputLock(id,async()=>{
    const session=this.store.sessionForRequest(id),row=session.queue?.find(row=>row.id===queueId);
    if(!row)throw new Error('排队消息不存在或已经发送');if(this.sendingQueue.has(queueId))throw new Error('此消息正在发送，无法取回');
    if(session.queueDispatch?.ids?.includes(queueId))throw new Error('上次发送的原生接收状态尚未确认，消息已保留；请先核对原生会话，不能重复发送。');
    await this.store.mutate(()=>{session.queue=session.queue.filter(row=>row.id!==queueId);});return {text:row.text,attachments:row.attachments,...row.references?.length?{references:row.references}:{}};
  });}
  scheduleQueue(id){
    if(this.draining.has(id))return;this.draining.add(id);
    this.trackEff(Promise.resolve().then(()=>this.inputLocks.get(id)).then(async()=>{
      const session=this.store.session(id);if(this.closed||this.runs.has(id)||session.queueDispatch||!['completed','paused'].includes(session.status)||!session.queue?.some(row=>!row.manual))return;
      if(this.eff.budgetView(session).state==='exhausted')return;
      const capabilities=await this.capabilities?.(session.runtimeId,session.selection),rows=queuedBatch(session,capabilities);
      if(!rows.length)return;
      if(this.eff.budgetView(session).state==='exhausted')return;
      // Reserve before the first asynchronous dispatch so dequeue cannot race a claim.
      for(const row of rows)this.sendingQueue.add(row.id);
      try{await this.prompt(id,rows.map(row=>row.text).join('\n\n'),rows.flatMap(row=>row.attachments.map(a=>a.id)),{fromQueue:rows.map(row=>row.id),references:rows.flatMap(row=>row.references??[])});}
      catch(error){if(!this.runs.has(id)&&error.code!=='EFF_BUDGET_EXHAUSTED')await this.store.mutate(()=>{session.status='failed';});await this.store.event(id,{type:'notice',source:'queue',text:'排队消息发送失败，已保留尚未送出的消息：'+failureText(error)});}
      finally{for(const row of rows)this.sendingQueue.delete(row.id);}
    }).catch(error=>{this.store.emit('event',{type:'notice',source:'queue',sessionId:id,text:'排队消息未发送：'+failureText(error)});}).finally(()=>{this.draining.delete(id);const s=this.store.session(id);if(!this.runs.has(id)&&!s.queueDispatch&&s.queue?.some(row=>!row.manual)&&['completed','paused'].includes(s.status)&&!this.closed&&this.eff.budgetView(s).state!=='exhausted')this.scheduleQueue(id);}));
  }
  async returnSteer(session,row,manual=false){
    const attachments=(row.attachments??[]).map(a=>this.media?.entries.get(a.id)).filter(Boolean);
    if(attachments.length)await this.media.restage(attachments);
    await this.store.mutate(()=>{session.pendingSteers=(session.pendingSteers??[]).filter(r=>r.id!==row.id);session.mediaAttachments=(session.mediaAttachments??[]).filter(a=>!attachments.some(e=>e.id===a.id));session.queue??=[];if(!session.queue.some(r=>r.id===row.id))session.queue.push({id:row.id,text:row.text,attachments:row.attachments,...row.references?.length?{references:row.references}:{},at:row.at,...manual?{manual:true}:{}});});
  }
  async settleQueueAdmission(session,run,state){
    if(run.queueDispatched||session.queueDispatch?.turnId!==run.id)return;
    if(state==='accepted'){
      run.queueDispatched=true;
      await this.store.mutate(()=>{session.queue=(session.queue??[]).filter(row=>!run.fromQueue.includes(row.id));delete session.queueDispatch;});
    }else if(state==='rejected'){
      const attachments=run.queueAttachments??[];
      if(attachments.length)try{await this.media.restage(attachments);}catch{
        await this.store.mutate(()=>{session.queueDispatch.state='rejected';});
        await this.store.event(session.id,{type:'notice',source:'queue',turnId:run.id,text:'Kimi 已拒绝发送，但附件未能回到待发目录，原记录已保留。'});
        return;
      }
      await this.store.mutate(()=>{
        session.mediaAttachments=(session.mediaAttachments??[]).filter(row=>!attachments.some(a=>a.id===row.id));
        delete session.queueDispatch;
      });
    }else{
      await this.store.mutate(()=>{session.queueDispatch.state='unknown';});
    }
  }
  async interject(session,text,ids,delivery,context){return this.inputLock(session.id,async()=>{
    if(this.closed)throw new Error('工作区正在关闭');
    if(session.archived||this.nativeBusy(session.id)||this.rebinding.has(session.id)||this.permissionChanging.has(session.id))throw new Error('会话已归档、正在更新设置或被原生窗口占用，请稍后发送');
    const run=this.runs.get(session.id),capability=interjectCapability(session);
    if(delivery==='steer'&&!capability.steer)throw new Error(capability.reason);
    if(delivery==='queue'||!run||run.terminal||!run.adapter?.running||!run.adapter?.steer||session.status==='starting')return this.queueInput(session,text,ids,{references:context?.metadata,note:delivery==='steer'?'原生轮次尚未开始或已经结束，消息已改为排队。':undefined});
    let attachments=[];if(ids.length){if(!this.media||!this.capabilities)throw new Error('媒体服务不可用');attachments=await this.media.claim(session,ids,await this.capabilities(session.runtimeId,session.selection));}
    const row={id:randomUUID(),text,attachments:attachments.map(a=>this.media.public(a)),...context?{references:context.metadata}:{},at:new Date().toISOString(),turnId:run.id,state:'pending'};
    try{
      await this.store.mutate(()=>{session.pendingSteers??=[];session.pendingSteers.push(row);session.mediaAttachments??=[];session.mediaAttachments.push(...row.attachments);});
      await this.store.event(session.id,{type:'user',text,attachments:row.attachments,...context?{references:context.metadata}:{},delivery:'steer',steerId:row.id,turnId:run.id});
      this.agentRules.observe(session,text);
      if(run.terminal||run.cancelled||!run.adapter.running)throw new Error('原生轮次已经结束，插话未发送');
      const result=await run.adapter.steer(text+(context?.block??''),attachments,row.id);
      if(session.queue?.some(entry=>entry.id===row.id))return {delivery:'queue',id:row.id,note:'原生接收未确认，消息已保留，可取回。'};
      if(result?.delivered){await this.store.event(session.id,{type:'steer-state',steerId:row.id,state:'delivered',turnId:run.id});await this.store.mutate(()=>{session.pendingSteers=session.pendingSteers.filter(r=>r.id!==row.id);});}
      return {delivery:'steer',id:row.id};
    }catch(error){
      // A transport failure after admission is ambiguous; DSH retains the RPC identity for reconciliation.
      if(error.nativeAdmissionUnknown){await this.store.event(session.id,{type:'notice',source:'queue',turnId:run.id,text:'插话送达状态暂未确认，已保留原生请求标识，未重复发送：'+failureText(error)});return {delivery:'steer',id:row.id,note:'原生接收状态待确认，消息已保留。'};}
      await this.returnSteer(session,row);await this.store.event(session.id,{type:'steer-state',steerId:row.id,state:'failed',reason:failureText(error),turnId:run.id});return {delivery:'queue',id:row.id,note:'插话未送达，消息已转回队列。'};
    }
  });}
  async prompt(id,text,attachmentIds=[],{delivery,fromQueue,references=[],confirmLowBalance=false}={}){
    if(!Array.isArray(attachmentIds)||attachmentIds.some(id=>typeof id!=='string'))throw new Error('无效附件 id 列表');
    if(this.closed)throw new Error('工作区正在关闭');const session=this.store.sessionForRequest(id);this.ensureReady(session.runtimeId);
    if(typeof text!=='string'||!text.trim()&&!attachmentIds?.length||text.length>500000)throw new Error('请输入有效开发任务或添加附件');
    const slash=slashInput(text),owner=this.adapters.get(id);
    const conflict=slash&&commandConflict(session.runtimeId,session.selection.modelKey,slash.name,owner?.availableCommands,owner?.terminalCommands);if(conflict)throw new Error(conflict);
    if(this.external.get(id)?.restoredPid){await this.refreshNative(id);this.store.sessionForRequest(id);}
    if(!Array.isArray(references))throw new Error('会话引用格式无效');
    if(references.length&&slash)throw new Error('斜杠命令不能同时附带会话引用，请分开发送。');
    const context=references.length?await resolveSessionReferences(this.store,id,references):null;
    if(context){
      if(this.closed||this.store.sessionForRequest(id)!==session)throw new Error('当前会话已改变，未发送引用。');
      if(text.length+context.block.length>500000)throw new Error('消息和引用过长，请缩小引用范围。');
    }
    if(session.runtimeId==='dsh')this.assertDshAvailable();
    if(delivery!==undefined&&!['steer','queue'].includes(delivery))throw new Error('无效的消息送达方式');
    if(this.nativeBusy(id))throw new Error('此会话正在原生窗口中使用，请先退出原生客户端再继续');
    if(this.rebinding.has(id))throw new Error('正在确认模型更新，请稍候');
    if(this.permissionChanging.has(id))throw new Error('正在更新授权模式，请稍候');
    if(session.archived)throw new Error('已归档会话不能发送消息，请先恢复会话');
    this.validate(session.runtimeId,session.selection);
    if(this.runs.has(id)){
      if(!delivery)throw new Error('当前会话仍在运行，请选择插话或排队');
      if(!fromQueue&&this.eff.hydrated.has(id)&&this.eff.budgetView(session).state==='exhausted')throw Object.assign(new Error('本段积分预算已用完，请先点“继续”或调整会话状态'),{code:'EFF_BUDGET_EXHAUSTED'});
      if(!fromQueue&&!this.eff.hydrated.has(id)){
        await this.eff.hydrateSession(session);
        this.store.sessionForRequest(id);
        if(this.closed)throw new Error('工作区正在关闭');
        if(this.nativeBusy(id))throw new Error('此会话正在原生窗口中使用，请先退出原生客户端再继续');
        if(this.rebinding.has(id))throw new Error('正在确认模型更新，请稍候');
        if(this.permissionChanging.has(id))throw new Error('正在更新授权模式，请稍候');
        if(session.archived)throw new Error('已归档会话不能发送消息，请先恢复会话');
        this.validate(session.runtimeId,session.selection);
        if(this.eff.budgetView(session).state==='exhausted')throw Object.assign(new Error('本段积分预算已用完，请先点“继续”或调整会话状态'),{code:'EFF_BUDGET_EXHAUSTED'});
      }
      if(this.runs.has(id)){
        if(delivery==='steer'&&slash)return this.queueInput(session,text,attachmentIds,{note:'原生命令已排队，将在当前轮次结束后执行。'});
        return this.interject(session,text,attachmentIds,delivery,context);
      }
    }
    if(!this.runs.has(id)){
      if(this.eff.hydrated.has(id)&&this.eff.budgetView(session).state==='exhausted')throw Object.assign(new Error('本段积分预算已用完，请先点“继续”或调整会话状态'),{code:'EFF_BUDGET_EXHAUSTED'});
    }
    return this.dispatchPrompt(session,text,attachmentIds,{fromQueue,slash,context});
  }
  async dispatchPrompt(session,text,attachmentIds=[],{fromQueue,slash,context,isBudgetContinuation=false,onBeforePrompt=null}={}){
    const id=session.id;
    const startModel=this.eff.safeModel(session.selection?.modelKey);
    let prepared;const run={id:randomUUID(),cancelled:false,terminal:false,adapter:null,events:Promise.resolve(),approvals:new Set(),prepared:new Promise(resolve=>{prepared=resolve;}),intent:null,plan:[],tailText:'',hasError:false,continuations:0,stats:{requests:0,failedRequests:0,corrections:0},endedNativeTurns:new Set(),startSelection:{modelKey:session.selection?.modelKey??null,runtimeId:session.runtimeId,multiplier:startModel?.pricing?.base??null}};
    run.fromQueue=fromQueue;this.runs.set(id,run);
    this.eff.noteRunStarted(session,run);
    this.syncBudgetBalancePoll('workbuddy');
    const abortPreUser=()=>{
      run.abortedBeforeStart=true;
      if(this.runs.get(id)===run){
        this.runs.delete(id);
        this.eff.noteRunFinished(session,run);
        this.syncBudgetBalancePoll('workbuddy');
      }
      prepared();
    };
    let attachments=[];
    try{
      if(!isBudgetContinuation&&!this.eff.hydrated.has(id)){
        await this.eff.hydrateSession(session);
        if(!fromQueue&&this.eff.budgetView(session).state==='exhausted'){
          abortPreUser();
          throw Object.assign(new Error('本段积分预算已用完，请先点“继续”或调整会话状态'),{code:'EFF_BUDGET_EXHAUSTED'});
        }
      }
      if(!isBudgetContinuation){
        const blocked=await this.eff.enforceBudget(session,{run,turnId:run.id,cause:'before_send'});
        if(blocked||this.eff.budgetView(session).state==='exhausted'){
          abortPreUser();
          throw Object.assign(new Error('本段积分预算已用完，请先点“继续”或调整会话状态'),{code:'EFF_BUDGET_EXHAUSTED'});
        }
      }
      if(!isBudgetContinuation&&attachmentIds.length){if(!this.media||!this.capabilities)throw new Error('媒体服务不可用');attachments=await this.media.claim(session,attachmentIds,await this.capabilities(session.runtimeId,session.selection),{queueIds:fromQueue??[]});}
      if(Object.hasOwn(session,'permissionModeNext')){
        const resolved=migratePermissionMode(this.runtimes.find(r=>r.id===session.runtimeId),session.selection,session.permissionModeNext),mode=resolved.mode;
        validatePermissionMode(this.runtimes.find(r=>r.id===session.runtimeId),mode,session.selection);
        const adapter=this.adapters.get(id);this.adapters.delete(id);await adapter?.close();
        await this.store.mutate(()=>{session.permissionMode=mode;delete session.permissionModeNext;if(resolved.migration)session.permissionMigration=resolved.migration;});
        if(resolved.migration)await this.store.event(session.id,{type:'notice',source:'permissions',text:resolved.migration.reason});
      }
      const history=await this.store.taskContext(id);
      let runtimeText=text;
      run.intent=isBudgetContinuation?taskIntent(history.users):taskIntent([...history.users,text]);
      if(isBudgetContinuation||run.intent.continuation)run.plan=planEntries(history.plan);
      if(isBudgetContinuation){
        await this.store.mutate(()=>{session.status='starting';session.updatedAt=new Date().toISOString();});
        await this.store.event(id,{type:'notice',source:'budget',text:'用户已续额，继续当前任务。',turnId:run.id});
      }else{
        await this.store.mutate(()=>{session.status='starting';session.updatedAt=new Date().toISOString();if(session.title==='新会话')session.title=text.trim().slice(0,45)||attachments[0]?.name||'新会话';session.mediaAttachments??=[];session.mediaAttachments.push(...attachments.map(a=>this.media.public(a)));});
        await this.store.event(id,{type:'user',text,attachments:attachments.map(a=>this.media.public(a)),...context?{references:context.metadata}:{},...(fromQueue?{fromQueue}:{}),turnId:run.id});
        if(fromQueue){for(const queueId of fromQueue){const row=session.queue?.find(row=>row.id===queueId);if(row)this.agentRules.observe(session,row.text,run.id);}}
        else this.agentRules.observe(session,text,run.id);
      }
      prepared();
      if(run.cancelled)throw new CancelledError();
      run.adapter=await this.adapter(session,run);
      if(run.cancelled)throw new CancelledError();
      let command;
      if(slash&&!isBudgetContinuation){
        const {runtimeId,selection:{modelKey},projectId}=session;
        const previous=session.commandCatalog?.modelKey===modelKey?session.commandCatalog.view:this.runtimeCommands(runtimeId,modelKey,projectId);
        const view=await this.commands(id);
        const conflict=commandConflict(runtimeId,modelKey,slash.name,run.adapter.availableCommands,run.adapter.terminalCommands);
        if(conflict)throw new Error(conflict);
        command=findCommand(view,slash.name);
        if(command&&view.stale)throw new Error('暂时无法核实原生命令，请重新打开命令列表后重试。');
        if(!command&&findCommand(previous,slash.name))throw new Error('当前运行环境已不再提供这个命令，未发送给模型。');
        if(command&&command.name!==slash.name&&!command.aliases.includes(slash.name))runtimeText='/'+command.name+text.slice(1+slash.name.length);
      }
      run.command=!!command||!isBudgetContinuation&&session.runtimeId==='antigravity'&&text.startsWith('/');
      run.adapter.commandInput=run.command;
      const globalRules=session.runtimeId==='claude'||session.runtimeId==='codex'&&session.selection.modelKey!=='native'&&(!session.nativeId||session.nativeHome==='bridge');
      if(!isBudgetContinuation&&run.command&&!session.nativeId&&!session.rulesVersion)session.rulesPending=true;
      if(!isBudgetContinuation&&!run.command&&!globalRules&&!session.rulesVersion&&(!history.users.length&&!session.nativeId||session.rulesPending)&&(!fromQueue||session.rulesPending)){const rules=await this.agentRules.injection();if(rules.text){runtimeText=rulesPrefix(rules.text)+text;await this.store.mutate(()=>{session.rulesVersion=rules.version;delete session.rulesPending;});}}
      if(run.cancelled)throw new CancelledError();
      if(onBeforePrompt)await onBeforePrompt(run);
      if(run.cancelled)throw new CancelledError();
      await this.store.mutate(()=>{session.status='running';});
      if(run.cancelled)throw new CancelledError();
      if(fromQueue){run.queueAttachments=attachments;await this.store.mutate(()=>{session.queueDispatch={ids:fromQueue,turnId:run.id,state:'submitted',at:new Date().toISOString()};});run.submitted=true;}
      if(command&&run.adapter.executeCommand){
        const result=await run.adapter.executeCommand(command,slash.args,runtimeText,attachments);
        if(!result?.pending){
          await run.events;
          if(fromQueue&&!run.terminal)await this.settleQueueAdmission(session,run,'accepted');
          if(!run.terminal)await this.finish(session,run,result?.status??'completed');
        }
      }else await run.adapter.prompt(runtimeText+(context?.block??''),attachments);
      if(fromQueue&&!run.adapter.reportsPromptAdmission)await this.settleQueueAdmission(session,run,'accepted');
      return isBudgetContinuation?{status:'started',turnId:run.id,budget:this.eff.budgetView(session)}:{delivery:'turn'};
    }catch(error){
      const uncertain=fromQueue&&run.submitted&&!run.queueDispatched&&!run.adapter?.reportsPromptAdmission&&!error.rpcRejected;
      if(fromQueue&&!uncertain)await this.store.mutate(()=>{delete session.queueDispatch;});
      if(uncertain)await this.store.event(id,{type:'notice',source:'queue',turnId:run.id,text:'原生发送结果尚未确认，排队消息及附件已保留，未自动重复发送；请先核对原生会话。'});
      const discardedIds=run.queueDispatched||uncertain?[]:attachments.length?attachments.map(a=>a.id):error instanceof MediaClaimError?error.discardedAttachmentIds:[];
      if(discardedIds.length){if(attachments.length){if(fromQueue)await this.media.restage(attachments);else await this.media.rollback(attachments);}await this.store.mutate(()=>{session.mediaAttachments=(session.mediaAttachments??[]).filter(a=>!discardedIds.includes(a.id));});if(!fromQueue)await this.store.event(id,{type:'attachments-discarded',attachmentIds:discardedIds,turnId:run.id});}
      if(!run.terminal){try{if(!run.cancelled)await this.store.event(id,{type:'error',text:failureText(error),turnId:run.id});}finally{await this.finish(session,run,run.cancelled?'interrupted':'failed',{reason:runtimeReason(error)});}}
      if(!run.cancelled)throw error;
    }finally{prepared();
    }
  }
  async effPreflight(args){
    return this.eff.preflight(args);
  }
  async effRead(id){
    return this.eff.read(id);
  }
  async effSetBudget(id,limitCredits){
    return this.eff.setBudget(id,limitCredits);
  }
  async continueBudget(id,{confirmLowBalance=false}={}){
    return this.inputLock(id,async()=>{
      if(this.closed)throw new Error('工作区正在关闭');
      const session=this.store.sessionForRequest(id);
      if(session.archived)throw Object.assign(new Error('已归档会话不能继续，请先恢复会话'),{code:'EFF_SESSION_BUSY'});
      this.ensureReady(session.runtimeId);
      this.validate(session.runtimeId,session.selection);
      if(this.runs.has(id)||['running','starting','waiting','stopping'].includes(session.status)||this.nativeBusy(id)||this.rebinding.has(id)||this.permissionChanging.has(id)){
        throw Object.assign(new Error('会话仍在运行或等待操作完成，请先停止后再继续'),{code:'EFF_SESSION_BUSY'});
      }
      await this.eff.hydrateSession(session);
      const currentView=this.eff.budgetView(session);
      if(currentView.state!=='exhausted'){
        throw Object.assign(new Error('当前预算尚未耗尽，无需续额继续'),{code:'EFF_NOT_EXHAUSTED'});
      }
      const blockedTurnId=session.eff.budget.blockedTurnId;
      const limitCredits=session.eff.budget.limitCredits;

      const cached=this.adapters.get(id);
      const liveAdapter=Boolean(cached&&!cached.closed&&!cached.rpc?.closedError&&cached.ready);
      if(!liveAdapter&&!session.nativeId){
        throw Object.assign(new Error('旧轮尚未建立原生上下文，请保留原输入并重新发送'),{code:'EFF_RESUME_UNAVAILABLE'});
      }
      if(!liveAdapter&&session.runtimeId==='claude'&&this.constructors.claude===ClaudeAdapter){
        const hasHistory=await hasClaudeNativeRecord(join(this.store.root,'engines/claude-code/config'),session.id);
        if(!hasHistory)throw Object.assign(new Error('未找到 Claude Code 原生会话记录，无法继续'),{code:'EFF_RESUME_UNAVAILABLE'});
      }

      // Re-verify session, selection, run, and blocked version before dispatching continuation.
      this.store.sessionForRequest(id);
      if(this.closed)throw new Error('工作区正在关闭');
      if(session.archived||this.runs.has(id)||['running','starting','waiting','stopping'].includes(session.status)||this.nativeBusy(id)||this.rebinding.has(id)||this.permissionChanging.has(id)){
        throw Object.assign(new Error('会话状态已变化，请稍后重试'),{code:'EFF_SESSION_BUSY'});
      }
      this.validate(session.runtimeId,session.selection);
      if(this.eff.budgetView(session).state!=='exhausted'||session.eff.budget?.blockedTurnId!==blockedTurnId){
        throw Object.assign(new Error('预算状态已变化，请刷新后再试'),{code:'EFF_NOT_EXHAUSTED'});
      }

      const history=await this.store.taskContext(id);
      const continuationText=budgetContinuationPrompt(history.plan);
      let granted=false;
      let previousBudget=null;

      try{
        return await this.dispatchPrompt(session,continuationText,[],{
          isBudgetContinuation:true,
          onBeforePrompt:async run=>{
            try{
              await run.adapter.ensureStarted?.();
            }catch(error){
              throw Object.assign(new Error('无法恢复原生会话历史：'+failureText(error)),{code:'EFF_RESUME_UNAVAILABLE',definitePreSubmit:true});
            }
            if(!liveAdapter&&session.runtimeId==='dsh'&&session.nativeId&&(this.constructors.dsh===DshAdapter||this.dsh?.origin)){
              try{
                const list=await this.dsh.rpc('session/list',{_request:{}});
                if(!list.items?.some(item=>item.sessionId===session.nativeId)){
                  throw Object.assign(new Error('未找到 DSH 原生会话历史，无法继续'),{code:'EFF_RESUME_UNAVAILABLE',definitePreSubmit:true});
                }
              }catch(error){
                if(error.code==='EFF_RESUME_UNAVAILABLE')throw error;
                throw Object.assign(new Error('无法核实 DSH 原生会话历史：'+failureText(error)),{code:'EFF_RESUME_UNAVAILABLE',definitePreSubmit:true});
              }
            }
            previousBudget=structuredClone(session.eff.budget);
            const nextBudget=this.eff.createBudgetSegment(session,limitCredits);
            await this.store.mutate(()=>{
              session.eff.budget=nextBudget;
            });
            granted=true;
            await this.eff.recomputeCredits(session,{run,turnId:run.id,cause:'hydrate',emit:true});
          }
        });
      }catch(error){
        if(granted&&previousBudget&&(error.definitePreSubmit||error.code==='EFF_RESUME_UNAVAILABLE'||error.rpcRejected||error.name==='AbortError'||(!this.adapters.get(id)?.running&&!error.nativeAdmissionUnknown))){
          await this.store.mutate(()=>{session.eff.budget=previousBudget;});
          await this.eff.recomputeCredits(session,{run:null,turnId:null,cause:'hydrate',emit:false});
          const eff=session.eff;
          eff.revision=(eff.revision??0)+1;
          await this.store.mutate(()=>{eff.revision=eff.revision;});
          this.eff.emitEff('eff:budget-updated',session.id,null,{budget:this.eff.budgetView(session),revision:eff.revision});
        }
        throw error;
      }
    });
  }
  async approve(id,approvalId,choice,answer){
    const session=this.store.sessionForRequest(id),run=this.runs.get(id);
    if(!run||run.cancelled||run.terminal||!run.approvals.has(approvalId))throw new Error('授权已结束或已过期');
    await run.adapter.approve(approvalId,choice,answer);
    if(run.terminal||run.cancelled)return;
    if(!run.approvals.has(approvalId))return;
    run.approvals.delete(approvalId);await this.store.event(id,{type:'approval-resolved',approvalId,choice,turnId:run.id});
    if(!run.terminal)await this.store.mutate(()=>{session.status=run.approvals.size?'waiting':'running';});
  }
  async cancel(id,{reason=null,expectedTurnId=null}={}){
    const session=this.store.sessionForRequest(id),run=this.runs.get(id);
    if(!run||run.terminal)return;
    if(expectedTurnId&&run.id!==expectedTurnId)return;
    if(run.cancelling)return run.cancelling;
    if(reason==='budget'){
      run.budgetStopped=true;
      run.cancelReason={kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'};
    }
    run.cancelled=true;
    run.cancelling=(async()=>{
      if(run.adapter){
        const removed=await run.adapter.retractSteers?.().catch(()=>[])??[];
        for(const steerId of removed){const row=session.pendingSteers?.find(row=>row.id===steerId);if(row){await this.returnSteer(session,row);await this.store.event(id,{type:'steer-state',steerId,state:'failed',reason:'任务已停止，插话已撤回到 Bridge++ 队列。',turnId:run.id});}}
        this.adapters.delete(id);await run.adapter.close().catch(()=>{});
      }
      await run.prepared;
      if(run.abortedBeforeStart)return;
      await run.events;await this.finish(session,run,'interrupted');
    })();
    return run.cancelling;
  }
  async rename(id,title){if(typeof title!=='string'||!title.trim()||title.length>100)throw new Error('请输入 1–100 字标题');await this.store.mutate(()=>{this.store.sessionForRequest(id).title=title.trim();});}
  async setPermission(id,value){
    if(this.closed)throw new Error('工作区正在关闭');
    const session=this.store.sessionForRequest(id),runtime=this.runtimes.find(r=>r.id===session.runtimeId),mode=validatePermissionMode(runtime,value,session.selection);
    if(this.permissionChanging.has(id)||this.rebinding.has(id)||this.nativeBusy(id))throw new Error('请等待设置完成或退出原生窗口后再修改授权模式');
    const run=this.runs.get(id);
    if(run?.approvals.size||session.status==='waiting'||this.adapters.get(id)?.requests?.size)throw new Error('当前存在待处理授权或提问，请先处理或停止任务，再修改授权模式');
    this.permissionChanging.add(id);
    try{
      const adapter=this.adapters.get(id),hot=adapter?.ready&&typeof adapter.setPermissionMode==='function';
      if(hot){
        await adapter.setPermissionMode(mode);await this.store.mutate(()=>{session.permissionMode=mode;delete session.permissionModeNext;});
      }else if(run){
        await this.store.mutate(()=>{session.permissionModeNext=mode;});
      }else{
        this.adapters.delete(id);await adapter?.close();
        await this.store.mutate(()=>{session.permissionMode=mode;delete session.permissionModeNext;});
      }
      await this.store.event(id,{type:'notice',source:'permissions',text:hot?`授权模式已在当前 ${runtime.name??'原生'} 原生会话中生效。`:run?'授权模式已保存，将从下一轮用户任务生效；本轮及其有界续作保留当前权限。':'授权模式已保存，将在下一轮原生启动时应用。'});
      return session;
    }finally{this.permissionChanging.delete(id);}
  }
  selectionIssue(session){try{this.validate(session.runtimeId,session.selection);return null;}catch(error){return error.message;}}
  permissionView(session){return sessionPermissionView(this.runtimes.find(r=>r.id===session.runtimeId)??{id:session.runtimeId},session);}
  async updateRuntimes(next){
    await Promise.all([...this.external.keys()].map(id=>this.refreshNative(id)));
    const changed=new Set(next.filter(r=>this.runtimes.find(old=>old.id===r.id)?.executable!==r.executable).map(r=>r.id));
    if(changed.has('dsh'))this.assertDshAvailable();
    for(const id of new Set([...this.runs.keys(),...this.external.keys()]))if((this.runs.has(id)||this.nativeBusy(id))&&changed.has(this.store.session(id).runtimeId))throw new Error('运行环境路径已变化，请先停止任务或退出原生客户端，再重新检测');
    for(const id of this.adapters.keys())if(!this.store.deletingSessions?.has(id)&&changed.has(this.store.session(id).runtimeId))await this.retireAdapter(id);
    if(changed.has('dsh')){this.assertDshAvailable();await this.stopDshHost();}this.runtimes=next;
  }
  nativeBusy(id){const owner=this.external.get(id);if(!owner)return false;if(owner.restoredPid)try{process.kill(owner.restoredPid,0);}catch(error){if(error.code==='ESRCH'){this.external.delete(id);this.store.session(id).nativeClientPid=null;this.store.session(id).nativeClientIdentity=null;void this.store.save().catch(()=>{});return false;}}return true;}
  async refreshNative(id){
    const owner=this.external.get(id);if(!owner?.restoredPid)return;
    let current;try{current=await this.identifyProcess(owner.restoredPid);}catch{throw new Error('无法核实原生窗口的进程身份；请先退出对应原生客户端，再继续此会话。');}
    if(this.external.get(id)!==owner)return;
    const session=this.store.session(id),prior=session.nativeClientIdentity;
    if(!current||prior&&!sameProcess(prior,current)||!prior&&!/[\\/](?:powershell|pwsh)\.exe$/i.test(current.executable)){
      this.external.delete(id);await this.store.mutate(()=>{session.nativeClientPid=null;session.nativeClientIdentity=null;});
    }
  }
  claimNative(id,{observeRunning=false}={}){const session=this.store.sessionForRequest(id);if(session.runtimeId==='dsh')this.assertDshAvailable();if(this.runs.has(id)&&!observeRunning||this.rebinding.has(id)||this.permissionChanging.has(id)||this.nativeBusy(id))throw new Error('此会话正在使用，请先停止任务或退出原生客户端');const src=session.selection?.modelKey?.split(':')[0];if(['qoder','workbuddy'].includes(src)){this.eff.markCalibrationPolluted(src,'native_window');this.eff.markReconciliationPolluted(src,'native_activity');}const claim={};this.external.set(id,claim);return claim;}
  async trackNative(id,claim,child){
    claim.child=child;const release=()=>{if(this.external.get(id)===claim){this.external.delete(id);void this.store.mutate(()=>{const s=this.store.session(id);s.nativeClientPid=null;s.nativeClientIdentity=null;}).catch(()=>{});}};
    child.once('error',release);child.once('close',release);
    let identity=null;if(Number.isSafeInteger(child.pid))try{identity=await this.identifyProcess(child.pid);}catch{/* The live child handle remains the ownership proof until exit. */}
    if(this.external.get(id)===claim)await this.store.mutate(()=>{const s=this.store.session(id);s.nativeClientPid=child.pid??null;s.nativeClientIdentity=identity;});
    return release;
  }
  async rebind(id,selection){
    if(this.closed)throw new Error('工作区正在关闭');const session=this.store.sessionForRequest(id);
    this.ensureReady(session.runtimeId);
    if(this.external.get(id)?.restoredPid){await this.refreshNative(id);this.store.sessionForRequest(id);}
    if(this.rebinding.has(id)||this.permissionChanging.has(id)||this.nativeBusy(id))throw new Error('请先停止当前任务或退出原生客户端，再确认模型更新');
    if(selection?.modelKey!==session.selection.modelKey||session.selection.modelKey==='native'&&(selection.nativeModel!==session.selection.nativeModel||!['codex','antigravity'].includes(session.runtimeId)))throw new Error('这里只能重新确认同一来源、同一模型 ID；更换模型或环境请新建会话');
    const selected=this.validate(session.runtimeId,selection);
    if(this.eff.hydrated.has(id))this.eff.validateRebindBudget(session,selected);
    // A running turn keeps its request parameters; the validated selection waits
    // for finish() to apply it exactly like an idle reconfirmation.
    if(this.runs.has(id)||['running','starting','waiting'].includes(session.status)){
      if(!this.eff.hydrated.has(id))await this.eff.hydrateSession(session);
      this.eff.validateRebindBudget(session,selected);
      await this.store.mutate(()=>{session.selectionNext={...selected,requestedAt:new Date().toISOString()};});
      await this.store.event(id,{type:'notice',source:'session',text:'新参数已排队，本轮结束后自动应用；应用前可以随时取消。'});
      return {queued:true};
    }
    return this.applyRebind(session,selected);
  }
  async cancelRebind(id){
    const session=this.store.sessionForRequest(id);
    if(!session.selectionNext)return false;
    await this.store.mutate(()=>{delete session.selectionNext;});
    await this.store.event(id,{type:'notice',source:'session',text:'已取消排队的参数修改。'});
    return true;
  }
  async applyRebind(session,selected){
    const id=session.id;this.rebinding.add(id);
    try{
      if(!this.eff.hydrated.has(id))await this.eff.hydrateSession(session);
      this.eff.validateRebindBudget(session,selected);
      const prior=session.selection,adapter=this.adapters.get(id);
      const hot=adapter&&!adapter.closed&&['codex','antigravity'].includes(session.runtimeId)&&prior.reasoning!==selected.reasoning&&['identity','contextTokens','contextBudget','nativeModel'].every(key=>prior[key]===selected[key]);
      if(!hot){this.adapters.delete(id);await adapter?.close();}
      await this.store.mutate(()=>{session.selection=selected;session.updatedAt=new Date().toISOString();});
      if(hot&&adapter.endpoint){const model=this.providers.get(selected.modelKey);await this.gateway.register(model,variantFor(model,selected),selected,session.runtimeId,id);}
      await this.store.event(id,{type:'notice',text:'已重新确认当前模型目录与参数，保留原生会话和已有记录。'});
      if(prior.contextTokens!==selected.contextTokens)await this.store.event(id,{type:'notice',text:'上游上下文窗口已改变；下次请求可能需要在新模型窗口重新发送完整历史，不代表已命中上游缓存。'});
      return {...session,queued:false};
    }finally{this.rebinding.delete(id);}
  }
  async close(){
    this.closed=true;
    this.resolveClose?.();
    this.eff?.notifyClosed?.();
    for(const source of [...this.budgetPollTimers.keys()])this.clearBudgetPollTimer(source);
    if(this.providers&&this.onAccountSnapshot){
      if(typeof this.providers.off==='function')this.providers.off('account-snapshot',this.onAccountSnapshot);
      else if(typeof this.providers.removeListener==='function')this.providers.removeListener('account-snapshot',this.onAccountSnapshot);
    }
    await this.deletionQueue;
    await this.agentRules.close();
    this.closed=true;clearInterval(this.adapterTimer);this.adapterTimer=null;clearTimeout(this.recycleSoonTimer);this.recycleSoonTimer=null;await Promise.all([...this.runs.keys()].map(id=>this.cancel(id).catch(()=>{})));
    await this.whenEffIdle();
    await Promise.allSettled([...this.inputLocks.values()]);
    await Promise.allSettled([...this.adapters.keys()].map(id=>this.retireAdapter(id)));this.adapters.clear();this.adapterUsed.clear();await this.stopDshHost();
    await this.whenEffIdle();
  }
}
