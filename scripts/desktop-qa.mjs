import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {compatibleDesktopQA} from './compatible-desktop-qa.mjs';
import {runRegression} from './desktop-regression.mjs';
import {catalogModel,desktopDriver,preferredNativeModel,recordBranch} from './desktop-qa-support.mjs';
import {unusableReason} from '../app/ui/setup.js';

const runtimeIds=['antigravity','claude','codex','dsh','kimi','opencode','pi','zcode'];
const ready=runtime=>runtime?.status==='ready';
const modelSelector=(attribute,key)=>`[${attribute}=${JSON.stringify(key)}]`;

async function checkCatalogSelection({driver,branch,catalog,runtimes,capture}){
  const {js,click,pickEnv,escape,until,exists,text,toast}=driver;
  const env=()=>js('document.querySelector("#env-chip").dataset.value');
  const modelKey=()=>js('document.querySelector("#model-chip").dataset.value');
  const antigravity=runtimes.find(r=>r.id==='antigravity');
  const other=runtimes.find(r=>r.id!=='antigravity'&&ready(r));
  const model=catalogModel(catalog,'antigravity');
  const chooseOtherEnvironment=async()=>{
    if(await exists('#settings:not(.hidden)'))await click('#close-settings');
    await pickEnv(other.id);
    assert.equal(await env(),other.id);
    await click('#open-settings');
    await click('[data-settings-tab="sources"]');
  };
  await branch('antigravityCatalogSelection',async()=>{
    if(other)await chooseOtherEnvironment();
    const before=[await env(),await modelKey()];
    await click(modelSelector('data-use-model',model.key));
    if(!ready(antigravity)){
      const reason=unusableReason(antigravity);
      assert.ok(reason,'Unavailable Antigravity must have an explanation');
      await until(async()=>await toast()===reason,'Antigravity setup notice');
      assert.deepEqual([await env(),await modelKey()],before);
      assert.ok(await exists('#settings:not(.hidden) #model-rows'));
      await click('#close-settings');
      return {modelId:model.id,outcome:'environment-unavailable',runtimeStatus:antigravity.status};
    }
    assert.equal(await env(),'antigravity');
    assert.equal(await modelKey(),model.key);
    assert.ok((await text('#model-chip .ml-name')).includes(model.name));
    assert.match(await text('#model-chip .ml-meta'),/原生执行/);
    await capture('08-antigravity-native');
    return {modelId:model.id,outcome:'bound-to-antigravity'};
  },model?null:'探针目录中没有可用于会话的 Antigravity 模型');
  if(await exists('#settings:not(.hidden)'))await click('#close-settings');
  await branch('antigravityModelIsolation',async()=>{
    await pickEnv(other.id);
    assert.equal(await env(),other.id);
    assert.notEqual(await modelKey(),model.key);
    await click('#model-chip');
    assert.equal(await exists('[data-model-group="antigravity"]'),false);
    await escape();
  },!model?'探针目录中没有可用于会话的 Antigravity 模型':!other?'没有另一个已就绪的环境':null);
  const qoder=catalogModel(catalog,'qoder');
  await branch('catalogKeepsCompatibleRuntime',async()=>{
    await chooseOtherEnvironment();
    await click(modelSelector('data-use-model',qoder.key));
    assert.equal(await env(),other.id);
    assert.equal(await modelKey(),qoder.key);
    return {modelId:qoder.id,runtimeId:other.id};
  },!qoder?'探针目录中没有可用于会话的 Qoder 模型':!other?'没有已就绪的非 Antigravity 环境':null);
}

