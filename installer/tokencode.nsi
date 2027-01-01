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
!define MUI_FINISHPAGE_RUN "$INSTDIR\tokencode-window.exe"
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Sets $2 to 1 if the program is running: Windows does not let anyone write to it then.
!macro Running FILE
  IfFileExists "${FILE}" 0 +6
    ClearErrors
    FileOpen $1 "${FILE}" a
    IfErrors 0 +2
      StrCpy $2 1
  FileClose $1
!macroend

Section
  ; After an update the old version is still closing, so wait 10 seconds before asking.
  StrCpy $0 0
  wait:
    StrCpy $2 0
    !insertmacro Running "$INSTDIR\tokencode.exe"
    !insertmacro Running "$INSTDIR\tokencode-window.exe"
    !insertmacro Running "$INSTDIR\llama\llama-server.exe"
    !insertmacro Running "$LOCALAPPDATA\Programs\forge\forge.exe"
    !insertmacro Running "$LOCALAPPDATA\Programs\forge\llama\llama-server.exe"
    IntCmp $2 0 closed
    IntOp $0 $0 + 1
    IntCmp $0 20 ask sleep ask
  ask:
    StrCpy $0 0
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "tokencode is still open. Choose OK to close it and install version ${VERSION}. A task that is running now will stop." /SD IDOK IDOK close
    Abort
  close:
    ; Only programs in the two install folders. By name alone, another app's llama-server would be closed too.
    nsExec::Exec `powershell.exe -NoProfile -NonInteractive -Command "foreach ($$p in Get-CimInstance Win32_Process) { foreach ($$d in 'tokencode', 'forge') { if ($$p.ExecutablePath -and $$p.ExecutablePath.StartsWith($$env:LOCALAPPDATA + '\Programs\' + $$d + '\', 'OrdinalIgnoreCase')) { Stop-Process -Id $$p.ProcessId -Force } } }"`
    Pop $1
  sleep:
    Sleep 500
    Goto wait
  closed:

  ; Remove the old version, so that no file of it is left. Chats, settings and models are elsewhere.
  Delete "$INSTDIR\tokencode.exe"
  Delete "$INSTDIR\tokencode-window.exe"
  RMDir /r "$INSTDIR\llama"
  ; tokencode was called forge before December 2026. The key shows that the folder is ours.
  ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\forge" "UninstallString"
  StrCmp $1 '"$LOCALAPPDATA\Programs\forge\uninstall.exe"' 0 noforge
    Delete "$DESKTOP\forge.lnk"
    Delete "$SMPROGRAMS\forge.lnk"
    RMDir /r "$LOCALAPPDATA\Programs\forge\llama"
    Delete "$LOCALAPPDATA\Programs\forge\forge.exe"
    Delete "$LOCALAPPDATA\Programs\forge\uninstall.exe"
    RMDir "$LOCALAPPDATA\Programs\forge"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\forge"
  noforge:

  RMDir /r "$APPDATA\tokencode-window.exe" ; caches of the web view that version 0.7.0 had
  SetOutPath "$INSTDIR"
  File "..\dist\tokencode.exe"
  File "..\dist\tokencode-window.exe"
  File "..\assets\tokencode.ico"
  SetOutPath "$INSTDIR\llama"
  File /r "..\dist\llama\*.*"
  SetOutPath "$INSTDIR"
  CreateShortcut "$DESKTOP\tokencode.lnk" "$INSTDIR\tokencode-window.exe"
  CreateShortcut "$SMPROGRAMS\tokencode.lnk" "$INSTDIR\tokencode-window.exe"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayName" "tokencode"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "DisplayIcon" "$INSTDIR\tokencode.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode" "UninstallString" '"$INSTDIR\uninstall.exe"'
  IfSilent +2
  Exec '"$INSTDIR\tokencode-window.exe"'
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\tokencode.lnk"
  Delete "$SMPROGRAMS\tokencode.lnk"
  RMDir /r "$INSTDIR\llama"
  Delete "$INSTDIR\tokencode.exe"
  Delete "$INSTDIR\tokencode-window.exe"
  Delete "$INSTDIR\tokencode.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$LOCALAPPDATA\tokencode-window.dat"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tokencode"
SectionEnd
