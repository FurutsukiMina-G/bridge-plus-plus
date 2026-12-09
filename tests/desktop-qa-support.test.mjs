import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogModel,preferredNativeModel,recordBranch,expectedCommandResponses,terminalLine} from '../scripts/desktop-qa-support.mjs';

test('QA uses the first eligible observed model for a source and can require a context',()=>{
  const available={id:'fixture-b',source:'antigravity',enabled:true,contexts:[]};
  const withContext={...available,id:'fixture-c',contexts:[{tokens:100000}]};
  const catalog={antigravity:{models:[
    {...available,id:'disabled',enabled:false},
    {...available,id:'no-tools',tools:false},
    {...available,id:'wrong-source',source:'workbuddy'},
    available,withContext
  ]}};
  assert.equal(catalogModel(catalog,'antigravity'),available);
  assert.equal(catalogModel(catalog,'antigravity',{context:true}),withContext);
  assert.equal(catalogModel(catalog,'workbuddy'),undefined);
});

test('QA selects a known visible native model with the highest observed reasoning tier',()=>{
  const row=(id,hidden,...reasoning)=>({id,hidden,reasoning});
  const lower=row('lower',false,'low','high');
  const highest=row('highest',false,'medium','ultra');
  const rows=[row('hidden',true,'ultra'),row('unknown',null,'ultra'),lower,highest,row('later',false,'ultra')];
  assert.equal(preferredNativeModel(rows),highest);
  assert.equal(preferredNativeModel(rows.slice(0,3)),lower);
  assert.equal(preferredNativeModel(rows.slice(0,2)),undefined);
  const defaults=row('no-efforts',false);
  assert.equal(preferredNativeModel([defaults]),defaults);
  assert.equal(preferredNativeModel([]),undefined);
});

test('QA branch records completed, skipped and failed checks without marking a skipped check as passed',async()=>{
  const branches={};
  await recordBranch(branches,'loaded',()=>({count:2}));
  await recordBranch(branches,'unavailable',()=>assert.fail('must not run'), 'missing fixture');
  const failure=new Error('assertion failed');
  await assert.rejects(recordBranch(branches,'failed',async()=>{throw failure;}),error=>error===failure);
  assert.deepEqual(JSON.parse(JSON.stringify(branches)),{
    loaded:{status:'passed',count:2},
    unavailable:{status:'skipped',reason:'missing fixture'},
    failed:{status:'failed',reason:'assertion failed'}
  });
});

test('QA command responses match only the next exact fixture and report unmatched confirmations',()=>{
  const cwd='C:\\Fixture\\Project';
  const run={command:'Write-Output run',cwd,response:0};
  const cancel={command:'Write-Output cancel',cwd,response:1};
  const responses=expectedCommandResponses([cancel,run]);
  assert.throws(responses.verify,/was not shown/);
  assert.deepEqual(responses.respond(cancel),{response:1});
  assert.deepEqual(responses.respond(run),{response:0});
  responses.verify();
  for(const wrong of [{...run,cwd:'C:\\Fixture\\Other'},{...run,command:'Write-Output other'}]){
    const guarded=expectedCommandResponses([run]);
    assert.deepEqual(guarded.respond(wrong),{response:1});
    assert.deepEqual(guarded.respond(run),{response:0});
    assert.throws(guarded.verify,/Unexpected native command confirmation/);
  }
});

test('a PowerShell command echo is not proof of execution or successful exit',()=>{
  const echo='❯ [Console]::WriteLine("终端甲✓")\n';
  assert.equal(terminalLine(echo,'终端甲✓'),false);
  assert.equal(terminalLine(echo+'终端甲✓\r\n\n[退出代码 0]\n','终端甲✓'),true);
  assert.equal(terminalLine(echo+'\n[退出代码 1]\n','[退出代码 0]'),false);
});
