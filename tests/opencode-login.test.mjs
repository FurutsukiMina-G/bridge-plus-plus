import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {OpenCodeLogin,GO_BASE} from '../app/services/opencode-login.mjs';
import {CompatibleSources,compatibleModel} from '../app/services/compatible-sources.mjs';
import {openCodeSettings} from '../app/runtimes/opencode.mjs';
import {ProviderService} from '../app/services/providers.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {variantFor} from '../app/core/catalog.mjs';

const goID='deepseek-v4.1-flash';
const model=(tier='go')=>compatibleModel({id:goID+(tier==='free'?'-free':''),api:{'chat-completions':{}},type:'chat',limit:{context:1000000}},tier,GO_BASE);
const profile=()=>({data:{id:'opencode-go',integrationID:'opencode',activation:'enabled',headers:{'x-opencode-org-id':'example'},settings:{baseURL:GO_BASE}}});
const connection=()=>({integrationID:'opencode',active:true,value:{type:'oauth',access:randomUUID(),refresh:randomUUID(),expires:Date.now()+86400000,metadata:{server:'https://opencode.ai/',orgID:'example'}}});
async function fixture(opts={}){
  const directory=await mkdtemp(join(tmpdir(),'opencode-unit-'));
  const activity=[],requests=[],data={profile:profile(),rows:[{...connection(),active:false},connection()]};
  const read=async name=>{activity.push(name);if(opts.broken)throw opts.broken;return name==='active'?data.rows:data.profile;};
  const goLogin=new OpenCodeLogin({read});
  const fetchImpl=async(url,init)=>{
    requests.push({url,init});
    if(opts.networkError)throw opts.networkError;
    return Response.json({data:[]},{status:opts.status??200});
  };
  const compatible=await new CompatibleSources({directory,vault:{isAsyncEncryptionAvailable:()=>true,encryptStringAsync:s=>Buffer.from(s),decryptStringAsync:v=>({result:v.toString()})},goLogin,env:opts.env??{},fetchImpl}).init();
  return {data,compatible,requests,activity,goLogin,directory};
}

test('only Go inference needs a scoped, active login. Account changes are re-read without persisting secrets',async()=>{
  const {data,compatible,requests,activity,goLogin,directory}=await fixture();
  await compatible.detectLogin();
  assert.deepEqual(activity,['provider']);assert.equal(goLogin.view().state,'detected');
  await compatible.list('go');await compatible.list('free');
  assert.ok(requests.every(r=>!r.init.headers.authorization));
  assert.deepEqual(activity,['provider']);
  const scoped=async()=>{
    const result=await compatible.complete(model(),{messages:[],bridge_scope:'a'.repeat(64)});
    assert.equal(result.key,'');assert.ok(result.response.ok);
    const last=requests.at(-1);
    assert.equal(last.url,GO_BASE+'/chat/completions');
    assert.equal(last.init.redirect,'error');assert.equal(last.init.credentials,'omit');
    assert.equal(last.init.headers.authorization,'Bearer '+data.rows[1].value.access);
    assert.equal(last.init.headers['x-opencode-org-id'],'example');
    assert.equal(last.init.headers['x-opencode-session'],'a'.repeat(64));
    assert.equal(JSON.parse(last.init.body).model,goID);
    for(const key of [data.rows[1].value.access,data.rows[1].value.refresh]){
      for(const visible of [compatible.view(),result,goLogin,last.init.body])assert.ok(!JSON.stringify(visible).includes(key));
    }
  };
  await scoped();data.rows[1]=connection();await scoped();
  assert.notEqual(requests[2].init.headers.authorization,requests[3].init.headers.authorization);
  assert.equal(goLogin.view().state,'connected');
  assert.deepEqual(await readdir(directory),[]);
});

test('unverified or ambiguous Go credentials stop with no request and no alternative model',async()=>{
  for(const change of [
    data=>{data.profile.data.settings.baseURL='https://example.org/v1';},
    data=>{data.profile.data.integrationID='other';},
    data=>{data.profile.data.activation='disabled';},
    data=>{data.rows[1].active=false;},
    data=>{data.rows[0].active=true;},
    data=>{data.rows[1].value.expires=Date.now()-1;},
    data=>{data.rows[1].value.metadata.orgID='other';},
    data=>{data.rows[1].value.metadata.server='https://opencode.ai.example.org/';},
    data=>{data.rows[1].value.type='unknown';},
    data=>{data.rows[1].integrationID='different';}
  ]){
    const {data,compatible,requests}=await fixture();
    change(data);await assert.rejects(compatible.complete(model(),{}),/OpenCode/);
    assert.equal(requests.length,0);
  }
});

