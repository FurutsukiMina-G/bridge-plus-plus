import {createHash} from 'node:crypto';
export function imageSource(part){
  if(part?.type!=='image_url')return null;
  const m=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.image_url?.url??'');
  if(!m||m[2].length>11184812||m[2].length%4)throw new Error('Only bounded inline base64 images are supported');
  return {type:'image',source:{type:'base64',media_type:m[1],data:m[2]}};
}
export function mediaText(content){return Array.isArray(content)?content.map(p=>{const image=imageSource(p);return image?`[Attached image sha256=${createHash('sha256').update(image.source.data).digest('hex')}]`:p.text;}).join('\n'):content;}
export const promptMessages=messages=>messages.map(m=>({...m,content:mediaText(m.content)}));
export function sdkMediaPrompt(text,messages){
  const media=[];
  for(const [index,message] of messages.entries()){
    if(!['user','tool'].includes(message.role)||!Array.isArray(message.content))continue;
    for(const part of message.content){
      const image=imageSource(part);
      if(!image)continue;
      if(message.role==='tool')media.push({type:'text',text:`[Tool result image from ${JSON.stringify(message.name??'unknown tool')} (call ${JSON.stringify(message.tool_call_id??index+1)})]`});
      media.push(image);
    }
  }
  return media.length?(text?[{type:'text',text},...media]:media):text;
}
