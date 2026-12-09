import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,access,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,win32} from 'node:path';
import {serviceControl,netstatOwns,markFreshUserData} from '../app/service-control.mjs';
import {ModelServices} from '../app/services/model-services.mjs';
import {ModelServiceStore} from '../app/services/model-service-store.mjs';
import {hiddenLauncher,scheduledServiceXml} from '../app/services/model-service-system.mjs';
import {serviceProof} from '../app/services/model-service-proof.mjs';

async function root(){await mkdir('.runtime/tests',{recursive:true});return mkdtemp(resolve('.runtime/tests/service-control-'));}
async function fixture(t){const userData=await root(),directory=join(userData,'model-services','qoder'),key='a'.repeat(64),state={kind:'bridgepp-model-service',id:'qoder',status:'running',pid:9876,instanceId:'fixture-instance',baseURL:'http://127.0.0.1:8646'};await mkdir(directory,{recursive:true});await writeFile(join(directory,'status.json'),JSON.stringify(state));await writeFile(join(directory,'service-key'),key);return {userData,directory,key,state};}
const exists=async path=>{try{await access(path);return true;}catch{return false;}};

test('legacy netstat verification stops only the matching listener and writes a resume marker',async t=>{
 const f=await fixture(t),requests=[],netstat=await readFile('tests/fixtures/windows-zh-CN/netstat-ano-tcp.txt','utf8');assert.equal(netstatOwns(netstat,8646,9876),true);assert.equal(netstatOwns(netstat,8646,1234),false);
 const execute=async(command,args)=>{assert.equal(command,'netstat.exe');return {stdout:netstat};},fetchImpl=async(url,options)=>{requests.push({url,options});if(url.includes('/_bridge/identify'))return new Response('{}',{status:404});assert.equal(url,f.state.baseURL+'/_bridge/stop');assert.equal(options.headers.authorization,'Bearer '+f.key);await writeFile(join(f.directory,'status.json'),JSON.stringify({...f.state,status:'stopped'}));return new Response('{}',{status:200});};
 assert.equal(await serviceControl(['stop-for-upgrade'],{userData:f.userData,execute,fetchImpl,pidAlive:()=>true}),0);assert.equal(requests.length,2);assert.equal(requests[0].options.headers,undefined);assert.equal(typeof JSON.parse(await readFile(join(f.directory,'resume-after-install.json'),'utf8')).at,'string');
});

test('unverified identity never receives Bearer or creates a resume marker',async t=>{
 const f=await fixture(t);const fetchImpl=async(url,options)=>{assert.equal(url.includes('/_bridge/stop'),false);return new Response(JSON.stringify({kind:'bridgepp-model-service',id:'qoder',instanceId:f.state.instanceId,pid:f.state.pid,baseURL:f.state.baseURL,proof:'0'.repeat(64)}),{status:200});};
 assert.equal(await serviceControl(['stop-for-upgrade'],{userData:f.userData,fetchImpl,execute:async()=>assert.fail('wrong proofs must not fall back'),pidAlive:()=>true}),0);assert.equal(await exists(join(f.directory,'resume-after-install.json')),false);
});

