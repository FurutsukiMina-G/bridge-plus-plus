import {join,resolve,parse} from 'node:path';
import {mkdir,lstat} from 'node:fs/promises';

// Keep normal command discovery (PATH and SystemRoot) but give Claude, its
// probes and its shell children private Windows, Unix and XDG profile roots.
export function claudeProfile(configDir){
  const config=resolve(configDir),home=join(config,'private-home');
  return {CLAUDE_CONFIG_DIR:config,HOME:home,USERPROFILE:home,HOMEDRIVE:parse(home).root.slice(0,2),HOMEPATH:home.slice(2),
    APPDATA:join(home,'AppData/Roaming'),LOCALAPPDATA:join(home,'AppData/Local'),XDG_CONFIG_HOME:join(home,'.config'),
    XDG_CACHE_HOME:join(home,'.cache'),XDG_DATA_HOME:join(home,'.local/share'),XDG_STATE_HOME:join(home,'.local/state'),
    DISABLE_AUTOUPDATER:'1',DISABLE_LOGIN_COMMAND:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_DISABLE_LAUNCHER_SIGN_IN:'1'};
}
export async function prepareClaudeProfile(configDir){
  const profile=claudeProfile(configDir);
  for(const path of [profile.CLAUDE_CONFIG_DIR,profile.HOME,join(profile.HOME,'AppData'),profile.APPDATA,profile.LOCALAPPDATA]){
    await mkdir(path,{recursive:true});
    if((await lstat(path)).isSymbolicLink())throw new Error('Claude Code 私有目录不可使用链接');
  }
  return profile;
}
export function claudeProbeEnv(root){
  const env={...process.env};
  for(const key of Object.keys(env))if(/^(ANTHROPIC_|CLAUDE|MCP_|OTEL_|AWB_|OPENAI_|OPENCODE|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|USE_LOCAL_OAUTH|USE_STAGING_OAUTH)/i.test(key))delete env[key];
  return {...env,...claudeProfile(join(root,'claude-probe'))};
}
