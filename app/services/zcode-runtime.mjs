import {basename,dirname,join,resolve} from 'node:path';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';

export const zcodePage='https://zcode.z.ai/cn/docs/install';
export const zcodeBuiltin=cli=>resolve(dirname(cli),'../config/provider/zcode-builtin.json');
const file=async path=>stat(path).then(s=>s.isFile(),()=>false);
export async function findZCode(configured,env=process.env){
  const roots=[env.LOCALAPPDATA&&join(env.LOCALAPPDATA,'Programs'),env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean);
  const choices=configured?[configured]:roots.map(root=>join(root,'ZCode','ZCode.exe'));
  for(const entry of choices){
    const name=basename(entry).toLowerCase();
    if(!['zcode.exe','zcode.cjs'].includes(name)||!await file(entry))continue;
    const cli=name==='zcode.exe'?join(dirname(entry),'resources/glm/zcode.cjs'):entry;
    if(await file(cli)&&await file(zcodeBuiltin(cli)))return cli;
  }
  return null;
}

// Native extensions and the provider database live in the private session profile.
export function zcodeEnvironment(home,cli,config){
  const base=Object.fromEntries(Object.entries(process.env).filter(([name])=>
    /^(PATH|SystemRoot|windir|ComSpec|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|SystemDrive|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|TEMP|TMP|LANG|TERM)$/i.test(name)));
  return {...base,HOME:home,USERPROFILE:home,LOCALAPPDATA:join(home,'AppData/Local'),APPDATA:join(home,'AppData/Roaming'),
    ZCODE_DATA_BASE_DIR:home,ZCODE_STORAGE_DIR:join(home,'.zcode/cli'),ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:zcodeBuiltin(cli),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:config,ZCODE_NO_PROXY:'127.0.0.1,localhost',DO_NOT_TRACK:'1',NO_COLOR:'1'};
}

export async function inspectZCode(runtime,node,execute){
  const home=await mkdtemp(join(tmpdir(),'bridgepp-zcode-probe-'));
  try{
    const cli=runtime.executable;
    const r=await execute(node.command,[...node.args,cli,'--help'],{cwd:home,exactEnv:true,
      env:zcodeEnvironment(home,cli,join(home,'probe.json')),timeoutMs:15000});
    const version=/^zcode\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/im.exec(r.stdout)?.[1]??null;
    if(r.code!==0||!version||!/^\s*app-server\s+.*stdio/im.test(r.stdout))
      return {...runtime,version,status:'needs-setup',reason:'未核实 ZCode CLI 的 app-server 接口，请更新 ZCode 桌面版后重新检测。'};
    return {...runtime,version,status:'ready',reason:null,page:zcodePage};
  }finally{await rm(home,{recursive:true,force:true,maxRetries:4}).catch(()=>{});}
}
