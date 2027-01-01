export const ECONOMY_DEFAULTS=Object.freeze({
  batchRules:true,nudges:true,sanitize:true,truncate:true,shape:true,
  threshold:50000,head:20000,tail:10000
});

export function getRequestEconomy(preferences){
  return {...ECONOMY_DEFAULTS,...preferences?.startup?.requestEconomy};
}

export function setRequestEconomy(current,patch){
  const next={...current};
  for(const [key,value] of Object.entries(patch)){
    const valid=typeof ECONOMY_DEFAULTS[key]==='boolean'?typeof value==='boolean':
      typeof ECONOMY_DEFAULTS[key]==='number'&&Number.isSafeInteger(value)&&value>=0;
    if(!valid)throw new Error('无效的请求经济设置：'+key);
    next[key]=value;
  }
  return next;
}

const common={Read:'read',Grep:'search',Glob:'search',Edit:'edit',MultiEdit:'edit',NotebookEdit:'edit',Write:'write',TodoWrite:'plan',TodoList:'plan'};
const tools={
  claude:{...common,Bash:'cmd',PowerShell:'cmd'},
  kimi:{...common,ReadFile:'read',WriteFile:'write',StrReplaceFile:'edit',Shell:'cmd',SetTodoList:'plan'},
  codex:{apply_patch:'edit',update_plan:'plan'},
  opencode:{read:'read',grep:'search',glob:'search',edit:'edit',write:'write',shell:'cmd',bash:'cmd',todowrite:'plan'},
  zcode:{...common,Bash:'cmd'},
  pi:{read:'read',grep:'search',find:'search',edit:'edit',write:'write',bash:'cmd'},
  dsh:{read:'read',grep:'search',glob:'search',edit:'edit',write:'write',pwsh:'cmd',todo:'plan',todo_write:'plan',todowrite:'plan'}
};

export function toolKind(runtime,name){
  const table=tools[runtime];
  return Object.hasOwn(table,name)?table[name]:'other';
}

function allowsNull(schema,root){
  if(typeof schema==='boolean')return schema;
  if(!schema)return true;
  if(schema.$ref?.startsWith('#/'))return allowsNull(schema.$ref.slice(2).split('/').reduce((v,k)=>v?.[k],root),root);
  if(schema.enum&&!schema.enum.includes(null)||Object.hasOwn(schema,'const')&&schema.const!==null)return false;
  if(schema.type&&!schema.nullable&&![schema.type].flat().includes('null'))return false;
  if(schema.not!==undefined&&allowsNull(schema.not,root))return false;
  if(schema.allOf&&!schema.allOf.every(s=>allowsNull(s,root)))return false;
  if(schema.anyOf&&!schema.anyOf.some(s=>allowsNull(s,root)))return false;
  return !schema.oneOf||schema.oneOf.filter(s=>allowsNull(s,root)).length===1;
}

export function cleanArguments(args,schema){
  if(!schema||!args||typeof args!=='object'||Array.isArray(args))return args;
  let result=args;
  for(const [key,value] of Object.entries(args)){
    if(schema.required?.includes(key))continue;
    if(value!==''&&(value!==null||allowsNull(schema.properties?.[key]??schema.additionalProperties,schema)))continue;
    if(result===args)result={...args};
    delete result[key];
  }
  return result;
}

