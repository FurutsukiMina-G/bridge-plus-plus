import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile,appendFile,mkdir,rm,lstat,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,parse,resolve,sep,win32} from 'node:path';
import {homedir} from 'node:os';
import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const systemExec=promisify(execFile),services={qoder:'bridge++_qoder',workbuddy:'Bridge++_WorkBuddy'};
function output(value){
  if(typeof value==='string')return value.replace(/^\uFEFF/,'');
  if(!value)return '';
  if(value[0]===255&&value[1]===254)return value.toString('utf16le').replace(/^\uFEFF/,'');
  const text=value.toString('utf8').replace(/^\uFEFF/,'');
  return text.includes('\uFFFD')?new TextDecoder('gb18030').decode(value):text;
}
const readJson=async file=>{try{return JSON.parse(await readFile(file,'utf8'));}catch{return null;}};
const alive=pid=>{if(!Number.isSafeInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch{return false;}};
const proof=(key,row)=>createHmac('sha256',key).update(JSON.stringify(['bridgepp-identify-v1',row.nonce,row.id,row.instanceId,row.pid,row.baseURL])).digest('hex');
const equal=(actual,expected)=>typeof actual==='string'&&/^[a-f0-9]{64}$/.test(actual)&&timingSafeEqual(Buffer.from(actual,'hex'),Buffer.from(expected,'hex'));
const sanitized=error=>String(error?.message??error??'未知错误').replace(/[a-f0-9]{64}/gi,'[redacted]').replace(/[\r\n]+/g,' ').slice(0,2000);

export function netstatOwns(text,port,pid){for(const line of String(text).split(/[\r\n]+/g)){const columns=line.trim().split(/\s+/);if(columns.length>=5&&columns[0].toUpperCase()==='TCP'&&columns[1]===`127.0.0.1:${port}`&&columns[2]==='0.0.0.0:0'&&Number(columns.at(-1))===pid)return true;}return false;}

async function identified(state,key,fetchImpl){const nonce=randomBytes(32).toString('hex');try{const response=await fetchImpl(state.baseURL+'/_bridge/identify?nonce='+nonce,{signal:AbortSignal.timeout(1500),redirect:'error'});if(![200,403,404].includes(response.status))return false;if(response.status!==200)return null;const row=await response.json(),identity={nonce,id:state.id,instanceId:state.instanceId,pid:state.pid,baseURL:state.baseURL};return row.kind==='bridgepp-model-service'&&row.id===identity.id&&row.instanceId===identity.instanceId&&row.pid===identity.pid&&row.baseURL===identity.baseURL&&equal(row.proof,proof(key,identity));}catch{return null;}}

async function verified(state,key,{execute,fetchImpl}){const current=await identified(state,key,fetchImpl);if(current===true)return true;if(current===false)return false;try{const {stdout}=await execute('netstat.exe',['-ano','-p','TCP'],{windowsHide:true,timeout:10000,maxBuffer:1024*1024,encoding:'buffer'});const port=new URL(state.baseURL).port;return netstatOwns(output(stdout),port,state.pid);}catch{return false;}}

async function stopOne(id,userData,options){const root=join(userData,'model-services',id),state=await readJson(join(root,'status.json'));if(!state?.baseURL||!['running','starting'].includes(state.status)||!options.pidAlive(state.pid))return {stopped:false,skipped:true};const key=(await readFile(join(root,'service-key'),'utf8')).trim();if(!/^[a-f0-9]{64}$/.test(key)||!await verified(state,key,options))return {stopped:false,skipped:true};
 const response=await options.fetchImpl(state.baseURL+'/_bridge/stop',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(10000),redirect:'error'});if(!response.ok)throw new Error('模型服务停止请求失败');const deadline=options.now()+options.timeoutMs;for(;;){const current=await readJson(join(root,'status.json'));if(current?.status==='stopped'||!options.pidAlive(state.pid))return {stopped:true};if(options.now()>=deadline)return {stopped:false};await options.delay(100);}}

