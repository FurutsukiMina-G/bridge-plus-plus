import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks,stripTypeScriptTypes} from 'node:module';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {bridgePromptConfig,NATIVE_BATCH_RULES} from '../app/services/runtime-prompts.mjs';
import {replyEconomy,ECONOMY_DEFAULTS} from '../app/services/request-economy.mjs';
import {SdkTransport} from '../bridges/workbuddy-bridge/src/sdk-transport.mjs';
import {HoldLane} from '../bridges/workbuddy-bridge/src/hold-lane.mjs';
import {hostToolTable} from '../bridges/workbuddy-bridge/src/hold-tools.mjs';
import {sseEvents} from '../bridges/workbuddy-bridge/src/protocol.mjs';

const src=new URL('../bridges/qoderbridge/src/',import.meta.url).href;
const hooks=registerHooks({
  resolve(specifier,context,next){
    if(context.parentURL?.startsWith(src)&&specifier.startsWith('./'))specifier=specifier.replace(/\.js$/,'.ts');
    return next(specifier,context);
  },
  load(url,context,next){
    if(!url.startsWith(src)||!url.endsWith('.ts'))return next(url,context);
    return {format:'module',source:stripTypeScriptTypes(readFileSync(new URL(url),'utf8'),{mode:'transform'}),shortCircuit:true};
  }
});
const {parseDecision,conversationPrompt}=await import(src+'compat.ts');
const {NativeLane}=await import(src+'native-lane.ts');
const {hostToolTable:qoderTools}=await import(src+'native-tools.ts');
hooks.deregister();

const tools=[{type:'function',function:{name:'Grep',parameters:{type:'object',properties:{pattern:{type:'string'},type:{type:'string',minLength:1},limit:{type:'integer'}},required:['pattern']}}}];
const original={pattern:'a',type:'',limit:null};
const body={model:'fixture',max_tokens:128,tools,messages:[{role:'user',content:'Search'}]};
const config=bridgePromptConfig('claude');
const clean={pattern:'a'};
function relay(parts){
  const economy=replyEconomy(body,'claude',ECONOMY_DEFAULTS,{nudge:null,truncated:{results:0,chars:0}},true);
  for(const choice of parts)economy.accept(choice);
  assert.equal(economy.finish().sanitized,2);
  const calls=parts.flatMap(c=>c.delta?.tool_calls??[]);
  assert.deepEqual(JSON.parse(calls.map(c=>c.function.arguments).join('')),clean);
  return {role:'assistant',content:null,tool_calls:calls.map(({index,...call})=>call)};
}

test('Qoder JSON validates the cleaned view before delivery on full and continuation requests',()=>{
  const request={...body,cleanArguments:config.qoder.cleanArguments};
  for(const historyMode of ['full','delta']){
    const prompt=conversationPrompt(request,{...config.qoder,historyMode});
    assert.equal((config.qoder.system+prompt).split(NATIVE_BATCH_RULES).length,2);
  }
  const text=JSON.stringify({kind:'tool_call',name:'Grep',arguments:original});
  assert.throws(()=>parseDecision(text,body),/schema/);
  const decision=parseDecision(text,request);
  relay([{delta:{tool_calls:[{function:{name:decision.name,arguments:JSON.stringify(decision.arguments)}}]}}]);
});

test('both native lanes match raw handler input and validate the cleaned call',()=>{
  for(const [Lane,makeTable,options] of [[NativeLane,qoderTools,config.qoder],[HoldLane,hostToolTable,config.workbuddy]]){
    const lane=new Lane(options);
    const session={table:makeTable(body),pendingHandlers:[]};
    const response={id:'r',announced:[{id:'a',name:'mcp__host__Grep'}],complete:new Map([['a',{input:original}]])};
    const {step}=lane.finishStep(session,response);
    assert.deepEqual(step.hostCalls,['a']);
    assert.deepEqual(step.calls[0].input,original);
    relay([{delta:{tool_calls:[{function:{name:'Grep',arguments:JSON.stringify(step.calls[0].input)}}]}}]);
    clearInterval(lane.timer);
  }
});

for(const native of [true,false])test('WorkBuddy '+(native?'replay':'decision')+' validates before dispatch and reuses the cleaned prefix without the nudge',async t=>{
  const runtime=await mkdtemp('tests/economy-');
  const received=[];
  const transport=new SdkTransport({...config.workbuddy,toolMode:native?'replay':'json',runtime,cliPath:process.execPath,decisionRetries:0,prewarmMs:0},
    {get:async()=>({uid:'fixture',domain:'test.invalid',accessToken:'fixture'})},{run:async function*({prompt}){
      received.push(prompt);
      yield {type:'system',subtype:'init',model:'fixture',session_id:'fixture',mcp_servers:native?[{name:'host',status:'connected'}]:[]};
      const content=native?[{type:'tool_use',id:'g',name:'mcp__host__Grep',input:original}]:[{type:'text',text:JSON.stringify({action:'tool_calls',calls:[{name:'Grep',arguments:original}]})}];
      yield {type:'assistant',message:{model:'fixture',content}};
      yield {type:'result',subtype:'success',is_error:false};
    }});
  t.after(async()=>{await transport.close();await rm(runtime,{recursive:true,force:true});});
  const send=async data=>{
    const response=await transport.chat(data,new AbortController().signal);
    const choices=[];
    for await(const data of sseEvents(response.body)){
      if(data==='[DONE]')continue;
      const frame=JSON.parse(data);
      assert.equal(frame.error,undefined);
      choices.push(...frame.choices);
    }
    return relay(choices);
  };
  const message=await send({...body,bridge_nudge:true,messages:[...body.messages,{role:'user',content:'[Bridge++] hint'}]});
  await send({...body,messages:[...body.messages,message,{role:'tool',tool_call_id:message.tool_calls[0].id,content:'ok'}]});
  assert.match(received[0],/Bridge\+\+/);
  assert.doesNotMatch(received[0],/Before issuing native host calls/);
  assert.match(received[1],/new-messages-only/);
  assert.doesNotMatch(received[1],/Bridge\+\+/);
});