test('uninstall verifies the scheduled action and the actual launcher before deletion',{skip:process.platform!=='win32'},async t=>{
 const installDir='D:\\Apps\\Bridge Fixture & Lab',foreignDir=installDir+' Other';
 const fixtureCases=[
   {name:'own installation',deletes:true},
   {name:'own installation with a deletion-ineligible data path',shortRoot:true,deletes:true},
   {name:'legacy task without WScript switches',xml:xml=>xml.replace('<Arguments>//B //Nologo ','<Arguments>'),deletes:true},
   {name:'unexpected WScript switch',xml:xml=>xml.replace('//Nologo','//D'),log:/无法核实/},
   {name:'different installation',install:foreignDir,log:/无法核实/},
   {name:'wrong launcher entry',entryInstall:foreignDir,log:/无法核实/},
   {name:'wrong launcher working directory',cwdInstall:foreignDir,log:/无法核实/},
   {name:'unverified 8.3 alias',install:'D:\\Apps\\BRIDGE~1',log:/无法核实/},
   {name:'different task description',xml:xml=>xml.replace('Bridge++ model-service qoder','Unrelated task'),log:/无法核实/},
   {name:'another launcher argument',xml:xml=>xml.replace('launch-hidden.vbs','other.vbs'),log:/无法核实/},
   {name:'additional action',xml:xml=>xml.replace('</Actions>','<Exec><Command>other.exe</Command></Exec></Actions>'),log:/无法核实/},
   {name:'different XML working directory',xml:xml=>xml.replace('</Exec>','<WorkingDirectory>D:\\Elsewhere</WorkingDirectory></Exec>'),log:/无法核实/},
   {name:'case, slash, ordinary quotes and trailing slash',variant:true,xml:xml=>xml
     .replace('wscript.exe','"WSCRIPT.EXE"').replace(/<Arguments>([^<]*)<\/Arguments>/,(_,args)=>
       '<Arguments>'+args.replaceAll('&quot;','"').replaceAll('\\','/').toLowerCase()+'</Arguments>'),deletes:true},
   {name:'XML entities and UTF-16 output',xml:xml=>{
     const value=xml.replaceAll('&quot;','&#x22;').replace('</Exec>','<WorkingDirectory>&quot;D:/Apps/Bridge Fixture &amp; Lab/resources/app/&quot;</WorkingDirectory></Exec>');
     return Buffer.from('\uFEFF'+value,'utf16le');
   },deletes:true},
   {name:'query failure',queryError:Object.assign(new Error('query failed'),{code:'EACCES'}),log:/查询失败.*EACCES/},
   {name:'missing task',queryError:Object.assign(new Error('file not found'),{code:1}),log:/任务不存在或查询失败/},
 ];
 for(const row of fixtureCases)await t.test(row.name,async t=>{
   const parent=await mkdtemp(join(tmpdir(),'bridge-task-'));
   t.after(()=>rm(parent,{recursive:true,force:true}));
   const userData=row.shortRoot?join(parent,'FIXTURE~1'):parent;
   const directory=join(userData,'model-services','qoder'),launcher=join(directory,'launch-hidden.vbs');
   const node=win32.join(row.install??installDir,'resources','runtime','node.exe');
   const entry=win32.join(row.entryInstall??row.install??installDir,'resources','app','app','model-service.mjs');
   const cwd=win32.join(row.cwdInstall??row.install??installDir,'resources','app');
   await mkdir(directory,{recursive:true});
   const variant=path=>row.variant?path.toLowerCase().replaceAll('\\','/'):path;
   const script=hiddenLauncher({command:variant(node),args:[variant(entry),'--id','qoder','--user-data',userData],cwd:row.variant?variant(cwd)+'/':cwd});
   await writeFile(launcher,'\uFEFF'+script,'utf16le');
   const queryXml=scheduledServiceXml('qoder',{launcher,account:'Fixture'});
   const deletes=[],execute=async(command,args)=>{
     assert.equal(command,'schtasks.exe');
     const [action,flag,name]=args;
     assert.equal(flag,'/TN');
     if(action==='/Query'){
       assert.equal(args[3],'/XML');
       if(name==='Bridge++_WorkBuddy')throw Object.assign(new Error('missing'),{code:1});
       if(row.queryError)throw row.queryError;
       return {stdout:row.xml?row.xml(queryXml):queryXml};
     }
     assert.equal(action,'/Delete');deletes.push(name);return {stdout:''};
   };
   assert.equal(await serviceControl(['uninstall'],{installDir,userData,execute,pidAlive:()=>false}),0);
   assert.deepEqual(deletes,row.deletes?['bridge++_qoder']:[]);
   if(row.log){
     const log=await readFile(join(userData,'service-control.log'),'utf8');
     assert.match(JSON.parse(log.split('\n')[0]).error,row.log);
   }
 });
});

test('control failures are sanitized and still return zero',async t=>{
 const f=await fixture(t),netstat=await readFile('tests/fixtures/windows-zh-CN/netstat-ano-tcp.txt','utf8');const fetchImpl=async url=>{if(url.includes('/_bridge/identify'))return new Response('{}',{status:404});throw new Error('stop failed '+f.key);};assert.equal(await serviceControl(['stop-for-upgrade'],{userData:f.userData,fetchImpl,execute:async()=>({stdout:netstat}),pidAlive:()=>true}),0);const log=await readFile(join(f.userData,'service-control.log'),'utf8');assert.equal(log.includes(f.key),false);assert.match(log,/stop failed/);
});

test('service control is self contained and accepts identify proof without netstat',async t=>{
 const source=await readFile('app/service-control.mjs','utf8');for(const match of source.matchAll(/from '([^']+)'/g))assert.ok(match[1].startsWith('node:'),match[1]);const f=await fixture(t),{serviceProof}=await import('../app/services/model-service-proof.mjs');let stopped=false;const fetchImpl=async(url,options)=>{if(url.includes('/_bridge/identify')){const nonce=new URL(url).searchParams.get('nonce'),identity={nonce,id:f.state.id,instanceId:f.state.instanceId,pid:f.state.pid,baseURL:f.state.baseURL};return new Response(JSON.stringify({...identity,nonce:undefined,kind:'bridgepp-model-service',proof:serviceProof(f.key,identity)}),{status:200});}assert.equal(options.headers.authorization,'Bearer '+f.key);stopped=true;await writeFile(join(f.directory,'status.json'),JSON.stringify({...f.state,status:'stopped'}));return new Response('{}',{status:200});};assert.equal(await serviceControl(['stop-for-upgrade'],{userData:f.userData,fetchImpl,execute:async()=>assert.fail('proof must not use netstat'),pidAlive:()=>true}),0);assert.equal(stopped,true);
});

