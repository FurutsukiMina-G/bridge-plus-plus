import {execFile} from 'node:child_process';
import {lstat, mkdir, realpath} from 'node:fs/promises';
import {join, relative} from 'node:path';
import timers from 'node:timers/promises';
import {promisify} from 'node:util';

const execute=promisify(execFile);
export const GO_BASE='https://opencode.ai/inference/go/openai/v1';
const issuer='https://opencode.ai';
const readTimeout=20_000;
const providerDelays=[500,1000,2000];
// OpenCode routes by the stable, opaque gateway session hash for either login method.
export const goSessionHeaders=scope=>typeof scope==='string'&&/^[a-f0-9]{64}$/.test(scope)?{'x-opencode-session':scope}:{};
const statusText={
  missing:'未找到本机 OpenCode 桌面版，请打开 OpenCode 登录，或配置 Go API Key。',
  untrusted:'无法核验 OpenCode 官方程序签名，未读取登录信息。',
  notReady:'本机 OpenCode Go 工作区尚未就绪，请确认已启用 Go 工作区后重试。',
  providerMismatch:'本机 OpenCode Go 返回的工作区配置与官方接口不符，未读取账号或发送请求。请在 OpenCode 检查工作区后重试。',
  disconnected:'未检测到已启用的 OpenCode Go，请在 OpenCode 中登录并选择 Go 工作区。',
  ambiguous:'无法唯一确定当前 OpenCode 账号，请在 OpenCode 中重新选择账号。',
  mismatch:'OpenCode 账号与 Go 工作区不一致，请在 OpenCode 中确认后刷新模型源。',
  expired:'OpenCode 登录已过期，请在本机 OpenCode 中刷新登录后重试。',
  unavailable:'暂时无法读取本机 OpenCode 的连接信息，请确认 OpenCode 已启动后重试。',
  rejected:'Go 拒绝了当前登录，请在 OpenCode 中确认账号和套餐。'
};
export class OpenCodeLoginError extends Error {
  constructor(state){super(statusText[state]);this.state=state;}
}
const failure=state=>new OpenCodeLoginError(state);
const safeState=error=>Object.hasOwn(statusText,error?.state)?error.state:'unavailable';

