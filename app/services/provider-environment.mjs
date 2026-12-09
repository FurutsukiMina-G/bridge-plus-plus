import {join,resolve} from 'node:path';
const workbuddyTiming=['WORKBUDDY_TIMEOUT_MS','WORKBUDDY_IDLE_TIMEOUT_MS','WORKBUDDY_SESSION_IDLE_MS','WORKBUDDY_PREWARM_MS',
  'WORKBUDDY_WARM_DEMAND_MS','WORKBUDDY_MAX_BLANK_WARM','WORKBUDDY_NATIVE_WARM_LIMIT','WORKBUDDY_MAX_WARM'];
// The two installation path overrides a WorkBuddy worker may receive on Windows.
const workbuddyInstallPaths=['WORKBUDDY_APP_EXECUTABLE','WORKBUDDY_CLI'];
/** Isolate standalone bridge settings while allowing bounded timing and prewarm settings. */
export function providerEnvironmentPatch(env=process.env,{source,platform=process.platform}={}){
  const patch=Object.fromEntries(Object.keys(env).filter(key=>!workbuddyTiming.includes(key.toUpperCase())&&(/^(?:WORKBUDDY_|QODERBRIDGE_|QODER_BRIDGE_)/i.test(key)||/^QODERCNCLI_PATH$/i.test(key))).map(key=>[key,undefined]));
  // A WorkBuddy worker resolves the installed layout itself, so only these two
  // user-chosen paths cross the isolation boundary. Relative paths are anchored
  // in the parent because the worker changes to its own data directory.
  if(source==='workbuddy'&&platform==='win32'){
    for(const key of workbuddyInstallPaths){
      const value=env[key]??Object.entries(env).find(([name])=>name.toUpperCase()===key)?.[1];
      if(typeof value==='string'&&value.trim())patch[key]=resolve(value.trim());
    }
  }
  return patch;
}
export function workbuddyEnvironment(runtime,env=process.env,{platform=process.platform}={}){
  return {LOCALAPPDATA:env.LOCALAPPDATA,APPDATA:env.APPDATA,
    ...(platform==='win32'?{ProgramFiles:env.ProgramFiles,'ProgramFiles(x86)':env['ProgramFiles(x86)'],WORKBUDDY_CLI:env.WORKBUDDY_CLI}:{}),
    WORKBUDDY_RUNTIME_DIR:runtime,WORKBUDDY_REPORTS_DIR:join(runtime,'reports'),
    ...Object.fromEntries(workbuddyTiming.map(key=>[key,env[key]]))};
}
