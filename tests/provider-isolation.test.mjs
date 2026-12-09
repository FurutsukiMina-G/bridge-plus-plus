import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {childEnvironment} from '../app/core/process.mjs';
import {providerEnvironmentPatch,workbuddyEnvironment} from '../app/services/provider-environment.mjs';
import {config} from '../bridges/workbuddy-bridge/src/config.mjs';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {Gateway} from '../app/services/gateway.mjs';
import {normalizeWorkbuddy,variantFor} from '../app/core/catalog.mjs';
test('standalone bridge settings cannot redirect Bridge++ workers or their private state',()=>{
  const external={WORKBUDDY_CLI:'D:/external-bridge/cli.mjs',WORKBUDDY_RUNTIME_DIR:'D:/external-bridge/runtime',WORKBUDDY_REPORTS_DIR:'D:/external-bridge/reports',WORKBUDDY_AUTH_FILE:'D:/external-bridge/auth.json',WORKBUDDY_PORT:'invalid',WORKBUDDY_MODEL:'other-model',WORKBUDDY_TOOL_MODE:'invalid',QODERBRIDGE_CACHE_USAGE:'billing',QODERCNCLI_PATH:'D:/external-bridge/qoder.exe',QODERCN_PERSONAL_ACCESS_TOKEN:'official-credential-fixture'};
  const env=childEnvironment({...external,...providerEnvironmentPatch(external)});
  for(const key of Object.keys(external).filter(key=>key!=='QODERCN_PERSONAL_ACCESS_TOKEN'))assert.equal(env[key],undefined,key);
  assert.equal(env.QODERCN_PERSONAL_ACCESS_TOKEN,external.QODERCN_PERSONAL_ACCESS_TOKEN);
  const privateRoot=resolve('.runtime/isolation-fixture'),settings=config(workbuddyEnvironment(privateRoot,{...external,...providerEnvironmentPatch(external)}));
  assert.equal(settings.runtime,privateRoot);assert.equal(settings.reports,resolve(privateRoot,'reports'));assert.equal(settings.cliPath,undefined);assert.ok(!String(settings.authFile).includes('external-bridge'));assert.equal(settings.port,8647);assert.equal(settings.toolMode,'native');
});

test('owned bridge environment accepts bounded timeout knobs without relaxing other isolation',()=>{
  const env={WORKBUDDY_TIMEOUT_MS:'1800000',WORKBUDDY_IDLE_TIMEOUT_MS:'120000',WORKBUDDY_CLI:'external',QODER_TIMEOUT_MS:'1600000'};
  const patch=providerEnvironmentPatch(env);
  assert.deepEqual(patch,{WORKBUDDY_CLI:undefined});
  const settings=config(workbuddyEnvironment(resolve('.runtime/timing-fixture'),{...env,...patch}));
  assert.equal(settings.timeoutMs,1800000);
  assert.equal(settings.idleTimeoutMs,120000);
  assert.throws(()=>config(workbuddyEnvironment('.',{WORKBUDDY_TIMEOUT_MS:'1800001'})),/WORKBUDDY_TIMEOUT_MS/);
});

test('owned workers receive prewarm policy overrides while keeping private provider paths',()=>{
  const env={WORKBUDDY_PREWARM_MS:'300000',WORKBUDDY_WARM_DEMAND_MS:'450000',WORKBUDDY_MAX_BLANK_WARM:'2',
    WORKBUDDY_NATIVE_WARM_LIMIT:'0',WORKBUDDY_MAX_WARM:'5',WORKBUDDY_RUNTIME_DIR:'external',QODER_WARM_DEMAND_MS:'10000'};
  const patch=providerEnvironmentPatch(env);
  assert.deepEqual(patch,{WORKBUDDY_RUNTIME_DIR:undefined});
  const root=resolve('.runtime/prewarm-fixture'),settings=config(workbuddyEnvironment(root,{...env,...patch}));
  assert.equal(settings.runtime,root);
  assert.equal(settings.prewarmMs,300000);assert.equal(settings.blankWarmDemandMs,450000);
  assert.equal(settings.maxBlankWarm,2);assert.equal(settings.nativeWarmLimit,0);assert.equal(settings.maxWarm,5);
});

