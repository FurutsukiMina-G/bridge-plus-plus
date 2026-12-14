import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,toolRequest,resultRequest,waitFor,model,credential} from './hold-fake.mjs';
import {exposedToolName,hostToolTable} from '../src/hold-tools.mjs';
import {hostToolAlias,nativeDecision} from '../src/native.mjs';
import {compileTools} from '../src/decision.mjs';
import {prepareRequest} from '../src/protocol.mjs';

test('unresolved bare host calls use complete argument deltas before an SDK retry, with local replay and result handoff',async t=>{
  const f=await fixture(t),names=['Read','Grep','Write'];
  const r=toolRequest(names.map(name=>({name,parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}})));
  const pending=f.infer(r);
  await waitFor(()=>f.sessions[0]?.prompts.length);
  const s=f.sessions[0],usage={input_tokens:9000,output_tokens:210};
  s.start(usage);
  const send=event=>s.emit({type:'stream_event',event});
  for(const [i,name] of names.entries()){
    send({type:'content_block_start',index:1,content_block:{id:'c'+i,type:'tool_use',name,input:{}}});
    for(const partial_json of ['', '{"path":"',name+' 文件"}'])send({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json}});
  }
  send({type:'message_delta',delta:{stop_reason:'tool_use'},usage});
  s.emit({type:'assistant',message:{model,content:[{type:'text',text:'Tool "Read" does not exist in the current tool set.'}]}});
  const first=await pending;
  assert.deepEqual(first.reply.calls,names.map((name,i)=>({id:'c'+i,name,arguments:JSON.stringify({path:name+' 文件'})})));
  assert.equal(first.reply.content,'');
  assert.equal(first.report.usageAccounting.attempts,1);
  assert.equal(s.closed,1);
  assert.equal((await f.infer(r)).report.local_response_replay,true);
  const follow=f.infer(resultRequest(r,first.reply,['first-result','second-result','third-result']));
  await waitFor(()=>f.sessions[1]?.prompts.length);
  assert.match(f.sessions[1].prompts[0].message.content,/third-result/);
  f.sessions[1].final('done');
  assert.equal((await follow).reply.content,'done');
});

test('mixed bare and MCP names preserve stream order, IDs and arguments when SDK block indexes repeat',async t=>{
  const f=await fixture(t),r=toolRequest(),pending=f.infer(r);
  await waitFor(()=>f.sessions[0]?.prompts.length);
  const s=f.sessions[0];s.start();
  for(const [id,name] of [['a','mcp__host__Read'],['b','Read']]){
    s.emit({type:'stream_event',event:{type:'content_block_start',index:1,content_block:{type:'tool_use',id,name,input:{}}}});
    s.emit({type:'stream_event',event:{type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:JSON.stringify({path:id})}}});
  }
  s.emit({type:'stream_event',event:{type:'message_delta',delta:{stop_reason:'tool_use'}}});
  assert.deepEqual((await pending).reply.calls.map(c=>[c.id,c.name,JSON.parse(c.arguments).path]),[['a','Read','a'],['b','Read','b']]);
});

test('bare names match exact host declarations only, while prefixed aliases remain valid',()=>{
  const long='VeryLongToolName'.repeat(5),r=toolRequest([{name:long},{name:'Read'}]);
  const alias=hostToolAlias(long),table=hostToolTable(r);
  assert.equal(exposedToolName(table,long).host,long);
  assert.equal(exposedToolName(table,'mcp__host__'+alias).host,long);
  for(const name of [alias,'read','mcp__other__Read','Bash']){
    assert.equal(exposedToolName(table,name),undefined);
    assert.throws(()=>nativeDecision({calls:[{name,id:'c',input:{}}],text:''},r,compileTools(r.tools)),/not a host function/);
  }
});

test('missing, undeclared or malformed bare input cannot become an executable stream-only call',async t=>{
  for(const [name,json] of [['Read','{"path":'],['Read','{}'],['read','{"path":"a"}']]){
    const f=await fixture(t),pending=f.infer(toolRequest());
    await waitFor(()=>f.sessions[0]?.prompts.length);
    const s=f.sessions[0];s.start();
    for(const event of [{type:'content_block_start',index:1,content_block:{type:'tool_use',id:'c',name,input:{}}},
      {type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:json}},
      {type:'message_delta',delta:{stop_reason:'tool_use'}}])s.emit({type:'stream_event',event});
    s.final('No host operation.');
    const {reply}=await pending;
    assert.equal(reply?.calls,undefined);
  }
});

const marker='[Old tool result content cleared]';
function withOldResult(){
  const r=toolRequest();
  r.messages.push({role:'assistant',content:null,tool_calls:[{id:'old',type:'function',function:{name:'Read',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'old',content:'large old content'});
  return r;
}

test('exact Claude marker in an old result preserves the pending MCP call and sends only new results',async t=>{
  const f=await fixture(t),r=withOldResult(),first=f.infer(r);
  await waitFor(()=>f.sessions[0]?.prompts.length);
  const s=f.sessions[0],handlers=await s.toolStep([{name:'mcp__host__Read',id:'later',input:{path:'next'}}]);
  const next=resultRequest(structuredClone(r),(await first).reply,['fresh']);
  next.messages[2].content=marker;
  const second=f.infer(next);
  assert.equal((await handlers[0]).content[0].text,'fresh');
  s.final('done');
  const {report}=await second;
  assert.equal(report.native.window,'results');
  assert.equal(report.sent_message_count,0);
  assert.equal(s.prompts.length,1);
  assert.equal(f.sessions.length,1);
  assert.equal(r.messages[2].content,'large old content');
});

test('changed IDs, lookalike text, restored results or changed user messages still rebuild',async t=>{
  for(const change of ['id','text','restore','user']){
    const f=await fixture(t),r=withOldResult();
    if(change==='restore')r.messages[2].content=marker;
    const p=f.infer(r);await waitFor(()=>f.sessions[0]?.prompts.length);
    f.sessions[0].final('first');await p;
    const next=structuredClone(r);
    next.messages[2].content=change==='text'?marker+' more':change==='restore'?'large old content':marker;
    if(change==='id')next.messages[2].tool_call_id='other';
    if(change==='user')next.messages[0].content=marker;
    next.messages.push({role:'user',content:'next'});
    const follow=f.infer(next);
    await waitFor(()=>f.sessions[1]?.prompts.length);
    f.sessions[1].final('done');
    assert.equal((await follow).report.native.rebuild_reason,'history_rewritten');
  }
});

test('WorkBuddy seeds the native window so its own compaction waits for a real overflow',async t=>{
  const f=await fixture(t),r=toolRequest();
  const info={id:model,publicModels:[{id:model,maxTokens:128000,reasoningEfforts:{}}]};
  const {upstream}=prepareRequest(r,info);
  for(const [i,window] of [1000000,undefined].entries()){
    const res=await f.transport.chat({...upstream,...window?{bridge_native_context_window:window}:{}},new AbortController().signal);
    await waitFor(()=>f.sessions[i]?.prompts.length);
    const s=f.sessions[i];
    assert.equal(s.options.env.CODEBUDDY_AUTO_COMPACT_WINDOW,'1000000');
    assert.equal(s.options.env.CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE,'100');
    assert.deepEqual(JSON.parse(s.options.extraArgs.settings),window?{autoCompactEnabled:false,contextWindow:window}:{autoCompactEnabled:false});
    s.final('done');assert.match(await res.text(),/\[DONE\]/);
  }
});
