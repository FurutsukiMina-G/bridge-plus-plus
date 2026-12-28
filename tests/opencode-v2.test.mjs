import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {OpenCodeAdapter,openCodeSettings,openCodeEnvironment,openCodeQuestions,openCodeAnswer} from '../app/runtimes/opencode.mjs';
import {toolKind} from '../app/services/request-economy.mjs';

const options=()=>({
 model:{source:'opencode',tier:'go',id:'upstream',name:'Test',images:true,reasoning:['none','low','high']},
 session:{selection:{contextBudget:64000}},variant:{id:'bound-id',maxTokens:72000,contextWindow:128000},
 endpoint:{baseURL:'http://127.0.0.1:8646/fixture/v1',key:randomUUID()},permissionMode:'ask'
});

test('OpenCode v2 provider is pinned for both user turns and titles, and never persists credentials',()=>{
 const opts=options(),config=openCodeSettings(opts),provider=config.providers.bridgepp;
 assert.equal(config.model,'bridgepp/bound-id');assert.equal(config.agents.title.model,config.model);
 assert.equal(config.warming,false);assert.equal(config.update,'disable');assert.equal(config.share,'disabled');
 assert.deepEqual(config.policies,[{action:'provider.use',resource:'*',effect:'deny'},{action:'provider.use',resource:'bridgepp',effect:'allow'}]);
 assert.equal(provider.package,'@opencode/ai/providers/openai-compatible');
 assert.equal(provider.settings.baseURL,opts.endpoint.baseURL);
 assert.deepEqual(provider.env,['AWB_GATEWAY_KEY']);assert.ok(!JSON.stringify(config).includes(opts.endpoint.key));
 assert.deepEqual(provider.models['bound-id'].limit,{context:64000,output:64000});
 assert.deepEqual(provider.models['bound-id'].capabilities.input,['text','image']);
 assert.deepEqual(provider.models['bound-id'].capabilities.reasoning.effort,['low','high']);
 assert.equal(toolKind('opencode','shell'),'cmd');
});
test('native free sessions cannot be sent through the generic provider or get a Go key',()=>{
 const opts=options();
 opts.model={source:'opencode',tier:'free',id:'test-free'};
 assert.throws(()=>openCodeSettings(opts),/免费模型/);
 delete opts.endpoint;
 const config=openCodeSettings(opts);
 assert.equal(config.model,'opencode/test-free');
 assert.equal(config.agents.title.model,config.model);
 assert.deepEqual(config.providers.opencode.models['test-free'].limit,{context:64000,output:64000});
 assert.equal(config.policies.at(-1).resource,'opencode');
 const home=join(tmpdir(),'oc-'+randomUUID()),env=openCodeEnvironment(home);
 for(const key of ['HOME','USERPROFILE','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME'])assert.ok(env[key].startsWith(home));
 for(const key of ['OPENCODE_GO_API_KEY','OPENCODE_API_KEY','AWB_GATEWAY_KEY','ANTHROPIC_AUTH_TOKEN','OPENAI_API_KEY','OPENCODE_CONFIG_CONTENT'])assert.equal(env[key],undefined);
 assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG,'1');
 assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE,'1');
});
test('V2 permissions are native ordered rules and read-only excludes the shell and external directories',()=>{
 const opts=options(),rules=mode=>openCodeSettings({...opts,permissionMode:mode}).permissions;
 assert.deepEqual(rules('ask'),[{action:'*',resource:'*',effect:'ask'}]);
 assert.deepEqual(rules('auto'),[{action:'*',resource:'*',effect:'allow'}]);
 assert.equal(rules('readonly')[0].effect,'deny');assert.deepEqual(rules('readonly').filter(r=>r.effect==='allow').map(r=>r.action),['read','glob','grep']);
 assert.deepEqual(rules('readonly').at(-1),{action:'external_directory',resource:'*',effect:'deny'});
});
test('ACP v2 single, multi and typed answers refer to the right original native fields',()=>{
 const picks=[{const:'Blue',description:'B'},{const:'Green',description:'G'}];
 const params={mode:'form',message:'Questions',requestedSchema:{properties:{
   q0:{type:'string',title:'Color',description:'Pick a color',oneOf:picks},q0_custom:{type:'string'},
   q1:{type:'array',items:{oneOf:picks}},q1_custom:{type:'string'}
 }}};
 const questions=openCodeQuestions(params);
 assert.equal(questions.length,2);assert.equal(questions[0].question,'Pick a color');
 assert.equal(questions[1].multiSelect,true);assert.equal(questions[0].allowCustom,true);
 assert.deepEqual(openCodeAnswer(params,'approve',{items:[{id:'q0',selected:[],custom:'Red'},{id:'q1',selected:['Green','Blue'],custom:'Orange'}]}),{action:'accept',content:{q0_custom:'Red',q1:['Green','Blue'],q1_custom:'Orange'}});
 assert.deepEqual(openCodeAnswer(params,'reject',{items:[{id:'q0',selected:['Green']}]}),{action:'decline'});
});
test('ACP resumes exact sessions, checks the model and rejects an unexpected version before starting',async()=>{
 const client=new OpenCodeAdapter({...options(),project:{path:tmpdir()},saveNative:async id=>assert.equal(id,'stored')});
 client.session.nativeId='stored';
 const init={agentInfo:{name:'OpenCode',version:'2.6.7'},agentCapabilities:{sessionCapabilities:{resume:{}}}};
 const calls=[];client.rpc={request:async(method,args)=>{
   calls.push(method);
   if(method==='session/resume'){assert.equal(args.sessionId,'stored');return {sessionId:'stored',configOptions:[{id:'model',currentValue:'old',options:[{value:'bridgepp/bound-id'}]}]};}
   return {configOptions:[{id:'model',currentValue:args.value}]};
 }};
 await assert.rejects(client.openSession({agentInfo:{name:'OpenCode',version:'1.19.6'}}),/版本/);
 assert.equal(calls.length,0);await client.openSession(init);
 assert.deepEqual(calls,['session/resume','session/set_config_option']);
 client.rpc.request=async()=>({sessionId:'other'});await assert.rejects(client.openSession(init),/标识/);
 client.rpc.request=async()=>({sessionId:'stored'});await assert.rejects(client.openSession(init),/所选网关模型/);
});