test('manager consumes installer resume markers during init',async t=>{
 const userData=await root(),store=await new ModelServiceStore(userData,'qoder',{protect:async()=>{}}).open(),marker=join(store.root,'resume-after-install.json');await writeFile(marker,JSON.stringify({at:'fixture'}));const started=[],manager=new ModelServices({userData,node:{command:process.execPath,args:[],env:{}},storeOptions:{protect:async()=>{}},pollMs:60000});manager.start=async id=>{started.push(id);};t.after(()=>manager.close());await manager.init();assert.deepEqual(started,['qoder']);assert.equal(await exists(marker),false);
});

test('uninstall delete-data preserves an unowned custom root and its unrelated content',async t=>{
 const userData=await mkdtemp(join(tmpdir(),'bridge-unowned-'));
 t.after(()=>rm(userData,{recursive:true,force:true}));
 const unrelated=join(userData,'fixture.txt');await writeFile(unrelated,'fixture');
 const workspace=join(userData,'workspace');await mkdir(workspace);
 await writeFile(join(workspace,'workspace.json'),JSON.stringify({version:1,projects:[],sessions:[],catalog:{},preferences:{runtimes:{},modelDefaults:{}}}));
 const execute=async()=>{const error=new Error('missing');error.code=1;throw error;};
 assert.equal(await serviceControl(['uninstall','--delete-data'],{userData,execute,pidAlive:()=>false}),0);
 assert.equal(await readFile(unrelated,'utf8'),'fixture');
 assert.equal(await exists(workspace),false);
 assert.equal(await serviceControl(['invalid'],{userData:null}),0);
});

test('uninstall delete-data requires a matching displayed path before removing a marked root',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'bridge-owned-'));
 t.after(()=>rm(parent,{recursive:true,force:true}));
 const userData=join(parent,'示例 数据'),description=join(parent,'display.txt');
 await markFreshUserData(userData);await writeFile(join(userData,'fixture.txt'),'fixture');
 const execute=async()=>{throw Object.assign(new Error('missing'),{code:1});};
 const options={userData,execute,pidAlive:()=>false,requireConfirmation:true};
 assert.equal(await serviceControl(['describe-data',description],options),0);
 assert.equal(await readFile(description,'utf16le'),userData);
 await serviceControl(['uninstall','--delete-data',parent],options);
 assert.equal(await exists(userData),true);
 await serviceControl(['uninstall','--delete-data',userData],options);
 assert.equal(await exists(userData),false);
});

test('uninstall removes an existing default data root with no ownership marker',async t=>{
 const appData=await mkdtemp(join(tmpdir(),'bridge-appdata-'));
 t.after(()=>rm(appData,{recursive:true,force:true}));
 const userData=join(appData,'AgentWorkbench'),description=join(appData,'display.txt');
 for(const child of ['providers','sources','workspace'])await mkdir(join(userData,child),{recursive:true});
 const workspace={version:1,projects:[],sessions:[],catalog:{},preferences:{runtimes:{},modelDefaults:{}}};
 await writeFile(join(userData,'workspace','workspace.json'),JSON.stringify(workspace));
 await writeFile(join(userData,'fixture.log'),'fixture');
 const options={appData,dataOverride:'',userData,execute:async()=>{throw Object.assign(new Error('missing'),{code:1});},pidAlive:()=>false,requireConfirmation:true};
 await serviceControl(['describe-data',description],options);
 assert.equal(await readFile(description,'utf16le'),userData);
 await serviceControl(['uninstall','--delete-data',userData],options);
 assert.equal(await exists(userData),false);
});

test('a default data path that redirects through a junction is neither offered for deletion nor marked',{skip:process.platform!=='win32'},async t=>{
 const appData=await mkdtemp(join(tmpdir(),'bridge-junction-'));
 t.after(()=>rm(appData,{recursive:true,force:true}));
 const userData=join(appData,'AgentWorkbench'),target=join(appData,'target'),description=join(appData,'display.txt');
 await mkdir(target);await symlink(target,userData,'junction');
 await markFreshUserData(userData,{appData,dataOverride:''});
 assert.equal(await exists(join(target,'.bridgepp-data-owner.json')),false);
 await serviceControl(['describe-data',description],{appData,dataOverride:'',userData,execute:async()=>assert.fail('description must not use the scheduler')});
 assert.equal(await exists(description),false);
});

