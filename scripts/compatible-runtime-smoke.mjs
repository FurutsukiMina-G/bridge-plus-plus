import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {mkdir,writeFile,mkdtemp} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {discoverRuntimes,nativeNode} from '../app/services/runtime-paths.mjs';
import {withRuntimePermissions} from '../app/services/runtime-permissions.mjs';
import {OpenCodeAdapter} from '../app/runtimes/opencode.mjs';
import {KimiAcpAdapter} from '../app/runtimes/kimi-acp.mjs';
import {ClaudeAdapter} from '../app/runtimes/claude.mjs';
import {PiAdapter} from '../app/runtimes/pi.mjs';
import {CodexAdapter} from '../app/runtimes/codex.mjs';
import {DshHost} from '../app/services/dsh-host.mjs';
import {DshAdapter} from '../app/runtimes/dsh.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {CompatibleSources} from '../app/services/compatible-sources.mjs';
import {variantFor} from '../app/core/catalog.mjs';

const adapters={opencode:OpenCodeAdapter,pi:PiAdapter,kimi:KimiAcpAdapter,claude:ClaudeAdapter,codex:CodexAdapter,dsh:DshAdapter};
const requested=process.argv.slice(2);
const ids=requested.length?requested:Object.keys(adapters);
const preferences=Object.fromEntries(ids.map(id=>[id,{executable:process.env['AWB_'+id.toUpperCase()+'_EXE']}]));
const detected=await discoverRuntimes(preferences,{userData:process.env.AWB_SMOKE_ENVIRONMENTS});
await mkdir('.runtime',{recursive:true});
const root=await mkdtemp(resolve('.runtime/native-v27-'));
for(const id of ids){
  const Adapter=adapters[id],dir=join(root,id,'sessions',randomUUID()),project={path:join(dir,'project')},secret=randomUUID(),sessionId=randomUUID();
  await mkdir(project.path,{recursive:true});await writeFile(join(project.path,'sentinel.txt'),secret);
  const state={calls:0,approvals:0,tool:null,result:false,resumed:false};
  const server=createServer(async(req,res)=>{
    try{
      if(req.url==='/v1/models'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'fixture-only',context_window:128000,max_output_tokens:4096,supports_tool_calls:true}]}));return;}
      let text='';for await(const chunk of req)text+=chunk;
      const body=JSON.parse(text);
      assert.equal(body.model,'fixture-only');assert.equal(req.url,'/v1/chat/completions');
      state.calls++;if(state.calls>15)throw new Error('Unexpected retries');
      const toolResult=body.messages.find(m=>m.role==='tool'&&JSON.stringify(m).includes(secret));
      if(toolResult)state.result=true;
      let delta={role:'assistant',content:'LOCAL_OK'},finish='stop';
      if(body.tools?.length&&!toolResult&&!state.tool){
        const tools=body.tools.map(t=>t.function),tool=tools.find(t=>/^(read|read_file)$/i.test(t.name))??tools.find(t=>t.name==='exec_command');
        if(!tool)throw new Error('No read tool: '+tools.map(t=>t.name));
        const props=tool.parameters.properties,args={};
        for(const key of ['path','file_path','filePath','absolute_path'])if(props[key])args[key]=join(project.path,'sentinel.txt');
        if(tool.name==='exec_command'){args.cmd="Get-Content -LiteralPath 'sentinel.txt'";args.workdir=project.path;}
        state.tool=tool.name;finish='tool_calls';
        delta={role:'assistant',tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name:tool.name,arguments:JSON.stringify(args)}}]};
      }
      const frame={id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1770000000,model:body.model};
      if(body.stream){
        res.writeHead(200,{'content-type':'text/event-stream'});
        for(const [d,f] of [[delta,null],[{},finish]])res.write('data: '+JSON.stringify({...frame,choices:[{index:0,delta:d,finish_reason:f}]})+'\n\n');
        res.end('data: [DONE]\n\n');
      }else{res.setHeader('content-type','application/json');res.end(JSON.stringify({...frame,object:'chat.completion',choices:[{index:0,message:delta,finish_reason:finish}]}));}
    }catch(error){console.error(id,error.message);res.writeHead(400);res.end(JSON.stringify({error:{message:error.message}}));}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const compatible=await new CompatibleSources({directory:dir}).init();
  await compatible.configure('openai',{baseURL:'http://127.0.0.1:'+server.address().port+'/v1'});
  const [model]=await compatible.catalog('openai');
  const gateway=new Gateway({root:dir,state:{preferences:{}}},{get:()=>model,compatible},nativeNode());
  const selection={modelKey:model.key,identity:model.identity,contextTokens:model.contextMaximum},session={id:sessionId,title:'Local fixture',selection};
  const variant=variantFor(model,selection),endpoint=await gateway.register(model,variant,selection,id,sessionId);
  const [runtime]=await withRuntimePermissions(detected.filter(r=>r.id===id));
  const host=id==='dsh'?new DshHost({root:dir},runtime,{gateway}):null;
  let adapter,timer;
  try{
    assert.ok(runtime.executable,'Runtime missing');
    for(let i=0;i<2;i++){
      const previous=session.nativeId;
      const {promise,resolve:finish,reject}=Promise.withResolvers();
      const text=[];
      const emit=async event=>{
        if(event.type==='approval'){state.approvals++;await adapter.approve(event.approvalId,'approve');}
        if(event.type==='text')text.push(event.text);
        if(event.type==='error')console.error(id,event.text);
        if(event.type==='turn-end')finish(event);
      };
      adapter=new Adapter({dir,project,session,model,variant,endpoint,host,runtime,configDir:join(dir,'config'),permissionMode:'ask',emit,saveNative:async (nativeId,meta)=>{if(nativeId)session.nativeId=nativeId;Object.assign(session,meta);}});
      timer=setTimeout(()=>reject(new Error('Timed out')),75000);
      const end=await Promise.race([promise,adapter.prompt('Read sentinel.txt using the native read tool and reply LOCAL_OK').then(()=>promise)]);
      clearTimeout(timer);
      assert.equal(end.status,'completed',end.reason?.message);assert.ok(text.join('').includes('LOCAL_OK'),'No text');
      assert.ok(session.nativeId);assert.ok(state.result,'No native read result');
      if(previous){assert.equal(previous,session.nativeId);state.resumed=true;}
      await adapter.close();
    }
    if(id==='pi')assert.ok(state.approvals);
    console.log('PASS',id,state);
  }catch(error){console.error('FAIL',id,state,error.message?.slice(0,700));process.exitCode=1;}
  finally{clearTimeout(timer);await adapter?.close().catch(()=>{});await host?.close();await gateway.close();server.closeAllConnections();server.close();}
}
