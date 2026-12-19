; Installed to %LOCALAPPDATA%\Programs\KahrabaLab. Before 0.1.2 the folder was
; kahrabalab-desktop (the package's old name): an update from one of those installs here
; instead, and its old uninstaller, run first as every update does, removes the old folder.
!macro customInit
  ${if} $INSTDIR == "$LocalAppData\Programs\kahrabalab-desktop"
    StrCpy $INSTDIR "$LocalAppData\Programs\KahrabaLab"
  ${endif}
!macroend

; What the app registers for itself at run time, which uninstalling takes away too; not when
; an update runs the old uninstaller, or updating would drop them. The app sets both again
; at its next start in any case (main.ts).
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; kahraba:// links (app.setAsDefaultProtocolClient).
    DeleteRegKey HKCU "Software\Classes\kahraba"
    ; Start with Windows (app.setLoginItemSettings, under the name main.ts gives it).
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "KahrabaLab"
  ${endif}
!macroend
