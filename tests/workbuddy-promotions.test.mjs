import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeWorkbuddy} from '../app/core/catalog.mjs';
import {CatalogVerifier} from '../app/services/catalog-verifier.mjs';
import {F as Client} from '../bridges/workbuddy-bridge/vendor/workbuddy-connect-4.13.0.mjs';
import {workbuddyOffers,activeWorkbuddyOffer} from '../bridges/workbuddy-bridge/src/model-promotions.mjs';
import {bindVerifiedResponse,matchesResponse,sameModelId} from '../bridges/workbuddy-bridge/src/protocol.mjs';

const id='deepseek-v4.1-flash',name='DeepSeek-V4.1-Flash',time='2027-01-01T01:00:00+08:00';
const schedule={timezone:'Asia/Shanghai',validFrom:'2026-12-31T08:00:00+08:00',validUntil:'2027-01-15T00:00:00+08:00'};
const offer={id:'example-offer',kind:'discount',enabled:true,modelIds:[id],priority:200,schedule,discount:{factor:0},
  matchers:[{date_range:{start:'2026-12-31',end:'2027-01-14'}},{limit_authorized:false}]};
const raw={id,name,creditMultiplier:0.11,modelPromotions:workbuddyOffers(id,[offer])};

test('WorkBuddy free tier is tied to exact IDs, valid dates and a zero factor, with separate paid variants',async t=>{
  const models=[{id,name,credits:'x0.11 credits'},{id:id+'-paid',name,credits:'x0.11 credits'},
    {id:'glm-5.3-flash',name:'GLM-5.3-Flash',credits:'x0.08'},{id:'hy4.1-flash',name:'Hy4.1 flash',credits:'x0.00 credits'}]
    .map(m=>({...m,maxInputTokens:960000,maxOutputTokens:64000}));
  const promos=models.map(m=>({...offer,modelIds:[m.id],hover:{textZh:'never-retain-this'}}));
  const payload={code:0,data:{models,modelPromotions:promos,enterpriseId:'never-retain-this'}};
  t.mock.method(globalThis,'fetch',async()=>Response.json(payload));
  const rows=await new Client().fetchModels({accessToken:'fixture',uid:'fixture',domain:'codebuddy.cn'},undefined,{allModels:true});
  const selected=rows.map(r=>normalizeWorkbuddy(r,time));
  assert.deepEqual(selected.filter(m=>m.pricing.limited).map(m=>m.id),[id,'glm-5.3-flash','hy4.1-flash']);
  assert.doesNotMatch(JSON.stringify(rows),/never-retain/);
  assert.equal(selected[0].raw.creditMultiplier,0.11);assert.equal(selected[0].pricing.base,0);
  assert.equal(selected[0].pricing.original,0.11);assert.equal(selected[0].pricing.freeUntil,schedule.validUntil);
  assert.equal(selected[1].pricing.base,0.11);assert.equal(selected[1].pricing.free,false);
  assert.notEqual(normalizeWorkbuddy(rows[0],schedule.validUntil).identity,selected[0].identity);
});
test('offer evaluation observes Shanghai date boundaries and rejects unknown eligibility',()=>{
  assert.equal(activeWorkbuddyOffer(raw,schedule.validFrom).id,offer.id);
  assert.equal(activeWorkbuddyOffer(raw,'2027-01-14T15:59:59Z').id,offer.id);
  for(const at of ['2026-12-30T23:59:59Z',schedule.validUntil,'invalid'])assert.equal(activeWorkbuddyOffer(raw,at),null);
  for(const patch of [{enabled:false},{discount:{factor:0.01}},{modelIds:[id+'-paid']},{matchers:[{limit_authorized:true}]},{matchers:[{vipOnly:true}]},{schedule:{...schedule,timezone:'x/y'}}])
    assert.equal(activeWorkbuddyOffer({...raw,modelPromotions:workbuddyOffers(id,[{...offer,...patch}])},time),null);
});
test('an offer expiring or disappearing before a call stops generation; response alias cannot be supplied by clients',async()=>{
  let rows=[raw],now=Date.parse(time);
  const verifier=new CatalogVerifier(async()=>rows,{now:()=>now});
  const verify=()=>verifier.verify(id,name,{requireFree:true,offerId:offer.id});
  const body={model:id};bindVerifiedResponse(body,await verify(),now);
  assert.ok(matchesResponse(id+'-free',body));
  assert.equal(sameModelId(id+'-free',id),false);
  assert.equal(matchesResponse(id+'-paid',body),false);
  assert.equal(matchesResponse('glm-5.3-flash-free',body),false);
  assert.equal(matchesResponse(id+'-free',JSON.parse(JSON.stringify(body))),false);
  now=Date.parse(schedule.validUntil);await assert.rejects(verify(),/限免/);
  now=Date.parse(time);rows=[{...raw,modelPromotions:[]}];await assert.rejects(verify(),/限免/);
  rows=[raw,{...raw,id:id+'-free'}];await assert.rejects(verify(),/标识/);
});