// Only the installed desktop CLI owns this login. Never search PATH, invoke
// a project binary, read another integration, or accept a URL from its config.
export function desktopReader(directory,{env=process.env,run=execute}={}){
  const local=env.LOCALAPPDATA,windows=env.SystemRoot??env.SYSTEMROOT;
  let verified;
  return async (action,signal)=>{
    if(process.platform!=='win32'||!local||!windows)throw failure('missing');
    const cli=join(local,'Programs/ai.opencode.desktop/opencode-cli.exe');
    const info=await lstat(cli).catch(()=>null);
    if(!info?.isFile())throw failure('missing');
    if(info.isSymbolicLink()||relative(cli,await realpath(cli)))throw failure('untrusted');
    await mkdir(directory,{recursive:true});
    const childEnv={...env};
    for(const k of Object.keys(childEnv))if(/^(OPENCODE|AWB_|BUN_|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|PSModulePath)/i.test(k))delete childEnv[k];
    const options={cwd:directory,windowsHide:true,shell:false,encoding:'utf8',maxBuffer:1024*1024,timeout:readTimeout,signal};
    const fingerprint=[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join('/');
    if(verified!==fingerprint){
      const script=[
        "$ErrorActionPreference='Stop'",
        "$env:PSModulePath=$PSHOME+'\\Modules'",
        '$s=Get-AuthenticodeSignature -LiteralPath $env:BRIDGEPP_CLI',
        "if($s.Status -ne 'Valid'){exit 1}",
        'Write-Output $s.SignerCertificate.Subject'
      ].join(';');
      const result=await run(join(windows,'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile','-NonInteractive','-Command',script],{...options,env:{...childEnv,BRIDGEPP_CLI:cli}}).catch(()=>null);
      signal?.throwIfAborted();
      if(!/(?:^|, )O="Anomaly Innovations, Inc https:\/\/anoma\.ly\/"(?:,|$)/.test(result?.stdout.trim()??''))throw failure('untrusted');
      verified=fingerprint;
    }
    const args=action==='active'?['auth','export','opencode']:['api','provider.get','--param','providerID=opencode-go'];
    // execFile failures include stdout/stderr. Do not propagate them, even as causes.
    try{
      const {stdout}=await run(cli,args,{...options,env:{...childEnv,OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_PROJECT_CONFIG:'1'}});
      return JSON.parse(stdout);
    }catch{signal?.throwIfAborted();throw failure('unavailable');}
  };
}

function workspace(result){
  const p=result?.data,org=p?.headers?.['x-opencode-org-id'],base=p?.settings?.baseURL;
  if((p?.id!=null&&p.id!=='opencode-go')||(p?.integrationID!=null&&p.integrationID!=='opencode'))throw failure('providerMismatch');
  if(base&&(typeof base!=='string'||base.replace(/\/$/,'')!==GO_BASE))throw failure('providerMismatch');
  if(org&&(typeof org!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(org)))throw failure('providerMismatch');
  if(!p?.id||!p.integrationID||p.activation!=='enabled'||!org||!base)throw failure('notReady');
  return org;
}
function currentAccess(rows,org){
  const active=Array.isArray(rows)?rows.filter(r=>r?.integrationID==='opencode'&&r.active===true):[];
  if(!active.length)throw failure('disconnected');
  if(active.length!==1)throw failure('ambiguous');
  const {value}=active[0];
  if(value?.type!=='oauth'||!value.access||typeof value.access!=='string'||/[\s\x00-\x1f]/.test(value.access))throw failure('disconnected');
  let trusted=false;
  try{trusted=new URL(value.metadata.server).origin===issuer;}catch{}
  if(!trusted||value.metadata.orgID!==org)throw failure('mismatch');
  if(!Number.isFinite(value.expires)||value.expires<=Date.now())throw failure('expired');
  return value.access;
}

// No token cache, credential files, refresh-token exchange or account switching.
// A session re-reads the active OpenCode connection before each paid request.
export class OpenCodeLogin {
  #read;
  #state='checking';
  #revision=0;
  constructor({directory,read=desktopReader(directory),onChange=()=>{}}){
    this.#read=read;this.onChange=onChange;
  }
  view(){
    return {state:this.#state,message:statusText[this.#state]??null};
  }
  #set(state,revision){
    if(this.#revision!==revision||this.#state===state)return;
    this.#state=state;this.onChange();
  }
  async #workspace(signal){
    // After OpenCode evicts a location, provider.get can return 404 or an
    // inconsistent workspace until provider.updated. Validate each fresh snapshot
    // before reading OAuth. Account mismatches below are never retried.
    const timeout=AbortSignal.timeout(readTimeout);
    const pending=signal?AbortSignal.any([signal,timeout]):timeout;
    for(let attempt=0;;attempt++){
      pending.throwIfAborted();
      try{
        return workspace(await this.#read('provider',pending));
      }catch(error){
        pending.throwIfAborted();
        const delay=providerDelays[attempt];
        if(!delay||!['unavailable','notReady','providerMismatch'].includes(safeState(error)))throw error;
        await timers.setTimeout(delay,undefined,{signal:pending});
      }
    }
  }
  async probe(){
    const revision=++this.#revision;
    try{
      await this.#workspace();
      this.#set('detected',revision);
    }catch(error){this.#set(safeState(error),revision);}
    return this.view();
  }
  async send(payload,{signal,fetchImpl,session}){
    const revision=++this.#revision;
    let org,access;
    try{
      org=await this.#workspace(signal);
      signal?.throwIfAborted();
      access=currentAccess(await this.#read('active',signal),org);
      signal?.throwIfAborted();
    }catch(error){
      signal?.throwIfAborted();
      const state=safeState(error);this.#set(state,revision);throw failure(state);
    }
    const headers={'content-type':'application/json',authorization:'Bearer '+access,'x-opencode-org-id':org,...goSessionHeaders(session)};
    let response;
    try{
      response=await fetchImpl(GO_BASE+'/chat/completions',{method:'POST',headers,body:JSON.stringify(payload),signal,redirect:'error',credentials:'omit'});
    }catch{signal?.throwIfAborted();throw new Error('无法连接 OpenCode Go，请检查网络和系统代理');}
    if(response.ok)this.#set('connected',revision);
    else if([401,403].includes(response.status))this.#set('rejected',revision);
    return response;
  }
}
