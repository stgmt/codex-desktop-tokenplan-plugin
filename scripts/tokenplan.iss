#ifndef PluginVersion
  #error PluginVersion must be supplied by the build
#endif
[Setup]
AppId=Tokenplan.CodexDesktop
AppName=Tokenplan для Codex Desktop
UninstallDisplayName=Tokenplan для Codex Desktop
AppVersion={#PluginVersion}
DefaultDirName={localappdata}\Programs\TokenplanCodex
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
OutputBaseFilename=Tokenplan-Codex-{#PluginVersion}-x64
Compression=lzma2/fast
CloseApplications=no
RestartApplications=no
WizardStyle=modern
DisableWelcomePage=no
[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"
[Messages]
WelcomeLabel2=Сохраните работу и полностью закройте Codex Desktop перед установкой или обновлением. Tokenplan не завершает ваши сеансы принудительно.%n%nДля подключения подписки подтвердите вход в браузере. Панель расхода использует локальное подключение к Codex Desktop в режиме отладки.
[Files]
Source: "{#NodeBinary}"; DestDir: "{app}\runtime"; DestName: "node.exe"; Flags: ignoreversion; Check: InitialCopy
Source: "{#NodeLicense}"; DestDir: "{app}\runtime"; DestName: "LICENSE.txt"; Flags: ignoreversion; Check: InitialCopy
Source: "windows-setup.mjs"; DestDir: "{app}"; Flags: ignoreversion; Check: InitialCopy
Source: "..\.agents\plugins\marketplace.json"; DestDir: "{app}\.agents\plugins"; Flags: ignoreversion; Check: InitialCopy
Source: "..\plugins\codex-desktop-tokenplan\*"; DestDir: "{app}\plugins\codex-desktop-tokenplan"; Flags: ignoreversion recursesubdirs; Check: InitialCopy
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion; Check: InitialCopy
Source: "..\NOTICE"; DestDir: "{app}"; Flags: ignoreversion; Check: InitialCopy
[Code]
const UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\Tokenplan.CodexDesktop_is1';
var Connected, Upgrading: Boolean;
    CatalogUnavailable: Boolean;
    Stage, PriorVersion: String;

function InitialCopy(): Boolean;
begin
  Result := not Upgrading;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  Upgrading := FileExists(ExpandConstant('{app}\connected-profile.json'));
  ExtractTemporaryFiles('{app}\*');
  Stage := ExpandConstant('{tmp}\') + '{app}';
  if not Upgrading then Exit;
  if not RegQueryStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion) then begin
    Result := 'Не найдена регистрация установленной версии Tokenplan.';
    Exit;
  end;
end;
function NodePath(): String;
begin
  Result := ExpandConstant('{app}\runtime\node.exe');
end;

function Configure(Action: String): Boolean;
var Code: Integer;
begin
  Result := Exec(NodePath(), '"' + ExpandConstant('{app}\windows-setup.mjs') + '" ' + Action, ExpandConstant('{app}'), SW_SHOW, ewWaitUntilTerminated, Code) and (Code = 0);
  CatalogUnavailable := Code = 21;
end;

function GetCustomSetupExitCode(): Integer;
begin
  if Connected then Result := 0 else if CatalogUnavailable then Result := 21 else Result := 20;
end;

procedure CurStepChanged(Step: TSetupStep);
var Code: Integer;
begin
  if Step <> ssPostInstall then Exit;
  if Upgrading then begin
    WizardForm.StatusLabel.Caption := 'Проверяем обновление Tokenplan…';
    Connected := Exec(Stage + '\runtime\node.exe', '"' + Stage + '\windows-setup.mjs" upgrade "' + ExpandConstant('{app}') + '"', Stage, SW_SHOW, ewWaitUntilTerminated, Code) and (Code = 0);
    CatalogUnavailable := Code = 21;
    if not Connected then begin
      if not RegWriteStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion) then Log('Cannot restore DisplayVersion');
      WizardForm.FinishedHeadingLabel.Caption := 'Обновление Tokenplan не завершено';
      WizardForm.FinishedLabel.Caption := 'Проверьте подключение и состояние предыдущей версии перед повторной установкой.';
      if CatalogUnavailable then WizardForm.FinishedLabel.Caption := 'Tokenplan не вернул доступных моделей. Проверьте доступ к моделям в поддержке Tokenplan перед повторным обновлением.';
    end;
    Exit;
  end;
  WizardForm.StatusLabel.Caption := 'Подтвердите подключение в браузере. Затем перезапустите Codex.';
  Connected := Configure('install "' + Stage + '"');
  if not Connected then begin
    Log('Tokenplan connection failed');
    WizardForm.FinishedHeadingLabel.Caption := 'Tokenplan не подключён';
    WizardForm.FinishedLabel.Caption := 'Файлы установлены, но подключение не завершено. Проверьте Codex Desktop и вход, затем повторите установку.';
    if CatalogUnavailable then WizardForm.FinishedLabel.Caption := 'Tokenplan не вернул доступных моделей. Обратитесь в поддержку Tokenplan и укажите код 21. Повторите установку, когда модели станут доступны.';
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if Step <> usUninstall then Exit;
  if not Configure('uninstall') then begin
    SuppressibleMsgBox('Не удалось отключить Tokenplan. Файлы установщика сохранены.', mbError, MB_OK, IDOK);
    Abort;
  end;
end;
