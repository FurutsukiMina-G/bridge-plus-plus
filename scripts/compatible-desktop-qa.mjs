import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function compatibleDesktopQA({driver,methods,store,runtimes,capture}){
  const key=randomUUID(),id='local/fixture-v27';
  const requests=[];
  const quoted=[];
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+key){res.writeHead(401);res.end();return;}
    if(req.url==='/v1/models'){
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({data:[{id,context_window:65536,max_output_tokens:4096}]}));return;
    }
    let data='';for await(const chunk of req)data+=chunk;
    const body=JSON.parse(data);
    if(data.includes('CROSS_REFERENCE_OK'))quoted.push({hidden:data.includes('HIDDEN_REFERENCE'),older:data.includes('EXCLUDED_ROUND')});
    requests.push(body.model);
    if(req.url!=='/v1/chat/completions'||body.model!==id||data.includes(key)){res.writeHead(400);res.end();return;}
    const frame={id:'chatcmpl-test',model:id,created:1770000000};
    const message={role:'assistant',content:'Local fixture complete.'};
    if(!body.stream){
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({...frame,object:'chat.completion',choices:[{index:0,message,finish_reason:'stop'}]}));return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const [delta,finish_reason]of [[message,null],[{},'stop']]){
      res.write('data: '+JSON.stringify({...frame,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const source='openai',baseURL='http://127.0.0.1:'+server.address().port+'/v1';
    const configured=await driver.call('provider:configure',{source,baseURL,apiKey:key});
    assert.equal(configured.ok,true,configured.error);
    const snapshot=await methods.snapshot();
    assert.equal(snapshot.compatible.openai.hasKey,true);
    assert.equal(JSON.stringify(snapshot).includes(key),false);
    assert.equal((await readFile(join(store.root,'../providers/compatible.json'),'utf8')).includes(key),false);
    const model=snapshot.catalog.openai.models[0];
    assert.equal(model.id,id);
    const from='qa-quote-source';
    await store.mutate(state=>state.sessions.push({id:from,projectId:'qa-b',runtimeId:'codex',title:'检查部署脚本与回滚方案',
      selection:{modelKey:'native'},status:'completed',archived:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}));
    for(const [type,text]of [['user','先看历史步骤'],['text','EXCLUDED_ROUND'],['user','回滚时需要核对什么？'],['thinking','HIDDEN_REFERENCE'],['tool-output','HIDDEN_REFERENCE'],['text','核对构建版本与安装包摘要。校验标记 CROSS_REFERENCE_OK']]){
      await store.event(from,{type,text});
    }
    const zcode=runtimes.find(r=>r.id==='zcode');
    if(process.env.AWB_CHECK_ZCODE==='1')assert.equal(zcode?.status,'ready',zcode?.reason);
    for(const runtimeId of ['pi','opencode',...zcode?.status==='ready'?['zcode']:[]]){
      assert.ok(runtimes.find(r=>r.id===runtimeId)?.installed);
      const session=await methods['session:create']({projectId:'qa-a',runtimeId,selection:{modelKey:model.key,identity:model.identity},recordRules:false});
      const calls=requests.length;
      await methods['session:prompt']({sessionId:session.id,text:'Return the local fixture result.'});
      await driver.until(()=>['completed','failed','interrupted'].includes(store.session(session.id).status),runtimeId+' completion',80000);
      assert.equal(store.session(session.id).status,'completed',store.session(session.id).lastFailure?.message);
      if(runtimeId==='zcode'){
        assert.equal(store.session(session.id).permissionMode,'ask');
        assert.match(store.session(session.id).nativeId,/^sess_/);
      }
      assert.ok(store.session(session.id).nativeId);
      assert.ok(requests.length>calls);
      const list=await methods['session:commands']({sessionId:session.id});
      assert.equal(list.stale,false);
      const name={pi:'session',opencode:'review',zcode:'usage'}[runtimeId];
      assert.ok(list.commands.some(c=>c.name===name));
      assert.ok(!list.commands.some(c=>['model','login','bridgepp-permissions','site-deploy'].includes(c.name)));
      const prior=requests.length;
      await methods['session:prompt']({sessionId:session.id,text:'/'+name});
      await driver.until(()=>['completed','failed','interrupted'].includes(store.session(session.id).status),runtimeId+' slash',80000);
      assert.equal(store.session(session.id).status,'completed',store.session(session.id).lastFailure?.message);
      if(runtimeId==='opencode')assert.ok(requests.length>prior);
      else assert.equal(requests.length,prior);
      if(await driver.exists('#settings:not(.hidden)'))await driver.click('#close-settings');
      const selector='[data-session="'+session.id+'"]';
      await driver.until(()=>driver.exists(selector),runtimeId+' session');
      await driver.click(selector);
      await driver.js('document.querySelector("#prompt").focus()');
      await driver.input('#prompt','/');
      await driver.until(()=>driver.js('Array.from(document.querySelectorAll("#slash-menu .slash-name")).some(el=>el.textContent==='+JSON.stringify('/'+name)+')'),runtimeId+' slash menu');
      await capture('26-slash-'+runtimeId);
      await driver.input('#prompt','/'+name.slice(0,3));
      await driver.until(()=>driver.text('#slash-menu .active .slash-name').then(t=>t==='/'+name),runtimeId+' slash filter');
      await driver.js('document.querySelector("#prompt").dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true}))');
      assert.equal(await driver.js('document.querySelector("#prompt").value'),'/'+name+' ');
      await driver.input('#prompt','');
      if(runtimeId==='pi'){
        assert.match(await driver.js('document.querySelector("#prompt").placeholder'),/\/.*@/);
        await capture('27-reference-empty');
        await driver.input('#prompt','请核对回滚步骤。@Codex 部署');
        await driver.until(()=>driver.exists('#reference-menu:not([hidden]) .reference-row'),'reference search');
        assert.match(await driver.text('#reference-menu'),/QA B/);
        await capture('28-reference-picker');
        await driver.js('document.querySelector("#prompt").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
        await driver.until(()=>driver.exists('#modal[open] #reference-excerpt'),'preview transcript');
        await driver.input('#reference-start','2');
        await driver.until(()=>driver.enabled('#modal-confirm'),'confirm preview');
        const preview=await driver.text('#reference-excerpt');
        assert.match(preview,/CROSS_REFERENCE_OK/);assert.doesNotMatch(preview,/EXCLUDED_ROUND|HIDDEN_REFERENCE/);
        await capture('29-reference-preview');
        await driver.click('#modal-confirm');
        await driver.until(()=>driver.exists('.reference-chip'),'reference chip');
        assert.equal(await driver.js('document.querySelector("#prompt").value'),'请核对回滚步骤。');
        await capture('30-reference-attached');
        await driver.click('[data-remove-reference="0"]');
        assert.equal(await driver.exists('.reference-chip'),false);
        await driver.input('#prompt','请核对回滚步骤。@部署');
        await driver.click('#reference-row-0');
        await driver.until(()=>driver.exists('#modal[open] #reference-excerpt'),'second preview');
        await driver.input('#reference-start','2');
        await driver.click('#modal-confirm');
        await driver.until(()=>driver.exists('.reference-chip'),'re-attach');
        await driver.js('document.querySelector("#prompt").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
        await driver.until(()=>quoted.length>0&&store.session(session.id).status==='completed','reference received',30000);
        assert.deepEqual(quoted,[{hidden:false,older:false}]);
        await driver.until(()=>driver.exists('.user-message .reference-tag'),'reference journal');
        await capture('31-reference-sent');
      }
      await driver.click('[data-new-in="qa-a"]');
      assert.equal((await readFile(join(store.root,'sessions',session.id+'.jsonl'),'utf8')).includes(key),false);
    }
    assert.ok(requests.every(value=>value===id));
    if(process.env.AWB_CHECK_OPENCODE_CATALOG==='1'){
      await methods['provider:refresh']({source:'opencode'});
      const live=await methods.snapshot(),items=live.catalog.opencode.models;
      assert.ok(items.some(m=>m.tier==='go'&&!m.boundRuntime));assert.ok(items.some(m=>m.tier==='free'&&m.boundRuntime==='opencode'));
      if(process.env.AWB_CHECK_OPENCODE_LOGIN==='1'){
        assert.equal(live.compatible.opencode.mode,'local');
        assert.equal(live.compatible.opencode.login?.state,'detected');
        assert.deepEqual(Object.keys(live.compatible.opencode.login).sort(),['message','state']);
        if(!await driver.exists('#settings:not(.hidden)'))await driver.click('#open-settings');
        await driver.click('[data-settings-tab="sources"]');
        await driver.until(()=>driver.js('document.querySelector("#source-grid")?.textContent.includes("Go 使用本机")'),'Go local account label');
        await capture('20-opencode-login');
        await driver.click('[data-configure-source="opencode"]');
        assert.equal(await driver.js('document.querySelector("#source-secret").value'),'');
        await capture('21-opencode-optional-key');
        await driver.click('#modal-cancel');
        const free=items.find(m=>m.tier==='free'&&m.tools!==false);
        const sourceRow='[data-use-model='+JSON.stringify(free.key)+']';
        assert.equal(await driver.text(sourceRow),'用 OpenCode 新建');
        await driver.input('#catalog-search',free.id);
        await driver.js('document.querySelector("#model-rows").scrollIntoView({block:"center"})');
        await capture('22-opencode-free-catalog');
        await driver.click(sourceRow);
        const env=()=>driver.js('document.querySelector("#env-chip").dataset.value');
        const model=()=>driver.js('document.querySelector("#model-chip").dataset.value');
        assert.equal(await env(),'opencode');assert.equal(await model(),free.key);
        const showGroup=async()=>{
          await driver.click('#model-chip');
          if(!await driver.exists('[data-model-key^="opencode:go:"]'))await driver.click('[data-model-group="opencode"]');
          assert.ok(await driver.exists('[data-model-key^="opencode:go:"]'));
        };
        await showGroup();assert.ok(await driver.exists('[data-model-key^="opencode:free:"]'));
        await driver.escape();
        await driver.pickEnv('pi');
        assert.equal(await env(),'pi');assert.equal(await model(),'');
        const group='[data-model-group="opencode-free"]',freeRow='[data-model-key='+JSON.stringify(free.key)+']';
        const locked=async()=>{
          assert.equal(await driver.exists(group+'[aria-expanded="false"]'),true);
          assert.equal(await driver.exists('[data-model-key^="opencode:free:"]'),false);
          assert.equal(await driver.js(`document.querySelector('${group}').getAttribute('aria-description')`),'仅能在opencode环境使用');
        };
        await driver.click('#model-chip');
        await locked();
        await driver.mouse(group,{hover:true});
        assert.equal(await driver.js(`getComputedStyle(document.querySelector('${group}'),'::after').content`),'"仅能在opencode环境使用"');
        await capture('23-free-collapsed');
        await driver.input('#menu-search',free.id);
        await locked();
        await driver.mouse(group);
        await driver.until(()=>driver.exists('#modal[open] #modal-cancel'),'free switch dialog');
        assert.equal(await driver.text('#modal .modal-body'),'将切换到opencode环境');
        await capture('24-free-confirm');
        await driver.mouse('#modal-cancel');
        await locked();assert.equal(await env(),'pi');
        assert.equal(await driver.js('document.querySelector("#menu-search").value'),free.id);
        await driver.input('#menu-search','');
        await driver.mouse(group);
        await driver.until(()=>driver.exists('#modal[open] #modal-confirm'),'free switch confirm');
        await driver.mouse('#modal-confirm');
        await driver.until(()=>driver.exists(freeRow),'free model after confirmation');
        assert.equal(await env(),'opencode');assert.equal(await model(),'');
        assert.ok(await driver.exists(group+'[aria-expanded="true"]'));
        await capture('25-free-expanded');
        await driver.click(freeRow);
        assert.equal(await model(),free.key);
        await driver.escape();await driver.pickEnv('pi');assert.equal(await model(),'');
        await showGroup();await locked();
        await driver.escape();
        await driver.pickEnv('opencode');await driver.click('#model-chip');
        assert.equal(await driver.exists(freeRow),true);
        assert.equal(await driver.exists('#modal[open]'),false);
        await driver.escape();
        const rejected=await driver.call('preference:save',{modelKey:free.key,value:{runtimeId:'pi'}});
        assert.equal(rejected.ok,false);assert.match(rejected.error,/OpenCode/);
        const wrongRuntime=await driver.call('session:create',{projectId:'qa-a',runtimeId:'pi',selection:{modelKey:free.key,identity:free.identity}});
        assert.equal(wrongRuntime.ok,false);assert.match(wrongRuntime.error,/OpenCode/);
      }
      return {requests:requests.length,go:items.filter(m=>m.tier==='go').length,free:items.filter(m=>m.tier==='free').length};
    }
    return {requests:requests.length};
  }finally{server.closeAllConnections();server.close();}
}
