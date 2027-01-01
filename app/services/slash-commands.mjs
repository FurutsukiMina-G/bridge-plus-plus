import {failureText} from './failure-details.mjs';

// Native commands are resolved by the selected runtime. Never serialize native
// descriptors, skill paths, account data or transport details to the renderer.
const cleanName=value=>{
  const name=typeof value==='string'?value.replace(/^\//,''):'';
  return name.length<=160&&/^[\p{L}\p{M}\p{N}_@.:+-]+$/u.test(name)&&!name.startsWith('.')?name:'';
};
const names=value=>Array.isArray(value)?value.map(cleanName).filter(Boolean):[];
const fold=s=>s.toLowerCase();
const groups=[
  ['model models provider providers effort reasoning thinking fast scoped-models llama agent agents switch-agent','模型和运行环境菜单'],
  ['clear reset new fork branch clone resume sessions import rewind undo redo restore','会话列表或新建会话'],
  ['exit quit close','关闭会话或窗口'],
  ['config settings output-style color focus theme update-config mcp-config reload-plugins install update upgrade-app','设置'],
  ['permission permissions approve sandbox trust setup-default-sandbox auto-mode-setup fewer-permission-prompts','权限菜单'],
  ['rename name title','会话重命名'],['list-agents peers','当前执行环境的完整界面'],
  ['autocompact context-window','模型菜单中的上下文预算'],['export share unshare bug report feedback-export','反馈导出功能'],
  ['diff changes','变更面板'],['queue steer stop cancel','会话输入与停止按钮'],
  ['remote remote-control rc teleport desktop vim keybindings hotkeys','当前执行环境的完整界面']
];
const conflicts=new Map(groups.flatMap(([words,feature])=>words.split(' ').map(name=>[name,'请使用 Bridge++ 的'+feature+'。'])));
const account=new Set('login logout signin signout sign-in sign-out auth account accounts connect disconnect add-provider billing subscription subscribe upgrade usage-credits extra-usage buy credits redeem passes plans link unlink'.split(' '));
const accountCommands={
  claude:['usage','cost','stats','extra-usage','rate-limit-options','install-github-app','install-slack-app','claude-in-chrome','chrome','mobile','web','remote-env','deep-research','ultrareview','team-onboarding'],
  antigravity:['usage','quota','project','projects','schedule','cloud','remote-agent'],
  opencode:['connect','logout','billing','account','limits'],
  zcode:['login','logout','off-peak','offpeak','sites','site']
};
const unsupported={
  claude:['heapdump','__remote-workflow','workflow-launch-exec','doctor','terminal-setup','keybindings','statusline'],
  opencode:['browser','automation','tui','editor','timeline','connect','open'],
  pi:['bridgepp-permissions','tree','copy','reload','mcp','changelog','bash','extensions'],
  zcode:['mode','reload','rewind','login','expert','dwf','workflow-mode','plugins'],
  codex:['mode','permissions','approvals','collab','experimental','personality','debug-config','ps','clean','apps','feedback','skills/config','plugins','plan'],
  antigravity:['browser','mode','agentview','history','new-project','hub','server','swarm']
};
const kimiSkills=new Set(['check-kimi-code-docs','sub-skill','sub-skill.consolidate','sub-skill.review','write-goal']);
const dshAliases={goal:['目标'],plan:['计划'],feedback:['反馈'],compact:['压缩'],permission:['权限'],export:['导出']};
const row=(name,description,hint='')=>({name,description,hint});
const compact=row('compact','压缩当前会话上下文','[保留重点]');
const init=row('init','为当前项目生成或完善开发指令');
const goal=row('goal','查看或设置当前会话目标','[目标 | pause | resume | clear]');
const usage=row('usage','查看当前原生会话的用量');
const mcp=row('mcp','查看当前 MCP 服务状态');
const codexLocal=[row('skills','列出当前项目可用的原生技能'),mcp];
const fixed={
  codex:[mcp,row('skills','列出技能，或调用指定技能','[技能名 任务]'),row('compact','压缩当前线程上下文'),
    row('review','审查当前改动','[base <分支> | commit <sha> | 审查要求]'),goal,row('status','查看当前线程状态')],
  pi:[row('session','查看会话消息数、工具调用和上下文用量'),compact],
  zcode:[usage]
};
// Only protocol-backed built-ins for a cold composer. Project commands and
// skills must be supplied by that project's own handshake.
const preview={
  claude:[compact,row('context','检查上下文占用'),row('code-review','审查当前改动'),init,goal],
  kimi:[compact,row('help','查看 ACP 命令帮助'),row('status','查看会话状态'),row('tasks','查看后台任务'),usage,mcp],
  dsh:[compact,goal,row('plan','进入或退出计划模式','[任务 | off]'),row('feedback','记录会话反馈')],
  opencode:[init,row('review','审查代码变更','[提交 | 分支 | PR]'),row('goal','管理会话目标','<目标 | pause | resume | clear>'),row('compact','压缩当前会话上下文')],
  antigravity:[row('plan','先制定计划再执行'),row('goal','持续处理指定目标','<目标>'),row('compact','压缩当前会话上下文')],
  zcode:[init,compact,goal]
};
export const commandKey=(runtimeId,modelKey)=>runtimeId==='codex'?`codex:${modelKey==='native'?'exec':'app-server'}`:runtimeId;
export function slashInput(text){
  const match=typeof text==='string'&&/^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  return match&&cleanName(match[1])&&!match[1].startsWith('/')?{name:match[1],args:(match[2]??'').trim()}:null;
}
function blocked(runtimeId,name,descriptor,terminal){
  const key=fold(name);
  if(account.has(key)||accountCommands[runtimeId]?.includes(key)||runtimeId==='zcode'&&key.startsWith('site-')||
    descriptor?.requiresAuth===true||descriptor?.requiresLogin===true||descriptor?.requiresAccount===true||descriptor?.requiresSubscription===true)
    return '此命令需要原生账号或订阅，请在原生应用中使用。';
  if(runtimeId==='dsh'&&key==='权限')return conflicts.get('permission');
  if(runtimeId==='dsh'&&key==='导出')return conflicts.get('export');
  if(conflicts.has(key))return conflicts.get(key);
  if(runtimeId==='kimi'&&key==='import-from-cc-codex')return '请使用 Bridge++ 的运行环境设置。';
  if(unsupported[runtimeId]?.includes(key)||terminal.has(key)||descriptor?.terminalOnly===true||descriptor?.hidden===true)
    return '此命令仅供原生界面或内部使用，Bridge++ 不会转发。';
  return null;
}
function restrictions(runtimeId,raw,terminal){
  const hidden=new Set(names(terminal).map(fold)),denied=new Map();
  for(const c of Array.isArray(raw)?raw:[]){
    const key=cleanName(c?.name);if(!key)continue;
    const reason=blocked(runtimeId,key,c,hidden);
    if(reason)for(const alias of [key,...names(c.aliases)])denied.set(fold(alias),reason);
  }
  return name=>denied.get(fold(name))??blocked(runtimeId,name,null,hidden);
}
export function commandConflict(runtimeId,modelKey,name,raw=[],terminal=[]){
  const key=fold(name);
  if(runtimeId==='codex'&&modelKey==='native'&&['goal','compact','review','status'].includes(key))
    return 'Codex exec 没有此命令接口，请在 Bridge++ 的网关模型会话中使用。';
  return restrictions(runtimeId,raw,terminal)(name);
}
export function commandView(runtimeId,modelKey,raw=[],{skills=[],terminal=[],cold=false}={}){
  const curated=runtimeId==='codex',nativeExec=curated&&modelKey==='native';
  const base={runtimeId,source:curated?'curated':'native',commands:[],note:null,stale:false};
  const list=Array.isArray(raw)?raw:[];
  const builtins=nativeExec?codexLocal:fixed[runtimeId]??[];
  const candidates=[...builtins,...list,...(cold?preview[runtimeId]??[]:[])];
  const unavailable=restrictions(runtimeId,candidates,terminal);
  const skillNames=new Set(names(skills)),seen=new Set();
  for(const c of candidates){
    const name=cleanName(c?.name);
    if(!name||seen.has(fold(name))||unavailable(name))continue;
    seen.add(fold(name));
    const hint=c.hint??c.argumentHint??c.inputHint??c.input?.hint;
    const aliases=[...new Set([...names(c.aliases),...(runtimeId==='dsh'?dshAliases[name]??[]:[])])].filter(alias=>!unavailable(alias));
    const skill=c.kind==='skill'||c.source==='skill'||skillNames.has(name)||name.startsWith('skill:')||
      (runtimeId==='kimi'&&kimiSkills.has(name))||(runtimeId==='opencode'&&name==='opencode');
    base.commands.push({name,description:typeof c.description==='string'?failureText(c.description,500):'',
      hint:typeof hint==='string'?failureText(hint.replace(/^\/\S+\s*/,''),180):'',aliases,kind:skill?'skill':'command'});
  }
  base.commands.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  if(nativeExec)base.note='Codex 原生模式仅支持本地查询。';
  return base;
}
export function findCommand(view,name){
  const key=fold(name),list=view?.commands??[];
  return list.find(c=>fold(c.name)===key)??list.find(c=>c.aliases?.some(a=>fold(a)===key));
}
