import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {ModelServiceStore} from '../app/services/model-service-store.mjs';
import {ModelServiceServer} from '../app/services/model-service-server.mjs';
import {ProviderService} from '../app/services/providers.mjs';
async function dir(prefix){
  return mkdtemp(join(tmpdir(),prefix));
}
test('service and catalog worker launch forward the WorkBuddy installation paths',{skip:process.platform!=='win32'},async t=>{
  const base=await dir('bridgepp-wb-paths-'),userData=await dir('bridgepp-wb-service-'),providerRoot=await dir('bridgepp-wb-provider-');
  const overrideExe=join(base,'WorkBuddy-app.exe'),overrideCli=join(base,'codebuddy-lite-wb.mjs');
  await writeFile(overrideExe,'fixture');await writeFile(overrideCli,'fixture');
  const saved=new Map(['WORKBUDDY_APP_EXECUTABLE','WORKBUDDY_CLI'].map(key=>[key,process.env[key]]));
  process.env.WORKBUDDY_APP_EXECUTABLE=overrideExe;process.env.WORKBUDDY_CLI=overrideCli;
  const node={command:process.execPath,args:[],env:{}};
  let server,providers;
  t.after(async()=>{
    await providers?.close();
    await server?.shutdown();
    for(const [key,value]of saved){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await Promise.all([rm(base,{recursive:true,force:true}),rm(userData,{recursive:true,force:true}),rm(providerRoot,{recursive:true,force:true})]);
  });
  const expected={executable:resolve(overrideExe),cli:resolve(overrideCli),resolved:resolve(overrideCli)};
  // 8647 service workers are created by the same Gateway/BridgeWorkers path.
  const store=await new ModelServiceStore(userData,'workbuddy',{protect:async()=>{}}).open();
  server=await ModelServiceServer.open(store,node,{
    providers:{get:()=>null,refresh:async()=>[],close:async()=>{}},
    workerScript:resolve('tests/fixtures/workbuddy-path-worker.mjs'),listenPort:0,
  });
  const entry=await server.workers.ensure('workbuddy','codex');
  assert.deepEqual(JSON.parse(entry.key),expected);
  // The catalog/account worker gets the same two paths.
  providers=new ProviderService({root:providerRoot},node,{
    components:{environment:async()=>({AWB_SOURCE_PACKAGE_DIR:undefined})},
    workerScript:resolve('tests/fixtures/workbuddy-path-worker.mjs'),cwd:resolve('.'),
  });
  const result=await providers.runWorker('workbuddy','catalog',{},15000);
  assert.deepEqual(result.paths,expected);
});