function xmlText(value){
  return value.trim().replace(/&(?:quot|apos|amp|lt|gt|#\d+|#x[0-9a-fA-F]+);/g,entity=>{
    const named={'&quot;':'"','&apos;':"'",'&amp;':'&','&lt;':'<','&gt;':'>'};
    if(Object.hasOwn(named,entity))return named[entity];
    const hex=entity.startsWith('&#x'),code=Number.parseInt(entity.slice(hex?3:2,-1),hex?16:10);
    return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):entity;
  });
}
function windowsPath(value){
  const path=value?.trim().replace(/^"([^"]*)"$/,'$1').replaceAll('/','\\');
  if(!path||/%[^%]+%/.test(path)||!(/^[a-z]:\\/i.test(path)||/^\\\\[^.\\?][^\\]*\\[^\\]+/.test(path)))return null;
  return win32.normalize(path).replace(/\\+$/,'').toLowerCase();
}
function samePath(left,right){
  const a=windowsPath(left);
  return a!==null&&a===windowsPath(right);
}
function commandArgs(value){
  const tokens=value.trim().match(/"[^"]*"|[^\s"]+/g)??[];
  return tokens.join(' ')===value.trim().replace(/("[^"]*")|[ \t]+/g,(_,quoted)=>quoted??' ')?tokens:[];
}

async function taskTargetsInstallation(xml,id,userData,installDir){
  if(!windowsPath(installDir))return false;
  // Task Scheduler exports a single WScript action. Its launcher is shared across installations.
  const task=xml.replace(/<!--[\s\S]*?-->/g,'');
  const description=/<RegistrationInfo(?:\s[^>]*)?>([\s\S]*?)<\/RegistrationInfo>/.exec(task)?.[1]
    ?.match(/<Description>([^<]*)<\/Description>/)?.[1];
  if(description===undefined||xmlText(description)!==`Bridge++ model-service ${id}`)return false;
  const actions=/<Actions(?:\s[^>]*)?>([\s\S]*?)<\/Actions>/.exec(task)?.[1];
  const exec=/^\s*<Exec(?:\s[^>]*)?>\s*<Command>([^<]*)<\/Command>\s*<Arguments>([^<]*)<\/Arguments>\s*(?:<WorkingDirectory>([^<]*)<\/WorkingDirectory>\s*)?<\/Exec>\s*$/.exec(actions??'');
  if(!exec)return false;
  const appDir=win32.join(installDir,'resources','app');
  const command=xmlText(exec[1]).replace(/^"([^"]*)"$/,'$1');
  const systemHost=/^wscript\.exe$/i.test(command)||[process.env.SystemRoot].filter(Boolean).some(root=>
    ['System32','SysWOW64'].some(dir=>samePath(command,win32.join(root,dir,'wscript.exe'))));
  const launcher=join(userData,'model-services',id,'launch-hidden.vbs');
  const args=commandArgs(xmlText(exec[2]));
  // Accept the generated batch switches as well as older tasks with a bare launcher.
  const [launcherArg,...otherArgs]=args[0]?.toLowerCase()==='//b'&&args[1]?.toLowerCase()==='//nologo'?args.slice(2):args;
  const cwdArg=exec[3]===undefined?'':xmlText(exec[3]);
  if(!systemHost||otherArgs.length||!samePath(launcherArg,launcher)||cwdArg&&!samePath(cwdArg,appDir))return false;
  const script=output(await readFile(launcher));
  const cwd=[...script.matchAll(/^shell\.CurrentDirectory = "((?:""|[^"\r\n])*)"\r?$/gm)];
  const run=[...script.matchAll(/^code = shell\.Run\("((?:""|[^"\r\n])*)", 0, True\)\r?$/gm)];
  if(cwd.length!==1||run.length!==1||!samePath(cwd[0][1],appDir))return false;
  const [node,entry,idFlag,serviceId,dataFlag,data,...extra]=commandArgs(run[0][1].replaceAll('""','"'));
  return extra.length===0&&samePath(node,win32.join(installDir,'resources','runtime','node.exe'))&&
    samePath(entry,win32.join(appDir,'app','model-service.mjs'))&&idFlag?.replaceAll('"','')==='--id'&&serviceId?.replaceAll('"','')===id&&
    dataFlag?.replaceAll('"','')==='--user-data'&&samePath(data,userData);
}

