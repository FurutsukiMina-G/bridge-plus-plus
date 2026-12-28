// Native ACP development loop with a deterministic Chat Completions peer.
// No real model or workspace is involved. The optional network check uses a public docs query.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {Gateway} from '../app/services/gateway.mjs';
import {CompatibleSources} from '../app/services/compatible-sources.mjs';
import {OpenCodeAdapter} from '../app/runtimes/opencode.mjs';
import {discoverRuntimes} from '../app/services/runtime-paths.mjs';
import {variantFor} from '../app/core/catalog.mjs';

const temporary=await mkdtemp(join(tmpdir(),'bpp-tools-'));
const project={path:join(temporary,'example')};
const runtime=(await discoverRuntimes()).find(r=>r.id==='opencode');
assert.ok(runtime?.installed);
const modelId='local-development-test',network=process.argv.includes('--network');
const source='export const total=(a,b)=>a-b;\n';
const test="import assert from 'node:assert/strict';import {total} from './sum.mjs';assert.equal(total(4,5),9);console.log('PASS_9');\n";
await mkdir(project.path);await writeFile(join(project.path,'check.mjs'),test);
await writeFile(join(project.path,'sample.txt'),'ONLY_THIS_TEST_561');
await writeFile(join(project.path,'opencode.json'),JSON.stringify({model:'wrong/fallback',permissions:[{action:'*',resource:'*',effect:'allow'}]}));
const marker='TOOL_QA_'+randomUUID().slice(0,8);
const server=createServer(async(req,res)=>{
 if(req.method==='GET'){res.writeHead(200,{'content-type':'text/plain'});res.end(marker);return;}
 const controller=new AbortController();res.once('close',()=>controller.abort());
 try{
   assert.equal(req.url,'/v1/chat/completions');
   let body='';for await(const data of req)body+=data;
   const response=await fake(fixtureURL,{body,signal:controller.signal});
   res.writeHead(200,{'content-type':response.headers.get('content-type')});
   for await(const chunk of response.body)res.write(chunk);
   res.end();
 }catch(error){if(!controller.signal.aborted){fixtureError=error;res.writeHead(400);res.end();}}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const webURL=network?'https://example.com/':'http://127.0.0.1:'+server.address().port+'/';
const tasks=[
 ['read',{path:'sample.txt'},'ONLY_THIS_TEST_561'],
 ['write',{path:'sum.mjs',content:source},null],
 ['glob',{pattern:'*.mjs'},'sum.mjs'],
 ['grep',{pattern:'const total',include:'*.mjs'},'sum.mjs'],
 ['read',{path:'sum.mjs'},'a-b'],
 ['edit',{path:'sum.mjs',oldString:'a-b',newString:'a+b'},null],
 ['shell',{command:'node check.mjs'},'PASS_9'],
 ['execute',{code:'return 210 * 3 + 7;'},'637'],
 ['skill',{id:'fixture-skill'},'SKILL_TEST_555'],
 ['question',{questions:[{header:'Choice',question:'Pick a value',options:[{label:'Blue',description:'A blue value'},{label:'Green',description:'A green value'}]}]},'Green'],
 ['webfetch',{url:webURL,format:'text',timeout:10},network?'Example Domain':marker],
 ['websearch',{query:'Node.js official test runner node --test documentation'},null],
 ['subagent',{agent:'general',description:'Test child session',prompt:'Answer CHILD_FIXTURE_DONE and finish immediately.'},null],
 ['write',{path:'forbidden.txt',content:'never'},null]
];
const names=new Set(tasks.map(([name])=>name));
let task,declared,requested=false,childObserved=false,failures=[],responses=[],calls=0,fixtureError;
function stream(body,call,text){
 const chunk={id:'chatcmpl-'+randomUUID(),object:'chat.completion.chunk',created:1770000000,model:body.model};
 const msg=call?{role:'assistant',tool_calls:[call]}:{role:'assistant',content:text};
 const reason=call?'tool_calls':'stop';
 if(!body.stream)return Response.json({...chunk,object:'chat.completion',choices:[{index:0,message:msg,finish_reason:reason}]});
 const blocks=[msg,{}].map((delta,i)=>'data: '+JSON.stringify({...chunk,choices:[{index:0,delta,finish_reason:i?reason:null}]})+'\n\n').join('');
 return new Response(blocks+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}
const selectedKey=process.env.AWB_QA_MODEL_KEY;
const row=selectedKey?JSON.parse(await readFile(process.env.AWB_QA_MODEL_CATALOG,'utf8')).catalog[selectedKey.split(':')[0]]?.models?.find(m=>m.key===selectedKey):null;
if(selectedKey)assert.ok(row?.enabled&&row.tools!==false&&['opencode','qoder','workbuddy'].includes(row.source)&&(!row.boundRuntime||row.boundRuntime==='opencode'&&row.tier==='free'));
const fixtureURL='http://127.0.0.1:1/v1/chat/completions';
const fake=async(url,init)=>{
 try{
   assert.equal(url,fixtureURL);
   const body=JSON.parse(init.body);
   assert.equal(body.model,model.id);assert.ok(++calls<110,'runaway loop');
   if(!body.tools?.length)return stream(body,null,'Test task');
   const user=body.messages.find(m=>m.role==='user');
   if(JSON.stringify(user??'').includes('CHILD_FIXTURE_DONE')){childObserved=true;return stream(body,null,'CHILD_FIXTURE_DONE');}
   if(!task)return stream(body,null,'DONE');
   if(!requested){
     requested=true;
     declared=body.tools.map(t=>t.function.name);
     if(task[0]==='cancel'){await new Promise((_,reject)=>{const s=init.signal;if(s.aborted)reject(s.reason);else s.addEventListener('abort',()=>reject(s.reason),{once:true});});}
     if(task[0]==='image'){assert.ok(JSON.stringify(body.messages).includes('data:image/png;base64,'));return stream(body,null,'IMAGE_OK');}
     if(!declared.includes(task[0]))return stream(body,null,'NOT_DECLARED');
     const [name,args]=task;
     return stream(body,{index:0,id:'call_'+randomUUID().slice(0,12),type:'function',function:{name,arguments:JSON.stringify(args)}});
   }
   const result=body.messages.filter(m=>m.role==='tool').at(-1);
   if(result)responses.push(String(result.content));
   return stream(body,null,'DONE');
 }catch(error){if(!init.signal?.aborted)fixtureError=error;throw error;}
};
const goLogin={view:()=>({state:'fixture'}),send:(payload,{signal})=>fake(fixtureURL,{body:JSON.stringify(payload),signal})};
const compatible=await new CompatibleSources({directory:temporary,env:{},goLogin,fetchImpl:fake}).init();
await compatible.configure('openai',{baseURL:'http://127.0.0.1:1/v1',modelIds:modelId});
const model=row??(await compatible.list('custom'))[0];
const gateway=new Gateway({root:temporary,state:{preferences:{}}},{compatible,get:()=>model},{});
// Keep real model metadata, the ACP runtime, and gateway validation. Replace
// provider transports before they can start any upstream SDK or bill a request.
if(['qoder','workbuddy'].includes(model.source)){
 gateway.ensureWorker=async()=>({url:'http://127.0.0.1:1',key:'fixture',active:1});
 gateway.fetchGeneration=async(url,init)=>{
   const body=JSON.parse(init.body);
   assert.equal(body.model,variantFor(model,session.selection).id);
   return fake(url,{...init,body:JSON.stringify({...body,model:model.id})});
 };
}
// Free models stay in OpenCode's native provider. For this test only, point
// that provider at the loopback fixture and use a disposable dummy credential.
class FreeFixture extends OpenCodeAdapter {
 async connectAcp(command,args,options){
   const file=join(options.env.XDG_CONFIG_HOME,'opencode','opencode.json');
   const cfg=JSON.parse(await readFile(file,'utf8'));
   assert.equal(cfg.model,'opencode/'+model.id);
   assert.equal(options.env.AWB_GATEWAY_KEY,undefined);
   options.env.LOCAL_FIXTURE_KEY='test-only';
   cfg.providers={opencode:{...cfg.providers?.opencode,env:['LOCAL_FIXTURE_KEY'],settings:{baseURL:'http://127.0.0.1:'+server.address().port+'/v1',encoding:'none'}}};
   await writeFile(file,JSON.stringify(cfg));
   await super.connectAcp(command,args,options);
 }
}
let adapter,resolveEnd,toolEnds=[],approvals=[],typed='',questions=0,config,session;
async function open(mode){
 const dir=join(temporary,mode);
 const skills=join(dir,'opencode/config/opencode/skills/fixture-skill');
 await mkdir(skills,{recursive:true});
 await writeFile(join(skills,'SKILL.md'),'---\nname: fixture-skill\ndescription: Local regression exercise\n---\nSKILL_TEST_555\n');
 session={id:randomUUID(),selection:{modelKey:model.key,identity:model.identity,contextTokens:model.defaultContextTokens??model.contextMaximum,reasoning:model.reasoning.includes('low')?'low':model.defaultReasoning??null}};
 const variant=variantFor(model,session.selection);
 const endpoint=model.tier==='free'?undefined:await gateway.register(model,variant,session.selection,'opencode',session.id);
 const emit=async e=>{
   if(e.type==='error')console.error('runtime error',e.text.slice(0,200));
   if(e.type==='text')typed+=e.text;
   if(e.type==='tool-end')toolEnds.push(e.data);
   if(e.type==='approval'){
     const request=e.data?.toolCall;
     approvals.push(request?.name??e.name);
     if(process.env.AWB_QA_TOOL_DETAIL&&task?.[0]==='question')console.log('question shape',JSON.stringify(e.data).slice(0,700));
     const deny=task?.[1]?.path==='forbidden.txt'||task?.[0]==='websearch'&&!network;
     await adapter.approve(e.approvalId,deny?'reject':'approve');
   }
   if(e.type==='question'){
     questions++;
     const items=e.data.questions.map(q=>{
       const pick=q.options?.find(o=>task[0]==='websearch'?/^(allow$|Allow search)/i.test(o.label):o.label==='Green');
       return {id:q.id,selected:pick?[pick.label]:[]};
     });
     await adapter.approve(e.approvalId,'approve',{items});
   }
   if(e.type==='turn-end'&&resolveEnd)resolveEnd(e.status);
 };
 const Adapter=model.tier==='free'?FreeFixture:OpenCodeAdapter;
 adapter=new Adapter({dir,project,runtime,session,model,variant,endpoint,permissionMode:mode,emit,saveNative:async id=>{session.nativeId=id;}});
 await adapter.ensureStarted();
 config=JSON.parse(await readFile(join(dir,'opencode/config/opencode/opencode.json'),'utf8'));
 if(endpoint)assert.ok(!JSON.stringify(config).includes(endpoint.key));
 if(process.env.AWB_QA_TOOL_DETAIL)adapter.rpc.on('message',m=>{if(m.id!=null&&m.method!=='session/request_permission')console.log('extra ACP',m.method,JSON.stringify(m.params)?.slice(0,550));});
}
async function turn(t,attachments=[]){
 task=t;requested=false;declared=[];toolEnds=[];approvals=[];responses=[];typed='';questions=0;
 const {promise,resolve,reject}=Promise.withResolvers();resolveEnd=resolve;
 const timer=setTimeout(()=>reject(Error('Timed out: '+t[0])),45000);
 try{
   await adapter.prompt('Local protocol exercise '+t[0]+' '+randomUUID().slice(0,8),attachments);
   if(t[0]==='cancel'){
     for(let i=0;i<100&&!requested;i++)await sleep(100);
     await adapter.cancel();
   }
   const end=await promise;if(fixtureError)throw fixtureError;
   const rejectCase=t[1]?.path==='forbidden.txt'||t[0]==='websearch'&&!network;
   assert.equal(end,t[0]==='cancel'||rejectCase?'interrupted':'completed');
   if(t[0]==='cancel'||t[0]==='image'){assert.ok(requested);return;}
   const last=toolEnds.at(-1),ok=last?.status==='completed';
   const passed=declared.includes(t[0])&&(rejectCase?last?.status==='failed':ok&&(!t[2]||responses.some(s=>s.includes(t[2]))));
   if(!passed)failures.push(t[0]);
   console.log(passed?'PASS':'FAIL',t[0],rejectCase?'reject':'allow',last?.status,approvals.join(','),'questions',questions);
   if(!passed&&process.env.AWB_QA_TOOL_DETAIL)console.log('result',responses.at(-1)?.slice(0,266),JSON.stringify(last)?.slice(0,225));
   return passed;
 }finally{clearTimeout(timer);resolveEnd=null;}
}
try{
 await open('ask');
 for(const item of tasks){
   await turn(item);
   if(item===tasks[0]){console.log('tools',declared.join(','));assert.deepEqual(new Set(declared),names);}
   if(item[0]==='subagent')await sleep(800);
 }
 await assert.rejects(access(join(project.path,'forbidden.txt')));
 assert.equal(await readFile(join(project.path,'sum.mjs'),'utf8'),source.replace('a-b','a+b'));
 assert.ok(childObserved,'The mock backend must receive the native child call');
 console.log('subagent mock request observed',childObserved);
 if(model.images===true){
   const file=join(project.path,'example.png');
   await writeFile(file,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
   await turn(['image'],[{kind:'image',mime:'image/png',path:file}]);
   assert.ok(typed.includes('IMAGE_OK'));console.log('PASS image');
 }
 await turn(['cancel']);console.log('PASS cancellation');
 if(!selectedKey){
 await adapter.close();
 await open('readonly');await turn(tasks[0]);
 assert.deepEqual(declared.slice().sort(),['glob','grep','read']);assert.equal(approvals.length,0);
 console.log('PASS read-only tool list');await adapter.close();
 await open('auto');await turn(tasks[0]);assert.equal(approvals.length,0);
 console.log('PASS auto execution');
 }
 if(failures.length)throw new Error('Failed tools: '+failures.join(','));
}finally{await adapter?.close().catch(()=>{});await gateway.close();server.closeAllConnections();server.close();}