test('owned worker process does not inherit standalone bridge overrides',async t=>{
  const keys=['WORKBUDDY_CLI','WORKBUDDY_PORT','QODERBRIDGE_CACHE_USAGE'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  await mkdir('.runtime/tests',{recursive:true});const root=await mkdtemp(resolve('.runtime/tests/provider-env-'));
  const model=normalizeWorkbuddy({id:'fixture',name:'Fixture',contextWindow:200000}),selection={identity:model.identity,contextTokens:200000};
  const gateway=new Gateway({root},{get:()=>model},{command:process.execPath,args:[],env:{}},{workerScript:resolve('tests/fixtures/gateway-worker.mjs')});t.after(()=>gateway.close());
  try{
    for(const key of keys)process.env[key]='external-bridge-fixture';
    const variant=variantFor(model,selection),endpoint=await gateway.register(model,variant,selection,'codex','independent-session');
    const response=await fetch(endpoint.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+endpoint.key,'content-type':'application/json'},body:JSON.stringify({model:variant.id,messages:[{role:'user',content:'Local fixture only'}]})});
    assert.equal(response.status,200);assert.deepEqual((await response.json()).bridgeEnvKeys,process.platform==='win32'?['WORKBUDDY_CLI']:[]);
  }finally{for(const key of keys)if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}
});
test('Windows WorkBuddy workers accept only the two installation path overrides',()=>{
  const env={WORKBUDDY_APP_EXECUTABLE:'fixtures/app.exe',WORKBUDDY_CLI:'fixtures/cli.mjs',WORKBUDDY_AUTH_FILE:'D:/external-bridge/auth.json',WORKBUDDY_MODEL:'other-model',WORKBUDDY_PORT:'9999',QODERBRIDGE_CACHE_USAGE:'billing',QODERCNCLI_PATH:'D:/external-bridge/qoder.exe'};
  const patch=providerEnvironmentPatch(env,{source:'workbuddy',platform:'win32'});
  const valueOf=(map,key)=>map[Object.keys(map).find(name=>name.toUpperCase()===key.toUpperCase())??key];
  assert.equal(valueOf(patch,'WORKBUDDY_APP_EXECUTABLE'),resolve('fixtures/app.exe'));
  assert.equal(valueOf(patch,'WORKBUDDY_CLI'),resolve('fixtures/cli.mjs'));
  for(const key of ['WORKBUDDY_AUTH_FILE','WORKBUDDY_MODEL','WORKBUDDY_PORT','QODERBRIDGE_CACHE_USAGE','QODERCNCLI_PATH'])assert.equal(valueOf(patch,key),undefined,key);
  // Qoder workers and non-Windows hosts keep filtering both paths.
  for(const options of [{source:'qoder',platform:'win32'},{source:'workbuddy',platform:'linux'}]){
    const filtered=providerEnvironmentPatch(env,options);
    assert.equal(valueOf(filtered,'WORKBUDDY_APP_EXECUTABLE'),undefined);assert.equal(valueOf(filtered,'WORKBUDDY_CLI'),undefined);
  }
  const settings=config(workbuddyEnvironment(resolve('.runtime/windows-paths-fixture'),{...env,...patch},{platform:'win32'}));
  assert.equal(settings.cliPath,resolve('fixtures/cli.mjs'));
  assert.equal(settings.installEnv.WORKBUDDY_CLI,undefined);
  assert.equal(settings.installEnv.LOCALAPPDATA,env.LOCALAPPDATA);
  assert.equal(settings.installEnv.ProgramFiles,undefined);
  // workbuddyEnvironment carries the Windows install roots and the CLI override;
  // the EXE override reaches the vendor through the worker's own environment.
  const forwarded=workbuddyEnvironment('.runtime/windows-env-fixture',{...env,ProgramFiles:'C:/Program Files',...patch},{platform:'win32'});
  assert.equal(forwarded.ProgramFiles,'C:/Program Files');
  assert.equal(forwarded.WORKBUDDY_CLI,resolve('fixtures/cli.mjs'));
  assert.equal(forwarded.WORKBUDDY_APP_EXECUTABLE,undefined);
  assert.equal(config(workbuddyEnvironment('.',{}, {platform:'linux'})).installEnv.ProgramFiles,undefined);
});
