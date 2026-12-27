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
// Inno recreates its uninstall key on every upgrade, including failed ones.
const ShortcutKey = 'Software\Tokenplan.CodexDesktop';
var Connected, Upgrading, CatalogUnavailable, RegistryRestored: Boolean;
    Stage, PriorVersion, FinishHeading, FinishText: String;

function InitialCopy(): Boolean;
begin
  Result := not Upgrading;
end;

// A pipe on a non-Cyrillic system can replace Russian text with question
// marks. Only accept complete ASCII codes and never display child output.
function SetupFailure(const Line: String): String;
begin
  Result := '';
  if Line = 'TOKENPLAN_SETUP=PROFILE_CHANGED' then
    Result := 'Настройки профиля Codex изменились. Проверьте профиль и его резервную копию перед повтором.'
  else if Line = 'TOKENPLAN_SETUP=PROFILE_MISSING' then
    Result := 'Не найден установленный профиль Tokenplan. Восстановите его перед повтором.'
  else if Line = 'TOKENPLAN_SETUP=OTHER_PROFILE' then
    Result := 'Tokenplan настроен для другого профиля Codex. Повторите операцию с тем профилем, который использовали при установке.'
  else if Line = 'TOKENPLAN_SETUP=CREDENTIAL_INVALID' then
    Result := 'Не удалось подтвердить ключ устройства. Проверьте подключённые устройства в личном кабинете Tokenplan.'
  else if Line = 'TOKENPLAN_SETUP=GATEWAY_UNAVAILABLE' then
    Result := 'Не удалось связаться с Tokenplan. Проверьте подключение к интернету и повторите попытку.'
  else if Line = 'TOKENPLAN_SETUP=CODEX_RUNNING' then
    Result := 'Codex Desktop запущен. Сохраните работу, полностью закройте приложение и повторите попытку.'
  else if Line = 'TOKENPLAN_SETUP=CODEX_FAILED' then
    Result := 'Codex Desktop не завершил операцию с плагином. Полностью закройте приложение и повторите попытку.'
  else if Line = 'TOKENPLAN_SETUP=MARKET_CONFLICT' then
    Result := 'В Codex Desktop уже подключён другой источник плагина Tokenplan. Проверьте источники плагинов.'
  else if Line = 'TOKENPLAN_SETUP=RETRY_SAME' then
    Result := 'Установка прервалась. Полностью закройте Codex Desktop и запустите тот же установщик Tokenplan.'
  else if Line = 'TOKENPLAN_SETUP=FINISH_UNINSTALL' then
    Result := 'Сначала завершите удаление Tokenplan через список установленных приложений Windows. Затем запустите установку заново.'
  else if Line = 'TOKENPLAN_SETUP=ROLLBACK_FAILED' then
    Result := 'Не удалось восстановить предыдущую версию Tokenplan. Сохраните резервную копию, закройте Codex Desktop и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=CONNECT_FAILED' then
    Result := 'Не удалось подключить Tokenplan. Проверьте вход в личный кабинет, закройте Codex Desktop и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=DISCONNECT_FAILED' then
    Result := 'Не удалось отключить Tokenplan. Полностью закройте Codex Desktop и повторите удаление.'
  else if Line = 'TOKENPLAN_SETUP=HUD_FAILED' then
    Result := 'Не удалось запустить панель расхода Tokenplan. Закройте Codex Desktop и другие запущенные панели расхода, затем повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=PICKER_FAILED' then
    Result := 'Не удалось подключить список моделей Tokenplan. Полностью закройте Codex Desktop и повторите установку.';
end;

function RunSetupCaptured(const Exe, Params, WorkDir: String; var Code: Integer): String;
var
  Output: TExecOutput;
  I: Integer;
  Line, Reason, Previous: String;
