import {mkdir} from 'node:fs/promises';
import {workbuddyEnvironment} from '../../app/services/provider-environment.mjs';
import {config} from '../../bridges/workbuddy-bridge/src/config.mjs';
import {runtimePath} from '../../bridges/workbuddy-bridge/src/contain.mjs';
const [source,action]=process.argv.slice(2);
const directory=process.env.AWB_PROVIDER_DIR;
await mkdir(directory,{recursive:true});
const env=workbuddyEnvironment(directory);
const settings=config(env);
const paths={executable:process.env.WORKBUDDY_APP_EXECUTABLE??null,cli:process.env.WORKBUDDY_CLI??null,resolved:runtimePath(settings)};
if(action==='catalog'){
  for await(const chunk of process.stdin)void chunk;
  process.stdout.write(JSON.stringify({type:'result',ok:true,value:{models:[],account:null,accountError:null,paths}})+'\n');
}else{
  // The bridge worker protocol only reads url/key; the key carries the paths observed here.
  process.stdout.write(JSON.stringify({type:'ready',url:'http://127.0.0.1:9/',key:JSON.stringify(paths)})+'\n');
  setInterval(()=>{},1000);
}
