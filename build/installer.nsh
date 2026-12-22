!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Var /GLOBAL tvboxHasDataBackup
  !endif
!macroend

!macro customInit
  StrCpy $tvboxHasDataBackup "0"
  StrCpy $0 ""

  ${if} $perUserInstallationFolder != ""
  ${andIf} ${FileExists} "$perUserInstallationFolder\data\*.*"
    StrCpy $0 "$perUserInstallationFolder\data"
  ${elseIf} $perMachineInstallationFolder != ""
  ${andIf} ${FileExists} "$perMachineInstallationFolder\data\*.*"
    StrCpy $0 "$perMachineInstallationFolder\data"
  ${endIf}

  ${if} $0 != ""
    InitPluginsDir
    CreateDirectory "$PLUGINSDIR\tvbox-data-backup"
    ${if} ${FileExists} "$0\*.json"
      CopyFiles /SILENT "$0\*.json" "$PLUGINSDIR\tvbox-data-backup"
      StrCpy $tvboxHasDataBackup "1"
    ${endIf}
    ${if} ${FileExists} "$0\spiders\*.*"
      CreateDirectory "$PLUGINSDIR\tvbox-data-backup\spiders"
      CopyFiles /SILENT "$0\spiders\*.*" "$PLUGINSDIR\tvbox-data-backup\spiders"
      StrCpy $tvboxHasDataBackup "1"
    ${endIf}
    ${if} ${FileExists} "$0\presets\*.*"
      CreateDirectory "$PLUGINSDIR\tvbox-data-backup\presets"
      CopyFiles /SILENT "$0\presets\*.*" "$PLUGINSDIR\tvbox-data-backup\presets"
      StrCpy $tvboxHasDataBackup "1"
    ${endIf}
  ${endIf}
!macroend

!macro customInstall
  ${if} $tvboxHasDataBackup == "1"
  ${andIfNot} ${FileExists} "$INSTDIR\data\*.json"
    CreateDirectory "$INSTDIR\data"
    CopyFiles /SILENT "$PLUGINSDIR\tvbox-data-backup\*.*" "$INSTDIR\data"
  ${endIf}
!macroend

!macro customRemoveFiles
  StrCpy $R9 "0"
  ${ifNot} ${isUpdated}
  ${andIf} ${FileExists} "$INSTDIR\data\*.*"
    ${ifNot} ${Silent}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除用户数据？$\r$\n选择「否」将保留您的数据。" IDYES _tvbox_del_all IDNO _tvbox_keep_data
      _tvbox_del_all:
        StrCpy $R9 "1"
      _tvbox_keep_data:
    ${endIf}
  ${endIf}

  SetOutPath $TEMP
  ${if} $R9 == "1"
    RMDir /r "$INSTDIR"
  ${else}
    FindFirst $R0 $R1 "$INSTDIR\*.*"
    ${DoWhile} $R1 != ""
      ${if} $R1 != "."
      ${andIf} $R1 != ".."
      ${andIf} $R1 != "data"
        ${if} ${FileExists} "$INSTDIR\$R1\*.*"
          RMDir /r "$INSTDIR\$R1"
        ${else}
          Delete "$INSTDIR\$R1"
        ${endIf}
      ${endIf}
      FindNext $R0 $R1
    ${Loop}
    FindClose $R0
    RMDir "$INSTDIR"
  ${endIf}
!macroend