begin
  Result := '';
  Previous := '';
  Code := -1;
  try
    if not ExecAndCaptureOutput(Exe, Params, WorkDir, SW_HIDE, ewWaitUntilTerminated, Code, Output) then begin
      Code := -1;
      Exit;
    end;
  except
    Code := -1;
    Exit;
  end;
  for I := 0 to GetArrayLength(Output.StdErr) - 1 do begin
    Line := Trim(Output.StdErr[I]);
    if Code = 0 then begin
      if Line = 'TOKENPLAN_SETUP=DEVICE_INACTIVE' then
        Result := 'Tokenplan больше не принимает ключ устройства. Отзыв ключа на сервере не подтверждён. Проверьте подключённые устройства в личном кабинете.';
    end else if Line = 'TOKENPLAN_STATE=RESTORED' then
      Previous := 'Предыдущая версия Tokenplan восстановлена.'
    else if Line = 'TOKENPLAN_STATE=UNCHANGED' then
      Previous := 'Предыдущая версия Tokenplan сохранена.'
    else begin
      Reason := SetupFailure(Line);
      if Reason <> '' then Result := Reason;
    end;
  end;
  if (Result <> '') and (Previous <> '') then Result := Previous + #13#10 + Result;
end;

function CodexState(const StageDir: String): Integer;
var
  Code: Integer;
  Ignored: String;
begin
  // windows-setup.mjs check: 0 installed and closed, 1 running, 2 cannot verify.
  Ignored := RunSetupCaptured(StageDir + '\runtime\node.exe',
    '"' + StageDir + '\windows-setup.mjs" check', StageDir, Code);
  Result := Code;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  NeedsRestart := False;
  Upgrading := FileExists(ExpandConstant('{app}\connected-profile.json'));
  ExtractTemporaryFiles('{app}\*');
  Stage := ExpandConstant('{tmp}\') + '{app}';
  Code := CodexState(Stage);
  Log('Tokenplan: Codex state=' + IntToStr(Code));
  if Code <> 0 then begin
    if Code = 1 then
      Result := 'Codex Desktop запущен. Сохраните работу, полностью закройте Codex Desktop (включая окно чата) и повторите установку или обновление.'
    else if Code = 2 then
      Result := 'Не удалось подтвердить установленный и закрытый Codex Desktop. Установите Codex Desktop для текущего пользователя Windows, полностью закройте его и повторите установку.'
    else
      Result := 'Не удалось проверить, закрыт ли Codex Desktop. Закройте его полностью и повторите установку.';
    Exit;
  end;
  if not Upgrading then Exit;
  if not RegQueryStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion) then begin
    Result := 'Не найдена регистрация установленной версии Tokenplan. Восстановите прежнюю версию установщиком Tokenplan или обратитесь в поддержку.';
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

// Create the per-user entry only after a successful connection. A shortcut
// created by someone else, or retargeted later, is not ours to overwrite.
function StartMenuEntry(Remove: Boolean): Boolean;
var
  Home, Target, Link, Digest: String;
begin
  Result := False;
  Home := GetEnv('CODEX_HOME');
  if Home = '' then Home := AddBackslash(GetEnv('USERPROFILE')) + '.codex';
  Target := ExpandFileName(AddBackslash(Home) + 'tokenplan\hud\codex-hud.exe');
  Link := ExpandConstant('{userprograms}\Codex с Tokenplan.lnk');
  if Remove and not FileExists(Link) then Exit;
  if not Remove and not FileExists(Target) then begin
    Log('Tokenplan: Start menu HUD executable missing');
    Exit;
  end;
  try
    if FileExists(Link) then begin
      // The target may be gone by the time an interrupted uninstall resumes.
      // Never resolve a dangling link or adopt an untracked user shortcut.
      if not RegQueryStringValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256', Digest) then Exit;
      if CompareText(Digest, GetSHA256OfFile(Link)) <> 0 then Exit;
      if Remove then Result := DeleteFile(Link) else Result := True;
    end else if not Remove then begin
      if not ForceDirectories(ExtractFileDir(Link)) then begin
        Log('Tokenplan: Start menu Programs folder unavailable');
        Exit;
      end;
      CreateShellLink(Link, 'Открыть Codex Desktop с панелью расхода Tokenplan',
        Target, '--daemon', ExtractFileDir(Target), '', 0, SW_SHOWNORMAL);
      if not FileExists(Link) then Exit;
      Digest := GetSHA256OfFile(Link);
      Result := RegWriteStringValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256', Digest);
      if not Result and (CompareText(Digest, GetSHA256OfFile(Link)) = 0) then
        DeleteFile(Link);
    end;
  except
    Log('Tokenplan: Start menu shortcut unavailable');
  end;