async function removeTask(id,userData,installDir,execute,log){
  let xml;
  try{
    const {stdout}=await execute('schtasks.exe',['/Query','/TN',services[id],'/XML'],{windowsHide:true,timeout:15000,maxBuffer:1024*1024,encoding:'buffer'});
    xml=output(stdout);
  }catch(error){
    // schtasks uses exit code 1 for both a missing task and some query errors.
    await log(`保留计划任务 ${services[id]}：任务不存在或查询失败${error.code==null?'':`（${error.code}）`}`);
    return;
  }
  let owned=false;
  try{owned=await taskTargetsInstallation(xml,id,userData,installDir);}catch{/* An unreadable launcher cannot prove ownership. */}
  if(!owned){await log(`保留计划任务 ${services[id]}：无法核实其启动动作指向本安装`);return;}
  await execute('schtasks.exe',['/Delete','/TN',services[id],'/F'],{windowsHide:true,timeout:15000});
}

// NSIS runs the installed script with the bundled Node. Upgrade control runs a temporary copy.
const installedRoot=resolve(import.meta.dirname,'../../..');
const currentInstallation=samePath(process.execPath,join(installedRoot,'resources','runtime','node.exe'))?installedRoot:null;
const dataMarker='.bridgepp-data-owner.json';
const pathKey=path=>process.platform==='win32'?windowsPath(path):resolve(path);
const inside=(root,path)=>root===path||path.startsWith(root.endsWith(sep)?root:root+sep);
export const defaultUserDataPath=appData=>appData?join(appData,'AgentWorkbench'):null;

function isDefaultDataRoot(root,appData,dataOverride){
  const expected=defaultUserDataPath(appData);
  return !dataOverride&&expected!==null&&isAbsolute(expected)&&pathKey(root)===pathKey(expected);
}

function candidateDataRoot(value,installDir){
  if(typeof value!=='string'||!isAbsolute(value)||process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(value))return null;
  const root=resolve(value),key=pathKey(root),home=pathKey(homedir()),profiles=pathKey(dirname(homedir()));
  const systemPaths=['SystemRoot','ProgramData','ProgramFiles','ProgramFiles(x86)'].map(name=>process.env[name]).filter(Boolean).map(pathKey).filter(Boolean);
  if(process.platform==='win32'&&root.slice(parse(root).root.length).split(sep).some(part=>/[. ]$|:|~\d+(?:\.|$)/i.test(part)))return null;
  const protectedPaths=[home,...systemPaths,...['APPDATA','LOCALAPPDATA','PUBLIC']
    .map(name=>process.env[name]).filter(Boolean).map(pathKey),...(installDir?[pathKey(installDir)]:[])].filter(Boolean);
  if(!key||pathKey(parse(root).root)===key||pathKey(dirname(root))===profiles||
    protectedPaths.some(path=>inside(key,path))||systemPaths.some(path=>inside(path,key))||installDir&&inside(pathKey(installDir),key))return null;
  return root;
}

async function physicalDataDir(path){
  try{
    const info=await lstat(path);
    if(!info.isDirectory()||info.isSymbolicLink())return null;
    for(let current=path;dirname(current)!==current;){
      current=dirname(current);
      const parent=await lstat(current);
      if(!parent.isDirectory()||parent.isSymbolicLink())return null;
    }
    return info;
  }catch{return null;}
}
const markerFor=(root,info)=>({kind:'bridgepp-data',version:1,path:pathKey(root),device:info.dev,inode:info.ino});
async function ownedDataDir(root,info){
  if(!info)return false;
  try{
    const path=join(root,dataMarker),stat=await lstat(path);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)return false;
    const row=await readJson(path),expected=markerFor(root,info);
    return Object.entries(expected).every(([key,value])=>row?.[key]===value);
  }catch{return false;}
}

export async function markFreshUserData(userData,{installDir=currentInstallation,appData=process.env.APPDATA,dataOverride=process.env.AWB_DATA_DIR}={}){
  const root=candidateDataRoot(userData,installDir);
  if(!root)return;
  const created=await mkdir(root,{recursive:true}),isDefault=isDefaultDataRoot(root,appData,dataOverride);
  // Shared custom directories must be new and empty before we mark the entire root.
  if(!created&&!isDefault)return;
  const info=await physicalDataDir(root);
  if(!info||!isDefault&&(await readdir(root)).length!==0)return;
  try{await writeFile(join(root,dataMarker),JSON.stringify(markerFor(root,info)),{flag:'wx',mode:0o600});}
  catch(error){if(error.code!=='EEXIST')throw error;}
}

