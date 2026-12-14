import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {ECONOMY_DEFAULTS as defaults,cleanArguments,getRequestEconomy,rewriteRequest,replyEconomy,toolKind} from '../app/services/request-economy.mjs';
import {mergeStartupPreferences,normalizeStartupPreferences} from '../app/services/startup-preferences.mjs';
import {bridgePromptConfig,NATIVE_BATCH_RULES} from '../app/services/runtime-prompts.mjs';
import {Gateway} from '../app/services/gateway.mjs';
import {normalizeQoder,normalizeWorkbuddy,variantFor} from '../app/core/catalog.mjs';

const params={type:'object',required:['pattern'],properties:{pattern:{type:'string'},type:{type:'string',minLength:1},limit:{type:'number'}}};
const tool=(name,parameters=params)=>({type:'function',function:{name,parameters}});
const call=(id,name,args={})=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
function turn(name,i,content='ok',args={file_path:'a'}){
  const id='id'+i;
  return [{role:'assistant',content:null,tool_calls:[call(id,name,args)]},{role:'tool',tool_call_id:id,content}];
}
const chat=(messages,runtime='claude',patch={})=>rewriteRequest({messages},runtime,'chat',{...defaults,...patch});
const long='012345678\n'.repeat(6000);

test('settings merge independently, survive presets and reach each wire contract exactly once',()=>{
  assert.deepEqual(getRequestEconomy({}),defaults);
  let startup=mergeStartupPreferences(undefined,{requestEconomy:{batchRules:false,tail:91}},{explicit:true});
  startup=mergeStartupPreferences(startup,{preset:'warm',requestEconomy:{shape:false}},{explicit:true});
  assert.deepEqual(startup.requestEconomy,{batchRules:false,tail:91,shape:false});
  assert.deepEqual(normalizeStartupPreferences(startup).requestEconomy,{...defaults,...startup.requestEconomy});
  for(const runtime of ['claude','kimi','codex','dsh'])for(const batchRules of [true,false]){
    const {qoder:q,workbuddy:w}=bridgePromptConfig(runtime,{batchRules});
    for(const text of [q.system+q.decisionContract.full,q.system+q.decisionContract.continuation,q.nativeBatchRules,...Object.values(w.hostPrompts)]){
      assert.equal(text.split(NATIVE_BATCH_RULES).length-1,Number(batchRules));
    }
    assert.equal(w.nativeBatching,false);
    assert.match(w.hostPrompts.native,/handoff receipt is not the operation result/);
  }
});

test('single-call runs count consecutive assistant replies including mixed read/search and edit/write',()=>{
  for(const [runtime,names,group] of [['claude',['Read','Grep','Glob'],'read'],['kimi',['MultiEdit','NotebookEdit','Write'],'edit'],['codex',['apply_patch'],'edit'],['dsh',['grep','read'],'read']]){
    const messages=[];
    for(let i=1;i<=10;i++){
      messages.push(...turn(names[i%names.length],i));
      const result=chat(messages,runtime);
      assert.equal(result.nudge,i%3?null:group);
      if(i%3)continue;
      assert.match(result.body.messages.at(-1).content,new RegExp('last '+i+' responses'));
    }
    assert.equal(chat([...messages.slice(0,4),{role:'assistant',content:'stop'},...turn(names[0],11)],runtime).nudge,null);
    assert.equal(chat([{role:'assistant',tool_calls:[call('a',names[0]),call('b',names[0])]},...messages.slice(0,4)],runtime).nudge,null);
  }
  assert.equal(toolKind('codex','shell'),'other');
  assert.equal(toolKind('claude','PowerShell'),'cmd');
  assert.equal(toolKind('dsh','pwsh'),'cmd');
  assert.equal(chat([1,2,3].flatMap(i=>turn('Read',i)),'codex').nudge,null);
  assert.equal(chat(turn('TodoList',1),'kimi').nudge,'plan');
  assert.equal(chat(turn('TodoWrite',1),'claude',{nudges:false}).nudge,null);
  assert.equal(chat([{role:'assistant',tool_calls:[call('a','TodoWrite'),call('b','Read')]}]).nudge,null);
});

