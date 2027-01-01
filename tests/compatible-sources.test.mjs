import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {CompatibleSources,apiBase,compatibleModel} from '../app/services/compatible-sources.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {variantFor,validateSelection} from '../app/core/catalog.mjs';
import {resolveDefaults} from '../app/services/eff-guardrails.mjs';
import {claudeLaunchSettings} from '../app/runtimes/claude.mjs';
import {claudeProbeEnv} from '../app/services/claude-isolation.mjs';
import {openCodeSettings} from '../app/runtimes/opencode.mjs';
import {piSettings} from '../app/runtimes/pi.mjs';
import {ProviderService} from '../app/services/providers.mjs';
import {permissionCatalog} from '../app/services/runtime-permissions.mjs';
import {Sessions} from '../app/services/sessions.mjs';

const vault={isAsyncEncryptionAvailable:async()=>true,encryptStringAsync:async s=>Buffer.from(s),decryptStringAsync:async b=>({result:b.toString()})};
const fixture=async fetchImpl=>new CompatibleSources({directory:await mkdtemp(join(tmpdir(),'bridgepp-sources-')),vault,env:{},fetchImpl}).init();
const chat=(id,context=1000000)=>({id,name:id,type:'chat',limit:{context,output:32000},modalities:{input:['image/png','text']},api:{'chat-completions':{base_url:'https://untrusted.invalid'}},capabilities:{tools:{supported:true},reasoning:{effort:['low','high','max']}}});
const select=model=>({modelKey:model.key,identity:model.identity});

