import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {openCodeGoMessages} from '../app/services/prompt-filters.mjs';
import {openCodeSettings} from '../app/runtimes/opencode.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {CompatibleSources,compatibleModel} from '../app/services/compatible-sources.mjs';
import {GO_BASE} from '../app/services/opencode-login.mjs';
import {variantFor} from '../app/core/catalog.mjs';

function fixture(){
 const raw={id:'sample-v2',name:'Sample V2',type:'chat',api:{'chat-completions':{base_url:GO_BASE}},limit:{context:100000,output:4000}};
 const model=compatibleModel(raw,'go',GO_BASE);
 const selection={modelKey:model.key,identity:model.identity,contextTokens:model.contextMaximum},variant=variantFor(model,selection);
 const header='You are an AI agent running in OpenCode, a coding agent harness. Test.\n\n# Your Model\n';
 const trailer='\n# Code Mode\n\nTool catalog and runtime rules.';
 const local=header+'- Name: '+model.name+'\n- Provider ID: bridgepp\n- Model ID: '+variant.id+trailer;
 const upstream=header+'- Name: '+raw.name+'\n- Provider ID: opencode-go\n- Model ID: '+raw.id+trailer;
 const binding={model,variant,selection,runtimeId:'opencode'};
 return {model,variant,selection,local,upstream,binding};
}

test('render only the confirmed OpenCode model metadata, preserving all other context and caller data',()=>{
 const {local,upstream,binding}=fixture();
 const input=[{role:'system',content:local,extra:'keep'},...['user','assistant','tool','system'].map(role=>({role,content:local}))];
 const clone=structuredClone(input),output=openCodeGoMessages(input,binding);
 assert.deepEqual(input,clone);
 assert.deepEqual(output[0],{...input[0],content:upstream});
 assert.deepEqual(output.slice(1),input.slice(1));
 assert.equal(openCodeGoMessages(output,binding),output);
});

test('fail closed for non-Go routes, non-native text, stale aliases, edited labels and repeated headings',()=>{
 const {local,binding}=fixture(),input=[{role:'system',content:local}];
 for(const patch of [{runtimeId:'pi'},{model:{...binding.model,tier:'free'}},{model:{...binding.model,source:'openai'}},
   {variant:{...binding.variant,identity:'older'}},{variant:{...binding.variant,modelKey:'opencode:go:other'}},
   {model:{...binding.model,raw:{...binding.model.raw,id:'other'}}},{model:{...binding.model,name:'custom label'}}]){
   assert.equal(openCodeGoMessages(input,{...binding,...patch}),input);
 }
 for(const content of ['custom\n'+local,local.replace('bridgepp','another'),local+'\n# Your Model\n',local.replace('# Code Mode','# Unknown'),[{type:'text',text:local}]]){
   const messages=[{role:'system',content}];assert.equal(openCodeGoMessages(messages,binding),messages);
 }
 for(const role of ['user','assistant','tool','developer']){
   const messages=[{role,content:local}];assert.equal(openCodeGoMessages(messages,binding),messages);
 }
});

test('only the integrated Go runtime suppresses a duplicate title request without enabling warming',()=>{
 const {model,selection,variant}=fixture();
 const settings=patch=>openCodeSettings({session:{selection},variant,endpoint:{baseURL:'http://127.0.0.1:1/v1'},model:{...model,...patch}});
 assert.equal(settings({}).agents.title.disabled,true);
 assert.equal(settings({}).agents.title.model,settings({}).model);
 assert.equal(settings({}).warming,false);
 for(const source of ['openai','workbuddy','qoder'])assert.equal(settings({source}).agents.title.disabled,undefined);
 const free=openCodeSettings({model:{id:'sample-free',source:'opencode',tier:'free'},session:{selection}});
 assert.equal(free.agents.title.disabled,undefined);
});

test('new gateway ports keep the same Go session and tool prefix, and distinct workspaces do not share a key',async()=>{
 const {model,selection,variant,local,upstream}=fixture(),requests=[],root=await mkdtemp(join(tmpdir(),'oc-cache-'));
 const compatible=await new CompatibleSources({directory:root,env:{OPENCODE_GO_API_KEY:'qa-only'},fetchImpl:async(url,init)=>{
   assert.equal(url,GO_BASE+'/chat/completions');
   requests.push({session:init.headers['x-opencode-session'],body:JSON.parse(init.body)});
   return Response.json({choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1024,completion_tokens:2,prompt_tokens_details:{cached_tokens:768}}});
 }}).init();
 const tools=[{type:'function',function:{name:'read',parameters:{type:'object',properties:{path:{type:'string'}}}}}];
 const messages=[{role:'system',content:local},{role:'user',content:'Read the fixture'}];
 const first=randomUUID(),second=randomUUID();
 const post=async(sessionId,history,declared=tools)=>{
   const gateway=new Gateway({root,state:{preferences:{}}},{compatible,get:()=>model},{});
   try{
     const endpoint=await gateway.register(model,variant,selection,'opencode',sessionId);
     const response=await fetch(endpoint.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+endpoint.key},body:JSON.stringify({model:variant.id,messages:history,tools:declared})});
     assert.equal(response.status,200);await response.json();
   }finally{await gateway.close();}
 };
 await post(first,messages);
 await post(first,[...messages,{role:'assistant',content:'OK'},{role:'user',content:'Continue'}]);
 await post(second,messages);await post(first,messages,[]);
 assert.ok(requests[0].session);assert.equal(requests[0].session,requests[1].session);assert.notEqual(requests[0].session,requests[2].session);
 assert.equal(requests[0].body.model,model.id);assert.equal(requests[0].body.messages[0].content,upstream);
 assert.deepEqual(requests[1].body.messages.slice(0,2),requests[0].body.messages);
 assert.deepEqual(requests[0].body.tools,tools);assert.deepEqual(requests[1].body.tools,tools);
 assert.equal(requests[3].body.messages[0].content,local);
});
