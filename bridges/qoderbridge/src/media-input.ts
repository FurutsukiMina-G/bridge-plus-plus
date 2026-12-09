import {createHash} from 'node:crypto';
import type {ContentBlock} from '@qodercn-ai/qodercn-agent-sdk';
import type {ChatRequest} from './compat.js';
export function imageSource(part:unknown):ContentBlock|null {
  const p=part as {type?:string;image_url?:{url?:string}};
  if(p?.type!=='image_url')return null;
  const m=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(p.image_url?.url??'');
  if(!m||m[2]!.length>11184812||m[2]!.length%4)throw new Error('Only bounded inline base64 images are supported');
  return {type:'image',source:{type:'base64',media_type:m[1],data:m[2]}} as ContentBlock;
}
export function imageMarker(part:unknown){const image=imageSource(part);return image?`[Attached image sha256=${createHash('sha256').update(JSON.stringify(image)).digest('hex')}]`:null;}
export function sdkMediaPrompt(text:string,messages:ChatRequest['messages']):string|ContentBlock[]{
  const media:ContentBlock[]=[];
  for(const [index,message] of messages.entries()){
    if(!['user','tool'].includes(message.role)||!Array.isArray(message.content))continue;
    for(const part of message.content){
      const image=imageSource(part);
      if(!image)continue;
      if(message.role==='tool')media.push({type:'text',text:`[Tool result image from ${JSON.stringify(message.name??'unknown tool')} (call ${JSON.stringify(message.tool_call_id??index+1)})]`});
      media.push(image);
    }
  }
  return media.length?[...(text?[{type:'text' as const,text}]:[]),...media]:text;
}
