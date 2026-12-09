import {open,readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {Options} from '@qodercn-ai/qodercn-agent-sdk';
import {LoginFailure,loginBackoff,loginRevision} from './login-failure.mjs';

function fromText(text:unknown){
  if(typeof text!=='string')return;
  if(/\b(?:auth_expired|local login has expired)\b/i.test(text))return 'expired' as const;
  if(/\b(?:auth_required|local login (?:is required|not found)|auth_(?:not_configured|access_token_env_var_not_configured|service_account_env_var_not_configured))\b/i.test(text))return 'missing' as const;
  if(/\b(?:auth_error|authentication_failed|access_token_invalid|SdkAuthError)\b|^\s*(?:HTTP\s*)?401\b/i.test(text))return 'rejected' as const;
}
export function qoderLoginFailure(error:unknown,sdkCode?:unknown,categories?:unknown[],errors?:unknown[]){
  if(error instanceof LoginFailure)return error;
  const value=error as {message?:unknown;code?:unknown;name?:unknown;status?:unknown;statusCode?:unknown;exitCode?:unknown;exit_code?:unknown;result?:{error_code?:unknown}}|null;
  const state=[value?.message,value?.code,...errors??[]].map(fromText).find(s=>s&&s!=='rejected');
  if(state)return new LoginFailure('qoder',state,'sdk_auth_error');
  if(String(value?.exitCode??value?.exit_code)==='41')return new LoginFailure('qoder','rejected','sdk_process_exit_code');
  if([sdkCode,value?.result?.error_code].some(code=>String(code)==='105')||categories?.includes('authentication_failed'))return new LoginFailure('qoder','rejected','sdk_auth_metadata');
  if([value?.message,value?.code,value?.name,...errors??[]].some(fromText)||[value?.status,value?.statusCode].includes(401))return new LoginFailure('qoder','rejected','sdk_auth_error');
}

async function boundedRead(file:string,limit:number,tail=false){
  const handle=await open(file,'r');
  try{
    const info=await handle.stat();
    if(!info.isFile()||!tail&&info.size>limit)return '';
    const bytes=Buffer.alloc(Math.min(info.size,limit));
    const {bytesRead}=await handle.read(bytes,0,bytes.length,tail?info.size-bytes.length:0);
    return bytes.subarray(0,bytesRead).toString('utf8');
  }finally{await handle.close();}
}
/** Inspect only the bounded tail of the owned CLI's run. The caller receives an enum, never log content. */
export async function qoderLogLogin(runs:string,pid:number,parentPid:number,startedAt:number){
  try{
    const entries=(await readdir(runs,{withFileTypes:true})).filter(entry=>entry.isDirectory()&&entry.name.endsWith(`-p${pid}`)).sort((a,b)=>b.name.localeCompare(a.name)).slice(0,8);
    for(const entry of entries)try{
      const dir=join(runs,entry.name),manifest=JSON.parse(await boundedRead(join(dir,'manifest.json'),32_768));
      if(manifest.pid!==pid||manifest.ppid!==parentPid||manifest.process_role!=='main'||!(Date.parse(manifest.started_at)>=startedAt-1000))continue;
      const lines=(await boundedRead(join(dir,'qodercli.log'),16_384,true)).split(/\r?\n/);
      const auth=lines.filter(line=>/\[sdk-auth\]|\bprocess\.exiting\b/.test(line));
      const state=auth.map(fromText).find(s=>s&&s!=='rejected')??(auth.some(line=>fromText(line)||/\bexit_code=41\b/.test(line))?'rejected':undefined);
      if(state){
        const error=new LoginFailure('qoder',state,'owned_runtime_log');
        if(auth.some(line=>/\bexit_code=41\b/.test(line)))Object.defineProperty(error,'cause',{value:{exitCode:41}});
        return error;
      }
    }catch{/* A run may be incomplete or its log may have rotated. */}
  }catch{/* The CLI can run with file logging disabled. */}
}

export function qoderLogin(options:Options){
  const env=options.env??process.env,cwd=options.cwd??process.cwd();
  const home=env.QODERCN_CLI_HOME||env.GEMINI_CLI_HOME||homedir();
  const config=resolve(cwd,env.QODERCN_CONFIG_DIR||join(home,env.QODERCN_CONFIG_DIR_NAME||'.qoder-cn'));
  const authDir=env.QODER_SDK_AUTH_CONFIG_DIR&&isAbsolute(env.QODER_SDK_AUTH_CONFIG_DIR)?env.QODER_SDK_AUTH_CONFIG_DIR:config;
  const local=options.auth?.type==='qodercli';
  const backoff=loginBackoff({source:'qoder',directory:local?env.AWB_LOGIN_BACKOFF_DIR:undefined,
    revision:()=>loginRevision(local?[join(authDir,'.auth','user'),join(authDir,'.auth','machine_id')]:[],local?'cli':'pat')});
  let observed:string,pid:number|undefined,startedAt=0,reported=false,stderrTail='',wire:LoginFailure|undefined;
  const stderr=options.stderr;
  options.stderr=text=>{
    stderrTail=(stderrTail+text).slice(-4096);
    if(!fromText(text))stderr?.(text);
  };
  options.onAuthExpired=()=>{reported=true;};
  return {
    async beforeStart(){observed=await backoff.check();},
    async check(){return await backoff.check()===observed;},
    starting(){startedAt=Date.now();},
    processId(value:number|undefined){pid=value;},
    observe(message:unknown){
      const row=message as {type?:string;subtype?:string;is_error?:boolean;error?:unknown;terminal_reason?:unknown;errors?:unknown[]}|null;
      if(row?.type==='result'&&row.subtype==='success'&&!row.is_error){reported=false;wire=undefined;stderrTail='';}
      if(row?.type==='result'&&row.is_error)wire=qoderLoginFailure({code:row.terminal_reason},undefined,undefined,row.errors)??wire;
      if(row?.type==='auth_status'&&row.error)wire=qoderLoginFailure(typeof row.error==='string'?{message:row.error}:row.error)??new LoginFailure('qoder','rejected','sdk_auth_status');
    },
    async failure(error:unknown,sdkCode?:unknown,categories?:unknown[],errors?:unknown[]){
      const direct=qoderLoginFailure(error,sdkCode,categories,errors),stderrState=fromText(stderrTail);
      const evidence=[wire,direct,stderrState?new LoginFailure('qoder',stderrState,'sdk_stderr'):undefined];
      let failure=evidence.find(value=>value&&value.login_state!=='rejected')??evidence.find(Boolean);
      const closed=/\b(?:transport closed|stream closed|process exited|exited with code)\b/i.test(error instanceof Error?error.message:'');
      const inspectLog=pid&&startedAt&&(closed||reported||direct?.evidence==='sdk_process_exit_code')&&(!failure||failure.login_state==='rejected');
      // Startup may change auth metadata. Bind the failure to the state at the SDK error,
      // before waiting for a log flush. remember() still guards against a later relogin.
      const failedRevision=observed&&failure?.evidence!=='login_backoff'&&(failure||reported||inspectLog)?await backoff.revision():undefined;
      if(inspectLog&&pid){
        // Exiting may close stdout just ahead of the final log flush.
        for(const ms of [0,80]){
          if(ms)await delay(ms);
          const evidence=await qoderLogLogin(join(config,'logs','runs'),pid,process.pid,startedAt);
          if(evidence){failure=evidence;break;}
        }
      }
      failure??=reported?new LoginFailure('qoder','rejected','sdk_auth_callback'):undefined;
      if(failure&&error&&error!==failure&&!failure.cause)Object.defineProperty(failure,'cause',{value:error});
      if(failure&&failedRevision&&failure.evidence!=='login_backoff')await backoff.remember(failure,failedRevision);
      return failure;
    },
  };
}
