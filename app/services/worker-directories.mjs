import {lstat,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {SERVICE_PROFILES} from './model-service-catalog.mjs';

const ownerFile='.bridgepp-worker.json';
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pidValid=pid=>Number.isSafeInteger(pid)&&pid>0;
const sources=['qoder','workbuddy'];

export async function markWorkerDirectory(dir){
  await writeFile(join(dir,ownerFile),JSON.stringify({kind:'bridgepp-worker',version:1,id:basename(dir),pid:process.pid,parentPid:process.ppid}),{flag:'wx',mode:0o600});
}

async function physicalDirectory(path){
  const info=await lstat(path).catch(()=>null);
  return info?.isDirectory()&&!info.isSymbolicLink();
}
async function safeWorkerDirectory(root,dir){
  const profile=dirname(dir),source=dirname(profile);
  if(!uuid.test(basename(dir))||!SERVICE_PROFILES.includes(basename(profile))||!sources.includes(basename(source))||
    dirname(source)!==join(root,'providers'))return false;
  for(const path of [root,join(root,'providers'),source,profile,dir]){
    if(!await physicalDirectory(path))return false;
  }
  return true;
}
export async function removeWorkerDirectory(root,dir){
  if(await safeWorkerDirectory(resolve(root),resolve(dir)))await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});
}

export function workerPidAlive(pid){
  try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}
export async function removeOrphanWorkerDirectories(dataRoot,pidAlive=workerPidAlive){
  const root=resolve(dataRoot),providers=join(root,'providers');
  if(!await physicalDirectory(root)||!await physicalDirectory(providers))return;
  for(const source of sources)for(const runtime of SERVICE_PROFILES){
    const sourceDir=join(providers,source),profile=join(sourceDir,runtime);
    if(!await physicalDirectory(sourceDir)||!await physicalDirectory(profile))continue;
    const entries=await readdir(profile,{withFileTypes:true}).catch(()=>[]);
    for(const entry of entries){
      if(!entry.isDirectory()||!uuid.test(entry.name))continue;
      const dir=join(profile,entry.name),file=join(dir,ownerFile);
      if(!await safeWorkerDirectory(root,dir))continue;
      const stat=await lstat(file).catch(()=>null);
      if(!stat?.isFile()||stat.isSymbolicLink()||stat.size>1024)continue;
      let row;try{row=JSON.parse(await readFile(file,'utf8'));}catch{continue;}
      if(row?.kind==='bridgepp-worker'&&row.version===1&&row.id===entry.name&&
        pidValid(row.pid)&&pidValid(row.parentPid)&&!pidAlive(row.pid)&&!pidAlive(row.parentPid)){
        await removeWorkerDirectory(root,dir).catch(()=>{});
      }
    }
  }
}
