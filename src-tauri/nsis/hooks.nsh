!macro NSIS_HOOK_PREINSTALL
  ; 从旧版 perUser 升级到 perMachine (C:\Program Files\VoiceKitchen) 时，切回 current 上下文清理旧版用户目录遗留快捷方式
  SetShellVarContext current
  Delete "$SMPROGRAMS\VoiceKitchen\VoiceKitchen.lnk"
  RMDir "$SMPROGRAMS\VoiceKitchen"
  SetShellVarContext all
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 在安装目录下创建独立 logs 文件夹，并授予本机 Users 组（SID S-1-5-32-545，跨系统语言通用）修改与写入权限，
  ; 使普通非管理员运行 Voice Kitchen 时也能直接将人类/AI 日志写入 <安装目录>\logs\
  CreateDirectory "$INSTDIR\logs"
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR\logs" /grant *S-1-5-32-545:(OI)(CI)M /T /Q'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; $UpdateMode == 1 表示由新版本安装包（/UPDATE）触发的升级流程：保留全部 API Key、设置、录音与本地 Whisper 模型
  ${If} $UpdateMode <> 1
    ; 1. 无论静默卸载（如 winget uninstall --silent）还是交互卸载，一律清理开机自启动项，杜绝失效残留
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "VoiceKitchen"
    ; 2. 仅清理本软件管理的子目录并尝试非递归删除 $INSTDIR，避免用户自定义安装到非独占父目录（如 D:\Apps）时误删其他软件
    RMDir /r "$INSTDIR\logs"
    RMDir /r "$INSTDIR\resources"
    RMDir "$INSTDIR"
    ; 3. 仅在非静默的手动卸载时，由用户确认是否删除本地数据
    ;    （应用内更新或手动双击新版安装包覆盖安装触发的静默卸载一律保留用户配置与 API Key；
    ;    弹窗使用纯 ASCII 文案，避免在英文 CI Runner 上因无 UTF-8 BOM 导致 NSIS 乱码）
    ${IfNot} ${Silent}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove Voice Kitchen local settings, API keys, cached recordings, and local Whisper models?$\r$\n(Exported WAV / MD / PDF files will NOT be affected.)" /SD IDNO IDNO vk_postuninstall_keep_data
      SetShellVarContext current
      RMDir /r "$APPDATA\VoiceKitchen"
      RMDir /r "$LOCALAPPDATA\VoiceKitchen"
      RMDir /r "$LOCALAPPDATA\com.voicekitchen.desktop"
      RMDir /r "$APPDATA\com.voicekitchen.desktop"
      SetShellVarContext all
    ${EndIf}
  ${Else}
    DetailPrint "Voice Kitchen update mode: preserving user API keys, settings and recordings."
  ${EndIf}
  vk_postuninstall_keep_data:
!macroend
