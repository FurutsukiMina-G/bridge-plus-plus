// Replay the tools fixture with each entry's actual limits and capabilities.
// This is an adapter compatibility test, not a claim that every upstream model
// can select the correct tool in response to a natural-language request.
import {readFile,mkdir,writeFile,mkdtemp} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {OpenCodeAdapter} from '../app/runtimes/opencode.mjs';
import {discoverRuntimes} from '../app/services/runtime-paths.mjs';
const run=promisify(execFile);
const [file,out,...requested]=process.argv.slice(2);
if(!file||!out)throw Error('Expected: workspace.json output-directory [model-key ...]');
const {catalog}=JSON.parse(await readFile(file,'utf8'));
const models=['opencode','qoder','workbuddy'].flatMap(k=>catalog[k]?.models??[])
 .filter(m=>m.enabled&&m.tools!==false&&(!requested.length||requested.includes(m.key)));
if(!models.length)throw Error('No compatible models');
const runtime=(await discoverRuntimes()).find(r=>r.id==='opencode');
await mkdir(out,{recursive:true});
let next=0,fail=0;
async function worker(){
 while(next<models.length){
  const index=next++,m=models[index],result={source:m.source,key:m.key,images:m.images,profile:m.tier==='free'?'native-local-tools':'local-tools'};
  const start=Date.now();
  try{
   if(m.tier==='free'){
    const dir=await mkdtemp(join(tmpdir(),'bpp-free-')),project={path:join(dir,'example')};
    await mkdir(project.path);
    const adapter=new OpenCodeAdapter({dir,runtime,model:m,session:{selection:{modelKey:m.key,identity:m.identity}},project,permissionMode:'ask',emit:async()=>{},saveNative:async()=>{}});
    try{await adapter.ensureStarted();if(!adapter.nativeId)throw Error('Missing native session');}finally{await adapter.close();}
   }
   {
    const r=await run(process.execPath,[resolve(import.meta.dirname,'opencode-tools-smoke.mjs')],{windowsHide:true,env:{...process.env,AWB_QA_MODEL_CATALOG:resolve(file),AWB_QA_MODEL_KEY:m.key,AWB_QA_TOOL_DETAIL:''},timeout:175000,maxBuffer:2e6});
    result.probes=r.stdout.split(/\r?\n/).filter(line=>line.startsWith('PASS '));
    result.passed=result.probes.length>=15;
   }
  }catch(error){result.passed=false;result.failure=error.code??error.name;result.lastChecks=String(error.stdout??'').split(/\r?\n/).filter(s=>/^(PASS|FAIL) /.test(s)).slice(-5);result.message=String(error.stderr??error.message).split(/\r?\n/).filter(s=>/^(Error:|AssertionError|TypeError:|SyntaxError:|runtime error)/.test(s)).slice(0,2).map(s=>s.slice(0,210));}
  if(!result.passed)fail++;
  result.ms=Date.now()-start;
  await writeFile(join(out,index+'.json'),JSON.stringify(result));
  console.log(index+1,models.length,m.key,result.passed?'PASS':'FAIL',result.ms);
  if(fail>=4){next=models.length;break;}
 }
}
await Promise.all(Array.from({length:3},worker));
if(fail)process.exitCode=1;
