import {mkdir,readFile,writeFile,rename,open,rm,truncate,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {isThinkingTicker,foldThinkingTicker,plainStreamChunk,sameStreamChunk,coalesceSessionEvents} from '../services/session-events.mjs';
import {normalizeStartupPreferences,STARTUP_PREFERENCES_VERSION} from '../services/startup-preferences.mjs';
import {createEffState,normalizeEffState} from '../services/eff-guardrails.mjs';

const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
// Persisted update bookkeeping is descriptive only: malformed or outdated rows
// fall back to "nothing known" instead of failing the whole workspace.
function updateState(value){
  const source=object(value)?value:{},version=value=>typeof value==='string'&&/^\d+\.\d+\.\d+(?:-r\d+)?$/.test(value)?value:null;
  const latest=object(source.latest)&&version(source.latest.version)?{
    version:version(source.latest.version),
    tag:typeof source.latest.tag==='string'?source.latest.tag:'v'+source.latest.version,
    name:typeof source.latest.name==='string'?source.latest.name:null,
    publishedAt:typeof source.latest.publishedAt==='string'?source.latest.publishedAt:null,
    url:typeof source.latest.url==='string'?source.latest.url:null,
    notes:typeof source.latest.notes==='string'?source.latest.notes:null,
    asset:object(source.latest.asset)&&typeof source.latest.asset.url==='string'?{
      name:typeof source.latest.asset.name==='string'?source.latest.asset.name:null,
      size:Number.isSafeInteger(source.latest.asset.size)&&source.latest.asset.size>0?source.latest.asset.size:null,
      url:source.latest.asset.url,
      digest:/^sha256:[a-f0-9]{64}$/i.test(source.latest.asset.digest??'')?String(source.latest.asset.digest).toLowerCase():null
    }:null
  }:null;
  const downloaded=object(source.downloaded)&&version(source.downloaded.version)&&typeof source.downloaded.file==='string'&&source.downloaded.file?{
    version:version(source.downloaded.version),file:source.downloaded.file,
    sha256:/^[a-f0-9]{64}$/.test(source.downloaded.sha256??'')?source.downloaded.sha256:null
  }:null;
  return {lastCheckDay:typeof source.lastCheckDay==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(source.lastCheckDay)?source.lastCheckDay:null,checkedAt:typeof source.checkedAt==='string'?source.checkedAt:null,latest,downloaded};
}
export const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
const cleanupStages=new Set(['files','dsh','codex']);
function cleanupPlans(state){
  if(!Array.isArray(state.sessionCleanup))return [];
  const active=new Set(state.sessions.map(row=>process.platform==='win32'?row.id.toLowerCase():row.id));
  return state.sessionCleanup.filter(row=>validId(row?.id)&&validId(row.runtimeId)&&
    !active.has(process.platform==='win32'?row.id.toLowerCase():row.id)&&Array.isArray(row.pending)&&row.pending.length&&
    row.pending.every(stage=>cleanupStages.has(stage)));
}
const deletedJournals=(state,journals)=>Array.isArray(state?.deletedSessionJournals)?
  state.deletedSessionJournals.filter(id=>validId(id)&&journals.has(id+'.jsonl')&&!state.sessions.some(row=>row.id===id)):[];
const accountedJournals=(state,journals)=>new Set([...deletedJournals(state,journals),...cleanupPlans(state).map(row=>row.id).filter(id=>journals.has(id+'.jsonl'))]).size===journals.size;
function workspaceState(text){
  const value=JSON.parse(text.replace(/^\uFEFF/,''));
  if(!value||typeof value!=='object'||value.version!==1||!Array.isArray(value.projects)||!Array.isArray(value.sessions)||value.sessions.some(s=>!validId(s?.id)))throw new Error('Unsupported workspace state');
  return value;
}
export class Store extends EventEmitter {
  constructor(root,{streamFlushMs=1000,streamFlushBytes=4096,publishStreamMs=0}={}){
    super();this.root=root;this.file=join(root,'workspace.json');this.backupFile=join(root,'workspace.backup.json');this.persisted=null;this.persistedPopulated=false;this.recovery=null;this.queue=Promise.resolve();this.handles=new Map();this.closed=false;
    this.contexts=new Map();this.deletingSessions=new Set();this.state={version:1,projects:[],sessions:[],catalog:{},preferences:{modelDefaults:{},runtimes:{},theme:'dark',autoDownloadUpdates:false},updates:{lastCheckDay:null,checkedAt:null,latest:null,downloaded:null},eff:createEffState()};
    this.streamBuffers=new Map();this.streamFlushMs=streamFlushMs;this.streamFlushBytes=streamFlushBytes;this.thinkingTotals=new Map();
    this.publishStreamMs=publishStreamMs;this.liveStreams=new Map();this.liveSequences=new Map();
  }
  async open(){
    await mkdir(join(this.root,'sessions'),{recursive:true});
    let raw=null,value=null,failure=null;
    try{raw=await readFile(this.file,'utf8');value=workspaceState(raw);}catch(error){failure=error;}
    const journals=new Set((await readdir(join(this.root,'sessions'))).filter(name=>name.endsWith('.jsonl')));
    const emptyIndex=value?.sessions.length===0,emptyWithHistory=emptyIndex&&!accountedJournals(value,journals);
    if(failure||emptyIndex){
      let backupRaw=null,backup=null,backupError=null;
      try{backupRaw=await readFile(this.backupFile,'utf8');backup=workspaceState(backupRaw);}catch(error){backupError=error;}
      if(backup&&(failure?(accountedJournals(backup,journals)||backup.sessions.length>0):backup.sessions.length>0)){
        if(raw!==null)await writeFile(join(this.root,'workspace.displaced-'+randomUUID()+'.json'),raw,{flag:'wx',mode:0o600});
        value=backup;raw=backupRaw;this.recovery={source:'backup',reason:emptyIndex?'empty_index_with_backup':failure?.code==='ENOENT'?'missing_index':'invalid_index'};
      }else if(emptyWithHistory||failure&&(journals.size||failure.code!=='ENOENT'||backupError?.code!=='ENOENT')){
        const detail=emptyWithHistory?`会话索引为空，但原始会话日志仍存在；未覆盖数据。索引路径：${this.file}。`:failure?.code==='ENOENT'?`会话索引缺失：${this.file}；原始会话日志或备份仍需保留。`:`会话索引 ${this.file} 已损坏或无法解析，原文件保留在该路径，未覆盖数据。`;
        throw new Error(detail+`请从备份 ${this.backupFile} 恢复索引；操作前请先复制现有文件。`);
      }
    }
    if(value){this.state=value;this.persisted=raw;this.persistedPopulated=value.sessions.length>0;}
    const remaining=deletedJournals(this.state,journals);
    if(remaining.length)this.state.deletedSessionJournals=remaining;else delete this.state.deletedSessionJournals;
    const cleanup=cleanupPlans(this.state);
    if(cleanup.length)this.state.sessionCleanup=cleanup;else delete this.state.sessionCleanup;
    this.state.catalog=object(this.state.catalog)?this.state.catalog:{};
    this.state.preferences=object(this.state.preferences)?this.state.preferences:{};
    this.state.preferences.modelDefaults=object(this.state.preferences.modelDefaults)?this.state.preferences.modelDefaults:{};
    this.state.preferences.runtimes=object(this.state.preferences.runtimes)?this.state.preferences.runtimes:{};
    this.state.preferences.autoDownloadUpdates=this.state.preferences.autoDownloadUpdates===true;
    if(!object(this.state.preferences.startup)||this.state.preferences.startup.version!==STARTUP_PREFERENCES_VERSION)delete this.state.preferences.startup;
    this.state.updates=updateState(this.state.updates);
    this.state.eff=normalizeEffState(this.state.eff);
    for(const session of this.state.sessions){
      if(['running','waiting','starting','stopping'].includes(session.status))session.status='interrupted';
      if(session.runtimeId==='kimi'&&session.queueDispatch?.state==='submitted')session.queueDispatch.state='unknown';
    }
    for(const catalog of Object.values(this.state.catalog))if(catalog?.status==='loading'){catalog.status='error';catalog.error='上次目录查询已中断，请刷新。';}
    await this.save();return this;
  }
  enqueue(task){this.saveBatch=null;if(this.closed)return Promise.reject(new Error('Workspace store closed'));const next=this.queue.then(task);this.queue=next.catch(()=>{});return next;}
  snapshot(){
    const snapshot=structuredClone(this.state);
    delete snapshot.deletedSessionJournals;delete snapshot.sessionCleanup;
    snapshot.preferences.startup=normalizeStartupPreferences(snapshot.preferences.startup);
    if(snapshot.eff&&typeof snapshot.eff==='object'){delete snapshot.eff.history;delete snapshot.eff.modelRates;delete snapshot.eff.calibrationCandidates;}
    for(const session of snapshot.sessions){
      if(session.eff&&typeof session.eff==='object'){
        delete session.eff.lastUsageId;delete session.eff.lastTurnId;delete session.eff.rateAlertAt;delete session.eff.samplesByPair;delete session.eff.stats;delete session.eff.lastTurn;delete session.eff.reconciliation;
      }
    }
    return snapshot;
  }
  async save(){
    if(this.closed)throw new Error('Workspace store closed');
    // A deletion stages its index until both copies are saved. A concurrent save
    // must capture state afterward so it cannot put a deleted row back on disk.
    if(this.deletionSave){await this.deletionSave;return this.save();}
    const content=JSON.stringify(this.state),next=workspaceState(content);
    const populated=next.sessions.length>0;
    // Merge adjacent pending saves with the same populated/empty status. A journal operation is an
    // ordering boundary, and each caller still waits for both copies on disk.
    if(this.saveBatch?.populated===populated){this.saveBatch.content=content;return this.saveBatch.done;}
    const batch={content,populated};
    batch.done=this.enqueue(async()=>{
      if(this.saveBatch===batch)this.saveBatch=null;
      if(!populated&&this.persistedPopulated)throw new Error('Refusing to replace a populated session index with an empty workspace');
      if(this.copiesCurrent&&batch.content===this.persisted)return;
      this.copiesCurrent=false;
      // Both files hold the latest validated metadata, including a just-created
      // native session ID. Never roll back that ID to a prior null value.
      await this.writeSnapshot(this.backupFile,batch.content);
      this.persistedPopulated=populated;
      await this.writeSnapshot(this.file,batch.content);this.persisted=batch.content;
      this.copiesCurrent=true;
    });
    this.saveBatch=batch;
    return batch.done;
  }
  async writeSnapshot(file,content){
    const temp=file+'.'+randomUUID()+'.tmp';
    try{
      await writeFile(temp,content,{flag:'wx',mode:0o600,flush:true});
      for(let attempt=0;;attempt++)try{await rename(temp,file);break;}catch(error){
        if(!['EPERM','EBUSY','EACCES'].includes(error.code)||attempt>=3)throw error;
        await new Promise(resolve=>setTimeout(resolve,25*2**attempt));
      }
    }finally{await rm(temp,{force:true}).catch(()=>{});}
  }
  async mutate(fn){const result=fn(this.state);await this.save();this.emit('change');return result;}
  async prepareSessionDeletion(id){
    this.session(id);
    await this.enqueue(async()=>{
      await this.flushLiveStream(id);await this.flushStream(id);
      const handle=this.handles.get(id);
      if(handle){try{await handle.sync();}finally{try{await handle.close();}finally{this.handles.delete(id);}}}
      this.contexts.delete(id);this.thinkingTotals.delete(id);this.liveSequences.delete(id);
    });
  }
  async removeSessions(ids,plans=[]){
    while(this.deletionSave)await this.deletionSave;
    const removed=new Set(ids);
    const write=this.enqueue(async()=>{
      const journals=new Set(await readdir(join(this.root,'sessions')));
      const acknowledged=[...new Set([...deletedJournals(this.state,journals),...ids.filter(id=>journals.has(id+'.jsonl'))])];
      const keep=session=>!removed.has(session.id);
      const next={...this.state,sessions:this.state.sessions.filter(keep)};
      if(acknowledged.length)next.deletedSessionJournals=acknowledged;else delete next.deletedSessionJournals;
      const cleanup=cleanupPlans({...next,sessionCleanup:[...cleanupPlans(this.state),...plans.filter(plan=>removed.has(plan.id))]});
      if(cleanup.length)next.sessionCleanup=cleanup;else delete next.sessionCleanup;
      const content=JSON.stringify(next);
      workspaceState(content);
      const priorBackup=await readFile(this.backupFile,'utf8');
      this.copiesCurrent=false;
      await this.writeSnapshot(this.backupFile,content);
      try{await this.writeSnapshot(this.file,content);}catch(error){
        await this.writeSnapshot(this.backupFile,priorBackup).catch(()=>{});
        throw error;
      }
      this.state.sessions=this.state.sessions.filter(keep);
      if(acknowledged.length)this.state.deletedSessionJournals=acknowledged;else delete this.state.deletedSessionJournals;
      if(cleanup.length)this.state.sessionCleanup=cleanup;else delete this.state.sessionCleanup;
      this.persisted=content;this.persistedPopulated=next.sessions.length>0;this.copiesCurrent=true;
    });
    const gate=write.catch(()=>{}).finally(()=>{this.deletionSave=null;});
    this.deletionSave=gate;
    try{await write;}finally{await gate;}
    this.emit('change');
  }
  async completeSessionCleanup(id,stages){
    const previous=this.state.sessionCleanup;
    if(!previous?.some(row=>row.id===id))return;
    const cleanup=previous.map(row=>row.id===id?{...row,pending:row.pending.filter(stage=>!stages.includes(stage))}:row).filter(row=>row.pending.length);
    if(cleanup.length)this.state.sessionCleanup=cleanup;else delete this.state.sessionCleanup;
    try{await this.save();}
    catch(error){this.state.sessionCleanup=previous;throw error;}
  }
  project(id){const project=this.state.projects.find(p=>p.id===id);if(!project)throw new Error('Project not found');return project;}
  session(id){if(!validId(id))throw new Error('Session not found');const session=this.state.sessions.find(s=>s.id===id);if(!session)throw new Error('Session not found');return session;}
  sessionForRequest(id){if(this.deletingSessions.has(id))throw new Error('会话正在删除，请稍后重试');return this.session(id);}
  async journal(id){
    const existing=this.handles.get(id);if(existing){this.handles.delete(id);this.handles.set(id,existing);return existing;}
    // Called only within the store queue: reads, recovery and appends cannot race.
    const file=join(this.root,'sessions',id+'.jsonl');let handle=await open(file,'a+',0o600);
    try{
      const bytes=await readFile(file);
      if(bytes.length&&bytes.at(-1)!==10){
        const last=bytes.lastIndexOf(10),tail=bytes.subarray(last+1);
        let valid=true;try{JSON.parse(tail.toString('utf8'));}catch{valid=false;}
        if(valid)await handle.write('\n');
        else{
          await writeFile(file+'.partial-'+randomUUID(),tail,{mode:0o600});
          await handle.close();await truncate(file,last+1);handle=await open(file,'a+',0o600);
        }
      }
      if(this.handles.size>=16){const [key,least]=this.handles.entries().next().value;await least.close();this.handles.delete(key);}
      this.handles.set(id,handle);return handle;
    }catch(error){await handle.close();throw error;}
  }
  async event(sessionId,event){
    this.sessionForRequest(sessionId);
    // Per-batch thinking counters are folded into one estimate instead of a row each.
    // Checked before the stream buffer so the drop never splits adjacent text chunks.
    if(isThinkingTicker(event)){
      const total=foldThinkingTicker(this.thinkingTotals.get(sessionId),event);
      this.thinkingTotals.set(sessionId,total);return null;
    }
    const value={...event,id:event.type==='media'&&validId(event.id)?event.id:randomUUID(),at:new Date().toISOString(),sessionId};
    delete value.liveSeq;
    if(value.type==='usage'&&object(value.data)&&value.data.thinking_token_estimate===undefined){
      const total=this.thinkingTotals.get(sessionId);
      if(total&&total.total>0)value.data={...value.data,thinking_token_estimate:total.total};
    }
    // The estimate belongs to the turn that produced it; the next turn starts from zero.
    if(value.type==='turn-end')this.thinkingTotals.delete(sessionId);
    await this.enqueue(async()=>{
      const stream=plainStreamChunk(value)&&(!this.publishStreamMs||value.type!=='tool-output'||Boolean(value.toolId));
      const batch=this.liveStreams.get(sessionId);
      if(batch&&(!stream||!sameStreamChunk(batch.value,value)))await this.flushLiveStream(sessionId);
      const journal=this.streamBuffers.get(sessionId);
      if(journal&&(!stream||!sameStreamChunk(journal.value,value)))await this.flushStream(sessionId);
      if(stream){
        if(this.publishStreamMs){
          const live=this.bufferChunk(this.liveStreams,sessionId,value,()=>this.flushLiveStream(sessionId),this.publishStreamMs);
          if(live.bytes>=this.streamFlushBytes)await this.flushLiveStream(sessionId);
        }else await this.recordStream(sessionId,value);
      }else{
        await this.writeEvent(sessionId,value);
        this.emitLive(value);
      }
    });
    return value;
  }
  emitLive(value){
    const liveSeq=(this.liveSequences.get(value.sessionId)??0)+1;
    this.liveSequences.set(value.sessionId,liveSeq);
    this.emit('event',{...value,liveSeq});
  }
  async writeEvent(sessionId,value){
    const handle=await this.journal(sessionId);await handle.write(JSON.stringify(value)+'\n');const context=this.contexts.get(sessionId);if(context){if(value.type==='user')context.users.push(value.text);if(value.type==='plan')context.plan=value.data;}
  }
  bufferChunk(buffers,sessionId,value,flush,ms){
    let buffer=buffers.get(sessionId);
    if(!buffer){
      buffer={value,parts:[],bytes:0};
      buffer.timer=this.streamTimer(sessionId,()=>buffers.get(sessionId)===buffer?flush():undefined,ms);
      buffers.set(sessionId,buffer);
    }
    buffer.parts.push(value.text);buffer.bytes+=Buffer.byteLength(value.text);
    return buffer;
  }
  async recordStream(sessionId,value,liveBatch){
    const journal=this.bufferChunk(this.streamBuffers,sessionId,value,()=>this.flushStream(sessionId),this.streamFlushMs);
    if(liveBatch){clearTimeout(liveBatch.timer);this.liveStreams.delete(sessionId);}
    // The sequence and the journal-buffer insertion share one queue task.
    this.emitLive(value);
    if(journal.bytes>=this.streamFlushBytes)await this.flushStream(sessionId);
  }
  async flushLiveStream(sessionId){
    const batch=this.liveStreams.get(sessionId);
    if(batch)await this.recordStream(sessionId,{...batch.value,text:batch.parts.join('')},batch);
  }
  streamTimer(sessionId,flush,ms){
    const timer=setTimeout(()=>{void this.enqueue(flush).catch(error=>this.emit('event',{type:'error',source:'journal',sessionId,id:randomUUID(),at:new Date().toISOString(),text:'会话记录无法保存：'+error.message}));},ms);
    timer.unref();return timer;
  }
  async flushStream(sessionId){
    const buffer=this.streamBuffers.get(sessionId);if(!buffer)return;
    clearTimeout(buffer.timer);
    await this.writeEvent(sessionId,{...buffer.value,text:buffer.parts.join('')});
    this.streamBuffers.delete(sessionId);
  }
  flush(){return this.enqueue(async()=>{
    for(const id of this.liveStreams.keys())await this.flushLiveStream(id);
    for(const id of this.streamBuffers.keys())await this.flushStream(id);
  });}
  events(id,{display=false}={}){
    this.sessionForRequest(id);
    return this.enqueue(async()=>{
      await this.flushLiveStream(id);await this.flushStream(id);await this.journal(id);
      const liveSeq=this.liveSequences.get(id)??0;
      const events=(await readFile(join(this.root,'sessions',id+'.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
      return display?{events:coalesceSessionEvents(events),liveSeq}:events;
    });
  }
  taskContext(id){
    this.sessionForRequest(id);
    return this.enqueue(async()=>{
      await this.flushLiveStream(id);await this.flushStream(id);
      if(!this.contexts.has(id)){
        await this.journal(id);const context={users:[],plan:null};
        const lines=createInterface({input:createReadStream(join(this.root,'sessions',id+'.jsonl'),{encoding:'utf8'}),crlfDelay:Infinity});
        for await(const line of lines)if(line){const event=JSON.parse(line);if(event.type==='user')context.users.push(event.text);if(event.type==='plan')context.plan=event.data;}
        this.contexts.set(id,context);
      }
      return structuredClone(this.contexts.get(id));
    });
  }
  async close(){if(this.closed)return;await this.flush();await this.queue;this.closed=true;await Promise.all([...this.handles.values()].map(async handle=>{try{await handle.sync();}finally{await handle.close();}}));this.handles.clear();}
}