test('manual and environment Go keys are explicit overrides. The compatible endpoint receives neither Go header',async()=>{
  const {compatible,activity,requests}=await fixture({env:{OPENCODE_GO_API_KEY:'configured-in-env'}});
  await compatible.complete(model(),{});
  assert.equal(requests.at(-1).init.headers.authorization,'Bearer configured-in-env');
  await compatible.configure('opencode',{apiKey:'explicit-key'});
  const scope='b'.repeat(64);
  await compatible.complete(model(),{bridge_scope:scope});
  assert.equal(requests.at(-1).init.headers.authorization,'Bearer explicit-key');
  assert.equal(requests.at(-1).init.headers['x-opencode-session'],scope);
  assert.ok(!requests.at(-1).init.body.includes(scope));
  await compatible.configure('openai',{baseURL:'https://example.org/v1',modelIds:goID});
  await compatible.complete((await compatible.list('custom'))[0],{bridge_scope:scope});
  assert.equal(requests.at(-1).init.headers['x-opencode-session'],undefined);
  assert.equal(requests.at(-1).init.headers.authorization,undefined);
  assert.equal(requests.at(-1).init.headers['x-opencode-org-id'],undefined);
  assert.deepEqual(activity,[]);
  assert.ok(!(await readFile(compatible.file,'utf8')).includes('configured-in-env'));
});
test('account errors and transport failures cannot leak command output or request headers',async()=>{
  const secret=randomUUID(),sensitiveError=Object.assign(new Error(secret),{stdout:secret,stderr:secret});
  for(const opts of [{broken:sensitiveError},{networkError:sensitiveError}]){
    const {compatible}=await fixture(opts);
    await assert.rejects(compatible.complete(model(),{}),e=>!e.message.includes(secret)&&!e.stdout&&!e.cause);
    assert.ok(!JSON.stringify(compatible.view()).includes(secret));
  }
  const {compatible,requests}=await fixture({status:401});
  const out=await compatible.complete(model(),{});
  assert.equal(out.response.status,401);assert.equal(requests.length,1);assert.equal(compatible.view().opencode.login.state,'rejected');
});
test('legacy free entries migrate to native OpenCode. No gateway access, Go login or paid small model',async()=>{
  const {compatible,activity}=await fixture();
  const free=model('free');delete free.boundRuntime;
  const store={root:compatible.directory,state:{catalog:{opencode:{models:[free]}}},mutate:async fn=>fn(store.state)};
  const providers=await new ProviderService(store,{},{compatible}).init();
  const selection={modelKey:free.key,identity:free.identity};
  assert.equal(free.boundRuntime,'opencode');
  const validate=runtimeId=>Sessions.prototype.validate.call({providers},runtimeId,selection);
  for(const other of ['pi','claude','codex','kimi','dsh','antigravity'])assert.throws(()=>validate(other),/免费/);
  assert.equal(validate('opencode').modelKey,free.key);
  const gateway=new Gateway(store,providers,{});
  await assert.rejects(gateway.register(free,variantFor(free,selection),selection,'opencode','test'),/native runtime/);
  const cfg=openCodeSettings({model:free,session:{selection}});
  assert.equal(cfg.model,'opencode/'+goID+'-free');assert.equal(cfg.agents.title.model,cfg.model);
  assert.deepEqual(cfg.policies.map(rule=>[rule.resource,rule.effect]),[['*','deny'],['opencode','allow']]);assert.equal(cfg.providers,undefined);
  assert.deepEqual(activity,[]);await gateway.close();await providers.close();
});

test('invalid Go login is a non-retryable gateway error and never sends the user prompt',async t=>{
  const {compatible,data,requests}=await fixture();
  data.rows[1].value.expires=0;
  const go=model(),selection={modelKey:go.key,identity:go.identity},variant=variantFor(go,selection);
  const gateway=new Gateway({root:compatible.directory},{compatible,get:()=>go},{});
  t.after(()=>gateway.close());
  const endpoint=await gateway.register(go,variant,selection,'opencode','qa');
  const res=await fetch(endpoint.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+endpoint.key},body:JSON.stringify({model:variant.id,messages:[{role:'user',content:'test'}],stream:false})});
  assert.equal(res.status,401);assert.equal(res.headers.get('x-should-retry'),'false');
  const {error}=await res.json();
  assert.equal(error.automatic_retry,false);assert.equal(error.code,'opencode_login_required');
  assert.ok(!JSON.stringify(error).includes(data.rows[1].value.access));
  assert.equal(requests.length,0);
});