test('retry requires two errors and equal parsed arguments, and takes priority over a run',()=>{
  const a=turn('Grep',1,'[tool error] invalid',{pattern:'p',type:''});
  const b=turn('Grep',2,'Error: invalid',{type:'',pattern:'p'});
  assert.equal(chat([...turn('Read',0),...a,...b]).nudge,'retry');
  assert.equal(chat([...a,...turn('Grep',2,'ok',{type:'',pattern:'p'})]).nudge,null);
  assert.equal(chat([...a,...turn('Grep',2,'Error: invalid',{pattern:'p'})]).nudge,null);
  assert.equal(chat([...a,...b],'claude',{nudges:false}).nudge,null);
});

test('truncation is content-only and the prior request minus the nudge is the next prefix',()=>{
  const messages=[...turn('Read',1,long),...turn('Glob',2),...turn('Grep',3)];
  const first=chat(messages),second=chat([...messages,...turn('Read',4)]);
  assert.deepEqual(first.body.messages.slice(0,-1),second.body.messages.slice(0,messages.length));
  assert.deepEqual(first,chat(messages));
  assert.equal(messages[1].content,long);
  assert.equal(first.body.messages[1].content,long.slice(0,20000)+'[Bridge++ omitted 30000 characters (lines 2001–5000) from the middle of this 60000-character tool result. Read that line range or search for what you need.]\n'+long.slice(-10000));
  assert.deepEqual(first.truncated,{results:1,chars:30000});
  assert.deepEqual(chat(messages,'claude',{truncate:false}).truncated,{results:0,chars:0});
  assert.equal(chat(turn('Read',1,long.slice(0,50000))).truncated.results,0);
  assert.equal(chat([{role:'user',content:long}]).body.messages[0].content,long);
  const short=chat(turn('Read',1,'a\nb\nc\nd\n'),'claude',{threshold:6,head:2,tail:2});
  assert.match(short.body.messages[1].content,/^a\n\[Bridge\+\+ omitted 4 characters \(lines 2–3\).*\]\nd\n$/);
});

