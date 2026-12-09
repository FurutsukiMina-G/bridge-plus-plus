import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
import {pathToFileURL} from 'node:url';
import {ModelServices} from '../app/services/model-services.mjs';
import {validateTerminalCommand} from '../app/services/terminals.mjs';
import {quotePowerShell} from '../app/services/native-launch.mjs';

// Run the desktop's actual IPC handler and method table with in-memory dependencies.
// Evaluating only these definitions keeps Electron and its startup out of the test.
const main=await readFile(new URL('../app/main.mjs',import.meta.url),'utf8');
const definitions=main.slice(main.indexOf('function verifyCaller('),main.indexOf('async function main('));
const registration=main.split('\n').find(line=>line.includes("ipcMain.handle('workbench:call',"));
const setup=(bindings={})=>{
  const entry='C:/Fixture/Bridge/app/ui/index.html',frame={url:pathToFileURL(entry).href};
  const window=bindings.window??{isDestroyed:()=>false,webContents:{paste:bindings.paste}};
  window.webContents.mainFrame=frame;
  let handle;
  const dependencies={
    pathToFileURL,entry,window,environmentMethods:new Set(['native:open']),
    ipcMain:{handle(channel,callback){assert.equal(channel,'workbench:call');handle=callback;}},
    boot:{ready:async()=>{}},
    agentRulesMethods:()=>({}),sourceComponentMethods:()=>({}),fileOperationMethods:()=>({}),feedbackMethods:()=>({}),
    app:{},dialog:{showMessageBox:async()=>({response:1})},shell:{},homedir:()=>'',
    closing:false,commandPromptOpen:false,qaCommandResponse:null,qaClipboardWrite:null,
    validateTerminalCommand,quotePowerShell,
    ...bindings,
  };
  compileFunction(`${definitions}\n${registration}`,Object.keys(dependencies))(...Object.values(dependencies));
  return (method,args,callerFrame=frame)=>handle({sender:window.webContents,senderFrame:callerFrame},method,args);
};

const project={id:'fixture',path:'C:\\Fixture\\Project'};
const key='0123456789abcdef'.repeat(4);

test('the QA fixture is eligible only for an explicit source launch',()=>{
  const expression=/^const sourceQA=(.*);$/m.exec(main)[1];
  const enabled=compileFunction(`return ${expression}`,['process','app']);
  assert.equal(enabled({env:{AWB_QA:'1'},defaultApp:true},{isPackaged:false}),true);
  assert.equal(enabled({env:{AWB_QA:'1'},defaultApp:true},{isPackaged:true}),false);
  assert.equal(enabled({env:{AWB_QA:'1'},defaultApp:false},{isPackaged:false}),false);
  assert.equal(enabled({env:{},defaultApp:true},{isPackaged:false}),false);
});

test('terminal IPC cannot run an unapproved command',async()=>{
  const runs=[];
  const call=setup({store:{project:()=>project},terminals:{state:()=>({running:false}),run:(...args)=>runs.push(args)}});
  const reply=await call('terminal:run',{projectId:project.id,command:'Write-Output "fixture"'});
  assert.deepEqual(runs,[]);
  assert.deepEqual(reply,{ok:true,value:{status:'denied',message:'用户已拒绝运行命令'}});
});

test('service key IPC refuses to return the full key',async()=>{
  const modelServices=new ModelServices();
  modelServices.stores.set('qoder',{key});
  const call=setup({modelServices});
  const reply=await call('bridgeService:key',{id:'qoder',action:'reveal'});
  assert.equal(JSON.stringify(reply).includes(key),false);
  assert.equal(reply.ok,false);
});

test('terminal IPC shows the full command and project path and waits for Run',async()=>{
  const command='Write-Output "示例 & 甲"\nWrite-Output "乙"',runs=[];
  let answer,options;
  const window={isDestroyed:()=>false,webContents:{}};
  const call=setup({window,store:{project:()=>project},terminals:{state:()=>({running:false}),run:(...args)=>runs.push(args)},
    process:{env:{AWB_QA:'1'}},
    dialog:{showMessageBox(owner,request){assert.equal(owner,window);options=request;return new Promise(resolve=>{answer=resolve;});}}});
  const args={projectId:project.id,command,cwd:'C:\\Fixture\\Other',approved:true};
  const pending=call('terminal:run',args);
  assert.deepEqual(runs,[]);
  assert.deepEqual(options.buttons,['运行','取消']);
  assert.equal(options.defaultId,1);
  assert.equal(options.cancelId,1);
  assert.equal(options.detail,`工作目录\n${project.path}\n\n命令\n${command}`);
  assert.match((await call('terminal:run',args)).error,/已有命令等待确认/);
  answer({response:0});
  assert.deepEqual(await pending,{ok:true,value:{status:'started'}});
  assert.deepEqual(runs,[[project,command]]);
});

