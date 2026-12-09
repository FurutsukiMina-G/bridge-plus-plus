import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DshAdapter} from '../app/runtimes/dsh.mjs';
import {KimiAcpAdapter} from '../app/runtimes/kimi-acp.mjs';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {MediaService} from '../app/services/media.mjs';
import {normalizeWorkbuddy} from '../app/core/catalog.mjs';
import {queuedBatch} from '../app/services/session-input.mjs';

test('DSH closes the main turn and returns a steer without matching native admission',async()=>{
  const events=[],adapter=new DshAdapter({host:{on(){},rpc:async(method)=>{
    if(method==='session/prompt')throw new Error('fixture connection lost');
    return {items:[{sessionId:'native-fixture',projections:{values:{inbox:{'next-turn':[{id:'other',source:{rpcId:'other-request'}}]}}}}]};
  }},session:{},emit:async event=>events.push(event)});
  adapter.nativeId='native-fixture';adapter.running=true;
  await assert.rejects(adapter.steer('fixture text',[],'steer-fixture'),{nativeAdmissionUnknown:true});
  await adapter.handleEvent({seq:1,type:'turn/end',data:{reason:{kind:'completed'}}});
  assert.equal(adapter.running,false);
  assert.equal(events.at(-1).nativeCarry,undefined);
  assert.equal(events.at(-1).status,'completed');
  assert.ok(events.some(event=>event.type==='steer-state'&&event.steerId==='steer-fixture'&&event.state==='failed'&&event.manual===true));
});

test('DSH recovers positive admission from the native inbox by request ID',async()=>{
  const events=[],adapter=new DshAdapter({host:{on(){},rpc:async(method)=>{
    if(method==='session/prompt')throw new Error('fixture connection lost');
    return {items:[{sessionId:'native-fixture',projections:{values:{inbox:{'next-turn':[{id:'item-fixture',source:{rpcId:'steer-fixture'}}]}}}}]};
  }},session:{},emit:async event=>events.push(event)});
  adapter.nativeId='native-fixture';adapter.running=true;
  await assert.rejects(adapter.steer('fixture text',[],'steer-fixture'),{nativeAdmissionUnknown:true});
  await adapter.handleEvent({seq:1,type:'turn/end',data:{reason:{kind:'completed'}}});
  assert.deepEqual(events.at(-1).nativeCarry,['steer-fixture']);
  assert.equal(adapter.steers.get('steer-fixture').itemId,'item-fixture');
});

test('an unconfirmed DSH steer retained for manual recovery never auto-dispatches',()=>{
  const manual={id:'held',text:'fixture',attachments:[],manual:true},queued={id:'queued',text:'fixture',attachments:[]};
  assert.deepEqual(queuedBatch({runtimeId:'dsh',queue:[manual,queued]}),[queued]);
});

const wait=async fn=>{for(let i=0;i<400;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('fixture timed out');};
async function kimiFixture(t,{useFiles=false}={}){
  const root=await mkdtemp(join(tmpdir(),'bpp-admission-')),requests=[];
  let store,manager;
  t.after(async()=>{await manager?.close();await store?.close();await rm(root,{recursive:true,force:true});});
  store=await new Store(root).open();
  await store.mutate(s=>{s.projects=[{id:'fixture',path:root}];});
  class FixtureKimi extends KimiAcpAdapter{
    async start(){
      this.nativeId='native-fixture';this.ready=true;this.promptCapabilities={image:true};
      this.rpc={request:async(method,args)=>{assert.equal(method,'session/prompt');return new Promise((resolve,reject)=>requests.push({args,resolve,reject}));},close:async()=>{}};
    }
  }
  const model=normalizeWorkbuddy({id:'fixture',name:'Fixture',contextWindow:200000});
  const media=useFiles?await new MediaService(store).init():null;
  const gateway={register:async()=>({key:'fixture'})},runtime={id:'kimi',installed:true};
  manager=new Sessions(store,{get:()=>model},gateway,[runtime],{constructors:{kimi:FixtureKimi},media,capabilities:async()=>({image:{allowed:true,mimes:['image/png']}})});
  manager.dsh={close:async()=>{}};
  const session=await manager.create({projectId:'fixture',runtimeId:'kimi',selection:{modelKey:model.key,identity:model.identity,contextTokens:200000}});
  await manager.prompt(session.id,'first');
  const attachment=await media?.stage({projectId:'fixture',name:'fixture.png',data:Buffer.from([137,80,78,71,13,10,26,10])});
  const queued=await manager.prompt(session.id,'queued',attachment?[attachment.id]:[],{delivery:'queue'});
  requests[0].resolve({stopReason:'end_turn'});
  await wait(()=>requests.length===2&&!manager.draining.has(session.id));
  return {manager,media,session,requests,attachment,queued};
}

for(const admission of ['accepted','rejected','unknown'])test(`Kimi keeps the queue entry until native admission is ${admission}`,async t=>{
  const {manager,session,requests,queued}=await kimiFixture(t);
  assert.equal(session.queue[0]?.id,queued.id);
  assert.equal(session.queueDispatch.state,'submitted');
  if(admission==='accepted')requests[1].resolve({stopReason:'end_turn'});
  else requests[1].reject(Object.assign(new Error('fixture failure'),admission==='rejected'?{rpcRejected:true}:{}));
  await wait(()=>!manager.runs.has(session.id));
  if(admission==='accepted')assert.equal(session.queue.length,0);
  else assert.equal(session.queue[0].id,queued.id);
  if(admission==='unknown'){
    assert.equal(session.queueDispatch.state,'unknown');
    await assert.rejects(manager.dequeue(session.id,queued.id),/原生接收状态尚未确认/);
  }else assert.equal(session.queueDispatch,undefined);
});

test('Kimi native rejection returns a queued attachment to staging',async t=>{
  const {manager,media,session,requests,attachment,queued}=await kimiFixture(t,{useFiles:true});
  assert.equal(session.queue[0]?.id,queued.id);
  requests[1].reject(Object.assign(new Error('fixture failure'),{rpcRejected:true}));
  await wait(()=>!manager.runs.has(session.id));
  assert.equal(session.queueDispatch,undefined);
  assert.equal(media.entries.get(attachment.id).sessionId,undefined);
  assert.equal((await manager.dequeue(session.id,queued.id)).attachments[0].id,attachment.id);
});

test('Kimi rejection restages the exact attachment claims before clearing the dispatch',async()=>{
  const attachment={id:'fixture-attachment',sessionId:'fixture-session'};
  const session={queue:[{id:'queue-fixture',attachments:[attachment]}],mediaAttachments:[attachment],queueDispatch:{turnId:'turn-fixture',state:'submitted'}};
  const run={id:'turn-fixture',fromQueue:['queue-fixture'],queueAttachments:[attachment]};
  const store={mutate:async fn=>fn()},media={restage:async claims=>{
    assert.deepEqual(claims,[attachment]);
    assert.equal(session.queueDispatch.turnId,run.id);
  }};
  await Sessions.prototype.settleQueueAdmission.call({store,media},session,run,'rejected');
  assert.equal(session.queueDispatch,undefined);
  assert.equal(session.queue[0].id,'queue-fixture');
  assert.deepEqual(session.mediaAttachments,[]);
});