test('Go and free matches stay distinct, filtered, pinned and separately authenticated',async()=>{
  const seen=[],token=randomUUID();
  const client=await fixture(async(url,init)=>{
    assert.equal(init.redirect,'error');
    if(url.endsWith('/models'))return Response.json({data:[chat('flash'),chat('flash-fast'),chat('flash-free',200000),{...chat('other'),api:{}},{...chat('embed'),type:'embedding'}]});
    seen.push({url,auth:init.headers.authorization,body:JSON.parse(init.body)});
    return Response.json({choices:[]});
  });
  const [go,fast,free]=await client.catalog('opencode');
  assert.equal(go.contextMaximum,1000000);assert.equal(free.contextMaximum,200000);
  assert.deepEqual(go.reasoning,['low','high','max']);assert.equal(go.images,true);assert.equal(go.tools,true);
  assert.equal(go.key,'opencode:go:flash');assert.equal(free.key,'opencode:free:flash-free');
  assert.notEqual(go.identity,fast.identity);
  await assert.rejects(client.complete(go,{}),/Go API Key/);
  await client.configure('opencode',{apiKey:token});
  const body={messages:[],bridge_scope:'private',model:'other',reasoning_effort:'high',tools:[]};
  await client.complete(go,body);assert.equal(free.boundRuntime,'opencode');
  await assert.rejects(client.complete(free,body),/免费模型/);
  assert.equal(seen[0].url,'https://opencode.ai/inference/go/openai/v1/chat/completions');
  assert.equal(seen[0].auth,'Bearer '+token);
  assert.equal(seen[0].body.model,'flash');
  assert.equal(seen[0].body.bridge_scope,undefined);assert.equal(seen[0].body.reasoning_effort,'high');
  await assert.rejects(client.complete({...go,id:'flash-fast'},body),/模型源已变化/);
  assert.equal(seen.length,1);
});
test('compatible endpoints reject embedded credentials, non-local HTTP and redirect traps',()=>{
  for(const bad of ['file:///tmp','http://api.example.com','https://x:y@example.com','https://example.com/?key=123','https://example.org#token','javascript:alert(1)'])assert.throws(()=>apiBase(bad));
  assert.equal(apiBase('http://127.0.0.1:8888/v1/chat/completions/'),'http://127.0.0.1:8888/v1');
  assert.equal(apiBase('https://example.com/custom/v1/'),'https://example.com/custom/v1');
});
test('settings stay out of workspace and never carry keys over to a changed endpoint',async()=>{
  const key=randomUUID(),seen=[];
  const client=await fixture(async(url,init)=>{seen.push(init.headers.authorization);return Response.json({data:[{id:'a',custom:{declared:42}},{id:'b',echo:key}]});});
  const baseURL='https://one.example/v1';
  await client.configure('openai',{baseURL,apiKey:key});
  assert.equal((await readFile(client.file,'utf8')).includes(key),false);
  assert.equal(JSON.stringify(client.view()).includes(key),false);
  const store={state:{catalog:{}},root:client.directory,mutate:async fn=>fn(store.state)};
  const provider=new ProviderService(store,{},{compatible:client});
  await assert.rejects(provider.account('openai'),/Unknown model source/);
  const [model]=await provider.refresh('openai');
  assert.equal(store.state.catalog.openai.models.length,1);
  assert.equal(model.raw.custom.declared,42);assert.equal(model.tools,null);assert.equal(model.contextMaximum,null);
  assert.equal(JSON.stringify(store.state).includes(key),false);
  await client.configure('openai',{baseURL,modelIds:'a, vendor/b，vendor/b'});
  assert.equal(client.view().openai.hasKey,true);
  assert.deepEqual((await client.catalog('openai')).map(m=>m.id),['a','vendor/b']);
  await client.configure('openai',{baseURL:'https://two.example/v1'});
  assert.equal(client.view().openai.hasKey,false);
  const [next]=await provider.refresh('openai');
  assert.throws(()=>validateSelection(next,select(model)),/身份/);
  await assert.rejects(client.complete(model,{}),/已变化/);
  assert.deepEqual(seen,['Bearer '+key,undefined]);await provider.close();
});
test('identity changes require confirmation, catalog timestamps alone do not',()=>{
  const row=chat('exact'),make=extra=>compatibleModel({...row,...extra},'go','https://example.com');
  assert.equal(make({created:1}).identity,make({created:2}).identity);
  assert.notEqual(make({canonical_id:'older'}).identity,make({canonical_id:'newer'}).identity);
  assert.notEqual(make({}).identity,make({limit:{context:200000}}).identity);
});
test('an unavailable free feed never substitutes for a Go model',async()=>{
  const client=await fixture(async url=>url.includes('/go/')?Response.json({data:[chat('go')]}):new Response('',{status:503}));
  assert.deepEqual((await client.catalog('opencode')).map(m=>m.key),['opencode:go:go']);
  assert.match(client.warning,/免费/);
});
test('the gateway keeps session binding and upstream error details private on both native clients',async t=>{
  const key=randomUUID(),sent=[];
  const compatible=await fixture(async(url,init)=>{sent.push(JSON.parse(init.body));return new Response('failure '+key,{status:401});});
  await compatible.configure('openai',{baseURL:'https://fixture.invalid/v1',apiKey:key,modelIds:'provider/a'});
  const [model]=await compatible.catalog('openai'),selection=select(model),variant=variantFor(model,selection);
  const gateway=new Gateway({root:compatible.directory},{get:()=>model,compatible},{});
  t.after(()=>gateway.close());
  for(const id of ['pi','opencode']){
    const endpoint=await gateway.register(model,variant,selection,id,'test');
    const request=(name,url=endpoint.baseURL)=>fetch(url+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+endpoint.key},body:JSON.stringify({model:name,messages:[{role:'user',content:'hello'}],stream:true})});
    assert.equal((await request('other')).status,409);
    assert.equal((await request(variant.id,endpoint.baseURL.replace('/session/test',''))).status,404);
    const response=await request(variant.id);
    assert.equal(response.status,401);assert.equal((await response.text()).includes(key),false);
  }
  assert.deepEqual(sent.map(b=>b.model),['provider/a','provider/a']);
});
test('preflight and session creation keep provider separate from runtime, with no native fallback',()=>{
  const model=compatibleModel(chat('flash'),'go','https://example.com');
  const catalog={opencode:{models:[model]}};
  for(const runtimeId of ['opencode','pi','zcode','kimi','dsh','claude','codex']){
    const result=resolveDefaults({runtimeId,modelKey:model.key},catalog,[{id:runtimeId,status:'ready'}]);
    assert.equal(result.runtimeId,runtimeId);assert.equal(result.modelKey,model.key);
    const validate=selection=>Sessions.prototype.validate.call({providers:{get:()=>model}},runtimeId,selection);
    assert.equal(validate(select(model)).contextTokens,1000000);
    if(['opencode','pi','zcode','claude'].includes(runtimeId))assert.throws(()=>validate({modelKey:'native'}));
  }
  for(const id of ['opencode','pi'])assert.equal(permissionCatalog({id}).default,'ask');
  const options={model,variant:variantFor(model,select(model)),session:{selection:select(model)},endpoint:{baseURL:'http://127.0.0.1:1/v1',key:randomUUID()}};
  const opencode=openCodeSettings(options),pi=piSettings(options);
  assert.equal(opencode.model,opencode.agents.title.model);assert.equal(opencode.policies.at(-1).resource,'bridgepp');assert.deepEqual(opencode.providers.bridgepp.env,['AWB_GATEWAY_KEY']);
  assert.equal(pi.providers.bridgepp.models[0].id,options.variant.id);
  assert.equal(JSON.stringify([pi,opencode]).includes(options.endpoint.key),false);
});
test('Claude launch and version probes have private Windows and XDG profiles',()=>{
  const configDir=join(tmpdir(),'claude-test-'+randomUUID());
  const {env,args}=claudeLaunchSettings({configDir,session:{id:randomUUID(),selection:{}},variant:{id:'exact'},endpoint:{baseURL:'http://127.0.0.1:1/v1',key:'test'}});
  for(const settings of [env,claudeProbeEnv(configDir)]){
    for(const field of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CLAUDE_CONFIG_DIR','XDG_CONFIG_HOME','XDG_CACHE_HOME'])assert.ok(settings[field].startsWith(configDir),field);
    assert.equal(settings.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,'1');
  }
  assert.ok(args.includes('--strict-mcp-config'));assert.equal(args[args.indexOf('--setting-sources')+1],'');
});
