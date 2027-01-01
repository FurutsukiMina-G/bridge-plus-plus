import {icon} from './icons.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const $=s=>document.querySelector(s);
const range=r=>r.start===r.end?'第 '+r.start+' 轮':'第 '+r.start+'–'+r.end+' 轮';
const label=(r,name)=>[name,r.project,r.title,range(r),r.chars+' 字',r.truncated?'已截取':''].filter(Boolean).join(' · ');

export function referenceQuery(value,caret=value?.length){
  if(typeof value!=='string'||!caret||caret>value.length)return null;
  const start=value.lastIndexOf('@',caret-1);
  if(start<0||start>0&&/[\w@.+%\\/-]/.test(value[start-1]))return null;
  const query=value.slice(start+1,caret);
  if(query.length>96||/[\r\n@]/.test(query)||/^\s/.test(query))return null;
  return {start,end:caret,query};
}

export function referenceMatches(snapshot,query,{projectId,sessionId}={}){
  const projects=new Map(snapshot.projects.map(p=>[p.id,p.name]));
  const environments=new Map(snapshot.runtimes.map(r=>[r.id,r.name]));
  const terms=query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return snapshot.sessions.filter(s=>s.id!==sessionId&&projects.has(s.projectId))
    .map(s=>({sessionId:s.id,title:s.title||'未命名会话',project:projects.get(s.projectId),runtimeId:s.runtimeId,
      environment:environments.get(s.runtimeId)??s.runtimeId,local:s.projectId===projectId,archived:s.archived===true,updatedAt:s.updatedAt??s.createdAt}))
    .filter(r=>terms.every(t=>[r.title,r.project,r.environment,r.runtimeId].some(v=>String(v).toLowerCase().includes(t))))
    .sort((a,b)=>Number(b.local)-Number(a.local)||String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export function referenceTags(refs=[],name=id=>id){
  return refs.map(r=>`<span class="reference-tag" title="${esc(label(r,name(r.runtimeId)))}">@ ${esc(name(r.runtimeId))} · ${esc(r.project)} / ${esc(r.title)} · ${range(r)}</span>`).join('');
}

export function sessionReferences({state,draftKey,tile,age,call,modal,action,changed}){
  const drafts=new Map();
  const list=(key=draftKey())=>drafts.get(key)??[];
  const clear=key=>drafts.delete(key);
  const restore=(key,items=[])=>{
    if(!items.length)return;
    const all=new Map(list(key).map(r=>[r.sessionId,r]));
    for(const item of items)all.set(item.sessionId,item);
    drafts.set(key,[...all.values()]);
  };
  const runtimeName=id=>state.snapshot?.runtimes.find(r=>r.id===id)?.name??id;
  let menu=null;
  function close(){
    menu=null;
    const el=$('#reference-menu');
    if(el){el.hidden=true;el.replaceChildren();}
    $('#prompt')?.removeAttribute('aria-activedescendant');
  }
  function update(prompt){
    const query=state.projectId&&prompt.selectionStart===prompt.selectionEnd&&referenceQuery(prompt.value,prompt.selectionStart);
    if(!query){close();return false;}
    const key=draftKey(),el=$('#reference-menu');
    if(!el)return false;
    const rows=referenceMatches(state.snapshot,query.query,state);
    const active=menu?.key===key&&menu.query===query.query?Math.min(menu.active,Math.max(0,rows.length-1)):0;
    menu={...query,key,rows,active,prompt,original:prompt.value};
    const picked=new Set(list().map(r=>r.sessionId));
    el.innerHTML=`<div class="reference-head"><b>引用会话</b><span>按标题、项目或环境查找 · ${rows.length}</span></div>`+
      (rows.length?`<div class="reference-list" role="listbox" aria-label="可引用的会话">${rows.map((r,i)=>
       `<button id="reference-row-${i}" role="option" type="button" aria-selected="${i===active}" data-reference-index="${i}" class="reference-row${i===active?' active':''}">
          ${tile({id:r.runtimeId})}<span class="reference-info"><strong>${esc(r.title)}</strong><small>${esc(r.environment)} · ${esc(r.project)}${r.archived?' · 已归档':''}</small></span>
          <span class="reference-time">${picked.has(r.sessionId)?'已选':esc(age(r.updatedAt))}</span></button>`).join('')}</div>
          <div class="slash-foot">↑↓ 选择 · Enter / Tab 预览 · Esc 关闭</div>`:
        '<div class="slash-note">没有匹配的其他会话，可更换项目名、运行环境或标题关键词。</div>');
    el.hidden=false;
    focusRow();
    return true;
  }
  function focusRow(){
    if(!menu?.rows.length)return;
    const el=$('#reference-menu');
    const prev=el.querySelector('.active');
    prev?.classList.remove('active');prev?.setAttribute('aria-selected','false');
    const next=el.querySelector('[data-reference-index="'+menu.active+'"]');
    next.classList.add('active');next.setAttribute('aria-selected','true');
    menu.prompt.setAttribute('aria-activedescendant',next.id);next.scrollIntoView({block:'nearest'});
  }
  function pick(i){
    const trigger=menu,selected=trigger?.rows[i];
    if(!selected)return;
    close();
    void action(()=>preview(selected.sessionId,trigger));
  }
  function keydown(e){
    if(!menu||e.isComposing)return false;
    if(e.key==='Escape'){e.preventDefault();close();return true;}
    const n=menu.rows.length;
    if(!n)return false;
    if(['ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault();menu.active=(menu.active+(e.key==='ArrowUp'?-1:1)+n)%n;focusRow();return true;
    }
    if(e.key==='Tab'||e.key==='Enter'&&!e.shiftKey){e.preventDefault();pick(menu.active);return true;}
    return false;
  }
  function render(){
    const tray=$('#reference-tray');if(!tray)return;
    const rows=list();tray.hidden=!rows.length;
    tray.innerHTML=rows.map((r,i)=>`<div class="reference-chip">
      <button type="button" data-preview-reference="${i}" title="${esc(label(r,runtimeName(r.runtimeId)))}">
        ${tile({id:r.runtimeId})}<span>@ ${esc(r.title)}</span><small>${range(r)}${r.truncated?' · 已截取':''}</small></button>
      <button type="button" class="icon-btn xs" data-remove-reference="${i}" aria-label="移除引用 ${esc(r.title)}" title="移除引用">${icon('close')}</button></div>`).join('');
  }
  function mount(){
    close();render();
    const el=$('#reference-menu'),tray=$('#reference-tray');
    el.addEventListener('mousedown',e=>e.preventDefault());
    el.addEventListener('click',e=>{const item=e.target.closest('[data-reference-index]');if(item)pick(Number(item.dataset.referenceIndex));});
    tray.addEventListener('click',e=>{
      const p=e.target.closest('[data-preview-reference]'),d=e.target.closest('[data-remove-reference]');
      if(p){const row=list()[Number(p.dataset.previewReference)];if(row)void action(()=>preview(row.sessionId,null,row));}
      if(d){const rows=list().slice();rows.splice(Number(d.dataset.removeReference),1);drafts.set(draftKey(),rows);render();$('#prompt')?.focus();}
    });
  }
  async function preview(sessionId,trigger,existing){
    const key=trigger?.key??draftKey();
    if(key!==draftKey())return;
    if(list().length>=8&&!list().some(r=>r.sessionId===sessionId))throw new Error('一条消息最多引用 8 个会话。');
    let selected,revision=0;
    let value=await call('session:reference',existing??{sessionId});
    if(key!==draftKey()||$('#modal').open||trigger&&trigger.original!==trigger.prompt.value)return;
    const ref=value.reference;
    const original=state.snapshot.sessions.find(r=>r.id===sessionId);
    const other=original?.projectId!==state.projectId;
    const body=`<div class="reference-source">${tile({id:ref.runtimeId})}<div class="reference-info"><strong>${esc(ref.title)}</strong><small>${esc(runtimeName(ref.runtimeId))} · ${esc(ref.project)}${other?' · 跨项目':''}</small></div></div>
      <div class="reference-controls"><label>引用第 <input type="number" id="reference-start" min="1" max="${ref.total}" value="${ref.start}" aria-label="起始轮次"></label>
      <label>到 <input type="number" id="reference-end" min="1" max="${ref.total}" value="${ref.end}" aria-label="结束轮次"> 轮</label>
      <span>共 ${ref.total} 轮</span><button type="button" class="btn sm" id="reference-last">最近 5 轮</button><button type="button" class="btn sm" id="reference-all">全部</button></div>
      <div id="reference-summary" role="status"></div><pre id="reference-excerpt"></pre>
      <p class="reference-disclosure">发送时，当前会话的模型将收到上方对话文字。请确认内容可分享。工具输出、思考过程和附件不随引用发送。</p>`;
    modal('预览会话引用',body,async()=>{
      if(!selected||draftKey()!==key)throw new Error('草稿已改变，请重新选择引用。');
      if(trigger){
        const {prompt,start,end,original}=trigger;
        if(prompt!==$('#prompt')||prompt.value!==original)throw new Error('草稿已改变，请重新选择引用。');
        prompt.setRangeText('',start,end,'end');
        changed(prompt);
      }
      restore(key,[selected]);render();
    },{confirm:existing?'更新引用':'添加引用'});
    const dialog=$('#modal'),start=$('#reference-start'),end=$('#reference-end');
    const button=$('#modal-confirm'),summary=$('#reference-summary'),excerpt=$('#reference-excerpt');
    dialog.classList.add('reference-dialog');
    dialog.addEventListener('close',()=>{
      revision++;excerpt.textContent='';dialog.classList.remove('reference-dialog');
      if(key===draftKey())$('#prompt')?.focus();
    },{once:true});
    function show(){
      selected=value.reference;excerpt.textContent=value.excerpt;excerpt.scrollTop=0;
      summary.textContent=selected.chars+' 字'+(selected.truncated?' · 选段过长，已截取末尾，可缩小范围':' · 已选 '+(selected.end-selected.start+1)+' 轮');
      summary.classList.toggle('truncated',selected.truncated);button.disabled=false;
    }
    async function refresh(){
      const attempt=++revision;
      selected=null;button.disabled=true;excerpt.textContent='';
      const lo=start.valueAsNumber,hi=end.valueAsNumber;
      if(!Number.isInteger(lo)||!Number.isInteger(hi)||lo<1||hi>ref.total||lo>hi){summary.textContent='请输入有效的起止轮次。';return;}
      summary.textContent='正在读取选段…';
      try{
        const next=await call('session:reference',{sessionId,through:ref.through,start:lo,end:hi});
        if(attempt!==revision||!dialog.open)return;
        value=next;show();
      }catch(error){if(attempt===revision)summary.textContent=error.message;}
    }
    for(const input of [start,end])input.addEventListener('input',refresh);
    $('#reference-all').onclick=()=>{start.value=1;end.value=ref.total;void refresh();};
    $('#reference-last').onclick=()=>{start.value=Math.max(1,ref.total-4);end.value=ref.total;void refresh();};
    show();
  }
  return {list,clear,restore,close,update,keydown,mount,render,tags:rows=>referenceTags(rows,runtimeName)};
}
