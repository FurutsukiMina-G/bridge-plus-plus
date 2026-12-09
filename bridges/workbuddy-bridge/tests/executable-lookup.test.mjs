import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createExecutableLookup} from '../src/executable-lookup.mjs';
async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'bridgepp-wb-lookup-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return directory;
}
test('lookup tracks activation changes and file replacement',async t=>{
  const directory=await fixture(t),a=join(directory,'a.exe'),b=join(directory,'b.exe'),c=join(directory,'c.exe');
  await writeFile(a,'a');await writeFile(b,'b');
  let selected=a,now=0;const calls=[];
  const lookup=createExecutableLookup({locate:()=>selected,load:async file=>{calls.push(file);return 'key:'+file;},now:()=>now,failureTtlMs:1000});
  assert.equal(await lookup.read(),'key:'+a);
  assert.equal(await lookup.read(),'key:'+a);
  assert.deepEqual(calls,[a]);
  // The old version directory still exists, but the record now selects another.
  selected=b;
  assert.equal(await lookup.read(),'key:'+b);
  selected=a;
  assert.equal(await lookup.read(),'key:'+a);
  assert.deepEqual(calls,[a,b,a]);
  // A deleted path is not a key source.
  await rm(a);
  assert.equal(await lookup.read(),undefined);
  assert.equal(calls.length,3);
  // Replacing the file at the same path changes the fingerprint.
  await writeFile(a,'a2');now+=1;selected=a;
  assert.equal(await lookup.read(),'key:'+a);
  assert.equal(calls.length,4);
  // No installation, then one appears.
  selected=c;
  assert.equal(await lookup.read(),undefined);
  await writeFile(c,'c');
  assert.equal(await lookup.read(),'key:'+c);
  assert.equal(calls.length,5);
  selected=undefined;
  assert.equal(await lookup.read(),undefined);
});
test('lookup coalesces calls and isolates failures by executable',async t=>{
  const directory=await fixture(t),a=join(directory,'a.exe'),b=join(directory,'b.exe');
  await writeFile(a,'a');await writeFile(b,'b');
  let selected=a,now=0;const loads=[];
  const lookup=createExecutableLookup({locate:()=>selected,load:file=>new Promise((resolve,reject)=>loads.push({file,resolve,reject})),now:()=>now,failureTtlMs:100});
  const first=lookup.read(),second=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,1);
  assert.equal(loads[0].file,a);
  selected=b;
  const third=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,2);
  assert.equal(loads[1].file,b);
  loads[1].resolve('b-key');
  assert.equal(await third,'b-key');
  // The slower old query finishes after the switch and cannot overwrite it.
  loads[0].resolve('a-key');
  assert.equal(await first,undefined);
  assert.equal(await second,undefined);
  assert.equal(await lookup.read(),'b-key');
  // A failure of the old executable cools down only that executable.
  selected=a;
  const failing=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,3);
  loads[2].reject(new Error('old failure'));
  await assert.rejects(failing,/old failure/);
  assert.equal(await lookup.read(),undefined);
  assert.equal(loads.length,3);
  // The new executable is not blocked by the old executable's cooldown.
  selected=b;
  const afterFailure=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,4);
  loads[3].resolve('b-key-again');
  assert.equal(await afterFailure,'b-key-again');
  selected=a;now+=101;
  const retry=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,5);
  loads[4].resolve('a-key-2');
  assert.equal(await retry,'a-key-2');
  // clear() drops both the success and the failure memory.
  lookup.clear();
  const cleared=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,6);
  assert.equal(loads[5].file,a);
  loads[5].resolve('a-key-3');
  assert.equal(await cleared,'a-key-3');
  selected=b;
  const clearedB=lookup.read();
  await Promise.resolve();
  assert.equal(loads.length,7);
  loads[6].resolve('b-key-2');
  assert.equal(await clearedB,'b-key-2');
});