function truncateResult(content,{threshold,head,tail}){
  const blocks=Array.isArray(content)?content:[content];
  const parts=blocks.map(p=>typeof p==='string'?p:['text','input_text','output_text'].includes(p?.type)?p.text:null);
  const texts=parts.filter(p=>typeof p==='string');
  if(texts.reduce((n,t)=>n+t.length,0)+texts.length-1<=threshold)return;
  const text=texts.join('\n'),total=text.length;
  let left=head?text.lastIndexOf('\n',head-1)+1:0;
  let right=tail?text.indexOf('\n',total-tail-1)+1:total;
  if(!right)right=total;
  if(!left&&right===total){
    left=head;right=total-tail;
    if(/[\uD800-\uDBFF]/.test(text[left-1]))left--;
    if(/[\uDC00-\uDFFF]/.test(text[right]))right++;
  }
  if(left>=right)return;
  const chars=right-left;
  let a=1,b=1;
  for(let i=text.indexOf('\n');i>=0&&i<right-1;i=text.indexOf('\n',i+1)){
    if(i<left)a++;
    b++;
  }
  const marker=`[Bridge++ omitted ${chars} characters (lines ${a}–${b}) from the middle of this ${total}-character tool result. Read that line range or search for what you need.]`;
  let at=0;
  const kept=blocks.flatMap((block,i)=>{
    const part=parts[i];
    if(typeof part!=='string')return [block];
    const start=at,end=start+part.length;
    at=end+1;
    if(end<left||start>=right)return [block];
    const before=part.slice(0,Math.max(0,left-start)),after=part.slice(Math.max(0,right-start));
    const insert=start<=left&&left<=end?marker:'';
    const text=before+(insert&&before&&!before.endsWith('\n')?'\n':'')+insert+(insert&&after?'\n':'')+after;
    return text?[typeof block==='string'?text:{...block,text}]:[];
  });
  return {content:Array.isArray(content)?kept:kept[0],chars};
}

const parse=value=>{
  if(typeof value!=='string')return value;
  try{return JSON.parse(value);}catch{return value;}
};
function failed(result){
  if(typeof result.is_error==='boolean')return result.is_error;
  if(result.success===false||result.status==='failed'||result.error)return true;
  const content=result.content??result.output;
  const text=Array.isArray(content)?content.find(p=>p?.text)?.text:content;
  if(typeof text!=='string')return false;
  if(/^\s*(?:\[tool error\]|<tool_use_error>|error:|tool call failed|exit code:? [1-9]|process exited with code [1-9])/i.test(text))return true;
  if(text.startsWith('{')){
    const data=parse(text);
    return Boolean(data?.error||data?.is_error===true||data?.success===false||data?.metadata?.exit_code>0);
  }
  return false;
}

function hint(group,k){
  if(group==='retry')return '[Bridge++] The same call with the same arguments failed again. Change the arguments or the approach instead of resending it.';
  if(group==='plan')return '[Bridge++] Update the plan in the same response as real work, not on its own.';
  if(group==='edit')return `[Bridge++] Your last ${k} responses each made a single edit. Send every remaining edit you already know, in this file or others, together in your next response.`;
  return `[Bridge++] Your last ${k} responses each read or searched one thing. Request all the reads and searches you need next in one response.`;
}

const ordered=(_,value)=>value&&typeof value==='object'&&!Array.isArray(value)
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value;
function matches(call,prior){
  return !!prior&&prior.name===call.name&&JSON.stringify(parse(call.arguments),ordered)===JSON.stringify(parse(prior.arguments),ordered);
}