async function dataDeletionPlan(userData,installDir,appData,dataOverride){
  const root=candidateDataRoot(userData,installDir);
  if(!root)return null;
  const info=await physicalDataDir(root);
  if(!info)return null;
  if(isDefaultDataRoot(root,appData,dataOverride)||await ownedDataDir(root,info))return {root,targets:[root]};
  const targets=[];
  // Old or shared roots may have a recognisable Bridge++ workspace without a root ownership mark.
  const workspace=join(root,'workspace');
  if(await physicalDataDir(workspace)){
    for(const name of ['workspace.json','workspace.backup.json']){
      const file=join(workspace,name),stat=await lstat(file).catch(()=>null);
      if(!stat?.isFile()||stat.isSymbolicLink())continue;
      const row=await readJson(file);
      if(row?.version===1&&Array.isArray(row.projects)&&Array.isArray(row.sessions)&&row.catalog&&
        row.preferences?.runtimes&&row.preferences?.modelDefaults){targets.push(workspace);break;}
    }
  }
  const servicesDir=join(root,'model-services');
  if(await physicalDataDir(servicesDir))for(const id of Object.keys(services)){
    const dir=join(servicesDir,id);
    if(!await physicalDataDir(dir))continue;
    const file=join(dir,'status.json'),stat=await lstat(file).catch(()=>null);
    if(!stat?.isFile()||stat.isSymbolicLink())continue;
    const row=await readJson(file);
    if(row?.kind==='bridgepp-model-service'&&row.id===id)targets.push(dir);
  }
  return {root,targets};
}

export async function serviceControl(args,{appData=process.env.APPDATA,dataOverride=process.env.AWB_DATA_DIR,userData=dataOverride||defaultUserDataPath(appData),installDir=currentInstallation,execute=systemExec,fetchImpl=fetch,pidAlive=alive,delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,timeoutMs=8000,requireConfirmation=false}={}){
 const [command,flag,confirmedPath]=args;
 if(command==='describe-data'){
   const plan=await dataDeletionPlan(userData,installDir,appData,dataOverride);
   if(plan?.targets.length&&typeof flag==='string'&&isAbsolute(flag))await writeFile(flag,plan.root,{encoding:'utf16le',flag:'wx',mode:0o600});
   return 0;
 }
 if(typeof userData!=='string'||!userData)return 0;
 const dataRoot=resolve(userData);
 const log=async error=>{if(!await physicalDataDir(dataRoot))return;try{await appendFile(join(dataRoot,'service-control.log'),JSON.stringify({at:new Date().toISOString(),error:sanitized(error)})+'\n',{mode:0o600});}catch{}};
 if(!['stop-for-upgrade','uninstall'].includes(command)||flag&&flag!=='--delete-data'){await log(new Error('无效服务控制参数'));return 0;}
 const options={execute,fetchImpl,pidAlive,delay,now,timeoutMs};
 for(const id of Object.keys(services)){try{const stopped=await stopOne(id,dataRoot,options);if(command==='stop-for-upgrade'&&stopped.stopped)await writeFile(join(dataRoot,'model-services',id,'resume-after-install.json'),JSON.stringify({at:new Date().toISOString()}),{mode:0o600});if(command==='uninstall')await removeTask(id,dataRoot,installDir,execute,log);}catch(error){await log(error);}}
 if(command==='uninstall'&&flag==='--delete-data'){
   const plan=await dataDeletionPlan(userData,installDir,appData,dataOverride);
   if(plan&&(!requireConfirmation||confirmedPath===plan.root)){
     for(const target of plan.targets)try{await rm(target,{recursive:true,force:true});}catch(error){await log(error);}
   }
 }
 return 0;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{process.exitCode=await serviceControl(process.argv.slice(2),{requireConfirmation:true});}catch{process.exitCode=0;}
