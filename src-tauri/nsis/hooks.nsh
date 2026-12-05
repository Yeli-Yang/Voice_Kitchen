!macro NSIS_HOOK_POSTUNINSTALL
  ; 1. 强制清理开机自启动注册表项（无论卸载前是否在应用内手动关闭，均保证无残留）
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "VoiceKitchen"
  ; 2. 彻底清理应用内部缓存录音、模板、本地模型、更新缓存与 WebView 配置/API 密钥
  ; （用户通过导出功能保存到桌面/文档等任意位置的 WAV / MD / DOCX / PDF 均完全保留）
  RMDir /r "$APPDATA\VoiceKitchen"
  RMDir /r "$LOCALAPPDATA\com.voicekitchen.desktop"
  RMDir /r "$APPDATA\com.voicekitchen.desktop"
!macroend
