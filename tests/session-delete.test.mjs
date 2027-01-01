import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {Store} from '../app/core/store.mjs';
import {Sessions} from '../app/services/sessions.mjs';

const fixtureParent=resolve('.runtime/tests');
const row=(id,options={})=>({id,projectId:'main',runtimeId:'kimi',selection:{modelKey:'native'},status:'idle',...options});
const ok=(...deleted)=>({deleted,failed:[],warnings:[]});
const missing=async path=>assert.rejects(access(path),{code:'ENOENT'});
const dshId='session-11223344-1111-4111-8111-112233445566';

async function fixture(t,rows,options={}){
  await mkdir(fixtureParent,{recursive:true});
  const root=await mkdtemp(join(fixtureParent,'delete-sessions-'));
  const store=await new Store(root,{streamFlushMs:60000,publishStreamMs:60000}).open();
  await store.mutate(state=>{
    state.projects=[{id:'main',path:'D:\\Work\\Lab++'},{id:'other',path:'D:\\Work\\other project'}];
    state.sessions=rows;
  });
  const manager=new Sessions(store,null,null,[{id:'codex',executable:'fixture-codex'}],options);
  t.after(async()=>{
    await manager.close();await store.close();
    assert.equal(dirname(resolve(root)),fixtureParent);
    await rm(root,{recursive:true,force:true});
  });
  const write=async name=>{const path=join(root,name);await mkdir(dirname(path),{recursive:true});await writeFile(path,'fixture');return path;};
  const readCopies=async()=>{
    const primary=await readFile(store.file,'utf8');
    assert.equal(await readFile(store.backupFile,'utf8'),primary);
    return JSON.parse(primary).sessions.map(session=>session.id);
  };
  return {root,store,manager,write,readCopies};
}

test('single and batch deletion close the journal and drain both stream buffers before the index is saved',async t=>{
  const {store,manager,root,readCopies}=await fixture(t,[row('one'),row('two',{archived:true}),row('three')]);
  await store.event('one',{type:'user',text:'first'});
  store.publishStreamMs=0;
  await store.event('one',{type:'text',text:'journal buffer'});
  store.publishStreamMs=60000;
  await store.event('one',{type:'text',text:' and live buffer'});
  assert.equal(store.handles.size,1);
  assert.equal(store.streamBuffers.size,1);
  assert.equal(store.liveStreams.size,1);
  const journal=join(root,'sessions','one.jsonl'),handle=store.handles.get('one');
  const save=store.writeSnapshot.bind(store),writes=[];
  store.writeSnapshot=async(file,content)=>{
    if(!writes.length){
      assert.equal(store.handles.has('one'),false);
      assert.equal(handle.fd,-1);
      assert.match(await readFile(journal,'utf8'),/journal buffer and live buffer/);
    }
    writes.push(file);await save(file,content);
  };
  let changes=0;
  store.on('change',()=>changes++);
  assert.deepEqual(await manager.deleteSessions(['one']),ok('one'));
  assert.deepEqual(await readCopies(),['two','three']);
  assert.deepEqual(await manager.deleteSessions(['two','two','three']),ok('two','three'));
  assert.equal(changes,2);
  assert.deepEqual(writes,Array.from({length:5},()=>[store.backupFile,store.file]).flat());
  assert.deepEqual(await readCopies(),[]);
  assert.equal(store.liveStreams.size+store.streamBuffers.size+store.liveSequences.size,0);
  await store.flush();
  await missing(journal);
  await store.close();
  const reopened=await new Store(root).open();
  try{assert.deepEqual(reopened.state.sessions,[]);assert.deepEqual(await readCopies(),[]);}finally{await reopened.close();}
});

test('validation rejects the whole request and busy sessions are reported individually',async t=>{
  const {store,manager,readCopies}=await fixture(t,[row('run'),row('approval'),row('queue',{queue:[{id:'message'}]}),row('native'),row('settings',{selectionNext:{}}),row('command'),row('idle')]);
  manager.runs.set('run',{});
  manager.adapters.set('approval',{requests:new Map([['question',{}]]),close:async()=>{}});
  manager.external.set('native',{});
  manager.commandFlights.set('command',Promise.resolve());
  t.after(()=>{manager.runs.delete('run');});
  for(const invalid of [undefined,[],['idle',4],['idle','../escape'],Array(1001).fill('idle'),Array(1)]){
    await assert.rejects(manager.deleteSessions(invalid),/有效会话/);
  }
  assert.equal(store.state.sessions.length,7);
  const result=await manager.deleteSessions(['run','approval','queue','native','settings','command','missing','idle']);
  manager.runs.delete('run');
  assert.deepEqual(result,{
    deleted:['idle'],warnings:[],failed:[
      {id:'run',error:'会话正在运行，请先停止'},
      {id:'approval',error:'正在等待你的审批或回答'},
      {id:'queue',error:'还有排队消息，请先取回或发送'},
      {id:'native',error:'原生完整界面还开着，请先关闭'},
      {id:'settings',error:'会话有待应用的设置，请先处理'},
      {id:'command',error:'会话正在使用，请稍后重试'},
      {id:'missing',error:'会话不存在'}
    ]
  });
  assert.deepEqual(await readCopies(),['run','approval','queue','native','settings','command']);
});

