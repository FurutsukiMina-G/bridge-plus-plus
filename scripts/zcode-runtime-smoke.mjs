// Real installed ZCode app-server and Bridge++ gateway. No external model requests.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {ProviderService} from '../app/services/providers.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {CompatibleSources} from '../app/services/compatible-sources.mjs';
import {discoverRuntimes,nativeNode} from '../app/services/runtime-paths.mjs';
import {inspectEnvironments} from '../app/services/environment-discovery.mjs';
import {withRuntimePermissions} from '../app/services/runtime-permissions.mjs';

const detected=await inspectEnvironments({}, {discover:async(p,o)=>(await discoverRuntimes(p,o)).filter(r=>r.id==='zcode')});
assert.equal(detected[0]?.status,'ready',detected[0]?.reason);
const runtimes=await withRuntimePermissions(detected);
await mkdir('.runtime',{recursive:true});
const directory=await mkdtemp(resolve('.runtime/zcode-smoke-')),project=join(directory,'example');
await mkdir(project);
const marker='BRIDGE_'+randomUUID().slice(0,12);
for(const file of ['local.txt','readonly.txt','resume.txt'])await writeFile(join(project,file),marker);
let current,calls=0,exception=null;
function stream(model,delta,finish){
  const base={model,object:'chat.completion.chunk',id:'chatcmpl-'+randomUUID(),created:Math.floor(Date.now()/1000)};
  const wire=[delta,{}].map((value,i)=>'data: '+JSON.stringify({...base,choices:[{index:0,delta:value,finish_reason:i?finish:null}]})+'\n\n').join('');
  return new Response(wire+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}
const compatible=await new CompatibleSources({directory,env:{},fetchImpl:async(url,init)=>{
  try{
    const body=JSON.parse(init.body);
    assert.equal(url,'http://127.0.0.1:1/v1/chat/completions');
    assert.equal(body.model,'only-this-model');
    assert.ok(body.stream&&++calls<=22);
    const tools=body.tools.map(t=>t.function.name);
    if(current.readonly)assert.deepEqual(tools,['Read']);
    if(current.name==='cancel'){
      current.waiting=true;
      await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>{current.aborted=true;reject(init.signal.reason);},{once:true}));
    }
    if(current.tool&&!current.sent){
      assert.ok(tools.includes(current.tool),current.tool);
      current.sent=true;
      return stream(body.model,{role:'assistant',tool_calls:[{index:0,id:'call_'+randomUUID().slice(0,10),type:'function',
        function:{name:current.tool,arguments:JSON.stringify(current.args)}}]},'tool_calls');
    }
    if(current.tool){
      const tool=body.messages.filter(m=>m.role==='tool').at(-1);
      assert.ok(tool);
      if(current.expect)assert.ok(JSON.stringify(tool).includes(current.expect));
    }
    if(current.prior)assert.ok(JSON.stringify(body.messages).includes(current.prior));
    return stream(body.model,{role:'assistant',content:'FINISHED_'+current.name},'stop');
  }catch(e){if(!init.signal.aborted)exception=e;throw e;}
}}).init();
await compatible.configure('openai',{baseURL:'http://127.0.0.1:1/v1',modelIds:'only-this-model'});
const store=await new Store(join(directory,'workspace')).open();
const providers=await new ProviderService(store,nativeNode(),{compatible}).init();
const gateway=new Gateway(store,providers,nativeNode());
const sessions=new Sessions(store,providers,gateway,runtimes);
const probe=async path=>access(path).then(()=>true,()=>false);
async function until(fn){
  for(let i=0;i<600;i++){if(exception)throw exception;if(await fn())return;await sleep(100);}
  throw Error('ZCode timed out: '+current.name);
}
try{
  await store.mutate(s=>s.projects.push({id:'p',name:'local project',path:project}));
  const [model]=await providers.refresh('openai');
  const s=await sessions.create({projectId:'p',runtimeId:'zcode',selection:{modelKey:model.key,identity:model.identity},recordRules:false});
  let previous,expectedApprovals=0;
  const turn=async (name,spec={})=>{
    current={name,...spec};
    const before=(await store.events(s.id)).length;
    await sessions.prompt(s.id,'Local fixture '+name);
    if(spec.choice){
      await until(()=>s.status==='waiting'||!sessions.runs.has(s.id));
      const approval=(await store.events(s.id)).slice(before).find(e=>e.approvalId);
      assert.ok(approval,'Missing approval: '+name);
      expectedApprovals++;
      await sessions.approve(s.id,approval.approvalId,spec.choice,spec.answer);
    }else if(name==='cancel'){
      await until(()=>current.waiting);
      await sessions.cancel(s.id);
      await until(()=>current.aborted);
    }
    await until(()=>!sessions.runs.has(s.id));
    assert.equal(s.status,name==='cancel'?'interrupted':'completed',s.lastFailure?.message);
    if(previous)assert.equal(s.nativeId,previous);
    assert.ok(s.nativeId);
    previous=s.nativeId;
    const events=(await store.events(s.id)).slice(before);
    if(name!=='cancel')assert.ok(events.filter(e=>e.type==='text').map(e=>e.text).join('').includes('FINISHED_'+name));
    if(spec.tool)assert.ok(events.some(e=>e.type==='tool-end'&&e.data.status===(spec.choice==='reject'?'failed':'completed')));
    console.log('PASS',name,s.status);
  };
  const read={tool:'Read',args:{file_path:join(project,'local.txt')},expect:marker};
  const write=name=>({tool:'Write',args:{file_path:join(project,name),content:marker}});
  await turn('read',read);
  await turn('deny',{...write('denied.txt'),choice:'reject'});
  assert.equal(await probe(join(project,'denied.txt')),false);
  await turn('approve',{...write('approved.txt'),choice:'approve'});
  assert.equal(await readFile(join(project,'approved.txt'),'utf8'),marker);
  await turn('question',{tool:'AskUserQuestion',args:{questions:[{header:'Pick',question:'Pick a colour',multiSelect:false,options:[{label:'Green',description:'Go'},{label:'Red',description:'Stop'}]}]},choice:'approve',answer:{items:[{id:'0',selected:['Green']}]},expect:'Green'});
  const old=sessions.adapters.get(s.id);
  await sessions.setPermission(s.id,'readonly');
  assert.equal(await probe(old.temp),false);
  await turn('readonly',{...read,args:{file_path:join(project,'readonly.txt')},readonly:true,prior:'FINISHED_approve'});
  await sessions.setPermission(s.id,'auto');
  await turn('auto',write('auto.txt'));
  assert.equal(await readFile(join(project,'auto.txt'),'utf8'),marker);
  await sessions.setPermission(s.id,'ask');
  await turn('back-to-ask',{...write('again.txt'),choice:'reject'});
  assert.equal(await probe(join(project,'again.txt')),false);
  await turn('cancel');
  await turn('resume',{...read,args:{file_path:join(project,'resume.txt')},prior:'FINISHED_readonly'});
  const journal=await readFile(join(store.root,'sessions',s.id+'.jsonl'),'utf8');
  assert.ok(!journal.includes(gateway.key)&&!journal.includes(old.endpoint.key));
  assert.equal((await store.events(s.id)).filter(e=>['approval','question'].includes(e.type)).length,expectedApprovals);
  console.log('PASS native ZCode',runtimes[0].version,{calls,expectedApprovals});
}finally{await sessions.close();await gateway.close();await providers.close();await store.close();}
