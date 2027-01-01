import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {OpenCodeAdapter} from '../app/runtimes/opencode.mjs';
import {PiAdapter} from '../app/runtimes/pi.mjs';
import {ZCodeAdapter,zcodeGoal} from '../app/runtimes/zcode.mjs';
import {commandView,commandConflict} from '../app/services/slash-commands.mjs';

test('OpenCode ACP accepts command updates during session loading, never attributes them to Kimi',async()=>{
  const events=[],a=new OpenCodeAdapter({runtime:{id:'opencode'},session:{selection:{modelKey:'opencode:go:fixture'}},emit:async e=>events.push(e)});
  a.loading=true;a.nativeId='s';
  const update=sessionId=>a.message({method:'session/update',params:{sessionId,update:{sessionUpdate:'available_commands_update',
    availableCommands:[{name:'review'},{name:'opencode'},{name:'compact'},{name:'browser'},{name:'report'},{name:'model'}]}}});
  await update('other');assert.equal(events.length,0);
  await update('s');assert.equal(events[0].runtimeId,'opencode');
  assert.deepEqual(events[0].commands.map(c=>c.name),['compact','opencode','review']);
  assert.equal(events[0].commands[1].kind,'skill');
});

test('an early ACP command acknowledgement waits for the fresh session idle record and propagates interruption',async t=>{
  const dbPath=join(await mkdtemp(join(tmpdir(),'bpp-acp-test-')),'test.db');
  const db=new DatabaseSync(dbPath);t.after(()=>db.close());
  db.exec("CREATE TABLE session_v2(id TEXT, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT); INSERT INTO session_v2 VALUES('s',1,2,'succeeded'),('another',11,17,'succeeded')");
  const a=new OpenCodeAdapter({});Object.assign(a,{database:dbPath,commandInput:true,nativeId:'s',rpc:{}});
  const ack=Promise.resolve({stopReason:'end_turn'});
  let ended=false;
  const wait=(await a.commandCompletion('/review'))(ack).then(()=>{ended=true;});
  await delay(10);assert.equal(ended,false);
  db.exec("UPDATE session_v2 SET time_busy=4,time_idle=6 WHERE id='s'");
  await wait;assert.equal(ended,true);
  const failure=(await a.commandCompletion('/init'))(ack);
  db.exec("UPDATE session_v2 SET time_busy=8,time_idle=10,idle_outcome='failed' WHERE id='s'");
  await assert.rejects(failure,/没有成功完成/);
  const messages=[];a.emit=async e=>messages.push(e);
  await (await a.commandCompletion('/goal pause'))(ack);
  assert.match(messages[0].text,/暂停/);
  await (await a.commandCompletion('/compact'))(ack);
  assert.match(messages[1].text,/压缩/);
  await assert.rejects(a.commandCompletion('/goal'),/用法/);
  const interrupted=(await a.commandCompletion('/goal do work'))(ack);
  a.rpc.closedError=new Error('closed');await assert.rejects(interrupted,/closed/);
});

test('Pi local RPC commands and natively expanded templates stay separate',async()=>{
  const events=[],calls=[];
  const a=new PiAdapter({session:{selection:{modelKey:'openai:a'}},emit:async e=>events.push(e)});
  a.ready=true;
  a.request=async(type,fields)=>{
    calls.push([type,fields]);
    if(type==='get_commands')return {commands:[{name:'bridgepp-permissions',source:'extension'},{name:'skill:example',source:'skill'},{name:'demo',source:'prompt',sourceInfo:{path:'/private'}}]};
    if(type==='get_session_stats')return {sessionFile:'/private',totalMessages:4,tokens:{input:22,output:7}};
    if(type==='compact')return {tokensBefore:100,estimatedTokensAfter:20};
    return {disposition:'started'};
  };
  const v=await a.commands();
  assert.deepEqual(v.commands.map(r=>r.name),['compact','demo','session','skill:example']);
  assert.ok(commandConflict('pi','openai:a','bridgepp-permissions'));
  assert.equal((await a.executeCommand({name:'session'},'')).pending,false);
  assert.equal((await a.executeCommand({name:'compact'},'preserve edits')).pending,false);
  assert.equal((await a.executeCommand({name:'demo'},'a','/demo a')).pending,true);
  assert.deepEqual(calls.map(c=>c[0]),['get_commands','get_session_stats','compact','prompt']);
  assert.equal(calls[2][1].customInstructions,'preserve edits');assert.equal(calls[3][1].message,'/demo a');
  assert.ok(!JSON.stringify([events,v]).includes('/private'));
});

test('ZCode goal control turn cannot settle a target turn; command RPCs never become prompts',async()=>{
  const events=[],calls=[],active=[];
  const z=new ZCodeAdapter({session:{selection:{modelKey:'openai:x'}},permissionMode:'readonly',
    endpoint:{key:'fake-secret',setActive:on=>active.push(on)},emit:async e=>events.push(e)});
  z.ready=true;z.nativeId='s';z.availableCommands=[{name:'goal',inputHint:'/goal [args]'},{name:'site-deploy'},{name:'test-custom'},{name:'compact'}];
  const view=await z.commands();
  assert.deepEqual(view.commands.map(c=>c.name),['compact','goal','test-custom','usage']);
  assert.equal(view.commands[1].hint,'[args]');
  const event=(type,id,payload)=>z.message({method:'session/event',params:{sessionId:'s',turnId:id,type,payload}});
  z.rpc={request:async(method,params)=>{
    calls.push([method,params]);
    if(method==='session/goal'){
      await event('turn.started','control',{executionKind:'controlOnly',inputId:params.inputId});
      await event('turn.completed','control',{resultType:'success'});
      return {startedTurn:true,response:'Goal active'};
    }
    if(method==='session/compact')return {compact:{state:'accepted'}};
    return {sessionId:'s',modelRequestCount:3,outputTokens:5};
  }};
  assert.equal((await z.executeCommand({name:'goal'},'replace implement')).pending,true);
  assert.equal(events.some(e=>e.type==='turn-end'),false);
  await event('turn.started','run',{targetId:'goal1',inputId:'new-input'});
  await event('turn.completed','control',{resultType:'success'});
  await event('turn.completed','run',{inputId:'new-input',resultType:'success',response:'done'});
  assert.equal(events.filter(e=>e.type==='turn-end').length,1);
  assert.equal((await z.executeCommand({name:'usage'},'')).pending,false);
  assert.equal((await z.executeCommand({name:'compact'},'focus')).pending,true);
  await event('turn.started','compact1',{inputId:z.inputId});
  await event('turn.completed','compact1',{resultType:'success',inputId:z.inputId,response:'Compacted'});
  assert.deepEqual(calls.map(c=>c[0]),['session/goal','session/usage','session/compact']);
  assert.deepEqual(active,[true,false,true,false]);assert.equal(calls[2][1].instructions,'focus');
  assert.equal(calls[0][1].action,'replace');assert.equal(calls[0][1].objective,'implement');
  for(const action of ['show','pause','resume','clear'])assert.deepEqual(zcodeGoal(action),{action});
  assert.throws(()=>zcodeGoal('replace'),/目标/);
  assert.ok(!commandView('zcode','x',z.availableCommands).commands.some(c=>c.name==='site-deploy'));
});
