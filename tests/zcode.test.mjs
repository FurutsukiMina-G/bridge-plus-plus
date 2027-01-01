import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {findZCode,inspectZCode,zcodeEnvironment} from '../app/services/zcode-runtime.mjs';
import {ZCodeAdapter,zcodeProvider,zcodeModeConfirmed} from '../app/runtimes/zcode.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {compatibleModel} from '../app/services/compatible-sources.mjs';
import {variantFor} from '../app/core/catalog.mjs';
import {permissionCatalog} from '../app/services/runtime-permissions.mjs';
import {buildAnswers} from '../app/ui/questions.js';
import {environmentCardHtml} from '../app/ui/setup.js';

test('ZCode resolves the installed CLI and companion metadata, a missing explicit selection never falls back',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-z-')),base=join(root,'Programs/ZCode'),env={LOCALAPPDATA:root};
  const exe=join(base,'ZCode.exe'),cli=join(base,'resources/glm/zcode.cjs');
  await mkdir(join(base,'resources/glm'),{recursive:true});await writeFile(exe,'');await writeFile(cli,'');
  assert.equal(await findZCode(null,env),null);
  await mkdir(join(base,'resources/config/provider'),{recursive:true});
  await writeFile(join(base,'resources/config/provider/zcode-builtin.json'),'{}');
  for(const entry of [null,exe,cli])assert.equal(await findZCode(entry,env),cli);
  assert.equal(await findZCode(join(base,'other.exe'),env),null);
  const runtime={id:'zcode',executable:cli,name:'ZCode',status:'ready',installed:true};
  const probe=stdout=>inspectZCode(runtime,{command:process.execPath,args:[]},async(_,args,options)=>{
    assert.deepEqual(args,[cli,'--help']);assert.equal(options.exactEnv,true);
    assert.equal(options.env.HOME,options.cwd);return {code:0,stdout};
  });
  assert.equal((await probe('zcode 0.18.4\n app-server  Run the ZCode Protocol stdio app server')).version,'0.18.4');
  assert.equal((await probe('zcode 0.18.4\n login')).status,'needs-setup');
  const config=zcodeEnvironment(root,cli,'profile.json');
  for(const k of ['NODE_OPTIONS','AWB_GATEWAY_KEY','OPENCODE_GO_API_KEY','ZCODE_API_KEY','OPENAI_API_KEY'])assert.ok(!(k in config));
  const card=environmentCardHtml(runtime,{});assert.ok(card.includes('data-configure-runtime="zcode"'));assert.ok(!card.includes('data-open-runtime'));
});

test('ZCode session credential is active only for its own generation route and model',async t=>{
  const model=compatibleModel({id:'local',type:'chat'},'custom','https://example.org/v1');
  const selection={modelKey:model.key,identity:model.identity},variant=variantFor(model,selection);
  let posts=0;
  const gateway=new Gateway({root:tmpdir(),state:{preferences:{}}},{get:()=>model,compatible:{complete:async()=>{
    posts++;return {key:'',response:Response.json({choices:[{message:{role:'assistant',content:'fixture'},finish_reason:'stop'}]})};
  }}},{});
  t.after(()=>gateway.close());
  const register=id=>gateway.register(model,variant,selection,'zcode',id);
  await assert.rejects(register(undefined),/会话/);
  const a=await register('a'),b=await register('b');
  assert.notEqual(a.key,b.key);assert.notEqual(a.key,gateway.key);
  assert.equal(JSON.stringify(zcodeProvider(a)).includes(gateway.key),false);
  const status=async(ep,token=ep.key,patch={},route=ep.baseURL+'/chat/completions')=>{
    const res=await fetch(route,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({model:variant.id,messages:[{role:'user',content:'test'}],...patch})});
    const wire=await res.text();assert.ok(!wire.includes(token));return res.status;
  };
  assert.equal(await status(a),403);
  a.setActive(true,'readonly');b.setActive(true);
  assert.equal(await status(a,b.key),403);
  assert.equal(await status(a,gateway.key),403);
  assert.equal(await status(a,a.key,{},a.baseURL+'/responses'),403);
  assert.equal(await status(a,a.key,{model:'other'}),409);
  assert.equal(await status(a,a.key,{tools:[{type:'function',function:{name:'Write'}}]}),403);
  assert.equal(await status(a,a.key,{messages:[{role:'user',content:a.key}]}),400);
  assert.equal(await status(a),200);
  const next=await register('a');next.setActive(true);
  a.revoke();assert.equal(await status(a),403);assert.equal(await status(next),200);
  next.revoke();assert.equal(await status(next),403);
  gateway.forgetSession({runtimeId:'zcode',id:'b',selection});assert.equal(await status(b),403);
  assert.equal(posts,2);
});