test('startup marks a populated default root and preserves the custom-root ownership rules',async t=>{
 const appData=await mkdtemp(join(tmpdir(),'bridge-appdata-'));
 t.after(()=>rm(appData,{recursive:true,force:true}));
 const userData=join(appData,'AgentWorkbench'),file=join(userData,'fixture.log'),marker=join(userData,'.bridgepp-data-owner.json');
 await mkdir(userData);await writeFile(file,'fixture');
 await markFreshUserData(userData,{appData,dataOverride:userData});
 assert.equal(await exists(marker),false);
 const execute=async()=>{throw Object.assign(new Error('missing'),{code:1});};
 await serviceControl(['uninstall','--delete-data'],{appData,dataOverride:userData,userData,execute,pidAlive:()=>false});
 assert.equal(await readFile(file,'utf8'),'fixture');
 await markFreshUserData(userData,{appData,dataOverride:''});
 assert.equal(JSON.parse(await readFile(marker,'utf8')).kind,'bridgepp-data');
});

test('upgrade still stops the identified service when its data path is ineligible for deletion',{skip:process.platform!=='win32'},async t=>{
 const parent=await mkdtemp(join(tmpdir(),'bridge-upgrade-'));
 t.after(()=>rm(parent,{recursive:true,force:true}));
 const userData=join(parent,'FIXTURE~1'),directory=join(userData,'model-services','qoder');
 const state={id:'qoder',status:'running',pid:9876,instanceId:'fixture-instance',baseURL:'http://127.0.0.1:8646'},key='a'.repeat(64);
 await mkdir(directory,{recursive:true});await writeFile(join(directory,'status.json'),JSON.stringify(state));await writeFile(join(directory,'service-key'),key);
 const calls=[],fetchImpl=async(url,init)=>{
   calls.push(url);
   if(url.includes('/_bridge/identify')){
     assert.equal(init.headers,undefined);
     const identity={...state,nonce:new URL(url).searchParams.get('nonce')};
     return Response.json({...state,kind:'bridgepp-model-service',proof:serviceProof(key,identity)});
   }
   assert.equal(url,state.baseURL+'/_bridge/stop');assert.equal(init.headers.authorization,'Bearer '+key);
   await writeFile(join(directory,'status.json'),JSON.stringify({...state,status:'stopped'}));return Response.json({});
 };
 const options={userData,execute:async()=>assert.fail('valid proof needs no fallback'),fetchImpl,pidAlive:()=>true};
 const description=join(parent,'display.txt');
 await serviceControl(['describe-data',description],options);
 assert.equal(await exists(description),false);
 await serviceControl(['stop-for-upgrade'],options);
 assert.equal(calls.length,2);
 assert.equal(typeof JSON.parse(await readFile(join(directory,'resume-after-install.json'),'utf8')).at,'string');
});

test('generated scheduled launchers are silent if the installation disappears and retain exact ownership',{skip:process.platform!=='win32'},async t=>{
 const userData=await mkdtemp(join(tmpdir(),'bridge-task-fixture-'));
 t.after(()=>rm(userData,{recursive:true,force:true}));
 const installDir='D:\\Apps\\Bridge 中文 & Lab',node={command:join(installDir,'resources','runtime','node.exe'),args:[],env:{}};
 let xml;
 const manager=new ModelServices({userData,root:join(installDir,'resources','app'),node,storeOptions:{protect:async()=>{}},
   tasks:{account:async()=> 'Fixture',install:async(_id,file)=>{xml=await readFile(file,'utf16le');}}});
 t.after(()=>manager.close());
 const store=await manager.openOne('qoder'),launcher=join(store.root,'launch-hidden.vbs');
 await manager.installTask('qoder');
 const script=await readFile(launcher,'utf16le'),deletes=[];
 const execute=async(_command,[action,,name])=>{
   if(action==='/Delete'){deletes.push(name);return {};}
   if(name==='bridge++_qoder')return {stdout:xml};
   throw Object.assign(new Error('missing'),{code:1});
 };
 const options={installDir,userData,execute,pidAlive:()=>false};
 await serviceControl(['uninstall'],options);
 assert.deepEqual(deletes,['bridge++_qoder']);
 manager.node={...node,command:join(installDir+' Other','resources','runtime','node.exe')};
 await manager.installTask('qoder');
 await serviceControl(['uninstall'],options);
 assert.deepEqual(deletes,['bridge++_qoder']);
 assert.match(xml,/<Arguments>\/\/B \/\/Nologo &quot;/);
 assert.ok(script.includes(`If Not files.FileExists("${node.command}") Then WScript.Quit 0`));
 assert.ok(script.indexOf('FileExists(')>0&&script.indexOf('FileExists(')<script.indexOf('shell.Run('));
 assert.ok(script.indexOf('FolderExists(')>0&&script.indexOf('FolderExists(')<script.indexOf('shell.CurrentDirectory'));
});
