; Register/unregister $INSTDIR\bin in HKCU\Environment\Path via the companion CLI
; binary instead of NSIS string macros to avoid NSIS's 1024-character truncation limit
; and preserve REG_EXPAND_SZ entries.
!macro customInstall
  nsExec::Exec '"$INSTDIR\bin\kurobako.exe" --installer-user-path add'
  Pop $0
!macroend

!macro customUnInstall
  nsExec::Exec '"$INSTDIR\bin\kurobako.exe" --installer-user-path remove'
  Pop $0
!macroend