async function checkNativeCatalog({driver,branch,runtimes,capture}){
  const {click,pickEnv,input,js,call,toast,enabled,until,escape}=driver;
  const codex=runtimes.find(r=>r.id==='codex');
  let rows=[],unavailable='Codex 运行环境未就绪';
  await branch('codexNativeManualId',async()=>{
    await pickEnv('codex');
    await click('#model-chip');
    await click('[data-model-key="native"]');
    const manualId='qa-manual-native';
    await input('#native-id',manualId);
    const reply=await call('native:models',{runtimeId:'codex'});
    await click('#load-native-models');
    if(reply.ok){
      assert.ok(Array.isArray(reply.value));
      rows=reply.value;
      unavailable=rows.length?null:'native:models 返回了空目录';
      await until(async()=>await enabled('#load-native-models')&&await js('document.querySelectorAll("#native-model-choice optgroup option").length')===rows.length,'Codex native catalog load',30000);
    }else{
      assert.match(reply.error,/官方 Codex models_cache\.json（ENOENT）|官方 Codex 模型缓存为空或格式未知|官方 Codex 模型缓存没有有效模型标识/);
      await until(async()=>await toast()===reply.error,'unavailable Codex catalog notice',30000);
      unavailable=reply.error;
    }
    assert.equal(await js('document.querySelector("#native-id").value'),manualId);
  },ready(codex)?null:unavailable);
  await branch('codexNativeModels',async()=>{
    const picker=await js('[...document.querySelectorAll("#native-model-choice optgroup option")].map(o=>({id:o.value,group:o.parentElement.label}))');
    const ids=values=>values.map(row=>row.id).sort();
    assert.deepEqual(ids(picker),ids(rows));
    assert.deepEqual(ids(picker.filter(row=>row.group==='原生隐藏条目')),ids(rows.filter(row=>row.hidden===true)));
    return {count:rows.length,hidden:rows.filter(row=>row.hidden===true).length};
  },unavailable);
  const preferred=preferredNativeModel(rows);
  await branch('codexNativeEfforts',async()=>{
    await input('#native-model-choice',preferred.id,'change');
    assert.equal(await js('document.querySelector("#native-id").value'),preferred.id);
    const efforts=await js('[...document.querySelector("#native-effort").options].map(o=>o.value).filter(Boolean)');
    assert.deepEqual(efforts,[...preferred.reasoning]);
    return {modelId:preferred.id,efforts};
  },unavailable??(preferred?null:'原生目录未声明可见模型'));
  if(rows.length)await capture('09-codex-native-models');
  await escape();
}

async function checkPermissions({driver,branch}){
  const {call}=driver;
  const selection={modelKey:'native'};
  const initial=await call('snapshot');
  assert.equal(initial.ok,true);
  assert.deepEqual(initial.value.runtimes.map(runtime=>runtime.id).sort(),runtimeIds);
  for(const {permissions} of initial.value.runtimes){
    assert.ok(Array.isArray(permissions.modes));
    assert.ok(Object.hasOwn(permissions,'current'));
    assert.ok(Object.hasOwn(permissions,'default'));
  }
  const codex=initial.value.runtimes.find(r=>r.id==='codex');
  const {native,gateway}=codex.permissions.bySelection;
  assert.equal(native.protocol,'exec-json');
  assert.equal(gateway.protocol,'app-server');
  assert.ok(!native.modes.some(mode=>mode.id==='ask'));
  const permission=(mode)=>call('runtime:permission',{runtimeId:'codex',mode,selection});
  const gatewayPermission=mode=>call('runtime:permission',{runtimeId:'codex',mode});
  const invalidGateway=await gatewayPermission('invalid');
  assert.equal(invalidGateway.ok,false);
  assert.match(invalidGateway.error,/未核实支持此授权模式/);
  for(const mode of ['invalid','ask']){
    const refused=await permission(mode);
    assert.equal(refused.ok,false);
    assert.match(refused.error,/未核实支持此授权模式/);
  }
  await branch('codexNativePermissionUpdates',async()=>{
    const changed=await permission('readonly');
    assert.equal(changed.ok,true);
    const permissions=changed.value.find(r=>r.id==='codex').permissions;
    assert.equal(permissions.bySelection.native.current,'readonly');
    assert.equal(permissions.bySelection.gateway.current,gateway.current);
    const created=await call('session:create',{projectId:'qa-a',runtimeId:'codex',selection,title:'授权接口检查'});
    assert.equal(created.ok,true);
    assert.equal(created.value.permissionMode,'readonly');
    const setMode=mode=>call('session:permission',{sessionId:created.value.id,mode});
    const refused=await setMode('ask');
    assert.equal(refused.ok,false);
    assert.match(refused.error,/未核实支持此授权模式/);
    const next=native.modes.find(mode=>mode.id==='auto-review')?.id??null;
    const sessionChanged=await setMode(next);
    assert.equal(sessionChanged.ok,true);
    assert.equal(sessionChanged.value.permissionMode,next);
    const reset=await permission(null);
    assert.equal(reset.ok,true);
    assert.equal(reset.value.find(r=>r.id==='codex').permissions.bySelection.native.current,null);
    return {inherited:'readonly',updatedTo:next};
  },!ready(codex)?'Codex 运行环境未就绪':native.modes.some(mode=>mode.id==='readonly')?null:'原生 Codex 未核实支持只读模式');
  await branch('codexGatewayPermissionUpdates',async()=>{
    assert.equal((await permission(null)).ok,true);
    const changed=await gatewayPermission('readonly');
    assert.equal(changed.ok,true);
    const permissions=changed.value.find(r=>r.id==='codex').permissions;
    assert.equal(permissions.current,'readonly');
    assert.equal(permissions.bySelection.gateway.current,'readonly');
    assert.equal(permissions.bySelection.native.current,null);
    const reset=await gatewayPermission(null);
    assert.equal(reset.ok,true);
    assert.equal(reset.value.find(r=>r.id==='codex').permissions.bySelection.gateway.current,null);
  },gateway.modes.some(mode=>mode.id==='readonly')?null:'Codex 网关未核实支持只读模式');
}