end;

procedure CurStepChanged(Step: TSetupStep);
var
  Code: Integer;
  Reason: String;
begin
  if Step <> ssPostInstall then Exit;
  if Upgrading then begin
    WizardForm.StatusLabel.Caption := 'Проверяем обновление Tokenplan…';
    Reason := RunSetupCaptured(Stage + '\runtime\node.exe',
      '"' + Stage + '\windows-setup.mjs" upgrade "' + ExpandConstant('{app}') + '"', Stage, Code);
    Connected := Code = 0;
    CatalogUnavailable := Code = 21;
    if not Connected then begin
      RegistryRestored := RegWriteStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion);
      FinishHeading := 'Обновление Tokenplan не завершено';
      if CatalogUnavailable then
        FinishText := 'Tokenplan не вернул доступных моделей. Предыдущая версия Tokenplan восстановлена. Повторите обновление, когда модели станут доступны, или обратитесь в поддержку Tokenplan и укажите код 21.'
      else if Reason <> '' then
        FinishText := Reason
      else
        FinishText := 'Обновление не завершено. Закройте Codex Desktop полностью и повторите установку.';
      if not RegistryRestored then
        FinishText := Trim(FinishText + ' Не удалось вернуть прежний номер версии в списке приложений Windows.');
    end;
  end else begin
    WizardForm.StatusLabel.Caption := 'Подтвердите подключение Tokenplan в браузере.';
    Connected := Configure('install "' + Stage + '"');
    if not Connected then begin
      Log('Tokenplan connection failed');
      FinishHeading := 'Tokenplan не подключён';
      if CatalogUnavailable then
        FinishText := 'Tokenplan не вернул доступных моделей. Обратитесь в поддержку Tokenplan и укажите код 21. Повторите установку, когда модели станут доступны.'
      else
        FinishText := 'Файлы установлены, но подключение не завершено. Проверьте вход, полностью закройте Codex Desktop и запустите тот же установщик Tokenplan.';
    end;
  end;
  if Connected then begin
    FinishHeading := 'Tokenplan подключён';
    FinishText := 'В новом чате выберите модель Tokenplan. Проверьте ответ и расход подписки рядом со списком моделей.' + #13#10 + #13#10;
    if StartMenuEntry(False) then
      FinishText := FinishText + 'После перезагрузки открывайте «Codex с Tokenplan» в меню «Пуск».'
    else
      FinishText := FinishText + 'Не удалось создать ярлык в меню «Пуск». Для повторного запуска панели обратитесь в поддержку.';
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and (FinishHeading <> '') then begin
    WizardForm.FinishedHeadingLabel.Caption := FinishHeading;
    WizardForm.FinishedLabel.Caption := FinishText;
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Code: Integer;
  Reason: String;
begin
  if Step <> usUninstall then Exit;
  Reason := RunSetupCaptured(NodePath(), '"' + ExpandConstant('{app}\windows-setup.mjs') + '" uninstall', ExpandConstant('{app}'), Code);
  if Code <> 0 then begin
    if Reason = '' then
      Reason := 'Не удалось отключить Tokenplan. Закройте Codex Desktop полностью и повторите удаление.';
    SuppressibleMsgBox('Удаление Tokenplan не завершено.' + #13#10 + Reason + #13#10 + 'Файлы и данные Tokenplan сохранены для повтора.', mbError, MB_OK, IDOK);
    Abort;
  end;
  if Reason <> '' then
    SuppressibleMsgBox(Reason, mbInformation, MB_OK, IDOK);
  StartMenuEntry(True);
  RegDeleteValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256');
  RegDeleteKeyIfEmpty(HKCU, ShortcutKey);
end;
