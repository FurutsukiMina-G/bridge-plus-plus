// Real native command transports, temporary workspaces, loopback-only model replies.
// Usage: node scripts/slash-runtime-smoke.mjs [opencode pi zcode ...]
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../app/core/store.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {ProviderService} from '../app/services/providers.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {CompatibleSources} from '../app/services/compatible-sources.mjs';
import {discoverRuntimes,nativeNode} from '../app/services/runtime-paths.mjs';
import {withRuntimePermissions} from '../app/services/runtime-permissions.mjs';

const selected=process.argv.slice(2);
const ids=selected.length?selected:['opencode','pi','zcode','kimi'];
const settings=Object.fromEntries(ids.map(id=>[id,{executable:process.env['AWB_'+id.toUpperCase()+'_EXE']}]));
const found=await discoverRuntimes(settings,{userData:process.env.AWB_SMOKE_ENVIRONMENTS});
const runtimes=await withRuntimePermissions(found.filter(r=>ids.includes(r.id)));
await mkdir('.runtime',{recursive:true});
const root=await mkdtemp(resolve('.runtime/native-slash-'));
const project=join(root,'project'),file=async(path,text)=>{
  const dest=join(project,path);
  await mkdir(resolve(dest,'..'),{recursive:true});await writeFile(dest,text);
};
const command='---\ndescription: Native template\n---\nBRIDGE_SLASH_EXPANDED $ARGUMENTS';
const skill='---\nname: native-test\ndescription: Verify skill discovery\n---\nBRIDGE_SLASH_SKILL';
await file('.zcode/commands/bpp-test.md',command);
await file('.agents/skills/native-test/SKILL.md',skill);
const store=await new Store(join(root,'workspace')).open();
const calls=[];let delay=0;
const compatible=await new CompatibleSources({directory:root,env:{},fetchImpl:async(url,init)=>{
  assert.equal(url,'http://127.0.0.1:1/v1/chat/completions');
  const body=JSON.parse(init.body);
  assert.equal(body.model,'test-only');assert.ok(calls.length<42);
  calls.push(JSON.stringify(body.messages));
  if(delay)await sleep(delay,undefined,{signal:init.signal});
  const msg={role:'assistant',content:'SIMULATED_NATIVE_ANSWER'},base={id:'chatcmpl-'+randomUUID(),model:body.model,created:1770000000};
  if(!body.stream)return Response.json({...base,object:'chat.completion',choices:[{index:0,message:msg,finish_reason:'stop'}]});
  const wire=[msg,{}].map((delta,i)=>'data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:i?'stop':null}]})+'\n\n').join('');
  return new Response(wire+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}}).init();
await compatible.configure('openai',{baseURL:'http://127.0.0.1:1/v1',modelIds:'test-only'});
const providers=await new ProviderService(store,nativeNode(),{compatible}).init();
const gateway=new Gateway(store,providers,nativeNode());
const sessions=new Sessions(store,providers,gateway,runtimes);
try{
  await store.mutate(s=>s.projects.push({id:'project',path:project,name:'Native commands'}));
  const [model]=await providers.refresh('openai');
  for(const runtimeId of ids){
    const runtime=runtimes.find(r=>r.id===runtimeId);
    assert.ok(runtime?.installed&&runtime?.executable,'Missing runtime: '+runtimeId);
    const session=await sessions.create({runtimeId,projectId:'project',recordRules:false,
      selection:runtimeId==='antigravity'?{modelKey:'native'}:{modelKey:model.key,identity:model.identity}});
    const id=session.id,beforeList=calls.length;
    if(runtimeId==='pi'){
      const profile=join(store.root,'sessions',id,'pi');
      for(const [rel,text] of [['prompts/bpp-test.md',command],['skills/native-test/SKILL.md',skill]]){
        const dest=join(profile,rel);await mkdir(resolve(dest,'..'),{recursive:true});await writeFile(dest,text);
      }
    }
    const list=await sessions.commands(id),names=list.commands.map(row=>row.name);
    assert.equal(list.stale,false,runtimeId+' command handshake');
    assert.equal(calls.length,beforeList);
    for(const name of ['model','permission','login','logout','new','bridgepp-permissions'])assert.ok(!names.includes(name));
    console.log(runtimeId,'native menu',names.length);
    const turn=async (line,{local=false,check,expanded}={})=>{
      const before=calls.length,offset=(await store.events(id)).length;
      await sessions.prompt(id,line);
      for(let i=0;i<900&&sessions.runs.has(id);i++)await sleep(50);
      assert.equal(session.status,'completed',line+' '+(session.lastFailure?.message??session.status));
      const rows=(await store.events(id)).slice(offset);
      assert.equal(rows.filter(e=>e.type==='turn-end').length,1);
      const text=rows.filter(e=>['text','notice'].includes(e.type)).map(e=>e.text).join('');
      if(check)assert.match(text,check);
      if(local)assert.equal(calls.length,before,line+' should stay local');
      if(expanded)assert.ok(calls.slice(before).some(x=>x.includes(expanded)),line+' expansion');
      console.log('PASS',runtimeId,line,calls.length-before,'model calls');
    };
    for(const blocked of ['/login','/MoDel another','/permissions','/logout'])await assert.rejects(sessions.prompt(id,blocked));
    if(runtimeId==='pi'){
      await turn('/session',{local:true,check:/Pi 会话/});
      await turn('/bpp-test flag',{expanded:'BRIDGE_SLASH_EXPANDED flag'});
      await turn('/skill:native-test',{expanded:'BRIDGE_SLASH_SKILL'});
    }
    if(runtimeId==='zcode'){
      await turn('/usage',{local:true,check:/ZCode 会话/});
      await turn('/goal',{local:true,check:/goal|目标/i});
      await turn('/bpp-test flag',{expanded:'BRIDGE_SLASH_EXPANDED flag'});
      await turn('/compact keep tests',{check:/Compacted|压缩/i});
      await turn('/goal verify fixture',{check:/SIMULATED_NATIVE_ANSWER/});
      await turn('/goal clear',{local:true,check:/goal|目标/i});
    }
    if(runtimeId==='opencode'){
      delay=1200;
      await turn('/review',{check:/SIMULATED_NATIVE_ANSWER/});
      await turn('/init',{check:/SIMULATED_NATIVE_ANSWER/});
      await turn('/goal verify fixture',{check:/SIMULATED_NATIVE_ANSWER/});
      delay=0;
    }
    if(runtimeId==='kimi')for(const cmd of ['status','usage','tasks','help'])await turn('/'+cmd,{local:true,check:/\S/});
    if(runtimeId==='claude'){
      await assert.rejects(sessions.prompt(id,'/usage'));
      await turn('/context',{local:true,check:/\S/});
    }
    if(runtimeId==='dsh'){
      await turn('/目标',{local:true,check:/\S/});
      await turn('/计划 off',{local:true,check:/\S/});
      await turn('/压缩',{local:true,check:/\S/});
    }
    if(runtimeId==='codex'){
      await turn('/skills',{local:true,check:/native-test/});
      await turn('/mcp',{local:true,check:/MCP/});
      await turn('/status',{local:true,check:/Codex/});
    }
    if(runtimeId==='antigravity')assert.ok(names.includes('native-test')&&!names.includes('usage'));
    await sessions.retireAdapter(id);
  }
}finally{await sessions.close();await gateway.close();await providers.close();await store.close();}
