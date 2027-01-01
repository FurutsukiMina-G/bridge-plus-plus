import {claudeProbeEnv} from './claude-isolation.mjs';
import {EventEmitter} from 'node:events';
import {mkdir,readFile,writeFile,rename,access,rm,stat} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {statExternalAsar} from '../core/external-asar.mjs';
import {inspectEnvironment,inspectEnvironments} from './environment-discovery.mjs';
import {environmentProcess,dshRunning,dshUninstallRegistry} from './environment-process.mjs';
import {findNpmCli,installKimiNpm,installClaudeNpm} from './environment-npm.mjs';
import {kimiInstallFailure,claudeInstallFailure} from './environment-diagnostics.mjs';
import {quotePowerShell} from './native-launch.mjs';
import {compareRuntimeVersions,nativeNode,runtimePlaceholders,claudeExecutable} from './runtime-paths.mjs';
import {ENVIRONMENT_IDS,DSH_FEED,NPM_REGISTRIES,DAY_MS,environmentId,httpsUrl,parseDshFeed,request,responseBytes,downloadDsh,removeManaged,versionText,publicPage} from './environment-utils.mjs';
const terminal=new Set(['done','failed','cancelled']);
const validVersion=value=>typeof value==='string'&&/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value);
// Publisher observed on the signed installer from the official 0.2.2-rc.1 feed.
const DSH_PUBLISHER='Hangzhou DeepSeek Artificial Intelligence Co., Ltd.';
async function runtimeFingerprint(runtime){
  const {id,executable,desktop}=runtime,path=executable??desktop;
  if(!path)return null;
  const paths=[{path,required:true}];
  if(id==='dsh'&&executable)paths.push({path:join(dirname(path),'resources/app.asar'),required:true,statFile:statExternalAsar},{path:join(dirname(path),'resources/app-update.yml')});
  if(id==='claude'&&executable)paths.push({path:join(dirname(path),'../claude-code/package.json')});
  if(id==='kimi'&&/\.[cm]?js$/i.test(path))paths.push({path:join(dirname(path),'../package.json')});
  const stats=await Promise.all(paths.map(async({path,required,statFile=stat})=>{
    try{const info=await statFile(path);return info.isFile()?[path,info.size,info.mtimeMs]:null;}
    catch(error){if(!required&&error.code==='ENOENT')return [path,null];return null;}
  }));
  return stats.every(Boolean)?JSON.stringify(stats):null;
}
export class Environments extends EventEmitter {
  constructor({store,userData,node=nativeNode(),fetchImpl,inspect=inspectEnvironments,execute=environmentProcess,isDshRunning=dshRunning,npmFinder=findNpmCli,kimiInstaller=installKimiNpm,claudeInstaller=installClaudeNpm,registry=dshUninstallRegistry,runtimeCache=null,now=Date.now,canUpdate=()=>null,onRefresh=async()=>{},env=process.env,isPackaged=false}={}){super();Object.assign(this,{store,userData,node,fetchImpl,inspect,execute,isDshRunning,npmFinder,kimiInstaller,claudeInstaller,registry,runtimeCache,now,canUpdate,onRefresh,env,isPackaged});this.runtimes=[];this.jobs=new Map();this.latest=new Map();this.closed=false;this.checking=false;this.scanning=null;this.registryBackground=null;this.npmReady=false;}
  preferences(id){return this.store.state.preferences.environments?.[id]??{};}
  registryCache(){return this.preferences('dsh').registry??{rows:[],checkedAt:null};}
  async saveRegistry(rows){await this.store.mutate(state=>{state.preferences.environments??={};state.preferences.environments.dsh={...state.preferences.environments.dsh,registry:{rows,checkedAt:new Date(this.now()).toISOString()}};});}
  async restore(){const cached=await this.runtimeCache?.load()??[],placeholders=runtimePlaceholders();this.checking=true;this.runtimes=placeholders.map(row=>{const cachedRow=cached.find(candidate=>candidate?.id===row.id);if(!cachedRow)return row;const {checking,...rest}=cachedRow;return {...row,...rest};});return this.runtimes;}
  finishCheck(runtimes=this.runtimes){this.checking=false;return runtimes;}
  failCheck(reason){this.checking=false;this.runtimes=runtimePlaceholders().map(row=>({...row,status:'error',reason}));return this.runtimes;}
  checkingReason(id){return this.checking&&this.runtimes.some(row=>row.id===id)?'正在检测运行环境，请稍候':null;}
  async saveCache(runtimes){
    if(!this.runtimeCache)return;
    await this.runtimeCache.save(await Promise.all(runtimes.map(async row=>{
      const {checking,...rest}=row;
      return {...rest,fingerprint:row.installed?row.fingerprint??await runtimeFingerprint(row):null};
    })));
    this.cacheNeedsSave=false;
  }
  async ensureNpm(){if(this.npmReady)return this.npm;this.npm=await this.npmFinder({node:this.node.command}).catch(()=>null);this.npmReady=true;return this.npm;}
  async canReuseCache(runtimes=this.runtimes){
    if(!Array.isArray(runtimes)||runtimes.length!==ENVIRONMENT_IDS.length)return false;
    if(runtimes.some(r=>!r||r.status==='checking'||r.status==='error'))return false;
    const configured=this.store.state.preferences.runtimes??{};
    const executableFingerprints=new Map();
    for(const r of runtimes){
      const custom=configured[r.id]?.executable;
      if(custom&&r.executable!==custom&&!(r.id==='zcode'&&r.executable===join(dirname(custom),'resources/glm/zcode.cjs')))return false;
      if(r.installed){
        const fingerprint=await runtimeFingerprint(r);
        if(!fingerprint)return false;
        if(r.fingerprint!==fingerprint)executableFingerprints.set(r.id,fingerprint);
      }
    }
    if(executableFingerprints.size){
      this.runtimes=await Promise.all(runtimes.map(async row=>{
        const fingerprint=executableFingerprints.get(row.id);
        if(!fingerprint)return row;
        const next=await inspectEnvironment({...row,version:null},{registryRows:this.registryCache().rows,execute:this.execute});
        return {...next,fingerprint};
      }));
      this.cacheNeedsSave=true;
    }
    await this.ensureNpm();
    return true;
  }
  async init(){await this.ensureNpm();await this.scan();void this.refreshRegistry();return this;}
  async refreshRegistry(){if(this.registryBackground)return this.registryBackground;this.registryBackground=(async()=>{const cached=this.registryCache(),dsh=this.runtimes.find(r=>r.id==='dsh'),stale=!Number.isFinite(Date.parse(cached.checkedAt??''))||this.now()-Date.parse(cached.checkedAt)>=7*DAY_MS;if(dsh?.installed&&!stale)return;const rows=await this.registry();if(!Array.isArray(rows))return;const changed=JSON.stringify(rows)!==JSON.stringify(cached.rows??[]);await this.saveRegistry(rows);if(!changed)return;await this.scan();await this.onRefresh(this.runtimes);this.emit('change');})().catch(()=>{}).finally(()=>{this.registryBackground=null;});return this.registryBackground;}
  async scan({registry=false}={}){const previous=this.scanning??Promise.resolve(),promise=previous.catch(()=>{}).then(async()=>{let rows=this.registryCache().rows??[];if(registry)try{const queried=await this.registry();if(Array.isArray(queried)){rows=queried;await this.saveRegistry(rows);}}catch{}let detected;try{detected=await this.inspect(this.store.state.preferences.runtimes??{},{userData:this.userData,node:this.node,env:this.env,isPackaged:this.isPackaged,registryRows:rows});}catch{detected=ENVIRONMENT_IDS.map(id=>({id,name:id,installed:false,executable:null,status:'error',reason:'环境检测失败，请到设置 → 开发环境重新检测',warning:null}));}this.runtimes=detected.map(r=>{const current=this.runtimes.find(old=>old.id===r.id);return current&&this.canUpdate(r.id)&&current.executable!==r.executable?{...current,reason:'当前会话运行中，保留其已选执行程序；结束后重新检测以切换版本'}:r;});return this.runtimes;});this.scanning=promise;try{return await promise;}finally{if(this.scanning===promise)this.scanning=null;}}
  busyReason(id){const job=this.jobs.get(id);return job&&!terminal.has(job.state)&&['install','update'].includes(job.action)?'环境正在安装或更新，请等待任务完成':null;}
  runtimeViews(runtimes=this.runtimes){return runtimes.map(({fingerprint,...runtime})=>{const row={...runtime,checking:this.checking};return this.busyReason(row.id)?{...row,status:'needs-setup',reason:this.busyReason(row.id)}:row;});}
  snapshot(){return this.runtimeViews().map(r=>{const job=this.jobs.get(r.id),latest=this.preferences(r.id).latest??null,updateAvailable=latest?.version&&r.version?compareRuntimeVersions(latest.version,r.version)>0:null,busy=job&&!terminal.has(job.state),installBusy=busy&&job.action!=='check',checking=r.checking;return {id:r.id,name:r.name,status:r.status,reason:r.reason??null,warning:r.warning??null,checking,installed:r.installed?{version:r.version??null,path:r.executable??r.desktop,kind:r.kind??'system'}:null,latest,updateAvailable,job:job&&!job.silent?this.publicJob(job):null,actions:{install:!checking&&!installBusy&&['dsh','kimi','claude'].includes(r.id)&&!r.installed&&(!['kimi','claude'].includes(r.id)||!!this.npm),update:!checking&&!installBusy&&!!r.executable&&['dsh','kimi','claude','antigravity'].includes(r.id)&&(!['kimi','claude'].includes(r.id)||!!this.npm),check:!checking&&!busy&&['dsh','kimi','claude'].includes(r.id),cancel:!checking&&!!busy&&job.cancelable&&!job.silent,openPage:!checking&&!!r.page},page:r.page??null};});}
  publicJob(job){return {action:job.action,state:job.state,received:job.received,total:job.total,message:job.message};}
  emitJob(job,state,message,received=job.received,total=job.total){if(this.closed)return;const changed=job.reportedState!==state,now=this.now();Object.assign(job,{state,message,received,total});if(!job.silent&&(changed||job.lastProgressAt===undefined||now-job.lastProgressAt>=250)){job.lastProgressAt=now;this.emit('event',{type:'environment-job',id:job.id,...this.publicJob(job)});}if(changed){job.reportedState=state;this.emit('change');}}
  startJob(id,action,operation,{silent=false}={}){environmentId(id);if(this.closed)throw new Error('环境管理器已关闭');const old=this.jobs.get(id);if(old&&!terminal.has(old.state))throw new Error('这个开发环境已有任务正在执行，请等待或取消下载');const job={id,action,state:'downloading',received:0,total:null,message:action==='check'?'正在检查更新':'正在准备安装',controller:new AbortController(),cancelable:true,silent};this.jobs.set(id,job);this.emitJob(job,job.state,job.message);job.promise=Promise.resolve().then(()=>operation(job)).then(value=>{job.cancelable=false;this.emitJob(job,'done',action==='check'?'更新检查完成':'原生安装/更新流程已完成');return value;}).catch(error=>{job.cancelable=false;this.emitJob(job,job.controller.signal.aborted?'cancelled':'failed',job.controller.signal.aborted?'已取消':error.message??'环境任务失败');throw error;});job.promise.catch(()=>{});return job;}
  async persistCheck(id,latest,error=null){await this.store.mutate(state=>{state.preferences.environments??={};state.preferences.environments[id]={...state.preferences.environments[id],lastCheckAt:new Date(this.now()).toISOString(),...latest?{latest}:{},checkError:error};});}
  async checkData(id,job){
    const runtime=this.runtimes.find(r=>r.id===id),preferences=this.preferences(id),signal=job.controller.signal;let latest;
    if(id==='dsh'){const feed=runtime?.feed??{url:DSH_FEED,channel:'nightly'},channel=preferences.channel??feed.channel??'nightly';if(feed.error)throw new Error(feed.error);if(!/^[a-zA-Z0-9_-]+$/.test(channel))throw new Error('无效 DSH 更新通道');const base=httpsUrl(feed.url);if(!base.pathname.endsWith('/'))base.pathname+='/';const url=new URL(channel+'.yml',base).href,response=await request(this.fetchImpl,url,{signal});const bytes=await responseBytes(response,{signal});const parsed=parseDshFeed(bytes.toString('utf8'),base.href);this.latest.set(id,parsed);latest={version:parsed.version,checkedAt:new Date(this.now()).toISOString(),channel};}
    else if(id==='kimi'){
      let found;for(const registry of preferences.registries??NPM_REGISTRIES)try{const response=await request(this.fetchImpl,httpsUrl(registry).origin+'/@moonshot-ai%2fkimi-code/latest',{signal,timeoutMs:15000}),bytes=await responseBytes(response,{signal}),pkg=JSON.parse(bytes.toString());if(pkg.name!=='@moonshot-ai/kimi-code'||!validVersion(pkg.version))throw new Error('仓库返回无效 Kimi 版本');found={version:pkg.version,registry:httpsUrl(registry).origin,page:publicPage(pkg.homepage)};break;}catch(error){if(signal.aborted)throw error;}
      if(!found)throw new Error('Kimi 更新检查失败：镜像和 npm 仓库均不可用，请检查网络或系统代理');this.latest.set(id,found);if(found.page&&runtime)runtime.page??=found.page;latest={version:found.version,checkedAt:new Date(this.now()).toISOString(),channel:found.registry};
    }else if(id==='claude'){
      let found;for(const registry of preferences.registries??NPM_REGISTRIES)try{const response=await request(this.fetchImpl,httpsUrl(registry).origin+'/@anthropic-ai%2fclaude-code/latest',{signal,timeoutMs:15000}),bytes=await responseBytes(response,{signal}),pkg=JSON.parse(bytes.toString());if(pkg.name!=='@anthropic-ai/claude-code'||!validVersion(pkg.version))throw new Error('仓库返回无效 Claude Code 版本');found={version:pkg.version,registry:httpsUrl(registry).origin,page:publicPage(pkg.homepage)};break;}catch(error){if(signal.aborted)throw error;}
      if(!found)throw new Error('Claude Code 更新检查失败：镜像和 npm 仓库均不可用，请检查网络或系统代理');this.latest.set(id,found);if(found.page&&runtime)runtime.page??=found.page;latest={version:found.version,checkedAt:new Date(this.now()).toISOString(),channel:found.registry};
    }else throw new Error(id==='codex'?'Codex 由桌面版管理更新，请使用官方页面或桌面版更新入口':'已观察到的 agy update 没有仅检查选项；请使用官方更新命令入口');
    await this.persistCheck(id,latest);return latest;
  }
  async check(id,{silent=false}={}){if(id===undefined){await this.scan({registry:!silent});await this.onRefresh(this.runtimes);return Promise.allSettled(['dsh','kimi','claude'].map(id=>this.check(id,{silent})));}environmentId(id);if(['opencode','pi'].includes(id)){await this.scan();await this.onRefresh(this.runtimes);return {id,message:'随 Bridge++ 更新'};}if(id==='zcode'){await this.scan();await this.onRefresh(this.runtimes);this.emit('change');return {id,message:'ZCode CLI 已重新检测，更新由 ZCode 桌面版管理'};}if(['codex','antigravity'].includes(id)){await this.scan({registry:!silent});await this.onRefresh(this.runtimes);this.emit('change');return {id,message:id==='codex'?'版本已重新检测；更新由 Codex 桌面版管理':'版本已重新检测；此 agy 未提供仅检查更新选项，更新需调用官方 updater'};}const active=this.jobs.get(id);if(active&&!terminal.has(active.state)&&active.action==='check')return active.promise;const job=this.startJob(id,'check',async job=>{try{return await this.checkData(id,job);}catch(error){await this.persistCheck(id,null,error.message);throw error;}},{silent});return job.promise;}
  async backgroundChecks(){const checks=[];for(const id of ['dsh','kimi','claude']){const last=Date.parse(this.preferences(id).lastCheckAt??'');if(!Number.isFinite(last)||this.now()-last>=DAY_MS)checks.push(this.check(id,{silent:true}).catch(()=>{}));}await Promise.allSettled(checks);}
  async configure(id,patch){environmentId(id);if(this.jobs.get(id)&&!terminal.has(this.jobs.get(id).state))throw new Error('请先等待环境任务完成');if(Object.keys(patch).some(key=>!(['channel','registries'].includes(key))))throw new Error('未知环境更新设置');if(patch.channel!==undefined&&(id!=='dsh'||!/^[a-zA-Z0-9_-]+$/.test(patch.channel)))throw new Error('无效更新通道');if(patch.registries!==undefined&&(!['kimi','claude'].includes(id)||!Array.isArray(patch.registries)||!patch.registries.length||patch.registries.length>4))throw new Error('无效 npm 仓库列表');if(patch.registries){const allowed=NPM_REGISTRIES.map(value=>httpsUrl(value).origin),registries=patch.registries.map(value=>httpsUrl(value).origin);if(registries.some(value=>!allowed.includes(value)))throw new Error('npm 仓库不在允许列表内');patch={...patch,registries};}await this.store.mutate(state=>{state.preferences.environments??={};state.preferences.environments[id]={...state.preferences.environments[id],...patch,lastCheckAt:null,latest:null};});this.latest.delete(id);this.emit('change');return this.snapshot();}
  async install(id,action='install'){
    environmentId(id);if(['opencode','pi'].includes(id))throw new Error('此环境随 Bridge++ 更新');if(id==='zcode')throw new Error('请在 ZCode 桌面版中安装或更新，然后重新检测');if(id==='codex')throw new Error('Codex 由桌面版管理更新，Bridge++ 不安装或替换 Codex');if(id==='antigravity'&&action==='install')throw new Error('请从安装包提供的官方页面安装 Antigravity，再指定 agy CLI 路径');const active=this.jobs.get(id);if(active&&!terminal.has(active.state)&&active.action==='check')await active.promise.catch(()=>{});
    const busy=this.canUpdate(id);if(busy)throw new Error(busy);const runtime=this.runtimes.find(r=>r.id===id);if(id==='antigravity'&&!runtime?.executable)throw new Error('未安装 agy CLI，请先配置路径');
    const job=this.startJob(id,action,async job=>{if(id==='dsh')await this.installDsh(job);else if(id==='kimi')await this.installKimi(job);else if(id==='claude')await this.installClaude(job);else{job.cancelable=false;this.emitJob(job,'installing','正在调用官方 agy update');const result=await this.execute(runtime.executable,['update'],{timeoutMs:0});if(result.code!==0)throw new Error('Antigravity 原生更新程序退出码：'+result.code);}
      await this.scan();await this.onRefresh(this.runtimes);return true;});return {id,...this.publicJob(job)};
  }
  async verifyDshInstaller(file){
    const script=`$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$s=Get-AuthenticodeSignature -LiteralPath ${quotePowerShell(file)};@{status=[string]$s.Status;subject=[string]$s.SignerCertificate.Subject}|ConvertTo-Json -Compress`;let result;try{result=await this.execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeoutMs:15000});}catch(error){throw new Error('DSH 安装包发布者签名核验失败，未运行安装程序：'+error.message);}if(result.code!==0)throw new Error('DSH 安装包发布者签名核验失败，未运行安装程序');let signature;try{signature=JSON.parse(result.stdout.replace(/^\uFEFF/,''));}catch{throw new Error('DSH 安装包签名结果无法解析，未运行安装程序');}if(signature.status!=='Valid'||!signature.subject?.includes(DSH_PUBLISHER))throw new Error('DSH 安装包不是 DeepSeek 官方有效签名，未运行安装程序');
  }
  async installDsh(job){
    if(await this.isDshRunning())throw new Error('DSH 正在运行，请先关闭 DSH（包括原生窗口或 Bridge++ 的 DSH Host）再安装/更新；不会强制结束进程');await this.checkData('dsh',job);const info=this.latest.get('dsh'),dir=join(this.userData,'downloads');let file;
    try{this.emitJob(job,'downloading','正在下载经过官方 feed 声明的 DSH 安装包',0,info.size);file=await downloadDsh(this.fetchImpl,info.url,dir,info,{signal:job.controller.signal,onProgress:(received,total)=>this.emitJob(job,'downloading','正在下载 DSH 安装包',received,total)});this.emitJob(job,'verifying','安装包大小和 sha512 校验通过');job.controller.signal.throwIfAborted();await this.verifyDshInstaller(file);this.emitJob(job,'verifying','安装包发布者签名核验通过');if(await this.isDshRunning())throw new Error('DSH 已启动，请关闭后再更新；未运行安装程序');job.cancelable=false;this.emitJob(job,'installing','请在官方安装窗口中完成安装；可在该窗口取消');const result=await this.execute(file,[],{interactive:true,timeoutMs:0});if(result.code!==0)throw new Error('DSH 安装程序退出码：'+result.code);}finally{if(file)await rm(file,{force:true}).catch(()=>{});}
  }
  async installKimi(job){
    if(!this.npm)throw new Error('未找到受支持的捆绑 npm 运行时，请更新 Bridge++ 安装包；内置 Kimi 保持可用');await this.checkData('kimi',job);const info=this.latest.get('kimi'),root=join(this.userData,'environments/kimi-code'),final=join(root,info.version);await mkdir(root,{recursive:true});
    const entry=dir=>join(dir,'node_modules/@moonshot-ai/kimi-code/dist/main.mjs'),probe=async dir=>{const pkg=JSON.parse(await readFile(join(dir,'node_modules/@moonshot-ai/kimi-code/package.json'),'utf8'));if(pkg.name!=='@moonshot-ai/kimi-code'||pkg.version!==info.version)throw new Error('Kimi 包版本验证失败');const result=await this.execute(this.node.command,[...this.node.args,entry(dir),'--version'],{timeoutMs:15000,signal:job.controller.signal,env:this.node.env});if(result.code!==0||versionText(result.stdout)!==info.version)throw new Error('Kimi --version 验证失败，未切换当前环境');};
    let ready=false;try{await probe(final);ready=true;}catch{}const staging=join(root,'.'+info.version+'-'+randomUUID());
    if(!ready){await mkdir(staging);try{this.emitJob(job,'downloading','正在通过系统代理下载 Kimi 及其依赖');let result;try{result=await this.kimiInstaller({directory:staging,version:info.version,registry:info.registry,node:this.node,npm:this.npm,fetchImpl:this.fetchImpl,execute:this.execute,signal:job.controller.signal,onProgress:(received,total)=>this.emitJob(job,'downloading','正在下载 Kimi 及其依赖',received,total)});}catch(error){if(job.controller.signal.aborted)throw error;throw await kimiInstallFailure(this.userData,error.code,error.stderr||error.message);}if(result.code!==0)throw await kimiInstallFailure(this.userData,result.code,result.stderr);this.emitJob(job,'verifying','正在验证 Kimi 包及 --version');await probe(staging);job.controller.signal.throwIfAborted();await writeFile(join(staging,'bridgepp-install.json'),JSON.stringify({verified:true,version:info.version}),{mode:0o600});this.emitJob(job,'installing','已验证，正在启用受管版本');let backup=null;try{await access(final);backup=join(root,`.${info.version}-old-${randomUUID()}`);await rename(final,backup);}catch(error){if(error.code!=='ENOENT')throw error;}try{await rename(staging,final);}catch(error){if(backup)await rename(backup,final).catch(()=>{});throw error;}if(backup)await removeManaged(root,backup).catch(()=>{});}finally{await access(staging).then(()=>removeManaged(root,staging)).catch(()=>{});}}
    if(ready)await writeFile(join(final,'bridgepp-install.json'),JSON.stringify({verified:true,version:info.version}),{mode:0o600});
    // Explicit update action chooses the verified managed executable, never edits
    // a system/npm installation or the bundled package.
    await this.store.mutate(state=>{state.preferences.runtimes.kimi={...state.preferences.runtimes.kimi,executable:entry(final)};});
  }
  async installClaude(job){
    if(!this.npm)throw new Error('未找到受支持的捆绑 npm 运行时，请更新 Bridge++ 安装包；旧 Claude Code 受管版本保持可用');await this.checkData('claude',job);const info=this.latest.get('claude'),root=join(this.userData,'environments/claude-code'),final=join(root,info.version);await mkdir(root,{recursive:true});
    const probe=async dir=>{const wrapper=JSON.parse(await readFile(join(dir,'node_modules/@anthropic-ai/claude-code/package.json'),'utf8')),platform=JSON.parse(await readFile(join(dir,'node_modules',`@anthropic-ai/claude-code-win32-${process.arch==='arm64'?'arm64':'x64'}`,'package.json'),'utf8'));if(wrapper.name!=='@anthropic-ai/claude-code'||wrapper.version!==info.version||platform.name!==`@anthropic-ai/claude-code-win32-${process.arch==='arm64'?'arm64':'x64'}`||platform.version!==info.version)throw new Error('Claude Code 包装包或平台包版本验证失败');const result=await this.execute(claudeExecutable(dir),['--version'],{timeoutMs:15000,signal:job.controller.signal,env:claudeProbeEnv(this.userData),exactEnv:true});if(result.code!==0||versionText(result.stdout)!==info.version)throw new Error('Claude Code --version 验证失败，未切换当前环境');};
    let ready=false;try{await probe(final);ready=true;}catch{}const staging=join(root,'.'+info.version+'-'+randomUUID());
    if(!ready){await mkdir(staging);try{this.emitJob(job,'downloading','正在通过系统代理下载 Claude Code 及平台依赖（约 345 MB）');let result;try{result=await this.claudeInstaller({directory:staging,version:info.version,registry:info.registry,node:this.node,npm:this.npm,fetchImpl:this.fetchImpl,execute:this.execute,signal:job.controller.signal,onProgress:(received,total)=>this.emitJob(job,'downloading','正在下载 Claude Code 及平台依赖（约 345 MB）',received,total)});}catch(error){if(job.controller.signal.aborted)throw error;throw await claudeInstallFailure(this.userData,error.code,error.stderr||error.message);}if(result.code!==0)throw await claudeInstallFailure(this.userData,result.code,result.stderr);this.emitJob(job,'verifying','正在验证 Claude Code 包及 --version');try{await probe(staging);}catch(error){if(job.controller.signal.aborted)throw error;throw await claudeInstallFailure(this.userData,error.code,error.message);}job.controller.signal.throwIfAborted();await writeFile(join(staging,'bridgepp-install.json'),JSON.stringify({verified:true,version:info.version}),{mode:0o600});this.emitJob(job,'installing','已验证，正在启用受管版本');let backup=null;try{await access(final);backup=join(root,`.${info.version}-old-${randomUUID()}`);await rename(final,backup);}catch(error){if(error.code!=='ENOENT')throw error;}try{await rename(staging,final);}catch(error){if(backup)await rename(backup,final).catch(()=>{});throw error;}if(backup)await removeManaged(root,backup).catch(()=>{});}finally{await access(staging).then(()=>removeManaged(root,staging)).catch(()=>{});}}
    if(ready)await writeFile(join(final,'bridgepp-install.json'),JSON.stringify({verified:true,version:info.version}),{mode:0o600});
    await this.store.mutate(state=>{state.preferences.runtimes.claude={...state.preferences.runtimes.claude,executable:claudeExecutable(final)};});
  }
  async cancel(id){environmentId(id);const job=this.jobs.get(id);if(!job||terminal.has(job.state))return false;if(!job.cancelable)throw new Error('原生安装/更新程序已经启动，请在原生窗口完成或取消');job.controller.abort();await job.promise.catch(()=>{});return true;}
  page(id){environmentId(id);const page=this.runtimes.find(r=>r.id===id)?.page;if(!page)throw new Error('未从安装包信息找到可核实的官方页面');return httpsUrl(page).href;}
  async completeOnboarding(){await this.store.mutate(state=>{state.preferences.onboarding={completedAt:new Date(this.now()).toISOString()};});return true;}
  onboarding(){return {show:!this.store.state.preferences.onboarding?.completedAt};}
  async close(){this.closed=true;const waits=[];for(const job of this.jobs.values())if(!terminal.has(job.state)&&job.cancelable){job.controller.abort();waits.push(job.promise);}await Promise.allSettled(waits);}
}
