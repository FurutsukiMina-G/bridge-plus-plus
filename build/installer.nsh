; Model services keep running after the window closes, so the installer has to deal with them itself.
; Runs after initMultiUser, so $INSTDIR already points at an existing install during an upgrade.
!macro customInit
  ${If} ${FileExists} "$INSTDIR\resources\runtime\node.exe"
    InitPluginsDir
    File "/oname=$PLUGINSDIR\service-control.mjs" "${PROJECT_DIR}\app\service-control.mjs"
    nsExec::Exec '"$INSTDIR\resources\runtime\node.exe" "$PLUGINSDIR\service-control.mjs" stop-for-upgrade'
    Pop $0
  ${EndIf}
!macroend

; Runs before the installed files are removed, so the script is still on disk.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; One-click uninstall also calls SetSilent; inspect /S in the original arguments.
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/S" $R1
    ${If} ${Errors}
      InitPluginsDir
      nsExec::Exec '"$INSTDIR\resources\runtime\node.exe" "$INSTDIR\resources\app\app\service-control.mjs" describe-data "$PLUGINSDIR\bridge-data-path.txt"'
      Pop $0
      StrCpy $R2 ""
      ClearErrors
      FileOpen $R1 "$PLUGINSDIR\bridge-data-path.txt" r
      ${IfNot} ${Errors}
        FileReadUTF16LE $R1 $R2
        FileClose $R1
      ${EndIf}
      ${If} $R2 != ""
        MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "要删除以下路径下已验证的 Bridge++ 数据吗？$\r$\n$R2$\r$\n可能包括会话、接口密钥和配置备份。删除后不能恢复。" IDNO bridgeKeepData
        nsExec::Exec '"$INSTDIR\resources\runtime\node.exe" "$INSTDIR\resources\app\app\service-control.mjs" uninstall --delete-data "$R2"'
        Pop $0
        Goto bridgeEndUninstall
      ${EndIf}
    ${EndIf}
    bridgeKeepData:
    nsExec::Exec '"$INSTDIR\resources\runtime\node.exe" "$INSTDIR\resources\app\app\service-control.mjs" uninstall'
    Pop $0
    bridgeEndUninstall:
  ${endIf}
!macroend
