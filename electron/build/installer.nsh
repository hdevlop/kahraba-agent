; What the app registers for itself at run time, which the uninstaller takes away too.
!macro customUnInstall
  ; kahraba:// links (app.setAsDefaultProtocolClient).
  DeleteRegKey HKCU "Software\Classes\kahraba"
  ; Start with Windows (app.setLoginItemSettings, under the name main.ts gives it).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "KahrabaLab"
!macroend
