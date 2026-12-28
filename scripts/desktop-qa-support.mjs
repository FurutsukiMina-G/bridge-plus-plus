import assert from 'node:assert/strict';

export function catalogModel(catalog,source,{context=false}={}){
  return catalog[source]?.models?.find(model=>model.source===source&&model.enabled&&model.tools!==false&&
    (!context||model.contexts?.length));
}

export function preferredNativeModel(models){
  const visible=models.filter(model=>model.hidden===false);
  for(const effort of ['ultra','max','xhigh','high','medium','low','minimal']){
    const model=visible.find(model=>model.reasoning.includes(effort));
    if(model)return model;
  }
  return visible[0];
}

export async function recordBranch(branches,name,exercise,skipReason){
  if(skipReason){
    branches[name]={status:'skipped',reason:skipReason};
    return;
  }
  try{
    branches[name]={...await exercise(),status:'passed'};
  }catch(error){
    branches[name]={status:'failed',reason:error.message};
    throw error;
  }
}

export const terminalLine=(text,line)=>text.split(/\r?\n/).includes(line);

export function expectedCommandResponses(steps){
  const unexpected=[];
  let index=0;
  return {
    respond({command,cwd}){
      const next=steps[index];
      if(!next||command!==next.command||cwd!==next.cwd){
        unexpected.push({command,cwd});
        return {response:1};
      }
      index++;
      return {response:next.response};
    },
    verify(){
      assert.deepEqual(unexpected,[],'Unexpected native command confirmation');
      assert.equal(index,steps.length,'Expected native command confirmation was not shown');
    }
  };
}

export function desktopDriver(window){
  const contents=window.webContents;
  const js=code=>contents.executeJavaScript(code,true);
  const pause=(ms=60)=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(check,label,timeout=10000)=>{
    const deadline=Date.now()+timeout;
    while(Date.now()<deadline){
      if(await check())return;
      await pause();
    }
    throw new Error(`Desktop QA timed out waiting for ${label}`);
  };
  const find=selector=>`document.querySelector(${JSON.stringify(selector)})`;
  const exists=selector=>js(`!!${find(selector)}`);
  const enabled=selector=>js(`!!${find(selector)} && !${find(selector)}.disabled`);
  const click=async selector=>{
    await until(()=>enabled(selector),selector);
    assert.equal(await js(`(()=>{const el=${find(selector)};if(!el||el.disabled)return false;el.click();return true;})()`),true,selector);
  };
  const mouse=async(selector,{hover=false}={})=>{
    await until(()=>enabled(selector),selector);
    await js(`${find(selector)}.scrollIntoView({block:'nearest'})`);
    await pause();
    const point=await js(`(()=>{const rect=${find(selector)}.getBoundingClientRect();return {x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)};})()`);
    contents.sendInputEvent({type:'mouseMove',...point});
    if(!hover){
      contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
      contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});
    }
    await pause();
  };
  const input=(selector,value,event='input')=>js(`{const el=${find(selector)};el.value=${JSON.stringify(value)};el.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));}`);
  const escape=()=>js('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))');
  const call=(method,args={})=>js(`window.workbench.call(${JSON.stringify(method)},${JSON.stringify(args)})`);
  const text=selector=>js(`${find(selector)}?.textContent??''`);
  const toast=()=>text('#toast:not(.hidden)');
  const pickEnv=async id=>{await click('#env-chip');await click(`[data-env="${id}"]`);};
  const closeGuide=async()=>{if(await exists('#modal[open] #guide-later'))await click('#guide-later');};
  const reload=async()=>{
    const loaded=new Promise((resolve,reject)=>{
      const done=()=>{contents.removeListener('did-fail-load',failed);resolve();};
      const failed=(_event,code,description)=>{
        contents.removeListener('did-finish-load',done);
        reject(new Error(`Desktop QA reload failed (${code}): ${description}`));
      };
      contents.once('did-finish-load',done);
      contents.once('did-fail-load',failed);
    });
    contents.reload();
    await loaded;
    await until(()=>exists('#env-chip'),'composer after reload');
    await closeGuide();
  };
  return {js,pause,until,exists,enabled,click,mouse,input,escape,call,text,toast,pickEnv,closeGuide,reload};
}
