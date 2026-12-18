import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,rmdir,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {MANIFEST_NAME,parseActivationRecord,resolveWindowsWorkbuddyInstall,workbuddyFileStamp} from '../src/windows-install.mjs';
import {findWorkbuddyAppExecutable} from '../vendor/workbuddy-connect-4.13.0.mjs';
const RECORD=(state,version,previous='-',attempts='0')=>`WB-ACTIVATION-1\n1\n${state}\n${version}\n${previous}\n${attempts}`;
async function temp(t){const root=await mkdtemp(join(tmpdir(),'bridgepp-wb-layout-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
async function put(file,text='fixture'){await mkdir(dirname(file),{recursive:true});await writeFile(file,text);}
async function version(root,name,{manifest={version:name,executable:'WorkBuddy-app.exe'},exe='WorkBuddy-app.exe'}={}){
  const directory=join(root,'versions',name);
  if(manifest!==null)await put(join(directory,MANIFEST_NAME),typeof manifest==='string'?manifest:JSON.stringify(manifest));
  if(exe)await put(join(directory,exe));
  await put(join(directory,'resources','app.asar.unpacked','cli','dist','codebuddy-lite-wb.mjs'));
  return directory;
}
const envFor=(local,programFiles)=>({LOCALAPPDATA:local,ProgramFiles:programFiles,'ProgramFiles(x86)':join(programFiles,'x86')});
const cliIn=directory=>join(directory,'resources','app.asar.unpacked','cli','dist','codebuddy-lite-wb.mjs');
test('healthy active version wins over staged and legacy layouts',async t=>{
  const base=await temp(t),local=join(base,'local'),programFiles=join(base,'pf'),root=join(local,'Programs','WorkBuddy');
  await version(root,'5.9.10');await version(root,'5.12.3');await version(root,'5.13.0');
  await put(join(root,'WorkBuddy.exe'));await put(join(root,'resources','app.asar'),'legacy-electron');
  await put(join(root,'activation.record'),RECORD('healthy','5.12.3'));
  const found=resolveWindowsWorkbuddyInstall({env:envFor(local,programFiles)});
  assert.ok(found);
  assert.equal(found.version,'5.12.3');assert.equal(found.layout,'versioned');assert.equal(found.source,'default-layout');
  assert.equal(found.directory,join(root,'versions','5.12.3'));
  assert.equal(found.executable,join(root,'versions','5.12.3','WorkBuddy-app.exe'));
  assert.equal(found.cliPath,cliIn(join(root,'versions','5.12.3')));
  assert.notEqual(found.executable,join(root,'WorkBuddy.exe'));
  // An activated version whose manifest is being rewritten still resolves to the
  // fixed executable name that 5.12.3 ships.
  await rm(join(root,'versions','5.12.3',MANIFEST_NAME));
  const unreadable=resolveWindowsWorkbuddyInstall({env:envFor(local,programFiles)});
  assert.equal(unreadable.version,'5.12.3');
  assert.equal(unreadable.executable,join(root,'versions','5.12.3','WorkBuddy-app.exe'));
});
test('missing or malformed activation scans complete numeric versions',async t=>{
  const base=await temp(t),local=join(base,'local'),programFiles=join(base,'pf'),root=join(local,'Programs','WorkBuddy'),record=join(root,'activation.record');
  await version(root,'5.9.10');await version(root,'5.12.3');
  const env=envFor(local,programFiles);
  const rows=[
    ['no record',undefined,'5.12.3'],
    ['wrong magic',RECORD('healthy','5.12.3').replace('WB-ACTIVATION-1','WB-ACTIVATION-2'),'5.12.3'],
    ['wrong line count',RECORD('healthy','5.12.3')+'\n7','5.12.3'],
    ['wrong state',RECORD('unknown','5.12.3'),'5.12.3'],
    ['wrong revision',RECORD('healthy','5.12.3').replace('\n1\n','\n0\n'),'5.12.3'],
  ];
  for(const [name,text,expected]of rows){
    if(text===undefined)await rm(record,{force:true});else await put(record,text);
    assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,expected,name);
  }
  // BOM and CRLF are accepted with or without a trailing newline.
  await put(record,'\uFEFF'+RECORD('healthy','5.12.3').replace(/\n/g,'\r\n')+'\r\n');
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.12.3','bom-crlf');
  await put(record,RECORD('healthy','5.12.3').replace(/\n/g,'\r\n'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.12.3','crlf-no-trailing-newline');
  assert.deepEqual(parseActivationRecord('\uFEFF'+RECORD('healthy','5.12.3').replace(/\n/g,'\r\n')),{state:'healthy',revision:'1',version:'5.12.3'});
  // The active executable disappeared: that version is skipped and the older
  // complete version is used.
  await put(record,RECORD('healthy','5.12.3'));
  await rm(join(root,'versions','5.12.3','WorkBuddy-app.exe'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.9.10','active-exe-missing');
});
test('scan rejects incomplete and unsafe manifests',async t=>{
  const base=await temp(t),local=join(base,'local'),root=join(local,'Programs','WorkBuddy');
  await version(root,'5.0.0',{manifest:'{not json'});
  await version(root,'5.0.1',{manifest:{version:'9.9.9',executable:'WorkBuddy-app.exe'}});
  await version(root,'5.0.2',{manifest:{version:'5.0.2',executable:'missing.exe'}});
  await version(root,'5.0.3',{manifest:{version:'5.0.3',executable:'folder.exe'}});
  await mkdir(join(root,'versions','5.0.3','folder.exe'));
  await version(root,'5.0.4',{manifest:{version:'5.0.4',executable:'../evil.exe'}});
  await version(root,'5.0.5',{manifest:{version:'5.0.5',executable:'C:\\tmp\\WorkBuddy.exe'}});
  await version(root,'5.0.6',{manifest:{version:'5.0.6',executable:'sub/WorkBuddy.exe'}});
  const good=await version(root,'5.1.0',{manifest:{version:'5.1.0',executable:'custom-app.exe'},exe:'custom-app.exe'});
  const found=resolveWindowsWorkbuddyInstall({env:envFor(local,join(base,'pf'))});
  assert.ok(found);
  assert.equal(found.version,'5.1.0');
  assert.equal(found.executable,join(good,'custom-app.exe'));
  assert.ok(workbuddyFileStamp(found.executable));
  // A directory named like the executable is never a usable target.
  assert.equal(workbuddyFileStamp(join(root,'versions','5.0.3','folder.exe')),undefined);
});
test('pending prefers the previous complete version and excludes the target',async t=>{
  const base=await temp(t),local=join(base,'local'),programFiles=join(base,'pf'),root=join(local,'Programs','WorkBuddy'),record=join(root,'activation.record');
  await version(root,'5.11.0');await version(root,'5.12.3');
  const env=envFor(local,programFiles);
  await put(record,RECORD('pending','5.12.3','5.11.0'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.11.0','previous-complete');
  await put(record,RECORD('pending','5.12.3','5.10.0'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.11.0','previous-missing');
  await put(record,RECORD('pending','5.12.3','-'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.11.0','previous-dash');
  // Only the staged target exists: nothing completed may be borrowed from it.
  const onlyBase=await temp(t),onlyLocal=join(onlyBase,'local'),onlyRoot=join(onlyLocal,'Programs','WorkBuddy');
  await version(onlyRoot,'5.12.3');
  await put(join(onlyRoot,'activation.record'),RECORD('pending','5.12.3','-'));
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(onlyLocal,join(onlyBase,'pf'))}),undefined,'only-staged');
  // The same process switches as soon as the record becomes healthy.
  await put(record,RECORD('healthy','5.12.3'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.12.3','activated');
});
test('WorkBuddy 5.13 bare completion marker resolves the standard executable of the previous version',async t=>{
  const base=await temp(t),local=join(base,'local'),root=join(local,'Programs','WorkBuddy'),env=envFor(local,join(base,'pf'));
  const previous=await version(root,'5.13.1',{manifest:{versioned:true}});await version(root,'5.13.2',{manifest:{versioned:true}});
  await put(join(root,'activation.record'),RECORD('pending','5.13.2','5.13.1'));
  const found=resolveWindowsWorkbuddyInstall({env});
  assert.equal(found?.version,'5.13.1');
  assert.equal(found.executable,join(previous,'WorkBuddy-app.exe'));
  assert.equal(found.cliPath,cliIn(previous));
  // The marker alone is not enough: the standard executable must exist, and versioned:false is no marker.
  const b2=await temp(t),l2=join(b2,'local'),r2=join(l2,'Programs','WorkBuddy');
  await version(r2,'5.13.1',{manifest:{versioned:true},exe:null});await version(r2,'5.13.0',{manifest:{versioned:false}});
  await put(join(r2,'activation.record'),RECORD('pending','5.13.2','5.13.1'));
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(l2,join(b2,'pf'))}),undefined);
});
test('scan ignores junctions on the versions directory and version entries',async t=>{
  const base=await temp(t),local=join(base,'local'),root=join(local,'Programs','WorkBuddy'),outside=join(base,'outside');
  await version(outside,'7.0.0');
  await mkdir(join(root,'versions'),{recursive:true});
  await symlink(join(outside,'versions','7.0.0'),join(root,'versions','7.0.0'),'junction');
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(local,join(base,'pf'))}),undefined,'version-junction');
  await rmdir(join(root,'versions','7.0.0'));
  const linked=join(base,'linked-local'),linkedRoot=join(linked,'Programs','WorkBuddy');
  await mkdir(linkedRoot,{recursive:true});
  await symlink(join(outside,'versions'),join(linkedRoot,'versions'),'junction');
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(linked,join(base,'pf'))}),undefined,'versions-junction');
  await rmdir(join(linkedRoot,'versions'));
});
test('legacy, per-user and registered roots resolve without launching a program',async t=>{
  const base=await temp(t);
  let registryCalls=0;const registry=()=>{registryCalls++;return undefined;};
  const machineLocal=join(base,'machine-local'),machineFiles=join(base,'machine-pf'),machineRoot=join(machineFiles,'WorkBuddy');
  await put(join(machineRoot,'WorkBuddyAI.exe'));await put(join(machineRoot,'resources','app.asar'),'legacy-electron');
  let found=resolveWindowsWorkbuddyInstall({env:envFor(machineLocal,machineFiles),readRegistryAppPath:registry});
  assert.equal(found.layout,'legacy');assert.equal(found.version,null);
  assert.equal(found.executable,join(machineRoot,'WorkBuddyAI.exe'));
  assert.equal(found.cliPath,cliIn(machineRoot));
  assert.equal(registryCalls,0);
  const userLocal=join(base,'user-local'),userRoot=join(userLocal,'Programs','WorkBuddy');
  await put(join(userRoot,'WorkBuddy.exe'));await put(join(userRoot,'resources','app.asar'),'legacy-electron');
  found=resolveWindowsWorkbuddyInstall({env:envFor(userLocal,join(base,'empty-pf')),readRegistryAppPath:registry});
  assert.equal(found.root,userRoot);assert.equal(found.layout,'legacy');
  const x86Files=join(base,'x86-pf');
  await put(join(x86Files,'WorkBuddyAI','WorkBuddyAI.exe'));await put(join(x86Files,'WorkBuddyAI','resources','app.asar'),'legacy-electron');
  found=resolveWindowsWorkbuddyInstall({env:{LOCALAPPDATA:join(base,'empty-local'),ProgramFiles:join(base,'empty-pf'),'ProgramFiles(x86)':x86Files},readRegistryAppPath:registry});
  assert.equal(found.root,join(x86Files,'WorkBuddyAI'));
  // A registration outside the standard roots is only a pointer to the install
  // root: version directories are still resolved there after the top-level file
  // was removed.
  const customRoot=join(base,'custom','workbuddy');
  await version(customRoot,'5.13.1');
  found=resolveWindowsWorkbuddyInstall({env:envFor(join(base,'empty-local-2'),join(base,'empty-pf-2')),readRegistryAppPath:()=>join(customRoot,'WorkBuddy.exe')});
  assert.equal(found.layout,'versioned');assert.equal(found.source,'registry');assert.equal(found.version,'5.13.1');
  assert.equal(found.root,customRoot);
  // A lone 5.12.3 launcher beside its record is not an old Electron app.
  const brokenLocal=join(base,'broken-local'),brokenRoot=join(brokenLocal,'Programs','WorkBuddy');
  await put(join(brokenRoot,'WorkBuddy.exe'));await put(join(brokenRoot,'activation.record'),RECORD('recovery','-'));
  registryCalls=0;
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(brokenLocal,join(base,'empty-pf-3')),readRegistryAppPath:registry}),undefined);
  assert.equal(registryCalls,1);
});
test('explicit EXE override wins for key lookup and falls back when unusable',async t=>{
  const base=await temp(t),local=join(base,'local'),root=join(local,'Programs','WorkBuddy'),env=envFor(local,join(base,'pf'));
  const active=await version(root,'5.12.3'),discovered=join(active,'WorkBuddy-app.exe');
  const override=join(base,'chosen','WorkBuddy.exe');await put(override,'fixture');
  assert.equal(findWorkbuddyAppExecutable('win32',base,{...env,WORKBUDDY_APP_EXECUTABLE:override},()=>undefined),override);
  assert.equal(findWorkbuddyAppExecutable('win32',base,{...env,WORKBUDDY_APP_EXECUTABLE:join(base,'missing.exe')},()=>undefined),discovered);
  const directory=join(base,'not-a-file.exe');await mkdir(directory,{recursive:true});
  assert.equal(findWorkbuddyAppExecutable('win32',base,{...env,WORKBUDDY_APP_EXECUTABLE:directory},()=>undefined),discovered);
});
test('automatic discovery rejects EXE symlinks while explicit overrides follow them',async t=>{
  const base=await temp(t),local=join(base,'local'),root=join(local,'Programs','WorkBuddy');
  const real=join(base,'real','WorkBuddy-app.exe');await put(real,'fixture');
  const link=join(base,'linked.exe');
  try{await symlink(real,link,'file');}catch(error){if(error.code==='EPERM'||error.code==='EACCES'){t.skip(`file symlinks unavailable: ${error.code}`);return;}throw error;}
  const env=envFor(local,join(base,'pf'));
  // A manifest-named EXE that is a link is not an automatic candidate.
  const linkedVersion=await version(root,'5.0.0',{manifest:{version:'5.0.0',executable:'linked.exe'},exe:null});
  await symlink(real,join(linkedVersion,'linked.exe'),'file');
  await version(root,'5.1.0');
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.1.0','manifest-symlink');
  // The healthy fixed-name fallback does not follow a link either.
  const healthyVersion=await version(root,'5.12.3',{manifest:null,exe:null});
  await symlink(real,join(healthyVersion,'WorkBuddy-app.exe'),'file');
  await version(root,'5.9.10');
  await put(join(root,'activation.record'),RECORD('healthy','5.12.3'));
  assert.equal(resolveWindowsWorkbuddyInstall({env})?.version,'5.9.10','healthy-fallback-symlink');
  // A legacy root EXE that is a link leaves no automatic result.
  const legacyFiles=join(base,'legacy-pf'),legacyRoot=join(legacyFiles,'WorkBuddy');
  await mkdir(legacyRoot,{recursive:true});
  await symlink(real,join(legacyRoot,'WorkBuddy.exe'),'file');
  assert.equal(resolveWindowsWorkbuddyInstall({env:envFor(join(base,'empty-local'),legacyFiles)}),undefined,'legacy-symlink');
  // The explicit WORKBUDDY_APP_EXECUTABLE override still accepts a file link.
  assert.equal(findWorkbuddyAppExecutable('win32',base,{...env,WORKBUDDY_APP_EXECUTABLE:link},()=>undefined),link,'explicit-symlink');
});
