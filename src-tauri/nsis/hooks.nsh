!macro NSIS_HOOK_PREINSTALL
  ; 从旧版 perUser 升级到 perMachine (C:\Program Files\VoiceKitchen) 时，切回 current 上下文清理旧版用户目录遗留快捷方式
  SetShellVarContext current
  Delete "$SMPROGRAMS\VoiceKitchen\VoiceKitchen.lnk"
  RMDir "$SMPROGRAMS\VoiceKitchen"
  SetShellVarContext all
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; $UpdateMode == 1 表示由新版本安装包触发的升级卸载：保留全部 API Key、设置、录音与本地 Whisper 模型
  ; $UpdateMode == 0 表示用户手动彻底卸载：清空自启动项、全部应用内数据及安装目录（导出成品始终保留）
  ${If} $UpdateMode == 0
    ; 1. 强制清理开机自启动注册表项（无论卸载前是否在应用内手动关闭，均保证无残留）
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "VoiceKitchen"
    ; 2. 切回 current 上下文彻底清理当前用户的应用内部缓存录音、模板、本地模型、更新缓存与 WebView 配置/API 密钥
    ; （用户通过导出功能保存到桌面/文档等任意位置的 WAV / MD / PDF 均完全保留）
    SetShellVarContext current
    RMDir /r "$APPDATA\VoiceKitchen"
    RMDir /r "$LOCALAPPDATA\com.voicekitchen.desktop"
    RMDir /r "$APPDATA\com.voicekitchen.desktop"
    SetShellVarContext all
    ; 3. 彻底清空安装目录（C:\Program Files\VoiceKitchen），避免卸载后残留运行时文件或空目录
    RMDir /r "$INSTDIR"
  ${Else}
    DetailPrint "Voice Kitchen update mode: preserving user API keys, settings and recordings."
  ${EndIf}
!macroend
