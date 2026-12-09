import {createRequire} from 'node:module';
import {join,dirname,resolve} from 'node:path';
import {resolveWindowsWorkbuddyInstall,legacyWorkbuddyCliPath} from './windows-install.mjs';
import {cachedWindowsWorkbuddyRegistryAppPath} from '../vendor/workbuddy-connect-4.13.0.mjs';
export function runtimePath(cfg,{platform=process.platform,env=cfg.installEnv??process.env,readRegistryAppPath=cachedWindowsWorkbuddyRegistryAppPath}={}){
  if(platform!=='win32')return resolve(cfg.cliPath??legacyWorkbuddyCliPath(process.env));
  const override=cfg.cliPath?.trim();
  if(override)return resolve(override);
  return resolveWindowsWorkbuddyInstall({env,readRegistryAppPath})?.cliPath??legacyWorkbuddyCliPath(env);
}
export function containChildren(cfg){
  if(process.platform!=='win32')return;
  // Use the installed official runtime's N-API Job Object implementation.
  // Kill-on-close contains this worker, SDK launchers and every descendant;
  // even an abrupt worker crash cannot strand an authenticated runtime.
  const require=createRequire(import.meta.url);
  const {loadBinding}=require(join(dirname(runtimePath(cfg)),'../bin/windows-job.cjs'));
  loadBinding().ensureKillOnCloseJob();
}
