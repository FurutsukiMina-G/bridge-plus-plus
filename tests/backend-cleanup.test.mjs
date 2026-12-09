import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,readdir,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';
import {BridgeWorkers} from '../app/services/bridge-workers.mjs';

test('a committed deletion keeps pending cleanup and native ownership after the journal disappears',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-delete-plan-'));
  let store,manager;
  t.after(async()=>{await manager?.close();await store?.close();await rm(root,{recursive:true,force:true});});
  store=await new Store(root).open();
  const row={id:'fixture',runtimeId:'codex',nativeId:'fixture-thread',nativeHome:'bridge',projectId:'project',selection:{modelKey:'qoder:fixture'}};
  await store.mutate(state=>{state.sessions=[row];state.projects=[{id:'project',path:root}];});
  await store.event(row.id,{type:'user',text:'fixture'});
  await store.prepareSessionDeletion(row.id);
  const plan={id:row.id,runtimeId:row.runtimeId,nativeId:row.nativeId,nativeHome:row.nativeHome,source:'qoder',
    projectId:'project',projectPath:root,pending:['files','codex']};
  await store.removeSessions([row.id],[plan]);
  for(const file of [store.file,store.backupFile])assert.deepEqual(JSON.parse(await readFile(file,'utf8')).sessionCleanup,[plan]);
  assert.equal(store.snapshot().sessionCleanup,undefined);
  await unlink(join(root,'sessions',row.id+'.jsonl'));
  await store.completeSessionCleanup(row.id,['files']);
  await store.close();
  store=await new Store(root).open();
  assert.deepEqual(store.state.sessions,[]);
  assert.deepEqual(store.state.sessionCleanup,[{...plan,pending:['codex']}]);
  manager=new Sessions(store,null,null,[]);
  let attempts=0;
  manager.connectCodexDeletion=async()=>({deleteThread:async id=>{assert.equal(id,row.nativeId);if(++attempts===1)throw new Error('fixture unavailable');},close:async()=>{}});
  assert.equal((await manager.resumeSessionCleanup()).length,1);
  assert.deepEqual(store.state.sessionCleanup,[{...plan,pending:['codex']}]);
  assert.deepEqual(await manager.resumeSessionCleanup(),[]);
  assert.equal(attempts,2);
  assert.equal(store.state.sessionCleanup,undefined);
  await assert.rejects(access(join(root,'sessions',row.id+'.jsonl')),{code:'ENOENT'});
  assert.deepEqual(await manager.resumeSessionCleanup(),[]);
  assert.equal(attempts,2);
});

test('a metadata-only worker keeps its directory while alive and releases it on close',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-worker-close-'));
  const script=`
    const fs=require('node:fs/promises'),path=require('node:path'),dir=process.env.AWB_PROVIDER_DIR;
    process.stdin.resume();
    process.stdin.on('end',async()=>{
      await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'fixture.txt'),'fixture');
      process.on('message',message=>{if(message==='exit')process.disconnect();});
      console.log(JSON.stringify({type:'ready',url:'http://127.0.0.1:12600',key:'fixture'}));
    });
  `;
  const workers=new BridgeWorkers({node:{command:process.execPath,args:['-e'],env:{}},script,cwd:root,dataRoot:root,metadataOnly:true,catalog:()=>({revision:0})});
  t.after(async()=>{await workers.close();await rm(root,{recursive:true,force:true});});
  const entry=await workers.ensure('qoder','kimi'),parent=join(root,'providers','qoder','kimi');
  const [leaf]=await readdir(parent),dir=join(parent,leaf);
  assert.equal(await readFile(join(dir,'fixture.txt'),'utf8'),'fixture');
  const exited=once(entry.child,'close');entry.child.send('exit');await exited;
  await entry.directoryCleanup;
  await assert.rejects(access(dir),{code:'ENOENT'});
});

test('worker startup cleanup removes only directories with confirmed dead owners',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-worker-orphans-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const make=async row=>{
    const id=randomUUID(),dir=join(root,'providers','workbuddy','kimi',id);
    await mkdir(dir,{recursive:true});
    if(row)await writeFile(join(dir,'.bridgepp-worker.json'),JSON.stringify({kind:'bridgepp-worker',version:1,id,...row}));
    return dir;
  };
  const orphan=await make({pid:21,parentPid:22}),live=await make({pid:31,parentPid:32}),unclaimed=await make(null);
  const workers=new BridgeWorkers({dataRoot:root,metadataOnly:true,pidAlive:pid=>pid===31});
  await workers.sweepOrphanDirectories();
  await assert.rejects(access(orphan),{code:'ENOENT'});await access(live);await access(unclaimed);
});
