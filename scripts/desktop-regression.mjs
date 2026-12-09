import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {KimiAcpAdapter} from '../app/runtimes/kimi-acp.mjs';
import {nativeNode} from '../app/services/runtime-paths.mjs';
import {quotePowerShell} from '../app/services/native-launch.mjs';
import {catalogModel,expectedCommandResponses,terminalLine} from './desktop-qa-support.mjs';

const deniedReply={ok:true,value:{status:'denied',message:'用户已拒绝运行命令'}};

/** Real renderer and IPC checks, isolated files; no agent inference. */
export async function runRegression({driver,methods,store,capture,branch,runtimes,withCommandResponses,withServiceClipboard}){
  const {js,until,click,input,exists,escape,call,text,toast,pickEnv,reload}=driver;
  const projects=['a','b'].map(id=>({id:'qa-'+id,name:'QA '+id.toUpperCase(),path:join(store.root,'..','desktop-fixtures',id),createdAt:new Date().toISOString()}));
  for(const p of projects){await mkdir(p.path,{recursive:true});await writeFile(join(p.path,'sample.txt'),p.name);}
  const session={id:'qa-stream',projectId:'qa-a',runtimeId:'codex',selection:{modelKey:'native'},title:'流式显示检查',status:'idle',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  await store.mutate(s=>{s.projects=projects;s.sessions=[session];});
  try{
    await branch('projectDraftsAndEditors',async()=>{
      const waitForProjectFiles=async name=>{
        await until(async()=>await text('#rp-body .tree-pane .pane-title')===name,`${name} file pane`);
      };
      const openFile=async name=>{
        await waitForProjectFiles(name);
        await click('[data-file-path="sample.txt"]');
        await until(()=>exists('#edit-file, #editor'),'file preview or editor');
        if(await exists('#edit-file'))await click('#edit-file');
        await until(()=>exists('#editor'),'file editor');
      };
      await click('[data-new-in="qa-a"]');await input('#prompt','甲项目草稿');
      await click('[data-new-in="qa-b"]');await input('#prompt','乙项目草稿');
      await click('[data-new-in="qa-a"]');
      assert.equal(await js('document.querySelector("#prompt").value'),'甲项目草稿');
      await click('[data-rtab="files"]');await openFile('QA A');
      await input('#editor','甲项目未保存编辑');
      await click('[data-new-in="qa-b"]');await openFile('QA B');
      assert.equal(await js('document.querySelector("#editor").value'),'QA B');
      await input('#editor','乙项目未保存编辑');
      await click('[data-new-in="qa-a"]');await waitForProjectFiles('QA A');
      assert.equal(await js('document.querySelector("#editor").value'),'甲项目未保存编辑');
      await click('#save-file');
      await until(async()=>await readFile(join(projects[0].path,'sample.txt'),'utf8')==='甲项目未保存编辑','project A file save');
      assert.equal(await readFile(join(projects[1].path,'sample.txt'),'utf8'),'QA B');
      await capture('10-preserved-editor');
      await click('[data-new-in="qa-b"]');await waitForProjectFiles('QA B');
      assert.equal(await js('document.querySelector("#editor").value'),'乙项目未保存编辑');
      await click('#save-file');
      await until(async()=>await readFile(join(projects[1].path,'sample.txt'),'utf8')==='乙项目未保存编辑','project B file save');
    });

    await branch('terminalConfirmationAndIsolation',async()=>{
      await click('[data-new-in="qa-a"]');await click('[data-rtab="tasks"]');
      const denied='Write-Output "QA command cancelled"';
      const commandA='Start-Sleep -Milliseconds 300; [Console]::WriteLine("终端甲✓")';
      const commandB='[Console]::WriteLine("终端乙✓")';
      const responses=expectedCommandResponses([
        {command:denied,cwd:projects[0].path,response:1},
        {command:denied,cwd:projects[0].path,response:1},
        {command:commandA,cwd:projects[0].path,response:0},
        {command:commandB,cwd:projects[1].path,response:0}
      ]);
      const run=(projectId,command)=>call('terminal:run',{projectId,command});
      await withCommandResponses(responses.respond,async()=>{
        assert.deepEqual(await run('qa-a',denied),deniedReply);
        await input('#terminal-command',denied);
        await click('#terminal-form button');
        await until(async()=>await toast()===deniedReply.value.message,'terminal refusal toast');
        assert.equal(await js('document.querySelector("#terminal-command").value'),denied);
        assert.deepEqual(await methods['terminal:state']({projectId:'qa-a'}),{text:'',running:false});
        await capture('18-terminal-denied');
        assert.deepEqual(await run('qa-a',commandA),{ok:true,value:{status:'started'}});
        await click('[data-new-in="qa-b"]');
        assert.deepEqual(await run('qa-b',commandB),{ok:true,value:{status:'started'}});
      });
      responses.verify();
      for(const [projectId,line] of [['qa-a','终端甲✓'],['qa-b','终端乙✓']]){
        const state=()=>methods['terminal:state']({projectId});
        await until(async()=>!(await state()).running,`${projectId} terminal exit`);
        const output=(await state()).text;
        assert.ok(terminalLine(output,line),output);
        assert.ok(terminalLine(output,'[退出代码 0]'),output);
        assert.doesNotMatch(output,/QA command cancelled/);
      }
      await until(async()=>terminalLine(await text('#terminal-output'),'终端乙✓'),'project B terminal output');
      assert.doesNotMatch(await js('document.querySelector("#terminal-output").textContent'),/终端甲✓/);
      await click('[data-new-in="qa-a"]');
      assert.ok(terminalLine(await text('#terminal-output'),'终端甲✓'));
      assert.equal(await js('document.querySelector("#terminal-command").disabled'),false);
      await capture('11-isolated-terminal');
      return {run:2,cancel:2};
    });

    await branch('serviceKeyCopy',async()=>{
      await withServiceClipboard('qoder',async({key,writes})=>{
        const preview=key.slice(0,6)+'…'+key.slice(-4);
        await click('#open-settings');
        await click('[data-settings-tab="services"]');
        const button='[data-svc-key="qoder|copy"]';
        const keyRow='[data-service="qoder"] .svc-row:has([data-svc-key="qoder|copy"])';
        assert.equal(await text(`${keyRow} code`),preview);
        assert.equal(await exists('[data-svc-key="qoder|reveal"]'),false);
        await click(button);
        await until(async()=>await toast()==='密钥已复制','service copy toast');
        assert.equal(await text(`${keyRow} code`),preview);
        const reply=await call('bridgeService:key',{id:'qoder',action:'copy'});
        assert.ok(!JSON.stringify(reply).includes(key),'Full service key in copy reply');
        assert.deepEqual(reply,{ok:true,value:{copied:true,keyPreview:preview}});
        const reveal=await call('bridgeService:key',{id:'qoder',action:'reveal'});
        assert.equal(reveal.ok,false);
        assert.ok(!JSON.stringify(reveal).includes(key),'Full service key in reveal reply');
        assert.equal((await call('edit:command',{command:'paste'})).ok,false);
        assert.ok(!(await js('document.documentElement.outerHTML')).includes(key),'Full service key in renderer DOM');
        assert.equal(writes.length,2);
        assert.ok(writes.every(value=>value===key),'Main clipboard writer did not receive the full isolated key');
        await capture('19-service-key');
        await click('#close-settings');
      });
    });

    const client=runtimes.find(runtime=>['codex','antigravity','kimi'].includes(runtime.id)&&runtime.status==='ready'&&runtime.installed&&runtime.executable);
    await branch('nativeOpenConfirmation',async()=>{
      const cwd=projects[0].path;
      const args=[];
      let executable=client.executable;
      if(client.id==='antigravity'&&client.desktop){executable=client.desktop;args.push(cwd);}
      else if(/\.[cm]?js$/i.test(executable)){args.push(executable);executable=nativeNode().command;}
      const cancel={command:'& '+[executable,...args].map(quotePowerShell).join(' '),cwd,response:1};
      const responses=expectedCommandResponses([cancel,cancel]);
      await withCommandResponses(responses.respond,async()=>{
        assert.deepEqual(await call('native:open',{runtimeId:client.id,projectId:'qa-a'}),deniedReply);
        await click('#open-settings');
        await click('[data-settings-tab="runtimes"]');
        await click(`[data-open-runtime="${client.id}"]`);
        await until(async()=>await toast()===deniedReply.value.message,'native client refusal toast');
        responses.verify();
        await click('#close-settings');
      });
      return {runtimeId:client.id,outcome:'denied'};
    },client?null:'没有已就绪的 Codex、Antigravity 或 Kimi 独立客户端');

    await branch('streamingAndLayout',async()=>{
      await click('[data-session="qa-stream"]');
      assert.ok(await js('{const tile=document.querySelector("#env-chip .rt-tile");const height=tile.getBoundingClientRect().height;height>0&&height<=20;}'));
      assert.ok(await js('document.querySelector("#scroller").getBoundingClientRect().height>200'));
      assert.ok(await js('document.querySelector("#send").getBoundingClientRect().bottom<innerHeight'));
      assert.ok(await js('document.querySelector("#context-ring .ring").getBoundingClientRect().bottom<=innerHeight'));
      const label=()=>js('document.querySelector(".working-label")?.textContent??null'),userBlock=JSON.stringify('#chat [data-key^="user:"]');
      await store.mutate(()=>{session.status='running';});
      await store.event(session.id,{type:'user',text:'流式检查'});
      await until(()=>exists('#chat [data-key^="user:"]'),'streaming user block');
      await until(async()=>await label()==='等待模型响应','waiting for model label');
      await js(`window.qaUserBlock=document.querySelector(${userBlock})`);
      for(let i=0;i<12;i++){
        await store.event(session.id,{type:'text',text:'流式片段 ',turnId:'qa-turn'});
        if(i===5)await until(async()=>/流式片段/.test(await text('#chat')),'incremental response during the turn');
      }
      await until(async()=>await label()==='正在输出回复','streaming reply label');
      await until(async()=>((await text('#chat')).match(/流式片段/g)??[]).length===12,'all streamed fragments');
      assert.equal(await js('document.querySelectorAll("#chat .message:not(.user-message)").length'),1);
      // Streaming patches the transcript in place: the sent message is never recreated, so its entrance animation cannot replay.
      assert.equal(await js(`window.qaUserBlock===document.querySelector(${userBlock})`),true);
      await store.event(session.id,{type:'tool-start',name:'本地检查工具',toolId:'qa-tool',data:{fixture:true}});
      await until(()=>exists('details.tool'),'tool details');
      await until(async()=>await label()==='正在调用工具','tool activity label');
      assert.equal(await js('document.querySelector(".working-detail")?.textContent'),'本地检查工具');
      assert.equal(await js('document.querySelector(".footer-status")?.textContent'),'正在调用工具');
      await js('document.querySelector("details.tool").open=true');
      await store.event(session.id,{type:'notice',text:'测试过程中保留工具详情展开状态'});
      await until(async()=>/测试过程中保留工具详情展开状态/.test(await text('#chat')),'notice repaint');
      assert.equal(await js('document.querySelector("details.tool").open'),true);
      await store.event(session.id,{type:'usage',scope:'request',source:'gateway',turnId:'qa-turn',data:{prompt_tokens:20000,completion_tokens:0,cached_tokens:15000,cache_status:'reported',context_window:200000,first_token_ms:200,duration_ms:1200}});
      await until(async()=>/缓存命中 75%/.test(await text('#composer-footer')),'reported cache hit');
      assert.match(await js('document.querySelector("#context-ring").textContent'),/10%/);
      await store.event(session.id,{type:'turn-end',status:'completed',turnId:'qa-turn'});
      await store.mutate(()=>{session.status='completed';});
      await until(async()=>!await exists('.working'),'completed turn activity cleared');
      assert.equal(await js(`window.qaUserBlock===document.querySelector(${userBlock})`),true);
      await capture('12-streaming-chat');
    });

    await branch('approvalIdentityAndReload',async()=>{
      const permissionSession={...session,id:'qa-permissions',runtimeId:'kimi',title:'原生授权重启检查',status:'waiting'};
      await store.mutate(s=>{s.sessions.push(permissionSession);});
      await store.event(permissionSession.id,{type:'user',text:'本机授权恢复检查'});
      const options=[{kind:'allow_once',optionId:'once'},{kind:'allow_always',optionId:'session'},{kind:'reject_once',optionId:'reject'}];
      const request={id:0,method:'session/request_permission',params:{sessionId:'qa-child',options,toolCall:{title:'Bash',toolCallId:'qa-shell'}}};
      // Reproduce the old durable-ID collision with the renderer and journal.
      await store.event(permissionSession.id,{type:'approval',approvalId:'kimi:0',name:'Bash',choices:['approve','approve-session','reject'],data:request.params});
      await store.event(permissionSession.id,{type:'approval-resolved',approvalId:'kimi:0',choice:'approve'});
      await store.event(permissionSession.id,{type:'approval',approvalId:'kimi:0',name:'Bash',choices:['approve','approve-session','reject'],data:request.params});
      await click('[data-session="qa-permissions"]');
      await until(async()=>/授权已允许/.test(await text('#chat')),'legacy approval resolution');
      assert.equal(await js('document.querySelectorAll("#chat [data-approval]").length'),0);
      await store.event(permissionSession.id,{type:'approval-resolved',approvalId:'kimi:0',choice:'expired'});
      let fresh;const adapter=new KimiAcpAdapter({emit:async e=>{fresh=e;await store.event(permissionSession.id,e);}});await adapter.message(request);
      assert.notEqual(fresh.approvalId,'kimi:0');
      const approvalButtons=()=>js('[...document.querySelectorAll("#chat [data-approval]")].map(e=>e.dataset.approval)');
      await until(async()=>(await approvalButtons()).length===3,'fresh approval buttons');
      assert.deepEqual(await approvalButtons(),Array(3).fill(fresh.approvalId));
      await reload();
      await click('[data-session="qa-permissions"]');
      await until(async()=>(await approvalButtons()).length===3,'pending approval after reload');
      assert.deepEqual(await approvalButtons(),Array(3).fill(fresh.approvalId));
      await capture('16-approval-restart');
      await store.event(permissionSession.id,{type:'approval-resolved',approvalId:fresh.approvalId,choice:'expired'});await store.mutate(()=>{permissionSession.status='interrupted';});
    });

    const qoderModel=catalogModel(store.state.catalog,'qoder',{context:true});
    await branch('cacheProvenance',async()=>{
      const cacheSession={...session,id:'qa-cache',runtimeId:'kimi',title:'缓存来源检查',status:'completed',selection:{modelKey:qoderModel.key,identity:qoderModel.identity,contextTokens:qoderModel.contexts[0].tokens,reasoning:qoderModel.reasoning[0]}};
      await store.mutate(s=>{s.sessions.push(cacheSession);});await store.event(cacheSession.id,{type:'user',text:'缓存来源检查'});
      for(const cached of [900,1990])await store.event(cacheSession.id,{type:'usage',scope:'request',source:'gateway',turnId:'qa-cache-turn',data:{prompt_tokens:1000,completion_tokens:10,cached_tokens:cached,cache_status:'estimated',context_window:200000}});
      await click('[data-session="qa-cache"]');
      await until(async()=>/缓存命中\s*未报告/.test(await text('#composer-footer')),'unreported cache hit');
      assert.doesNotMatch(await text('#composer-footer'),/199%|90%/);await capture('17-cache-provenance');
      const projected=await call('session:events',{sessionId:cacheSession.id});
      assert.equal(projected.ok,true);
      assert.deepEqual(projected.value.events.filter(e=>e.type==='usage').map(e=>e.data.cached_tokens),[null,null]);
      assert.equal((await store.events(cacheSession.id)).find(e=>e.data?.cached_tokens===1990).data.cached_tokens,1990,'Original diagnostics must not be overwritten');
      await store.event(cacheSession.id,{type:'usage',scope:'request',source:'gateway',data:{prompt_tokens:1000,completion_tokens:10,cached_tokens:750,cache_status:'reported',context_window:200000}});
      await until(async()=>/缓存命中 75%/.test(await text('#composer-footer')),'reported cache hit after estimate');
      return {modelId:qoderModel.id};
    },qoderModel?null:'探针目录中没有带上下文窗口的可用 Qoder 模型');

    const model=catalogModel(store.state.catalog,'workbuddy',{context:true});
    const codexReady=runtimes.some(runtime=>runtime.id==='codex'&&runtime.status==='ready');
    await branch('modelRecovery',async()=>{
      const recovery={...session,id:'qa-rebind',title:'模型更新恢复检查',nativeId:'qa-native-preserved',selection:{modelKey:model.key,identity:'stale-identity',contextTokens:model.contexts[0].tokens,reasoning:model.reasoning[0]}};
      await store.mutate(s=>{s.sessions.push(recovery);});
      await store.event(recovery.id,{type:'user',text:'确认后应保留的历史'});
      await click('[data-session="qa-rebind"]');
      await until(()=>exists('#rebind-session-model'),'stale identity warning');
      await until(async()=>/确认后应保留的历史/.test(await text('#chat')),'recovery session history');
      await input('#prompt','恢复后继续发送的草稿');
      await click('#send');
      assert.equal(await js('document.querySelector("#prompt").value'),'恢复后继续发送的草稿');
      assert.equal((await store.events(recovery.id)).filter(e=>e.type==='user').length,1);
      await click('#rebind-session-model');
      assert.ok((await text('#modal')).includes(`模型 ID：${model.id}`));
      await capture('13-model-reconfirmation');
      await click('#modal-confirm');
      await until(()=>recovery.selection.identity===model.identity,'confirmed model identity');
      assert.equal(recovery.nativeId,'qa-native-preserved');
      assert.equal(recovery.runtimeId,'codex');
      await until(async()=>!await exists('#session-model-warning'),'resolved model warning');
      assert.match(await js('document.querySelector("#chat").textContent'),/确认后应保留的历史/);
      assert.equal(await js('document.querySelector("#prompt").value'),'恢复后继续发送的草稿');
      await capture('14-model-recovered');
      return {modelId:model.id};
    },!model?'探针目录中没有带上下文窗口的可用 WorkBuddy 模型':!codexReady?'Codex 未就绪，无法重新确认该会话的模型':null);

    await branch('nativeDefaultsSeparated',async()=>{
      const nativeMenu=async()=>{
        await click('#model-chip');
        if(!await exists('#native-id'))await click('[data-model-key="native"]');
        await until(()=>exists('#native-id'),'native model input');
      };
      await click('#new-session');
      await pickEnv('codex');await nativeMenu();
      await input('#native-id','qa-native-codex');
      await click('#save-model-default');
      await until(async()=>await toast()==='已记住此模型的参数搭配','saved native model default');
      assert.equal(store.state.preferences.modelDefaults['native:codex']?.nativeModel,'qa-native-codex');
      await escape();await pickEnv('kimi');await nativeMenu();
      assert.equal(await js('document.querySelector("#native-id").value'),'');
      await escape();await pickEnv('codex');await nativeMenu();
      assert.equal(await js('document.querySelector("#native-id").value'),'qa-native-codex');
      await escape();
    },codexReady&&runtimes.some(runtime=>runtime.id==='kimi'&&runtime.status==='ready')?null:'需要同时就绪的 Codex 和 Kimi 环境');

    await branch('terminalReload',async()=>{
      await reload();
      await click('[data-rtab="tasks"]');
      await until(async()=>terminalLine(await text('#terminal-output'),'终端甲✓'),'restored project A terminal output');
      assert.doesNotMatch(await text('#terminal-output'),/终端乙✓/);
      assert.equal(await js('document.querySelector("#terminal-command").disabled'),false);
    });
  }catch(error){
    // A broken key boundary could put a credential in the DOM. Keep its failure
    // report, but do not capture the page in that case.
    if(!await exists('#settings:not(.hidden) #service-grid').catch(()=>true)){
      await capture('regression-failure').catch(()=>{});
    }
    throw error;
  }
}
