import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {launch,JsonLines,stopProcess} from '../core/process.mjs';
import {WorkerLog} from './worker-log.mjs';
import {providerEnvironmentPatch} from './provider-environment.mjs';
import {prepareProviderCompileCache} from './provider-compile-cache.mjs';
import {sourceDefinition} from './source-packages.mjs';
import {removeWorkerDirectory,removeOrphanWorkerDirectories} from './worker-directories.mjs';

const appVersion=createRequire(import.meta.url)('../../package.json').version;

/** A persistent worker per source/runtime isolates prompts, SDK sessions and replay caches. */
export class BridgeWorkers {
  constructor({node,script,cwd,dataRoot,loginBackoffDir,catalog,metadataOnly=false,components=null,envFor=()=>({}),configKey=()=>'',idleMs=()=>0,canReclaim=()=>true,sweepMs=15000,now=Date.now,pidAlive}){
    Object.assign(this,{node,script,cwd,dataRoot,loginBackoffDir,catalog,metadataOnly,components,envFor,configKey,idleMs,canReclaim,sweepMs,now,pidAlive});
    this.entries=new Map();this.retired=new Set();this.closed=false;this.sweepTimer=null;
  }
  async sweepOrphanDirectories(){if(this.metadataOnly)await removeOrphanWorkerDirectories(this.dataRoot,this.pidAlive);}
  scheduleSweep(){
    if(this.closed||this.sweepTimer||!this.entries.size)return;
    if(![...this.entries.values()].some(entry=>this.hasReclaimPolicy(entry)))return;
    this.sweepTimer=setInterval(()=>{void this.sweepIdle();},this.sweepMs);
    this.sweepTimer.unref?.();
  }
  stopSweepIfEmpty(){
    if(this.sweepTimer&&![...this.entries.values()].some(entry=>this.hasReclaimPolicy(entry))){
      clearInterval(this.sweepTimer);this.sweepTimer=null;
    }
  }
  hasReclaimPolicy(entry){return this.idleMs(entry.source,entry.runtimeId)>0||entry.configKey!==this.configKey(entry.source,entry.runtimeId);}
  reclaimable(entry){
    if(!entry.url||entry.failed||entry.active||entry.syncing||!this.canReclaim(entry.source,entry.runtimeId,entry))return false;
    const ttl=this.idleMs(entry.source,entry.runtimeId);
    return entry.configKey!==this.configKey(entry.source,entry.runtimeId)||ttl>0&&this.now()-entry.lastUsed>=ttl;
  }
  async sweepIdle(){
    if(this.closed)return;
    await Promise.all([...this.entries].map(async([scope,entry])=>{
      if(entry.checkingIdle||!this.reclaimable(entry))return;
      const activity=entry.activity;
      entry.checkingIdle=true;
      try{
        // A held PostToolUse channel can outlive its HTTP request and any desktop run.
        const response=await fetch(entry.url+'/health',{headers:{authorization:`Bearer ${entry.key}`},redirect:'error',signal:AbortSignal.timeout(2000)});
        if(!response.ok)return;
        const status=await response.json();
        const idle=entry.source==='workbuddy'
          ?status.active===0&&status.queued===0&&status.provider?.hold?.awaiting===0
          :status.activeRequests===0&&status.queuedRequests===0&&status.pools&&Object.values(status.pools).every(pool=>pool.native?.awaiting===0);
        if(idle&&!this.closed&&this.entries.get(scope)===entry&&entry.activity===activity&&this.reclaimable(entry)){
          this.retired.add(entry);
          entry.fail(new Error('Model source worker reclaimed'));
        }
      }catch{}finally{entry.checkingIdle=false;}
    }));
    this.stopSweepIfEmpty();
  }
  touch(entry){entry.lastUsed=this.now();entry.activity++;}
  async readyEntry(entry,retain){
    this.touch(entry);
    if(retain)this.retain(entry);
    try{return await entry.ready;}catch(error){if(retain)this.release(entry);throw error;}
  }
  async ensure(source,runtimeId,{retain=false}={}){
    if(this.closed)throw new Error('Bridge workers are closed');
    const componentEnv=this.components?await this.components.environment(source):{AWB_SOURCE_PACKAGE_DIR:undefined};
    const userData=this.components?.userData;
    if(userData&&process.env.NODE_DISABLE_COMPILE_CACHE!=='1'&&(!this.compileCache||Date.now()-this.compileCache.at>=600000)){
      const version=JSON.stringify([appVersion,...['qoder','workbuddy'].map(id=>sourceDefinition(id).version)]);
      this.compileCache={at:Date.now(),directory:prepareProviderCompileCache(userData,version).catch(()=>undefined)};
    }
    const directory=await this.compileCache?.directory;
    if(this.closed)throw new Error('Bridge workers are closed');
    const scope=`${runtimeId}/${source}`,previous=this.entries.get(scope),key=this.configKey(source,runtimeId);
    const config=this.catalog(source,runtimeId);
    if(previous&&previous.economy?.batchRules===config.economy?.batchRules&&previous.economy?.sanitize===config.economy?.sanitize)return this.readyEntry(previous,retain);
    if(previous){
      previous.retired=true;this.retired.add(previous);
      if(!previous.active)previous.fail(new Error('Gateway prompt settings changed'));
    }
    const extraEnv=this.envFor(source,runtimeId)??{};
    const providerDir=join(this.dataRoot,'providers',source,runtimeId,...this.metadataOnly?[randomUUID()]:[]);
    const child=launch(this.node.command,[...this.node.args,this.script,source,runtimeId],{cwd:this.cwd,stdio:['pipe','pipe','pipe','ipc'],env:{...this.node.env,...providerEnvironmentPatch(process.env,{source}),...extraEnv,...componentEnv,...directory?{NODE_COMPILE_CACHE:directory}:{},AWB_LOGIN_BACKOFF_DIR:this.loginBackoffDir,AWB_METADATA_ONLY:this.metadataOnly?'1':'0',AWB_PROVIDER_DIR:providerDir}});
    const entry={child,source,runtimeId,economy:config.economy,configKey:key,revision:config.revision,pending:new Map(),failed:null,syncing:null,active:0,lastUsed:this.now(),activity:0};this.entries.set(scope,entry);
    if(this.metadataOnly)entry.directoryCleanup=new Promise(resolve=>child.once('close',()=>{
      entry.exited=true;resolve(removeWorkerDirectory(this.dataRoot,providerDir).catch(()=>{}));
    }));
    const log=this.metadataOnly?{write(){},async close(){}}:new WorkerLog(join(this.dataRoot,'providers',source,runtimeId,'worker.log'));
    const lines=new JsonLines();child.stdout.on('data',b=>lines.push(b));child.stdout.on('end',()=>lines.end());child.stderr.on('data',b=>log.write(b));child.stderr.on('end',()=>{void log.close();});
    entry.ready=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>entry.fail(new Error('Model source startup timeout')),90000);
      entry.fail=error=>{
        if(entry.failed)return;entry.failed=error;clearTimeout(timer);reject(error);
        for(const p of entry.pending.values()){clearTimeout(p.timer);p.reject(error);}entry.pending.clear();
        if(this.entries.get(scope)===entry)this.entries.delete(scope);
        this.retired.add(entry);
        entry.stopping=stopProcess(child).then(()=>entry.exited?entry.directoryCleanup:undefined);
        void entry.stopping.then(()=>this.retired.delete(entry));
        this.stopSweepIfEmpty();
      };
      lines.on('message',message=>{
        if(message?.type==='ready')try{
          const url=new URL(message.url);
          if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||typeof message.key!=='string'||!message.key||/[\r\n]/.test(message.key))throw new Error('Invalid owned worker endpoint');
          clearTimeout(timer);entry.url=url.origin;entry.key=message.key;entry.lastUsed=this.now();this.scheduleSweep();resolve(entry);
        }catch(error){entry.fail(error);}
        else if(message?.type==='error')entry.fail(new Error(message.error??'Bridge initialization failed'));
      });
      lines.on('fault',entry.fail);child.once('error',entry.fail);child.stdin.on('error',entry.fail);
      child.once('close',()=>entry.fail(new Error('Model source process exited')));
      child.on('message',message=>{const pending=entry.pending.get(message?.requestId);if(!pending)return;clearTimeout(pending.timer);entry.pending.delete(message.requestId);message.type==='catalog-updated'?pending.resolve():pending.reject(new Error(message.error??'Catalog update failed'));});
    });
    child.stdin.end(JSON.stringify(config));return this.readyEntry(entry,retain);
  }
  async sync(source,runtimeId,entry){
    if(entry.failed)throw entry.failed;if(entry.syncing)return entry.syncing;
    this.touch(entry);
    const task=(async()=>{
      while(entry.revision!==this.catalog(source,runtimeId).revision){
        const config=this.catalog(source,runtimeId),requestId=randomUUID();
        await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>{entry.pending.delete(requestId);reject(new Error('Bridge catalog update timed out'));},30000);
          entry.pending.set(requestId,{resolve,reject,timer});
          try{entry.child.send({type:'catalog',requestId,...config},error=>{if(error)entry.fail(error);});}catch(error){entry.fail(error);}
        });entry.revision=config.revision;
      }
    })();entry.syncing=task;
    try{await task;}finally{if(entry.syncing===task)entry.syncing=null;}
  }
  retain(entry){if(entry.failed)throw entry.failed;entry.active++;this.touch(entry);}
  release(entry){if(!entry)return;entry.active--;this.touch(entry);if(entry.retired&&entry.active===0)entry.fail(new Error('Model catalog identity updated'));else if(entry.active===0)this.scheduleSweep();}
  retire(){for(const [scope,entry]of this.entries){this.entries.delete(scope);entry.retired=true;this.retired.add(entry);if(entry.active===0)entry.fail(new Error('Model catalog identity updated'));}this.stopSweepIfEmpty();}
  applyPolicy(){
    this.scheduleSweep();
    return this.sweepIdle();
  }
  async close(){this.closed=true;clearInterval(this.sweepTimer);this.sweepTimer=null;const entries=[...new Set([...this.entries.values(),...this.retired])];for(const entry of entries)entry.fail(new Error('Bridge workers closed'));await Promise.all(entries.map(entry=>entry.stopping));this.entries.clear();this.retired.clear();}
}