test('terminal IPC validates the request before prompting',async()=>{
  const call=setup({store:{project:()=>project},terminals:{state:()=>({running:true}),run:()=>assert.fail('must not run')},
    dialog:{showMessageBox:()=>assert.fail('must not prompt')}});
  assert.match((await call('terminal:run',{projectId:project.id,command:'a\0b'})).error,/有效的终端命令/);
  assert.match((await call('terminal:run',{projectId:project.id,command:'Write-Output ok'})).error,/仍在运行/);
  assert.match((await call('terminal:run',{projectId:project.id,command:'Write-Output ok'},{})).error,/Untrusted/);
});

test('native client IPC confirms the resolved executable and arguments before launching',async()=>{
  const executable='C:\\Fixture\\Native Client.exe',launches=[],prompts=[];
  let response=1;
  const call=setup({store:{project:()=>project},runtimes:[{id:'antigravity',installed:true,desktop:executable}],
    launch:(...args)=>{launches.push(args);return {unref(){}};},
    dialog:{showMessageBox:async(_owner,options)=>{prompts.push(options.detail);return {response};}}});
  const args={runtimeId:'antigravity',projectId:project.id,executable:'ignored.exe'};
  assert.equal((await call('native:open',args)).value?.status,'denied');
  assert.deepEqual(launches,[]);
  response=0;
  assert.equal((await call('native:open',args)).ok,true);
  assert.deepEqual(launches,[[executable,[project.path],{cwd:project.path,stdio:'ignore',detached:true}]]);
  assert.deepEqual(prompts,Array(2).fill(`工作目录\n${project.path}\n\n命令\n& '${executable}' '${project.path}'`));
});

test('copy writes the full key in main and only returns the preview, including after rotation',async()=>{
  const modelServices=new ModelServices(),nextKey='fedcba9876543210'.repeat(4),edits=[];
  const service={key,async regenerate(){this.key=nextKey;}};
  modelServices.stores.set('qoder',service);
  modelServices.probe=async()=>null;
  modelServices.stopOne=async()=>{};
  let clipboardText='';
  const call=setup({modelServices,clipboard:{writeText(text){clipboardText=text;}},
    paste:()=>edits.push('paste')});
  const action=verb=>call('bridgeService:key',{id:'qoder',action:verb});
  const copy=await action('copy');
  assert.equal(clipboardText,key);
  assert.deepEqual(copy,{ok:true,value:{copied:true,keyPreview:'012345…cdef'}});
  assert.equal((await call('edit:command',{command:'paste'})).ok,false);
  assert.deepEqual(await action('regenerate'),{ok:true,value:{keyPreview:'fedcba…3210',dshReconnectRequired:true}});
  assert.equal((await call('edit:command',{command:'paste'})).ok,false);
  assert.deepEqual(edits,[]);
  assert.equal((await action('copy')).value.keyPreview,'fedcba…3210');
  assert.equal(clipboardText,nextKey);
  clipboardText='ordinary text';
  assert.equal((await call('edit:command',{command:'paste'})).ok,false);
  assert.deepEqual(edits,[]);
});

test('the QA clipboard writer can capture a copy entirely in main',async()=>{
  const modelServices=new ModelServices(),writes=[];
  modelServices.stores.set('qoder',{key});
  const call=setup({modelServices,qaClipboardWrite:text=>writes.push(text),
    clipboard:{writeText:()=>assert.fail('must not write to the system clipboard')}});
  assert.deepEqual(await call('bridgeService:key',{id:'qoder',action:'copy'}),{
    ok:true,value:{copied:true,keyPreview:'012345…cdef'}
  });
  assert.deepEqual(writes,[key]);
});
