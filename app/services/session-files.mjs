import {lstat,realpath,rm} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';

// Reject junctions and symlinks on the way to a session artifact. Node's rm
// unlinks symlinks inside a recursive target without traversing them.
export async function sessionFilePath(root,segments){
  const base=await realpath(root);
  if(process.platform==='win32'&&segments.some(part=>/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))throw new Error('会话数据路径包含保留名称');
  const target=join(base,...segments),local=relative(base,target);
  if(!local||local==='..'||local.startsWith('..'+sep)||isAbsolute(local))throw new Error('会话数据路径超出工作区');
  let current=base;
  for(const part of local.split(sep)){
    current=join(current,part);
    let info;
    try{info=await lstat(current);}catch(error){if(error.code==='ENOENT')break;throw error;}
    if(info.isSymbolicLink())throw new Error('会话数据路径包含链接');
  }
  return target;
}

function claudeProjectKey(path){
  const label=path.replace(/[^a-zA-Z0-9]/g,'-');
  if(label.length<=200)return label;
  let hash=0;
  for(let i=0;i<path.length;i++)hash=(Math.imul(31,hash)+path.charCodeAt(i))|0;
  return label.slice(0,200)+'-'+Math.abs(hash).toString(36);
}

// DSH folds runs of path separators and escapes other unsafe UTF-16 units.
function dshProjectKey(path){
  const label=path.replace(/[\\/:]+/g,'-').replace(/[^a-zA-Z0-9._-]/g,ch=>'~'+ch.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0'));
  return '--'+(label.replace(/^-+/,'')||'root').slice(0,251)+'--';
}

export const isDshSessionId=id=>typeof id==='string'&&/^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export async function removeSessionFiles(root,session,projectPath,{dshDeleted=false}={}){
  const {id,runtimeId,nativeId}=session;
  const targets=[['会话日志',['sessions',id+'.jsonl'],false],['会话目录',['sessions',id]],['会话媒体',['media','sessions',id]]];
  const failures=[],hasProjectPath=typeof projectPath==='string'&&Boolean(projectPath);
  if(runtimeId==='claude'){
    const config=['engines','claude-code','config'];
    targets.push(['Claude 会话环境',[...config,'session-env',id]]);
    if(hasProjectPath){
      const canonical=await realpath(projectPath).catch(()=>projectPath);
      for(const key of new Set([claudeProjectKey(projectPath),claudeProjectKey(canonical)])){
        targets.push(['Claude 会话日志',[...config,'projects',key,id+'.jsonl'],false],['Claude 会话目录',[...config,'projects',key,id]]);
      }
    }else failures.push('无法确定 Claude 会话所属项目');
  }
  if(runtimeId==='dsh'&&nativeId&&!dshDeleted){
    if(isDshSessionId(nativeId)&&hasProjectPath){
      const home=['engines','dsh'];
      targets.push(['DSH 会话目录',[...home,'sessions',dshProjectKey(projectPath),nativeId]],['DSH 会话缓存',[...home,'storages','session_projcache','sessions',nativeId+'.json'],false]);
    }else failures.push('无法核实 DSH 会话的原生标识或项目');
  }
  for(const [label,segments,recursive=true] of targets){
    try{await rm(await sessionFilePath(root,segments),{recursive,force:true,maxRetries:3,retryDelay:50});}
    catch{failures.push(label+'清理失败');}
  }
  return [...new Set(failures)];
}
