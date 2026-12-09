import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Gateway} from '../app/services/gateway.mjs';
import {ModelServiceServer} from '../app/services/model-service-server.mjs';
import {normalizeWorkbuddy,variantFor} from '../app/core/catalog.mjs';
import {feedbackMethods} from '../app/services/feedback-export.mjs';

function request(url,headers,body){
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{url,headers,method:'POST'});
}
class Reply extends EventEmitter{
  setHeader(){}
  writeHead(status){this.statusCode=status;}
  end(text){this.body=text;this.writableFinished=true;this.emit('finish');this.emit('close');}
}

test('Claude review errors and length preserve the wire result without changing main turn state',async()=>{
  const events=[],success=[],model=normalizeWorkbuddy({id:'fixture',name:'Fixture',contextWindow:200000});
  const selection={modelKey:model.key,identity:model.identity,contextTokens:200000},variant=variantFor(model,selection);
  const gateway=new Gateway({root:'fixture'},{get:()=>model},{},{key:'fixture-key'});
  const lane='claude/workbuddy',sessionId='fixture-session',body={model:variant.id,messages:[{role:'user',content:'fixture'}]};
  gateway.bindings.set(`${lane}/${sessionId}`,{variantKey:`${lane}/${variant.id}`,variant,model,selection});
  gateway.requestContext=()=> 'fixture-turn';
  gateway.ensureWorker=async()=>({url:'http://fixture.invalid',key:'fixture-worker'});
  gateway.onUsage=(_id,event)=>events.push(event);
  gateway.onSuccess=()=>success.push(true);
  const busy={error:{code:'sessions_busy',message:'fixture full',automatic_retry:false}};
  const limited={choices:[{finish_reason:'length',message:{content:'fixture'}}],usage:{completion_tokens:2}};
  const requestId='11111111-1111-4111-8111-111111111111';
  const send=async(fixture,status,review)=>{
    const headers={host:'127.0.0.1:8647',authorization:'Bearer fixture-key',...(review?{'x-bridge-review':'1','x-bridge-auxiliary':'1'}:{})};
    gateway.fetchGeneration=async()=>Response.json(fixture,{status,headers:{'x-request-id':requestId}});
    const res=new Reply();
    await gateway.route(request(`/${lane}/session/${sessionId}/v1/chat/completions`,headers,body),res);
    assert.equal(res.statusCode,status);
    assert.equal(JSON.parse(res.body).error?.code,fixture.error?.code);
  };
  await send(busy,503,true);
  await send(limited,200,true);
  assert.equal(events.some(event=>event.fatal||event.name==='gateway/output-limit'),false);
  assert.ok(events.some(event=>event.code==='sessions_busy'&&event.auxiliary===true));
  assert.ok(events.some(event=>event.type==='usage'&&event.data.request_kind==='bridge_review'));
  assert.ok(events.some(event=>event.name==='gateway/report-request'&&event.requestId===requestId));
  assert.equal(success.length,0);
  events.length=0;
  await send(busy,503,false);
  await send(limited,200,false);
  assert.ok(events.some(event=>event.fatal&&event.code==='sessions_busy'));
  assert.ok(events.some(event=>event.name==='gateway/output-limit'));
  assert.equal(success.length,1);
});

test('a failed request log cannot leave the service request active',async()=>{
  let logAttempts=0,published;
  const store={root:'fixture',key:'fixture-key',definition:{id:'workbuddy',source:'workbuddy',name:'Fixture'},
    settings:{port:8647,defaultProfile:'kimi'},read:async(_file,fallback)=>published??fallback,
    write:async(_file,value)=>{published=structuredClone(value);},requestLog:async()=>{logAttempts++;throw Object.assign(new Error('fixture disk unavailable'),{code:'EIO'});}};
  const service=new ModelServiceServer(store,{get:()=>null},{});
  await service.loadModels([],false);
  const res=new Reply(),headers={host:'127.0.0.1:8647',authorization:'Bearer fixture-key'};
  await service.route(request('/v1/chat/completions',headers,{model:'fixture-missing'}),res);
  await Promise.allSettled(service.records);
  assert.equal(res.statusCode,404);
  assert.equal(logAttempts,1);
  assert.equal(service.inflight.size,0);
  assert.equal(service.requestStats.total,1);
  assert.equal(published.requests.logError.code,'EIO');
});

test('feedback omits overlapping foreign and unattributed bridge reports',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-feedback-ownership-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const at='2026-01-01T01:00:00.000Z',reports=join(root,'providers','qoder','codex','reports');
  await mkdir(reports,{recursive:true});
  const bridgeRow=(requestId,message)=>({at,requestId,outcome:'failed',error:{code:'fixture_failure',message}});
  const rows=[bridgeRow('ours','owned fixture diagnostic'),bridgeRow('other','parallel fixture diagnostic'),bridgeRow(undefined,'legacy unknown diagnostic')];
  await writeFile(join(reports,'fixture.ndjson'),rows.map(row=>JSON.stringify(row)).join('\n'));
  const events=[{type:'user',at,turnId:'fixture-turn',data:{request_id:'other'}},
    {type:'native-event',source:'gateway',name:'gateway/report-request',requestId:'ours',at,turnId:'fixture-turn'},
    {type:'turn-end',status:'completed',at,turnId:'fixture-turn'}];
  const session={id:'fixture',projectId:'fixture',runtimeId:'codex',status:'completed',selection:{modelKey:'qoder:fixture'}};
  const methods=feedbackMethods(()=>({root,session:()=>session,events:async()=>events,project:()=>({path:root})}));
  const preview=await methods['feedback:preview']({sessionId:'fixture'});
  assert.equal(preview.errors.total,1);
});