export async function run({window,methods,store,withCommandResponses,withServiceClipboard}){
  const out=join(store.root,'..','desktop-artifacts');
  await mkdir(out,{recursive:true});
  const report={passed:false,screenshots:0,screenshotFiles:[],models:0,branches:{},rendererErrors:[]};
  const onConsole=event=>{if(event.level==='error')report.rendererErrors.push(event.message);};
  window.webContents.on('console-message',onConsole);
  const branch=(name,exercise,skipReason)=>recordBranch(report.branches,name,exercise,skipReason);
  const driver=desktopDriver(window);
  const {js,call,click,exists,until,closeGuide}=driver;
  const capture=async name=>{
    const file=`${name}.png`;
    await driver.pause(200);
    const image=await window.webContents.capturePage(undefined,{stayHidden:true});
    assert.ok(!image.isEmpty(),`Screenshot ${name} is empty`);
    await writeFile(join(out,file),image.toPNG());
    report.screenshotFiles.push(file);
    report.screenshots=report.screenshotFiles.length;
  };
  try{
    let runtimes,catalog;
    await branch('workspace',async()=>{
      assert.equal(store.state.projects.length+store.state.sessions.length,0,'Desktop QA requires a fresh AWB_DATA_DIR');
      await until(()=>exists('.welcome #composer-controls'),'initial composer');
      assert.equal(await js('!!window.workbench'),true);
      assert.match(await driver.text('.welcome h1'),/今天想构建什么/);
      assert.equal(await js('document.title'),'Bridge++');
      await closeGuide();
      const snapshot=await call('snapshot');
      assert.equal(snapshot.ok,true);
      runtimes=snapshot.value.runtimes;
      assert.deepEqual(runtimes.map(runtime=>runtime.id).sort(),runtimeIds);
      await capture('01-workspace');
    });
    await branch('sourceCatalog',async()=>{
      const probe=await readFile('.runtime/probe/workspace.json','utf8').catch(error=>{
        if(error.code!=='ENOENT')throw error;
        return null;
      });
      catalog=probe===null?{}:JSON.parse(probe).catalog??{};
      // Opening the model menu may refresh balances. Give the isolated fixture a
      // recent empty balance observation, leaving recorded model metadata intact.
      const fetchedAt=new Date().toISOString();
      await store.mutate(s=>{s.catalog=Object.fromEntries(Object.entries(catalog).map(([source,row])=>[
        source,{status:row.status,checkedAt:row.checkedAt,models:row.models??[],account:{fetchedAt,balance:null}}
      ]));});
      const keys=Object.values(catalog).flatMap(c=>(c.models??[]).map(model=>model.key)).sort();
      report.models=keys.length;
      await click('#open-settings');
      await click('[data-settings-tab="sources"]');
      await until(async()=>await js('document.querySelectorAll("#model-rows [data-use-model]").length')===keys.length,'catalog rows');
      assert.deepEqual((await js('[...document.querySelectorAll("#model-rows [data-use-model]")].map(el=>el.dataset.useModel)')).sort(),keys);
      assert.equal(await js('document.querySelectorAll(".source-card").length'),5);
      for(const id of ['opencode','openai']){
        await click('[data-configure-source="'+id+'"]');
        assert.equal(await js('document.querySelector("#source-secret").type'),'password');
        assert.equal(await js('document.querySelector("#source-secret").value'),'');
        if(id==='openai')assert.ok(await exists('#source-url'));
        await capture('02-'+id);
        await click('#modal-cancel');
      }
      if(!keys.length)assert.ok(await exists('#model-rows .table-empty'));
      await capture('02-model-catalog');
      return {probeFound:probe!==null};
    });
    await checkCatalogSelection({driver,branch,catalog,runtimes,capture});
    if(await exists('#settings:not(.hidden)'))await click('#close-settings');
    await checkNativeCatalog({driver,branch,runtimes,capture});
    await branch('workspacePanels',async()=>{
      await click('#open-settings');
      await click('[data-settings-tab="runtimes"]');
      const cards=await js('[...document.querySelectorAll(".runtime-card .rt-tile")].map(el=>el.classList[1].slice(3))');
      assert.deepEqual(cards.sort(),runtimeIds);
      await capture('03-runtimes');
      await js('document.querySelector(".runtime-card .rt-opencode").closest("article").scrollIntoView({block:"center"})');
      await new Promise(resolve=>setTimeout(resolve,350));
      await capture('03-opencode-pi');
      await js('document.querySelector(".runtime-card .rt-zcode").closest("article").scrollIntoView({block:"center"})');
      await driver.pause(350);
      await capture('03-zcode');
      await click('#close-settings');
      await click('[data-rtab="files"]');
      assert.ok(await exists('#tree, #rp-body .pane-empty'));
      await capture('04-files');
      await click('[data-rtab="changes"]');
      assert.ok(await exists('#rp-body .changes, #rp-body .pane-empty'));
      await capture('05-git-review');
      await click('[data-rtab="tasks"]');
      assert.ok(await exists('#terminal-command'));
      await capture('06-terminal');
      await click('#open-settings');
      await capture('07-settings');
      const theme=store.state.preferences.theme??'dark';
      await click('[data-theme-choice="light"]');
      await until(()=>js('document.documentElement.dataset.theme === "light"'),'light theme');
      await click('#close-settings');
      await capture('15-light-theme');
      await methods['preference:theme']({theme});
    });
    await runRegression({driver,methods,store,capture,branch,runtimes,withCommandResponses,withServiceClipboard});
    await branch('compatibleSourcesAndRuntimes',()=>compatibleDesktopQA({driver,methods,store,runtimes,capture}));
    await branch('permissionsIPC',()=>checkPermissions({driver,branch}));
    assert.equal(report.rendererErrors.length,0,report.rendererErrors.join('\n'));
    report.passed=true;
  }catch(error){
    report.failure=error.message;
    throw error;
  }finally{
    window.webContents.removeListener('console-message',onConsole);
    await methods['editor:dirty']({dirty:false});
    await writeFile(join(out,'result.json'),JSON.stringify(report,null,2)+'\n');
    console.log(`Desktop QA result: ${join(out,'result.json')}`);
  }
  const branches=Object.values(report.branches);
  console.log(`Desktop QA: ${report.screenshots} screens, ${report.models} source models, ${branches.filter(b=>b.status==='passed').length} branches passed, ${branches.filter(b=>b.status==='skipped').length} skipped.`);
}
