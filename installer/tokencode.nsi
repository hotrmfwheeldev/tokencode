; Per-user installer: no administrator rights needed. Build with installer/build.sh
Unicode true
!include "MUI2.nsh"
Name "tokencode"
OutFile "..\dist\tokencode-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\tokencode"
RequestExecutionLevel user
SetCompressor /SOLID lzma
AutoCloseWindow true
!define MUI_ICON "..\assets\tokencode.ico"
!define MUI_UNICON "..\assets\tokencode.ico"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\tokencode.exe"
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section
  ; An update starts while the old version is still closing, and Windows locks a program that is running.
  StrCpy $0 0
  wait:
    IfFileExists "$INSTDIR\tokencode.exe" 0 ready
    ClearErrors
    FileOpen $1 "$INSTDIR\tokencode.exe" a
    IfErrors 0 free
    IntOp $0 $0 + 1
    IntCmp $0 20 ask sleep ask
  ask:
    StrCpy $0 0
    MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "tokencode is still open. Close it, then choose Retry." /SD IDCANCEL IDRETRY wait
    Abort
  sleep:
    Sleep 500
    Goto wait
  free:
    FileClose $1
  ready:
  SetOutPath "$INSTDIR"
  File "..\dist\tokencode.exe"
  File "..\assets\tokencode.ico"
  SetOutPath "$INSTDIR\llama"
  File /r "..\dist\llama\*.*"
  SetOutPath "$INSTDIR"
  CreateShortcut "$DESKTOP\tokencode.lnk" "$INSTDIR\tokencode.exe" "--app" "$INSTDIR\tokencode.ico"
  CreateShortcut "$SMPROGRAMS\tokencode.lnk" "$INSTDIR\tokencode.exe" "--app" "$INSTDIR\tokencode.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayName" "tokencode"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayIcon" "$INSTDIR\tokencode.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "UninstallString" '"$INSTDIR\uninstall.exe"'
  IfSilent +2
  Exec '"$INSTDIR\tokencode.exe" --app'
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\tokencode.lnk"
  Delete "$SMPROGRAMS\tokencode.lnk"
  RMDir /r "$INSTDIR\llama"
  Delete "$INSTDIR\tokencode.exe"
  Delete "$INSTDIR\tokencode.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode"
SectionEnd
