const billingLine=/^[ \t]*x-anthropic-billing-header:[^\r\n]*(?:\r\n|\n|\r)?/gim;
const clean=text=>text.replace(billingLine,'');
export const stripBillingLines=clean;

// The ACP client knows the local gateway alias. The Go model should see the
// actual provider and catalog identity in OpenCode's generated metadata.
// Match the entire known block, never search user messages or tool results.
export function openCodeGoMessages(messages,binding){
  const {model,variant,runtimeId}=binding??{};
  if(runtimeId!=='opencode'||model?.source!=='opencode'||model.tier!=='go')return messages;
  const first=messages?.[0],text=first?.content,name=model.raw?.name;
  if(first?.role!=='system'||typeof text!=='string'||!text.startsWith('You are an AI agent running in OpenCode, a coding agent harness.'))return messages;
  if(typeof name!=='string'||!name||/[\r\n\0]/.test(name)||model.name!=='Go · '+name||
     !/^[a-z0-9._-]+$/i.test(model.id)||model.raw.id!==model.id||model.key!=='opencode:go:'+model.id||
     variant?.modelKey!==model.key||variant.upstreamId!==model.id||variant.identity!==model.identity)return messages;
  const local=`\n\n# Your Model\n- Name: ${model.name}\n- Provider ID: bridgepp\n- Model ID: ${variant.id}\n# Code Mode\n`;
  const pos=text.indexOf(local);
  if(pos<0||text.indexOf('\n# Your Model\n')!==pos+1||text.lastIndexOf('\n# Your Model\n')!==pos+1)return messages;
  const upstream=`\n\n# Your Model\n- Name: ${name}\n- Provider ID: opencode-go\n- Model ID: ${model.id}\n# Code Mode\n`;
  const content=text.slice(0,pos)+upstream+text.slice(pos+local.length);
  return [{...first,content},...messages.slice(1)];
}
export function stripBillingHeader(messages){
  let changed=false;const result=[];
  for(const message of messages){
    if(!['system','developer'].includes(message?.role)){result.push(message);continue;}
    if(typeof message.content==='string'){
      const content=clean(message.content);if(content===message.content){result.push(message);continue;}
      changed=true;if(content)result.push({...message,content});continue;
    }
    if(!Array.isArray(message.content)){result.push(message);continue;}
    let hit=false;const content=[];
    for(const part of message.content){
      if(part?.type!=='text'||typeof part.text!=='string'){content.push(part);continue;}
      const text=clean(part.text);if(text===part.text){content.push(part);continue;}
      hit=true;if(text)content.push({...part,text});
    }
    if(!hit){result.push(message);continue;}changed=true;if(content.length)result.push({...message,content});
  }
  return changed?result:messages;
}