function adapter(mode='ask'){
  const events=[],replies=[],endpoint={key:randomUUID(),setActive:()=>{},revoke:()=>{}};
  const z=new ZCodeAdapter({endpoint,permissionMode:mode,emit:async e=>events.push(e)});
  z.nativeId='sess_local';z.inputId='in';z.running=true;
  z.rpc={respond:(id,r)=>replies.push(r),reject:()=>replies.push('unsupported')};
  const event=(type,payload={},turnId='turn')=>z.message({method:'session/event',params:{sessionId:z.nativeId,turnId,type,payload}});
  return {z,event,events,replies};
}

test('cold resume checks effective permissions even when the ZCode session itself reports build',()=>{
  const snap={session:{mode:'build'},settings:{mode:{current:'yolo'},permission:{mode:'yolo'}}};
  assert.equal(zcodeModeConfirmed(snap,'build'),false);
  snap.settings.mode.current='build';assert.equal(zcodeModeConfirmed(snap,'build'),false);
  snap.settings.permission.mode='build';assert.equal(zcodeModeConfirmed(snap,'build'),true);
  delete snap.settings.permission;assert.equal(zcodeModeConfirmed(snap,'build'),false);
  assert.equal(permissionCatalog({id:'zcode'}).default,'ask');
});
test('ZCode routes request approval and questions, without authorizing a different session or a read-only mutation',async()=>{
  const {z,events,replies}=adapter();
  const p={sessionId:z.nativeId,toolName:'Write',input:{file_path:'file.txt'}};
  const ask=params=>z.hostRequest({id:1,method:'interaction/requestPermission',params});
  await ask({...p,sessionId:'someone-else'});assert.equal(replies.at(-1).decision,'deny');
  await ask(p);const approval=events.at(-1);assert.deepEqual(approval.choices,['approve','reject']);
  await assert.rejects(z.approve(approval.approvalId,'approve-session'));
  await z.approve(approval.approvalId,'reject');assert.equal(replies.at(-1).decision,'deny');
  await assert.rejects(z.approve(approval.approvalId,'approve'));
  await z.hostRequest({id:2,method:'interaction/requestUserInput',params:{sessionId:z.nativeId,questions:[{question:'Choice',header:'Q',options:[{value:'v',label:'Yes'}]}]}});
  const q=events.at(-1);await z.approve(q.approvalId,'approve',buildAnswers(q.data.questions,()=>({picked:[0]})));
  assert.deepEqual(replies.at(-1),{action:'accept',content:{answers:{Choice:'v'}}});
  z.permissionMode='readonly';await ask(p);assert.equal(replies.at(-1).decision,'deny');
  await z.hostRequest({id:3,method:'interaction/requestProviderRuntimeHeaders'});assert.equal(replies.at(-1),'unsupported');
});
test('ZCode terminal status, tool results and text belong to the accepted turn only',async()=>{
  const {z,event,events}=adapter();
  await event('turn.started',{inputId:'old'});await event('turn.completed',{resultType:'success',response:'stale'});
  await event('turn.started',{inputId:'in'});
  await event('model.streaming',{kind:'text_delta',delta:'answer'});
  await event('model.streaming',{kind:'tool_call',toolCallId:'t',toolName:'Read',input:{file_path:'a'}});
  await event('tool.updated',{kind:'result',toolCallId:'t',result:{success:true,content:'example'}});
  await event('turn.completed',{resultType:'success',response:'answer'});
  await event('turn.failed',{error:{message:'late'}});
  assert.deepEqual(events.map(e=>e.type),['text','tool-start','tool-end','turn-end']);
  assert.equal(events.at(-1).status,'completed');
  for(const resultType of ['cancelled','error_max_turns']){
    const f=adapter();await f.event('turn.started',{inputId:'in'});await f.event('turn.completed',{resultType});
    assert.equal(f.events.at(-1).status,resultType==='cancelled'?'interrupted':'failed');
  }
  const f=adapter();await f.event('turn.started',{inputId:'in'});await f.event('turn.failed',{error:{message:f.z.endpoint.key}});
  assert.equal(f.events.at(-1).status,'failed');assert.ok(!JSON.stringify(f.events).includes(f.z.endpoint.key));
});