test('the deletion lock blocks new requests and a concurrent save cannot restore removed rows',async t=>{
  const {store,manager,readCopies}=await fixture(t,[row('target'),row('other')]);
  const adapterClose=Promise.withResolvers(),closing=Promise.withResolvers();
  manager.adapters.set('target',{async close(){closing.resolve();await adapterClose.promise;}});
  const write=store.writeSnapshot.bind(store),writeGate=Promise.withResolvers(),writing=Promise.withResolvers();
  store.writeSnapshot=async(file,content)=>{
    if(file===store.file&&!writing.done){writing.done=true;writing.resolve();await writeGate.promise;}
    return write(file,content);
  };
  const deletion=manager.deleteSessions(['target']);
  try{
    await closing.promise;
    await assert.rejects(manager.rename('target','new title'),/正在删除/);
    await assert.rejects(manager.prompt('target','a new task'),/正在删除/);
    await assert.rejects(manager.commands('target'),/正在删除/);
    await assert.rejects(store.event('target',{type:'text',text:'late'}),/正在删除/);
    assert.throws(()=>store.events('target'),/正在删除/);
    assert.throws(()=>manager.claimNative('target'),/正在删除/);
    const duplicate=manager.deleteSessions(['target']);
    adapterClose.resolve();
    await writing.promise;
    const other=manager.rename('other','concurrent title');
    writeGate.resolve();
    assert.deepEqual(await deletion,ok('target'));
    assert.deepEqual(await duplicate,{deleted:[],failed:[{id:'target',error:'会话正在删除，请稍后重试'}],warnings:[]});
    await other;
    assert.deepEqual(await readCopies(),['other']);
    assert.match(await readFile(store.file,'utf8'),/concurrent title/);
  }finally{adapterClose.resolve();writeGate.resolve();await deletion;}
});

test('deletion only removes the selected session artifacts in the private workspace',async t=>{
  const {manager,write}=await fixture(t,[row('claude',{runtimeId:'claude'}),row('dsh',{runtimeId:'dsh',projectId:'other',nativeId:dshId}),row('kimi'),row('other')]);
  const removed=await Promise.all([
    'sessions/claude.jsonl','sessions/claude/output','media/sessions/claude/picture',
    'engines/claude-code/config/projects/D--Work-Lab--/claude.jsonl',
    'engines/claude-code/config/projects/D--Work-Lab--/claude/subagents/result',
    'engines/claude-code/config/session-env/claude/hook',
    `engines/dsh/sessions/--D-Work-other~0020project--/${dshId}/session.v4.jsonl.zstd`,
    `engines/dsh/storages/session_projcache/sessions/${dshId}.json`,
    'sessions/kimi/kimi-home/native-record','media/sessions/kimi/example'
  ].map(write));
  const preserved=await Promise.all([
    'sessions/other.jsonl','sessions/other/history','media/sessions/other/example',
    'engines/claude-code/config/projects/D--Work-Lab--/other.jsonl',
    'engines/claude-code/config/projects/another-project/claude.jsonl',
    `engines/dsh/sessions/--D-Work-Lab~002B~002B--/${dshId}/session.v4.jsonl.zstd`,
    'providers/qoder/reports/keep.json','AGENTS.md'
  ].map(write));
  assert.deepEqual(await manager.deleteSessions(['claude','dsh','kimi']),ok('claude','dsh','kimi'));
  await Promise.all(removed.map(missing));
  for(const path of preserved)assert.equal(await readFile(path,'utf8'),'fixture');
});

test('a running DSH host must be confirmed idle and stopped before private files are removed',async t=>{
  const {manager,store,write}=await fixture(t,[row('target',{runtimeId:'dsh',nativeId:dshId})]);
  const file=await write(`engines/dsh/sessions/--D-Work-Lab~002B~002B--/${dshId}/session.v4.jsonl.zstd`);
  const steps=[];
  let active=true;
  manager.dsh={origin:'fixture',async rpc(method,args){
    assert.deepEqual([method,args],['session/list',{_request:{}}]);
    return {items:[{sessionId:active?'another-native-session':dshId,running:active}]};
  },async close(){steps.push('host');assert.ok(store.session('target'));await access(file);}};
  let result=await manager.deleteSessions(['target']);
  assert.match(result.failed[0].error,/宿主还有会话/);
  await access(file);
  assert.deepEqual(steps,[]);
  active=false;
  manager.adapters.set('target',{async close(){steps.push('adapter');}});
  result=await manager.deleteSessions(['target']);
  assert.deepEqual(result,ok('target'));
  assert.deepEqual(steps,['adapter','host']);
  assert.equal(manager.dsh,null);
  await missing(file);
});

