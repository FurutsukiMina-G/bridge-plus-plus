import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const LOGIN_FAILURE='login_required';
const BACKOFF_MS=60_000;
const messages={
  qoder:{missing:'Qoder CN 尚未登录。请打开 Qoder 登录（或在命令行运行 qodercli login），然后重试。',expired:'Qoder CN 登录已过期。请打开 Qoder 重新登录（或在命令行运行 qodercli login），然后重试。',rejected:'Qoder CN 登录已失效或被拒绝。请打开 Qoder 重新登录（或在命令行运行 qodercli login），然后重试。'},
  workbuddy:{missing:'未找到可用的 WorkBuddy CN 登录。请打开 WorkBuddy 登录，然后重试。',expired:'WorkBuddy 登录已过期。请打开 WorkBuddy 重新登录，然后重试。',rejected:'WorkBuddy 登录已失效或被拒绝。请打开 WorkBuddy 重新登录，然后重试。'},
};
export class LoginFailure extends Error{
  /** @param {'qoder'|'workbuddy'} source @param {'missing'|'expired'|'rejected'} state @param {string} evidence */
  constructor(source,state,evidence){
    super(messages[source][state]);
    this.code=LOGIN_FAILURE;
    this.status=503;
    this.origin=/** @type {const} */('account');
    this.source=source;
    this.login_state=state;
    this.evidence=evidence;
    this.automatic_retry=false;
  }
  details(){return {code:this.code,message:this.message,origin:this.origin,login_state:this.login_state,automatic_retry:false};}
}
export function loginFields(value){
  if(value?.code!==LOGIN_FAILURE||value.origin!=='account'||!['missing','expired','rejected'].includes(value.login_state))return {};
  return {origin:'account',login_state:value.login_state,automatic_retry:false};
}

// Fingerprint only paths and file metadata. The failure record never contains a credential or runtime output.
/** @param {Array<string|undefined>} paths @param {string} scope */
export async function loginRevision(paths,scope=''){
  const entries=await Promise.all(paths.filter(Boolean).map(async path=>{
    try{const s=await stat(/** @type {string} */(path));return [path,s.ino,s.size,s.mtimeMs,s.ctimeMs];}
    catch(e){return [path,e.code??'unknown'];}
  }));
  return createHash('sha256').update(JSON.stringify([scope,entries])).digest('hex');
}

const memory=new Map();
/** @param {{source:'qoder'|'workbuddy',revision:()=>Promise<string>,directory?:string,now?:()=>number}} options */
export function loginBackoff({source,revision,directory,now=Date.now}){
  const file=directory?join(directory,`${source}-login.json`):null;
  const valid=(row,current)=>row?.revision===current&&row.until>now()&&row.until<=now()+BACKOFF_MS&&Object.hasOwn(messages[source],row.state);
  return {
    revision,
    async check(){
      const current=await revision(),key=`${file??source}:${current}`;
      for(const [id,row] of memory)if(row.until<=now())memory.delete(id);
      let row=memory.get(key);
      if(!valid(row,current)&&file)try{row=JSON.parse(await readFile(file,'utf8'));}catch{}
      if(valid(row,current))throw new LoginFailure(source,row.state,'login_backoff');
      return current;
    },
    /** @param {LoginFailure} failure @param {string} observed */
    async remember(failure,observed){
      if(failure.source!==source||await revision()!==observed)return failure;
      const row={revision:observed,state:failure.login_state,until:now()+BACKOFF_MS};
      memory.set(`${file??source}:${observed}`,row);
      if(file&&directory){
        const tmp=`${file}.${randomUUID()}.tmp`;
        try{await mkdir(directory,{recursive:true});await writeFile(tmp,JSON.stringify(row),{flag:'wx',mode:0o600});await rename(tmp,file);}
        catch{await rm(tmp,{force:true}).catch(()=>{});}
      }
      return failure;
    },
  };
}
