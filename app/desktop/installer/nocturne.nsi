; Nocturne's installer for Windows. For the current user only, so it never asks for an administrator.
;   makensis -DVERSION=2.0.0 -DFILES=<folder with Nocturne.exe> -DOUT=<installer.exe> [-DWEBVIEW2=<bootstrapper.exe>] nocturne.nsi
; Flags: /S silent, --force-run open the app at the end (what the app passes to update itself; 1.x also passes --updated).

Unicode true
SetCompressor /SOLID lzma
ManifestDPIAware true
RequestExecutionLevel user

!include LogicLib.nsh
!include FileFunc.nsh
!include MUI2.nsh
!include WinVer.nsh
!include x64.nsh

!define NAME "Nocturne"
!define EXE "Nocturne.exe"
!define UNINSTALLER "Uninstall Nocturne.exe" ; the app looks for it to know that it was installed (system/windows.rs)
; The ones that 1.x used, made by Electron's packager from the app id. This way Windows takes both for the same program.
!define GUID "f349b741-c19c-52ee-a227-c5c607c80d40"
!define KEY "Software\${GUID}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${GUID}"
!define LINKS_KEY "Software\Classes\nocturne" ; nocturne://open?... links, also in core/src/links.rs and system/windows.rs
!define LINKS_COMMAND '"$INSTDIR\${EXE}" "%1"'
!define WEBVIEW2_ID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "${NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "${KEY}" "InstallLocation"
BrandingText "${NAME} ${VERSION}"
VIProductVersion "${NUMBERS}.0"
VIAddVersionKey ProductName "${NAME}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey FileDescription "${NAME}"
VIAddVersionKey LegalCopyright "Copyright (c) 2026 Alex"

!define MUI_ICON "..\..\build\icon.ico"
!define MUI_UNICON "..\..\build\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Spanish"

LangString InUse ${LANG_ENGLISH} "Nocturne is still open. Close it and try again."
LangString InUse ${LANG_SPANISH} "Nocturne sigue abierto. Ciérralo y vuelve a intentarlo."
LangString TooOld ${LANG_ENGLISH} "Nocturne needs Windows 10 or later, 64-bit."
LangString TooOld ${LANG_SPANISH} "Nocturne necesita Windows 10 o posterior, de 64 bits."

; Waits for the app to close, for up to 15 seconds: the one that starts an update takes a moment to. A running program
; cannot be written to, so that is what tells. Leaves "" in $0 when it is closed.
!macro WaitForApp un
Function ${un}WaitForApp
  StrCpy $1 0
  ${Do}
    StrCpy $0 ""
    ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
      Return
    ${EndIf}
    ClearErrors
    FileOpen $2 "$INSTDIR\${EXE}" a
    ${IfNot} ${Errors}
      FileClose $2
      Return
    ${EndIf}
    StrCpy $0 "open"
    Sleep 500
    IntOp $1 $1 + 1
  ${LoopUntil} $1 >= 30
FunctionEnd
!macroend
!insertmacro WaitForApp ""
!insertmacro WaitForApp "un."

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "$(TooOld)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

Section
  Call WaitForApp
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(InUse)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ; Before the uninstaller of 1.x, which removes it.
  ReadRegStr $3 HKCU "${KEY}" "InstallLocation"

  ; Nocturne 1.x: its own uninstaller knows what it put there. It leaves the user's data alone. It is run from another
  ; folder because it closes every program that runs from this one, and that would be itself.
  ${If} ${FileExists} "$INSTDIR\resources\app.asar"
    InitPluginsDir
    CopyFiles /SILENT "$INSTDIR\${UNINSTALLER}" "$PLUGINSDIR\old-uninstaller.exe"
    ExecWait '"$PLUGINSDIR\old-uninstaller.exe" /S /currentuser --updated --keep-shortcuts _?=$INSTDIR' $0
    ${If} ${FileExists} "$INSTDIR\resources\app.asar"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(InUse)" /SD IDOK
      SetErrorLevel 3
      Quit
    ${EndIf}
  ${EndIf}

  ; Windows 11 has it, and so has nearly every Windows 10. If it does not go well, the app says so when it is opened.
  !ifdef WEBVIEW2
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_ID}" "pv"
    ${If} $0 == ""
      ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_ID}" "pv"
    ${EndIf}
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
      InitPluginsDir
      File "/oname=$PLUGINSDIR\webview2.exe" "${WEBVIEW2}"
      ExecWait '"$PLUGINSDIR\webview2.exe" /silent /install'
    ${EndIf}
  !endif

  SetOutPath "$INSTDIR"
  File "${FILES}\*.*"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"

  ; On the desktop only the first time: who removed it does not want it back with each update.
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${EXE}"
  ${If} $3 == ""
    CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${EXE}"
  ${EndIf}
  ; The taskbar groups the window with its shortcut when both have the same id. NSIS cannot set it, the app can.
  ExecWait '"$INSTDIR\${EXE}" --tag-shortcuts "$SMPROGRAMS\${NAME}.lnk" "$DESKTOP\${NAME}.lnk"'

  ; The links that open the app.
  WriteRegStr HKCU "${LINKS_KEY}" "" "URL:${NAME}"
  WriteRegStr HKCU "${LINKS_KEY}" "URL Protocol" ""
  WriteRegStr HKCU "${LINKS_KEY}\DefaultIcon" "" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${LINKS_KEY}\shell\open\command" "" '${LINKS_COMMAND}'

  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Alex"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0
SectionEnd

Function .onInstSuccess
  ${If} ${Silent}
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "--force-run" $1
    ${IfNot} ${Errors}
      Exec '"$INSTDIR\${EXE}"'
    ${EndIf}
  ${EndIf}
FunctionEnd

; Leaves the user's things (songs, session, settings) where they are, as 1.x did.
Section Uninstall
  Call un.WaitForApp
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(InUse)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ; By name: the folder may have been chosen by the user and have other things in it.
  Delete "$INSTDIR\${EXE}"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY.md"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  ; Only if they open this one: a portable copy may have them now.
  ReadRegStr $0 HKCU "${LINKS_KEY}\shell\open\command" ""
  ${If} $0 == '${LINKS_COMMAND}'
    DeleteRegKey HKCU "${LINKS_KEY}"
  ${EndIf}
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "${KEY}"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\es.alexcloudweb.nocturne"
SectionEnd