test('Anthropic and Responses keep original blocks, images and call IDs, with only the nudge at the tail',()=>{
  const image={type:'image',source:{data:'unchanged'}};
  const messages=[1,2].flatMap(i=>[
    {role:'assistant',content:[{type:'tool_use',id:String(i),name:'Read',input:{path:'x'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:String(i),is_error:true,content:[{type:'text',text:long},image]}]}
  ]);
  const a=rewriteRequest({messages},'claude','anthropic');
  assert.equal(a.nudge,'retry');
  assert.equal(a.body.messages.at(-1).content.at(-1).type,'text');
  assert.equal(a.body.messages.at(-1).content[0].content[1],image);
  assert.deepEqual(a.truncated,{results:2,chars:60000});
  const input=[1,2,3].flatMap(i=>[{type:'custom_tool_call',call_id:String(i),name:'apply_patch',input:'patch'},{type:'custom_tool_call_output',call_id:String(i),output:[{type:'input_text',text:long},image]}]);
  const b=rewriteRequest({input},'codex','responses');
  assert.equal(b.nudge,'edit');
  assert.equal(b.body.input.at(-1).type,'message');
  assert.equal(b.body.input.at(-1).role,'user');
  assert.equal(b.body.input[1].output[1],image);
  assert.deepEqual(b.truncated,{results:3,chars:90000});
  const follow=rewriteRequest({input:[...input,...input.slice(0,2)]},'codex','responses');
  assert.deepEqual(follow.body.input.slice(0,input.length),b.body.input.slice(0,-1));
});

test('a single very long line and a multi-block text result retain both ends and leave images alone',()=>{
  const text='a'.repeat(60000);
  const one=chat(turn('Read',1,text)).body.messages[1].content;
  assert.equal(one.split('\n')[0].length,20000);
  assert.equal(one.split('\n').at(-1).length,10000);
  assert.match(one,/lines 1–1/);
  const image={type:'image',source:{data:'unchanged'}};
  const result=chat(turn('Read',1,[{type:'text',text:long.slice(0,30000)},image,{type:'text',text:long.slice(30000)}]));
  assert.equal(result.truncated.results,1);
  const blocks=result.body.messages[1].content;
  assert.equal(blocks[1],image);
  assert.ok(blocks[0].text.startsWith(long.slice(0,20000)));
  assert.equal(blocks[2].text,long.slice(-10000));
});

test('only optional top-level empty strings and forbidden null values are removed',()=>{
  const schema={...params,properties:{...params.properties,keep:{type:['null','string']},alt:{anyOf:[{type:'string'},{type:'null'}]},one:{oneOf:[{type:'integer'},{type:'string'}]},requiredNull:{type:'string'}},required:['pattern','requiredNull']};
  const args={pattern:'',requiredNull:null,type:'',limit:null,keep:null,alt:null,one:null,unknown:null,nested:{type:'',limit:null},a:0,b:false,c:' '};
  const clean=cleanArguments(args,schema);
  assert.deepEqual(clean,{pattern:'',requiredNull:null,keep:null,alt:null,unknown:null,nested:args.nested,a:0,b:false,c:' '});
  assert.equal(cleanArguments(args,undefined),args);
  assert.equal(args.type,'');
});

test('shape describes this reply, including duplicate paths, patch targets and repetition after an error',()=>{
  const patch='*** Begin Patch\n*** Update File: a\n*** Add File: b\n*** End Patch';
  const messages=turn('apply_patch',1,'[tool error] invalid',{input:patch});
  const reply=replyEconomy({messages},'codex',defaults,chat(messages,'codex'),true);
  reply.accept({message:{tool_calls:[call('a','apply_patch',{input:patch}),call('b','apply_patch',{input:patch}),call('c','shell'),call('d','update_plan')]}});
  assert.deepEqual(reply.finish(),{calls:4,kinds:{read:0,search:0,edit:2,write:0,cmd:0,plan:1,other:1},editFiles:['a','b'],failedRepeat:true,nudge:null,truncated:{results:0,chars:0},sanitized:0});
});

test('interleaved SSE indices use each declared schema and track edits in dispatch order',()=>{
  const messages=turn('Edit',1,'Error: invalid',{file_path:'src/a',old_string:''});
  const schema={type:'object',required:['file_path','old_string'],properties:{file_path:{type:'string'},old_string:{type:'string'}}};
  const body={messages,tools:[tool('Edit',schema),tool('Write',{...schema,required:['file_path']})]};
  const reply=replyEconomy(body,'claude',defaults,chat(messages),true);
  const parts=[{index:0,id:'a',function:{name:'Edit',arguments:'{"file_path":'}},{index:1,id:'b',function:{name:'Write',arguments:'{"file_path":'}},
    {index:1,function:{arguments:'"src/b","old_string":""}'}},{index:0,function:{arguments:'"src/a","old_string":""}'}}];
  for(const part of parts)reply.accept({delta:{tool_calls:[part]}});
  const shape=reply.finish();
  for(const [i,expected] of [[0,{file_path:'src/a',old_string:''}],[1,{file_path:'src/b'}]]){
    assert.deepEqual(JSON.parse(parts.filter(p=>p.index===i).map(p=>p.function.arguments).join('')),expected);
  }
  assert.equal(shape.failedRepeat,true);
  assert.deepEqual(shape.editFiles,['src/a','src/b']);
  assert.equal(shape.kinds.edit,1);assert.equal(shape.kinds.write,1);assert.equal(shape.sanitized,1);
});

class Reply extends EventEmitter{
  text=''; headers={};
  setHeader(key,value){this.headers[key]=value;}
  writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);}
  write(text){this.text+=text;return true;}
  end(text=''){this.text+=text;this.writableEnded=true;}
}
async function run(runtime,source,route,body,settings={}){
  const model=source==='workbuddy'?normalizeWorkbuddy({id:'fixture',name:'Fixture',contextWindow:200000}):normalizeQoder({value:'fixture',displayName:'Fixture',context_config:{short:{token_count:200000}}});
  const selection={modelKey:model.key,identity:model.identity,contextTokens:200000,contextBudget:160000},variant=variantFor(model,selection);
  const gateway=new Gateway({root:'fixture',state:{preferences:{startup:{requestEconomy:settings}}}},{get:()=>model},{},{key:'key'});
  const lane=runtime+'/'+source+'/session/fixture/v1/',events=[];
  gateway.base='http://127.0.0.1:8000';
  gateway.bindings.set(runtime+'/'+source+'/fixture',{variantKey:runtime+'/'+source+'/'+variant.id,variant,model,selection});
  gateway.onUsage=(_,e)=>events.push(e);
  gateway.ensureWorker=async()=>({url:'https://worker.invalid',key:'fixture'});
  const submit=async(url,headers,data)=>{
    const res=new Reply();
    const req=Object.assign(Readable.from([Buffer.from(data)]),{method:'POST',url,headers:{host:'127.0.0.1:8000',...headers}});
    await gateway.route(req,res);
    assert.equal(res.status,200,res.text);
    return new Response(res.text,{status:res.status,headers:res.headers});
  };
  let sent;
  gateway.fetchGeneration=async(url,init)=>{
    if(url.startsWith(gateway.base))return submit(new URL(url).pathname,init.headers,init.body);
    sent=JSON.parse(init.body);
    const usage={prompt_tokens:10,completion_tokens:2};
    const c=call('tool1',sent.tools[0].function.name,{pattern:'x',type:'',limit:null});
    if(!sent.stream)return Response.json({choices:[{message:{role:'assistant',tool_calls:[c]},finish_reason:'tool_calls'}],usage});
    const raw=c.function.arguments;
    c.function.arguments=raw.slice(0,9);
    const frames=[{choices:[{delta:{tool_calls:[{index:0,...c}]}}]},{choices:[{delta:{tool_calls:[{index:0,function:{arguments:raw.slice(9)}}]}}]},{choices:[{delta:{},finish_reason:'tool_calls'}],usage}];
    return new Response(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  };
  try{
    const response=await submit('/'+lane+route,{authorization:'Bearer key'},JSON.stringify({model:variant.id,...body}));
    return {out:await response.json(),sent,shape:events.find(e=>e.type==='usage')?.data.shape};
  }finally{await gateway.close();}
}

test('real Gateway routes project sanitized calls and report once through both provider lanes',async()=>{
  for(const source of ['workbuddy','qoder']){
    const messages=[{role:'assistant',content:[{type:'tool_use',id:'a',name:'TodoWrite',input:{}}]},{role:'user',content:[{type:'tool_result',tool_use_id:'a',content:long},{type:'text',text:'Keep this user instruction'}]}];
    const a=await run('claude',source,'messages',{messages,tools:[{name:'Grep',input_schema:params}]});
    assert.deepEqual(a.out.content.at(-1).input,{pattern:'x'});
    assert.equal(a.sent.messages.at(-1).role,'user');
    assert.equal(a.sent.messages.at(-2).content,'Keep this user instruction');
    assert.equal(a.shape.nudge,'plan');assert.equal(a.shape.sanitized,2);
    assert.deepEqual(a.shape.truncated,{results:1,chars:30000});
    const b=await run('codex',source,'responses',{input:[{type:'function_call',call_id:'a',name:'update_plan',arguments:'{}'},{type:'function_call_output',call_id:'a',output:'ok'}],tools:[{type:'function',name:'update_plan',parameters:params}]});
    assert.deepEqual(JSON.parse(b.out.output.at(-1).arguments),{pattern:'x'});
    assert.equal(b.shape.kinds.plan,1);assert.equal(b.shape.nudge,'plan');assert.equal(b.shape.sanitized,2);
    for(const [runtime,name] of [['dsh','grep'],['kimi','Grep']]){
      const c=await run(runtime,source,'chat/completions',{tools:[tool(name)],messages:[1,2,3].flatMap(i=>turn(name,i))});
      assert.equal(c.shape.nudge,'read');assert.equal(c.shape.kinds.search,1);
      assert.equal(c.shape.sanitized,2);assert.equal(c.shape.calls,1);
      assert.equal(c.sent.messages.at(-1).role,'user');
      assert.deepEqual(JSON.parse(c.out.choices[0].message.tool_calls[0].function.arguments),{pattern:'x'});
    }
  }
});

test('sanitization and shape can be disabled independently and auxiliary usage carries no shape',async()=>{
  const body={messages:turn('Read',1),tools:[tool('Grep')]};
  const raw=await run('kimi','workbuddy','chat/completions',body,{sanitize:false});
  assert.equal(raw.shape.sanitized,0);
  assert.equal(JSON.parse(raw.out.choices[0].message.tool_calls[0].function.arguments).type,'');
  const clean=await run('kimi','workbuddy','chat/completions',body,{shape:false});
  assert.equal(clean.shape,undefined);
  assert.deepEqual(JSON.parse(clean.out.choices[0].message.tool_calls[0].function.arguments),{pattern:'x'});
  assert.equal((await run('kimi','workbuddy','chat/completions',{...body,tool_choice:'none'})).shape,undefined);
});
