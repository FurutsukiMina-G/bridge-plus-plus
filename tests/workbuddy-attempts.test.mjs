import test from 'node:test';
import assert from 'node:assert/strict';
import {relayCompletion} from '../app/services/gateway-usage.mjs';
import {fixture,toolRequest,waitFor} from '../bridges/workbuddy-bridge/tests/hold-fake.mjs';

for(const failed of [false,true])test('native '+(failed?'failure':'success')+' keeps attempt totals in accounting and last context in the gateway event',async t=>{
  const f=await fixture(t),signal=new AbortController().signal;
  const response=await f.transport.chat(toolRequest(),signal);
  const failures=[],events=[],pending=relayCompletion(response,{write(){return true;},end(){}},{signal,includeUsage:false,onUsage:event=>events.push(event),onFailure:error=>failures.push(error)});
  await waitFor(()=>f.sessions[0]?.prompts.length);
  const s=f.sessions[0];
  for(const [i,input] of [170000,105000].entries()){
    const usage={input_tokens:input,output_tokens:10+i,cache_read_input_tokens:input-100};
    s.start(usage);
    s.emit({type:'stream_event',event:{type:'message_delta',delta:{stop_reason:'tool_use'},usage}});
  }
  if(failed)s.emit({type:'error',error:'synthetic failure'});
  else s.final('done',{usage:{input_tokens:106000,output_tokens:12,cache_read_input_tokens:105900}});
  await pending;
  assert.equal(failures.length,Number(failed));
  if(failed)assert.equal(failures[0].code,'upstream_failure');
  assert.equal(events.length,1);
  const {prompt_tokens,completion_tokens,cached_tokens,usage_accounting:a}=events[0].data;
  assert.equal(a.attempts,failed?2:3);
  assert.equal(a.known_prompt_tokens,failed?275000:381000);
  assert.equal(a.known_completion_tokens,failed?21:33);
  assert.equal(prompt_tokens,failed?105000:106000);
  assert.equal(completion_tokens,a.known_completion_tokens);
  assert.equal(cached_tokens,prompt_tokens-100);
});
