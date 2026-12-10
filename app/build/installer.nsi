; Meetmax for Windows: a per-user installer built with makensis.
;
; electron-builder's own NSIS target needs wine (it runs the installer once to bake the uninstaller), which cannot
; run on this ARM build machine. This script packages the same release/win-unpacked folder that electron-builder
; produces, so the payload is identical and the compiler itself runs anywhere.
;
;   makensis -DSRC=release/win-unpacked -DOUT=release/Meetmax-Setup-1.4.0.exe -DVERSION=1.4.0 build/installer.nsi
;
; It installs into %LOCALAPPDATA%\Programs\Meetmax (no administrator prompt), writes an uninstaller, adds a Start
; menu entry and a desktop shortcut, and offers to start Meetmax when it finishes. The app's own first-run window
; then asks for the API key and the agent connection.

Unicode true
ManifestDPIAware true
RequestExecutionLevel user

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APP_NAME "Meetmax"
!define APP_EXE "Meetmax.exe"
!define APP_KEY "Meetmax"
!define PUBLISHER "Umayer Khan"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_KEY}"

!ifndef VERSION
  !define VERSION "1.4.0"
!endif
!ifndef SRC
  !define SRC "release/win-unpacked"
!endif
!ifndef OUT
  !define OUT "release/Meetmax-Setup-${VERSION}.exe"
!endif

Name "${APP_NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "Software\${APP_KEY}" "InstallDir"
BrandingText "${APP_NAME} ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "FileDescription" "${APP_NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "${PUBLISHER}"

!define MUI_ABORTWARNING
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEPAGE_TITLE "Install ${APP_NAME}"
!define MUI_WELCOMEPAGE_TEXT "Meetmax listens to your meetings on this computer, transcribes them locally, and shows the answer when a question is asked.$\r$\n$\r$\nIt also connects to a coding agent (Claude Code, Codex, Hermes) over MCP.$\r$\n$\r$\nThis installs for the current Windows user only. No administrator password is needed."
!define MUI_DIRECTORYPAGE_TEXT_TOP "Meetmax is installed in the folder below. Click Install to continue."
!define MUI_FINISHPAGE_TITLE "${APP_NAME} is installed"
!define MUI_FINISHPAGE_TEXT "${APP_NAME} will now start and guide you through setting up your API key and connecting an agent.$\r$\n$\r$\nIt starts in the tray: press Ctrl+Space to show the toolbar, or use the tray icon menu."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Start ${APP_NAME} and set it up"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  SetShellVarContext current
  SetOutPath "$INSTDIR"

  ; Stop a copy that is already running, otherwise its files are locked.
  nsExec::Exec 'taskkill /IM "${APP_EXE}" /F /T'
  Pop $0
  Sleep 600

  ; A forward slash before the wildcard ("dir/*") makes makensis report "no files found"
  ; on Windows even when the directory is full; the canonical form is a backslash.
  File /r "${SRC}\*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  WriteRegStr HKCU "Software\${APP_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  nsExec::Exec 'taskkill /IM "${APP_EXE}" /F /T'
  Pop $0
  Sleep 600

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}.lnk"

  ; Only wipe a directory that is really this install, never an empty or root path.
  StrCmp $INSTDIR "" done
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\${APP_NAME}" wipe
  StrCmp $INSTDIR "$PROGRAMFILES\${APP_NAME}" wipe
  StrCmp $INSTDIR "$PROGRAMFILES64\${APP_NAME}" wipe
  Goto done
  wipe:
    RMDir /r "$INSTDIR"
  done:

  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "Software\${APP_KEY}"

  ; Meetings in Documents\Meetmax, settings in %APPDATA%\Meetmax and the key in the OS keychain are kept on
  ; purpose: reinstalling or uninstalling should not throw away the user's transcripts.
SectionEnd
