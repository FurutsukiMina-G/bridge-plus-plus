import {open,readFile,rm} from 'node:fs/promises';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
export async function withFileLock(lock,action,{pidAlive=alive,lockTimeoutMs=0,timeoutMessage='等待文件锁超时'}={}){
 const started=Date.now();let handle,denied=0;
 for(let n=0;;n++){
  try{handle=await open(lock,'wx',0o600);}catch(error){
   // Windows may report EPERM briefly while the previous owner unlinks
   // the file. Only retry creation and never treat it as a stale lock.
   if(process.platform==='win32'&&error.code==='EPERM'&&denied++<5&&Date.now()-started<lockTimeoutMs){
    await delay(Math.min(100,25*2**n));continue;
   }
   if(error.code!=='EEXIST')throw error;
   const pid=Number((await readFile(lock,'utf8').catch(()=>'')).trim());
   if(Number.isSafeInteger(pid)&&pid>0&&!pidAlive(pid)){await rm(lock,{force:true});continue;}
   if(Date.now()-started>=lockTimeoutMs)throw new Error(timeoutMessage);await delay(Math.min(200,25*2**n));
   continue;
  }
  break;
 }
 try{await handle.writeFile(`${process.pid}\n`);return await action();}finally{await handle.close();await rm(lock,{force:true});}
}