export function rewriteRequest(body,runtime,protocol,settings=ECONOMY_DEFAULTS){
  const truncated={results:0,chars:0},turns=[],errors=new Set();
  function result(item,key,id){
    if(failed(item))errors.add(id);
    if(!settings.truncate)return item;
    const cut=truncateResult(item[key],settings);
    if(!cut)return item;
    truncated.results++;truncated.chars+=cut.chars;
    return {...item,[key]:cut.content};
  }
  const responses=protocol==='responses',anthropic=protocol==='anthropic',field=responses?'input':'messages';
  const items=body[field];
  if(!Array.isArray(items))return {body,nudge:null,truncated};
  let batch;
  const messages=items.map(item=>{
    if(responses){
      if(['function_call','custom_tool_call'].includes(item.type)){
        if(!batch){batch=[];turns.push(batch);}
        batch.push({id:item.call_id,name:item.name,arguments:item.type==='function_call'?item.arguments:{input:item.input}});
      }else if(item.type!=='reasoning'){
        batch=null;
        if(item.role==='assistant')turns.push([]);
        if(['function_call_output','custom_tool_call_output'].includes(item.type))return result(item,'output',item.call_id);
      }
    }else if(anthropic){
      const parts=Array.isArray(item.content)?item.content:[];
      if(item.role==='assistant')turns.push(parts.filter(p=>p?.type==='tool_use').map(p=>({id:p.id,name:p.name,arguments:p.input})));
      if(item.role==='user'&&parts.length)return {...item,content:parts.map(p=>p?.type==='tool_result'?result(p,'content',p.tool_use_id):p)};
    }else{
      if(item.role==='assistant')turns.push((item.tool_calls??[]).map(c=>({id:c.id,...c.function})));
      if(item.role==='tool')return result(item,'content',item.tool_call_id);
    }
    return item;
  });
  const last=turns.at(-1)??[],previous=turns.at(-2)?.at(-1);
  const group=call=>{
    const kind=toolKind(runtime,call.name);
    return kind==='search'?'read':kind==='write'?'edit':kind;
  };
  let nudge=null,k=0;
  if(settings.nudges&&last.length){
    const type=group(last[0]);
    if(last.some(call=>group(call)!=='other'&&errors.has(call.id)&&errors.has(previous?.id)&&matches(call,previous)))nudge='retry';
    else if(last.every(call=>group(call)==='plan'))nudge='plan';
    else if(type==='edit'||type==='read'){
      for(let i=turns.length-1;i>=0&&turns[i].length===1&&group(turns[i][0])===type;i--)k++;
      if(k&&k%3===0)nudge=type;
    }
  }
  if(nudge){
    const text=hint(nudge,k);
    if(anthropic){
      const user=messages.at(-1);
      if(user?.role!=='user')nudge=null;
      else messages[messages.length-1]={...user,content:[...typeof user.content==='string'?[{type:'text',text:user.content}]:user.content,{type:'text',text}]};
    }else messages.push(responses?{type:'message',role:'user',content:[{type:'input_text',text}]}:{role:'user',content:text});
  }
  const lastId=last.at(-1)?.id;
  return {body:{...body,[field]:messages},nudge,truncated,failedCallId:errors.has(lastId)?lastId:null};
}

export function replyEconomy(body,runtime,settings,{nudge,truncated,failedCallId},main){
  if(!settings.sanitize&&!(main&&settings.shape))return;
  const schemas=new Map((body.tools??[]).map(t=>[t.function?.name,t.function?.parameters]));
  const calls=new Map();
  const shape=main&&settings.shape?{calls:0,kinds:{read:0,search:0,edit:0,write:0,cmd:0,plan:0,other:0},editFiles:[],failedRepeat:false,nudge,truncated,sanitized:0}:null;
  const last=body.messages.findLast(m=>m.role==='assistant')?.tool_calls?.at(-1);
  const prior=last&&last.id===failedCallId?last.function:null;
  function accept(choice){
    const message=choice.message??choice.delta;
    for(const [i,part] of (message?.tool_calls??[]).entries()){
      const key=part.index??i;
      if(!calls.has(key))calls.set(key,{name:'',parts:[]});
      const call=calls.get(key);
      call.name+=part.function?.name??'';
      if(part.function?.arguments!==undefined)call.parts.push(part.function);
    }
  }
  function finish(){
    const paths=new Set();
    for(const {name,parts} of calls.values()){
      const raw=parts.map(p=>p.arguments).join('');
      const args=parse(raw),clean=settings.sanitize?cleanArguments(args,schemas.get(name)):args;
      if(clean!==args){
        const json=JSON.stringify(clean);
        let offset=0;
        for(const part of parts){
          const end=part===parts.at(-1)?json.length:offset+part.arguments.length;
          part.arguments=json.slice(offset,end);
          offset=end;
        }
        if(shape)shape.sanitized+=Object.keys(args).length-Object.keys(clean).length;
      }
      if(!shape)continue;
      const tool=body.bridge_tool_mapping?.[name]?.name??name;
      const kind=toolKind(runtime,tool);
      shape.calls++;shape.kinds[kind]++;
      if(matches({name,arguments:clean},prior))shape.failedRepeat=true;
      if(kind==='edit'||kind==='write'){
        if(tool==='apply_patch'&&typeof clean?.input==='string'){
          for(const m of clean.input.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm))paths.add(m[1].trim());
        }else{
          const path=clean?.file_path??clean?.notebook_path??clean?.path;
          if(typeof path==='string'&&path)paths.add(path);
        }
      }
    }
    if(shape)shape.editFiles=[...paths];
    return shape;
  }
  return {accept,finish,get buffering(){return settings.sanitize&&calls.size>0;}};
}
