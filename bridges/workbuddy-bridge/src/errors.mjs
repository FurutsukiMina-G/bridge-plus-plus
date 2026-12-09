import {redactSecrets} from './rejection-evidence.mjs';
import {LoginFailure,LOGIN_FAILURE,loginFields} from '../../qoderbridge/src/login-failure.mjs';

// Call only on trusted SDK/provider error metadata, never assistant output or tool input.
export function workbuddyLoginFailure(error,...diagnostics){
  if(error instanceof LoginFailure)return error;
  const code=error?.code??error?.error_code??(typeof error==='string'?error:undefined),fields=loginFields(error?.details??error);
  if(Object.keys(fields).length)return new LoginFailure('workbuddy',fields.login_state,'sdk_auth_metadata');
  const status=Number(error?.upstream_status??error?.status??error?.statusCode);
  const text=[typeof error==='string'?error:error?.message,...diagnostics].filter(value=>typeof value==='string');
  if(code==='auth_unavailable')return new LoginFailure('workbuddy','missing',code);
  if(status===429||text.some(value=>/^\s*(?:HTTP\s*)?429\b/i.test(value)))return;
  if(code==='auth_expired'||text.some(value=>/\b(?:auth_expired|(?:login|(?:access |session )?token) (?:has |is )?expired)\b/i.test(value)))return new LoginFailure('workbuddy','expired','sdk_auth_expired');
  if(status===401||['login_required','refresh_failed','account_changed','region_changed','workbuddy_auth_rejected','WORKBUDDY_CREDENTIAL_REJECTED','authentication_failed','auth_error','unauthorized',12153,'12153'].includes(code)||text.some(value=>/\b(?:HTTP\s+401|authentication (?:failed|rejected|error)|auth_error|unauthori[sz]ed|offline user session not found|12153)\b|^\s*401\b/i.test(value)))return new LoginFailure('workbuddy','rejected',typeof code==='string'&&/^[a-z_]+$/i.test(code)?code:'sdk_auth_rejected');
}
export function upstreamDetails(text){
 let message=redactSecrets(text).split(/\r?\n/)[0].trim();const details={};
 const status=/^(?:HTTP\s*)?([45]\d{2})\b/i.exec(message);if(status)details.upstream_status=Number(status[1]);
 const reset=/将在\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+UTC([+-])(\d{1,2})(?::(\d{2}))?\s*重置/.exec(message);
 if(reset){const iso=`${reset[1]}T${reset[2]}${reset[3]}${reset[4].padStart(2,'0')}:${reset[5]??'00'}`,local=`${reset[1]}T${reset[2]}`;if(Number(reset[4])<=14&&Number(reset[5]??0)<60&&!Number.isNaN(Date.parse(iso))&&!Number.isNaN(Date.parse(local+'Z'))&&new Date(local+'Z').toISOString().startsWith(local))details.reset_at=iso;}
 const id=/\s*[（(]([A-Za-z0-9_.:,;\/ -]*[0-9-][A-Za-z0-9_.:,;\/ -]*)[）)]\s*$/.exec(message);
 if(id){details.request_id=id[1];message=message.slice(0,id.index).trim();}
 return {...details,message:message.slice(0,300)};
}
export class BridgeError extends Error {
  constructor(status,code,message,details={}){super(message);this.status=status;this.code=code;this.details=details;}
}
export function publicError(error,{diagnostic}={}){
  const login=workbuddyLoginFailure(error,diagnostic);
  if(login)return {status:login.status,body:{error:{type:'bridge_error',...login.details()}}};
  const details=upstreamDetails(diagnostic??error?.message??''),limited=details.upstream_status===429;
  const inherited={},extra=error?.details??{};
  if(Number.isInteger(extra.upstream_status)&&extra.upstream_status>=100&&extra.upstream_status<=599)inherited.upstream_status=extra.upstream_status;
  if(typeof extra.reset_at==='string'&&/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(extra.reset_at)&&!Number.isNaN(Date.parse(extra.reset_at)))inherited.reset_at=extra.reset_at;
  if(typeof extra.request_id==='string')inherited.request_id=redactSecrets(extra.request_id).slice(0,200);
  for(const key of ['busy','awaiting','idle'])if(Number.isSafeInteger(extra[key])&&extra[key]>=0)inherited[key]=extra[key];
  if(extra.automatic_retry===false)inherited.automatic_retry=false;
  if(error instanceof BridgeError||limited)return {status:limited?429:error.status,body:{error:{type:'bridge_error',code:limited?'upstream_rate_limited':error.code,...inherited,...details,
    ...(limited||['sessions_busy','invalid_decision','invalid_tool_arguments','native_tool_blocked','required_tool_missing','tools_disabled','wrong_pinned_tool','ambiguous_decision','unfinished_turn','missing_native_output','output_budget'].includes(error.code)?{automatic_retry:false}:{})}}};
  if(error?.name==='TimeoutError')return publicError(new BridgeError(504,'timeout',details.message||'WorkBuddy request deadline exceeded'));
  if(error?.name==='AbortError')return publicError(new BridgeError(499,'cancelled',details.message||'Request cancelled'));
  return publicError(new BridgeError(502,'upstream_failure',details.message||'WorkBuddy 上游请求失败，未提供具体原因',details));
}
