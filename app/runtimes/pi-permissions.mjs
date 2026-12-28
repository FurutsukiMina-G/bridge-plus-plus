// Explicitly loaded by Pi in ask mode. The command is a startup handshake
// so missing extensions cannot silently switch a session to unattended mode.
export default function bridgePermissions(pi){
  pi.registerCommand('bridgepp-permissions',{description:'Bridge++ native permission gate',handler:async()=>{}});
  pi.on('tool_call',async(event,ctx)=>{
    if(!ctx.hasUI||!await ctx.ui.confirm(event.toolName,JSON.stringify(event.input,null,2))){
      return {block:true,reason:'Bridge++ 未批准这次工具调用'};
    }
  });
}