test('a supported DSH deletion API takes priority over stopping the host',async t=>{
  const {manager,store,write}=await fixture(t,[row('target',{runtimeId:'dsh',nativeId:dshId})]);
  const file=await write(`engines/dsh/sessions/--D-Work-Lab~002B~002B--/${dshId}/session.v4.jsonl.zstd`);
  const calls=[];
  manager.dsh={origin:'fixture',rpc:async()=>({items:[{sessionId:'other',running:true}]}),async close(){calls.push('close');},async deleteSession(id){
    assert.throws(()=>store.session('target'));
    calls.push(id);await rm(file);
  }};
  assert.deepEqual(await manager.deleteSessions(['target']),ok('target'));
  assert.deepEqual(calls,[dshId]);
  await missing(file);
});

test('Codex deletes only marked gateway threads with the official payload and warns on RPC failure',async t=>{
  const calls=[];
  const gateway=(id,source,nativeHome)=>row(id,{runtimeId:'codex',selection:{modelKey:source+':fixture'},nativeId:'thread-'+id,...nativeHome?{nativeHome}:{}});
  const {manager,root,readCopies,write}=await fixture(t,[gateway('good','qoder','bridge'),gateway('bad','workbuddy','bridge'),gateway('legacy','qoder'),row('official',{runtimeId:'codex',nativeId:'user-thread'}),row('antigravity',{runtimeId:'antigravity',nativeId:'user-thread'}),row('kimi',{nativeId:'user-thread'})],{
    createCodexDeletionClient(options){
      calls.push(options);
      return {async request(method,args){calls.push([method,args]);if(args.threadId==='thread-bad')throw new Error('synthetic transport error');},notify(method){calls.push(method);},async close(){calls.push('close');}};
    }
  });
  const untouched=await write('engines/codex/home/sessions/some-other-thread.jsonl');
  const result=await manager.deleteSessions(['good','bad','legacy','official','antigravity','kimi']);
  assert.deepEqual(result,{deleted:['good','bad','legacy','official','antigravity','kimi'],failed:[],warnings:[{id:'bad',warning:'Codex 网关线程删除失败'}]});
  const launch={executable:'fixture-codex',home:join(root,'engines','codex','home')};
  assert.deepEqual(calls,[launch,['initialize',{clientInfo:{name:'agent_workbench',title:'Bridge++',version:JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version},capabilities:{experimentalApi:false}}],
    'initialized',['thread/delete',{threadId:'thread-good'}],['thread/delete',{threadId:'thread-bad'}],'close']);
  assert.deepEqual(await readCopies(),[]);
  await access(untouched);
});

test('index save failure restores the backup and leaves the files available for retry',async t=>{
  const {manager,store,write,readCopies}=await fixture(t,[row('target')]);
  const file=await write('sessions/target/private-file');
  const writeIndex=store.writeSnapshot.bind(store);
  store.writeSnapshot=(path,content)=>path===store.file?Promise.reject(new Error('synthetic index failure')):writeIndex(path,content);
  const result=await manager.deleteSessions(['target']);
  assert.deepEqual(result,{deleted:[],failed:[{id:'target',error:'无法保存会话索引，请稍后重试'}],warnings:[]});
  assert.equal(store.session('target').id,'target');
  assert.deepEqual(await readCopies(),['target']);
  await access(file);
  store.writeSnapshot=writeIndex;
  assert.deepEqual(await manager.deleteSessions(['target']),ok('target'));
  await missing(file);
});

test('failed artifact removal warns, and an acknowledged residual log cannot restore the deleted index',async t=>{
  const {manager,store,root,write,readCopies}=await fixture(t,[row('target')]);
  const residual=await write('sessions/target.jsonl/file-inside-directory');
  const preserved=await write('elsewhere/keep');
  const link=join(root,'media/sessions/target');
  await mkdir(dirname(link),{recursive:true});
  await symlink(dirname(preserved),link,'junction');
  const result=await manager.deleteSessions(['target']);
  assert.deepEqual(result,{deleted:['target'],failed:[],warnings:[{id:'target',warning:'会话日志清理失败，会话媒体清理失败'}]});
  assert.deepEqual(await readCopies(),[]);
  await access(residual);
  await access(preserved);
  await store.close();
  const reopened=await new Store(root).open();
  try{assert.deepEqual(reopened.state.sessions,[]);assert.deepEqual(await readCopies(),[]);}finally{await reopened.close();}
  await write('sessions/untracked.jsonl');
  await assert.rejects(new Store(root).open(),/原始会话日志仍存在/);
});
