import {icon} from './icons.js';

/* The composer's `/` menu: each execution environment's own slash commands.
   The view comes from session:commands / runtime:commands: {runtimeId, source:'native'|'curated'|'none',
   commands:[{name,description,hint,aliases,kind:'command'|'skill'}], note, stale}. Pure functions: no DOM, no state. */

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

// Keep the runtime's full description available on hover. Short descriptions
// leave enough room for argument hints in the compact composer.
const descriptions={
  opencode:{init:'生成或完善项目 AGENTS.md',review:'审查未提交的改动、提交、分支或 PR',opencode:'查询 OpenCode 文档与用法',goal:'设置、暂停、恢复或清除目标',compact:'压缩当前会话上下文'},
  zcode:{init:'生成或完善项目 AGENTS.md',goal:'查看或管理长期目标',compact:'按指定重点压缩上下文'},
  dsh:{compact:'压缩较早的会话历史',goal:'查看或管理长期目标',plan:'进入或退出计划模式',feedback:'记录当前会话的反馈'},
  kimi:{compact:'按指定重点压缩上下文',status:'查看当前会话状态',usage:'查看会话用量',tasks:'查看后台任务',help:'查看原生 ACP 命令帮助',mcp:'查看 MCP 服务状态'},
  claude:{compact:'压缩对话并保留重要上下文',context:'检查上下文占用',goal:'查看或管理长期目标','code-review':'审查代码变更',init:'初始化项目说明'}
};
function commandRow(view,c,i,active){
  const local=descriptions[view.runtimeId];
  const description=local&&Object.hasOwn(local,c.name)?local[c.name]:c.description;
  const aliases=c.aliases?.length?`<span class="slash-alias">${c.aliases.map(a=>'/'+esc(a)).join(' ')}</span>`:'';
  const hint=c.hint?`<span class="slash-hint" title="${esc(c.hint)}">${esc(c.hint)}</span>`:'';
  return `<button class="slash-item${i===active?' active':''}" data-slash-index="${i}" role="option" aria-selected="${i===active}"><span class="slash-name" title="/${esc(c.name)}">/${esc(c.name)}</span>${aliases}${hint}${c.kind==='skill'?'<span class="slash-tag">技能</span>':''}<span class="slash-desc" title="${esc(c.description)}">${esc(description)}</span></button>`;
}

/** The command word being typed: the text starts with `/` and the caret is still inside its first word. */
export function slashQuery(text,caret=String(text??'').length){
  const value=String(text??'');
  if(!value.startsWith('/'))return null;
  const end=value.search(/\s/),word=end<0?value.length:end;
  if(caret<1||caret>word||/[\\/]/.test(value.slice(1,word))||value.startsWith('/.'))return null;
  return {query:value.slice(1,caret),end:word};
}

/** Commands matching what is typed: name prefix first, then alias prefix, then name or description containing it. */
export function matchCommands(commands,query,limit=60,runtimeId){
  const q=String(query??'').toLowerCase(),list=Array.isArray(commands)?commands:[];
  if(!q)return list.slice(0,limit);
  const rank=c=>{
    const name=String(c.name??'').toLowerCase(),aliases=(c.aliases??[]).map(a=>String(a).toLowerCase());
    if(name===q)return -2;
    if(aliases.includes(q))return -1;
    if(name.startsWith(q))return 0;
    if(aliases.some(a=>a.startsWith(q)))return 1;
    if(name.includes(q))return 2;
    // Descriptions are long prose: one or two typed letters would match most of them.
    const local=descriptions[runtimeId];
    if((q.length>=3||/\p{Script=Han}/u.test(q))&&(String(c.description??'').toLowerCase().includes(q)||
      local&&Object.hasOwn(local,c.name)&&local[c.name].toLowerCase().includes(q)))return 3;
    return Infinity;
  };
  return list.map((c,i)=>({c,r:rank(c),i})).filter(x=>Number.isFinite(x.r)).sort((a,b)=>a.r-b.r||a.i-b.i).slice(0,limit).map(x=>x.c);
}

/** Replaces the typed command word with the chosen one and leaves the caret after a space, keeping any arguments. */
export function completeSlash(text,name){
  const value=String(text??''),end=value.search(/\s/),rest=end<0?'':value.slice(end).replace(/^\s+/,'');
  const head=`/${name} `;
  return {text:head+rest,caret:head.length};
}

/** The menu body. `active` is the highlighted row; rows carry data-slash-index for clicks. */
export function slashMenuHtml(view,{items=[],active=0,loading=false,error=null,query=''}={}){
  const head=view?.runtimeName?`<div class="slash-head">${esc(view.runtimeName)} 的命令</div>`:'';
  if(error)return`${head}<div class="slash-note warn">${icon('alert')}<span>读取命令失败：${esc(error)}</span></div>`;
  if(loading&&!view)return`${head}<div class="slash-note"><span class="spinner"></span><span>正在读取命令…</span></div>`;
  if(view?.source==='none')return`${head}<div class="slash-note">${icon('info')}<span>${esc(view.note||'这个环境不提供命令列表')}</span></div>`;
  const stale=view?.stale?`<div class="slash-note small">${icon('info')}<span>${view.commands?.length?'当前显示内建或缓存命令，实际可用项以会话为准':'还没有读到命令列表：在这个环境里开过一次会话后就会有'}</span></div>`:'';
  if(!items.length)return`${head}${stale||`<div class="slash-note">${icon('info')}<span>${query?`没有匹配 /${esc(query)} 的命令。受限命令会被拦截。`:'没有可用的命令'}</span></div>`}`;
  const rows=items.map((c,i)=>commandRow(view,c,i,active)).join('');
  return`${head}<div class="slash-list" role="listbox">${rows}</div>${stale||(view?.note?`<div class="slash-note small">${esc(view.note)}</div>`:'')}<div class="slash-foot">↑↓ 选择 · Enter / Tab 填入 · Esc 关闭</div>`;
}
