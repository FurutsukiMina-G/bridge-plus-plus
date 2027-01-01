import {createRequire} from 'node:module';
import {RpcProcess,launch} from '../core/process.mjs';
import {failureText} from '../services/failure-details.mjs';

export const codexClientInfo={name:'agent_workbench',title:'Bridge++',version:createRequire(import.meta.url)('../../package.json').version};
const display=text=>failureText(text,150).replace(/\s+/g,' ').trim();
const report=(label,lines)=>label+'（'+lines.length+'）'+(lines.length?'\n'+lines.slice(0,100).join('\n')+(lines.length>100?'\n…':''):'');
export async function codexQuery(rpc,cwd,name,args,{native=false,threadId}={}){
  if(name==='skills'){
    const result=await rpc.request('skills/list',{cwds:[cwd],forceReload:true},15000);
    const skills=(result?.data??[]).flatMap(r=>r.skills??[]).filter(s=>s.enabled===true&&s.name&&s.path);
    if(!args)return {text:report('Codex 可用技能',skills.map(s=>display(s.name)+' · '+display(s.description)))};
    if(native)throw new Error('Codex 原生模式的 /skills 仅列出技能。');
    const [requested,...rest]=args.split(/\s+/);
    const hits=skills.filter(s=>s.name===requested.replace(/^\$/,''));
    if(hits.length!==1)throw new Error('没有唯一匹配的已启用技能，请用 /skills 查看。');
    // The path comes only from the active native server, never the renderer.
    const skill=hits[0];
    const text='$'+skill.name+(rest.length?' '+args.slice(requested.length).trim():'');
    return {input:[{type:'text',text,text_elements:[]},{type:'skill',name:skill.name,path:skill.path}]};
  }
  if(name==='mcp'){
    if(args)throw new Error('请用 /mcp 查看服务状态，连接和授权在原生应用中管理。');
    const rows=[];let cursor;
    for(let page=0;page<10;page++){
      const result=await rpc.request('mcpServerStatus/list',{limit:100,...cursor?{cursor}:{}},15000);
      for(const server of result.data??[])rows.push(display(server.name)+' · '+Object.keys(server.tools??{}).length+' 个工具');
      cursor=result.nextCursor;if(!cursor)break;
    }
    return {text:report('Codex MCP 服务',rows)};
  }
  if(name==='status'&&!native){
    if(args)throw new Error('用法：/status');
    const {thread}=await rpc.request('thread/read',{threadId,includeTurns:false});
    if(thread?.id!==threadId)throw new Error('Codex 线程标识不匹配');
    return {text:'Codex 线程 · '+(display(thread.status?.type)||'状态未知')+' · '+(display(thread.modelProvider)||'未报告来源')};
  }
  throw new Error('当前 Codex 模式不支持此命令。');
}

// The exec transport does not understand slash commands. Use the installed
// Codex metadata APIs for local queries only, without opening another thread.
export async function codexExecQuery(adapter,name,args){
  const cwd=adapter.project.path;
  const child=(adapter.launchProcess??launch)(adapter.runtime.executable,['app-server','--listen','stdio://'],{cwd});
  const rpc=adapter.catalogRpc=new RpcProcess(child,{timeoutMs:15000,maxEventBytes:16*1024*1024});
  try{
    rpc.on('message',m=>{if(m.id!=null)rpc.reject(m.id);});
    await rpc.request('initialize',{clientInfo:codexClientInfo,capabilities:{experimentalApi:false}});
    rpc.notify('initialized');
    return await codexQuery(rpc,cwd,name,args,{native:true});
  }finally{await rpc.close();adapter.catalogRpc=null;}
}
