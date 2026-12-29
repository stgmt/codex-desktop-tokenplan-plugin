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
SetupMutex=Tokenplan.CodexDesktop.Install
WizardStyle=modern
DisableWelcomePage=no
[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"
[Messages]
WelcomeLabel2=Сохраните работу в Codex. Мастер сам закроет приложение на время установки и откроет его с Токенпланом.%n%nПри первом подключении сверьте код и подтвердите вход в браузере. При обновлении вход сохранится.%n%nПанель остатка использует локальное подключение к Codex Desktop в режиме отладки.
ConfirmUninstall=Закройте Codex Desktop и подключитесь к интернету. Мастер отключит это устройство от Tokenplan и удалит плагин и панель остатка. Подписка и другие устройства сохранятся.%n%nПродолжить удаление?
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
var Connected, Upgrading, CatalogUnavailable, RegistryRestored, Automatic: Boolean;
    Stage, PriorVersion, FinishHeading, FinishText, ExpectedVersion: String;

function InitializeSetup(): Boolean;
var
  I, J: Integer;
  Arg: String;
  Hidden: Boolean;
begin
  Result := False;
  Hidden := False;
  for I := 1 to ParamCount do begin
    Arg := ParamStr(I);
    if CompareText(Arg, '/VERYSILENT') = 0 then Hidden := True;
    if CompareText(Copy(Arg, 1, 7), '/TPAUTO') = 0 then begin
      if Automatic or (Copy(Arg, 8, 1) <> '=') then Exit;
      Automatic := True;
      ExpectedVersion := Copy(Arg, 9, Length(Arg));
      if (Length(ExpectedVersion) = 0) or (Length(ExpectedVersion) > 40) then Exit;
      for J := 1 to Length(ExpectedVersion) do
        if Pos(Copy(ExpectedVersion, J, 1), '0123456789.') = 0 then Exit;
    end;
  end;
  Result := (not Automatic) or Hidden;
end;

function AutoParams(): String;
begin
  Result := ' auto ' + ExpectedVersion + ' {#PluginVersion}';
end;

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
    Result := 'Не удалось подтвердить доступ устройства. Проверьте подключённые устройства в личном кабинете Tokenplan. Если подключение потеряно, обратитесь в поддержку Tokenplan.'
  else if Line = 'TOKENPLAN_SETUP=BROWSER_FAILED' then
    Result := 'Не удалось открыть страницу входа. Выберите браузер по умолчанию в параметрах Windows и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=LOGIN_EXPIRED' then
    Result := 'Срок действия кода истёк. Запустите установщик заново, чтобы получить новый код.'
  else if Line = 'TOKENPLAN_SETUP=LOGIN_DENIED' then
    Result := 'Вход отменён. Чтобы подключить Tokenplan, повторно запустите установщик и подтвердите вход в браузере.'
  else if Line = 'TOKENPLAN_SETUP=DEVICE_LIMIT' then
    Result := 'Достигнут лимит устройств. Отключите ненужное устройство в личном кабинете Tokenplan и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=LOGIN_UNAVAILABLE' then
    Result := 'Не удалось подключиться к Tokenplan. Проверьте интернет и запустите установщик заново.'
  else if Line = 'TOKENPLAN_SETUP=GATEWAY_UNAVAILABLE' then
    Result := 'Не удалось связаться с Tokenplan. Проверьте подключение к интернету и повторите попытку.'
  else if Line = 'TOKENPLAN_SETUP=CODEX_RUNNING' then
    Result := 'Codex открыт. Сохраните изменения и дождитесь завершения активных задач перед повторной попыткой.'
  else if Line = 'TOKENPLAN_SETUP=CODEX_FAILED' then
    Result := 'Codex Desktop не завершил операцию с плагином. Повторите попытку.'
  else if Line = 'TOKENPLAN_SETUP=MARKET_CONFLICT' then
    Result := 'В Codex Desktop уже подключён другой источник плагина Tokenplan. Проверьте источники плагинов.'
  else if Line = 'TOKENPLAN_SETUP=RETRY_SAME' then
    Result := 'Установка прервалась. Запустите тот же установщик Tokenplan, чтобы продолжить.'
  else if Line = 'TOKENPLAN_SETUP=FINISH_UNINSTALL' then
    Result := 'Сначала завершите удаление Tokenplan через список установленных приложений Windows. Затем запустите установку заново.'
  else if Line = 'TOKENPLAN_SETUP=ROLLBACK_FAILED' then
    Result := 'Не удалось восстановить предыдущую версию Tokenplan. Сохраните резервную копию и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=CONNECT_FAILED' then
    Result := 'Не удалось подключить Tokenplan. Проверьте вход в личный кабинет и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=DISCONNECT_FAILED' then
    Result := 'Не удалось подтвердить отключение устройства от Tokenplan. Проверьте интернет, закройте Codex Desktop и повторите удаление через установленные приложения Windows.'
  else if Line = 'TOKENPLAN_SETUP=HUD_FAILED' then
    Result := 'Не удалось обновить панель остатка Tokenplan. Проверьте, не запущена ли другая панель, и повторите установку.'
  else if Line = 'TOKENPLAN_SETUP=PICKER_FAILED' then
    Result := 'Не удалось подключить список моделей Tokenplan. Повторите установку.';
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

// Restart Manager accepts a PID together with its creation FILETIME, so even
// a PID reused between the probe and the shutdown cannot close another app.
type
  TRmUniqueProcess = record
    PID, CreatedLow, CreatedHigh: Integer;
  end;
function RmStartSession(var Session: Cardinal; Flags: Cardinal; Key: String): Cardinal;
  external 'RmStartSession@rstrtmgr.dll stdcall setuponly';
function RmRegisterResources(Session, Files: Cardinal; FileNames: Cardinal;
  AppCount: Cardinal; var App: TRmUniqueProcess; ServiceCount: Cardinal; Services: Cardinal): Cardinal;
  external 'RmRegisterResources@rstrtmgr.dll stdcall setuponly';
function RmShutdown(Session, Flags, Callback: Cardinal): Cardinal;
  external 'RmShutdown@rstrtmgr.dll stdcall setuponly';
function RmEndSession(Session: Cardinal): Cardinal;
  external 'RmEndSession@rstrtmgr.dll stdcall setuponly';

function RequestDesktopExit(const Identity: String): Boolean;
var
  App: TRmUniqueProcess;
  Parts: TArrayOfString;
  Session, Status: Cardinal;
  Key: String;
begin
  Result := False;
  Parts := StringSplit(Identity, [':'], stAll);
  if GetArrayLength(Parts) <> 3 then Exit;
  App.PID := StrToInt(Parts[0]);
  App.CreatedLow := StrToInt(Parts[1]);
  App.CreatedHigh := StrToInt(Parts[2]);
  if (App.PID <= 0) or (App.CreatedHigh <= 0) then Exit;
  Key := StringOfChar(' ', 33);
  Status := RmStartSession(Session, 0, Key);
  if Status = 0 then begin
    try
      Status := RmRegisterResources(Session, 0, 0, 1, App, 0, 0);
      // No RmForceShutdown. A refusal or timeout leaves the application open.
      if Status = 0 then Status := RmShutdown(Session, 0, 0);
    finally
      RmEndSession(Session);
    end;
  end;
  Log('Tokenplan: Desktop exit request=' + IntToStr(Status));
  Result := Status = 0;
end;

function CodexState(const StageDir: String): Integer;
var
  Output: TExecOutput;
  Code: Integer;
  Exe, Params, Ignored: String;
begin
  Result := -1;
  Exe := StageDir + '\runtime\node.exe';
  Params := '"' + StageDir + '\windows-setup.mjs" check';
  try
    if not Automatic and not WizardSilent then begin
      if not ExecAndCaptureOutput(Exe, Params + ' interactive', StageDir,
          SW_HIDE, ewWaitUntilTerminated, Code, Output) then Exit;
      Result := Code;
      if (Code <> 1) or (GetArrayLength(Output.StdOut) <> 1) then Exit;
      if not RequestDesktopExit(Trim(Output.StdOut[0])) then Exit;
      // Also wait for any package helpers to release their files.
      Sleep(750);
    end;
    Ignored := RunSetupCaptured(Exe, Params, StageDir, Code);
    Result := Code;
  except
    Result := -1;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Location, Ignored: String;
begin
  Result := '';
  NeedsRestart := False;
  Upgrading := FileExists(ExpandConstant('{app}\connected-profile.json'));
  if Automatic and not Upgrading then begin
    Result := 'Для автоматического обновления нужна действующая установка Tokenplan.';
    Exit;
  end;
  ExtractTemporaryFiles('{app}\*');
  Stage := ExpandConstant('{tmp}\') + '{app}';
  Code := CodexState(Stage);
  Log('Tokenplan: Codex state=' + IntToStr(Code));
  if Code <> 0 then begin
    if Code = 1 then
      Result := 'Codex ещё работает. Сохраните изменения и подтвердите выход, если Codex об этом попросил. Дождитесь окончания активных задач и повторите установку.'
    else if Code = 2 then
      Result := 'Установите Codex Desktop для текущего пользователя Windows и повторите установку.'
    else
      Result := 'Windows не удалось проверить состояние Codex Desktop. Настройки не изменены. Повторите установку или обратитесь в поддержку.';
    Exit;
  end;
  if not Upgrading then Exit;
  if not RegQueryStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion) then begin
    Result := 'Не найдена регистрация установленной версии Tokenplan. Восстановите прежнюю версию установщиком Tokenplan или обратитесь в поддержку.';
    Exit;
  end;
  if Automatic then begin
    Result := 'Установка Tokenplan изменилась. Автоматическое обновление отменено.';
    if PriorVersion <> ExpectedVersion then Exit;
    if not RegQueryStringValue(HKCU, UninstallKey, 'InstallLocation', Location) then Exit;
    if CompareText(AddBackslash(Location), AddBackslash(ExpandConstant('{app}'))) <> 0 then Exit;
    Ignored := RunSetupCaptured(Stage + '\runtime\node.exe',
      '"' + Stage + '\windows-setup.mjs" check-auto "' + ExpandConstant('{app}') + '"' + AutoParams(), Stage, Code);
    if Code = 0 then Result := '';
  end;
end;

function NodePath(): String;
begin
  Result := ExpandConstant('{app}\runtime\node.exe');
end;

function LoginMode(): String;
begin
  if Automatic then Result := AutoParams()
  else if WizardSilent then Result := '' else Result := ' interactive';
end;

function GetCustomSetupExitCode(): Integer;
begin
  if Connected then Result := 0 else if CatalogUnavailable then Result := 21 else Result := 20;
end;

// Create the per-user entry only after a successful connection. A shortcut
// created by someone else, or retargeted later, is not ours to overwrite.
function StartMenuEntry(Remove: Boolean): Boolean;
var
  Home, Target, Link, Digest, Current: String;
  Existing: Boolean;
begin
  Result := False;
  Home := GetEnv('CODEX_HOME');
  if Home = '' then Home := AddBackslash(GetEnv('USERPROFILE')) + '.codex';
  Target := ExpandFileName(AddBackslash(Home) + 'tokenplan\hud\codex-hud.exe');
  Link := ExpandConstant('{userprograms}\Codex с Tokenplan.lnk');
  Existing := FileExists(Link);
  if (Remove or Automatic) and not Existing then Exit;
  if not Remove and not FileExists(Target) then begin
    Log('Tokenplan: Start menu HUD executable missing');
    Exit;
  end;
  try
    if Existing then begin
      // The target may be gone by the time an interrupted uninstall resumes.
      // Never resolve a dangling link or adopt an untracked user shortcut.
      if not RegQueryStringValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256', Digest) then Exit;
      if CompareText(Digest, GetSHA256OfFile(Link)) <> 0 then Exit;
      if Remove then begin
        Result := DeleteFile(Link);
        Exit;
      end;
      // Upgrade only our original shortcut, once. Leave user replacements
      // and shortcuts removed by the user alone during automatic updates.
      if RegQueryStringValue(HKCU, ShortcutKey, 'TokenplanDesktopShortcutSHA256', Current)
        and (CompareText(Digest, Current) = 0) then begin
        Result := True;
        Exit;
      end;
    end;
    if not Remove then begin
      if not ForceDirectories(ExtractFileDir(Link)) then begin
        Log('Tokenplan: Start menu Programs folder unavailable');
        Exit;
      end;
      CreateShellLink(Link, 'Открыть Codex Desktop с панелью остатка Tokenplan',
        Target, '--daemon --open-desktop', ExtractFileDir(Target), '', 0, SW_SHOWNORMAL);
      if not FileExists(Link) then Exit;
      Digest := GetSHA256OfFile(Link);
      Result := RegWriteStringValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256', Digest);
      if Result then
        RegWriteStringValue(HKCU, ShortcutKey, 'TokenplanDesktopShortcutSHA256', Digest)
      else if not Existing and (CompareText(Digest, GetSHA256OfFile(Link)) = 0) then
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
  if (Step = ssDone) and Connected and not Automatic and not WizardSilent then begin
    // A previous or partially written profile must never be launched.
    Reason := RunSetupCaptured(NodePath(),
      '"' + ExpandConstant('{app}\plugins\codex-desktop-tokenplan\dist\cli.js') + '" setup-launch',
      ExpandConstant('{app}'), Code);
    if Code <> 0 then
      SuppressibleMsgBox('Токенплан установлен, но Codex не открылся. В меню «Пуск» выберите «Codex с Tokenplan».', mbError, MB_OK, IDOK);
    Exit;
  end;
  if Step <> ssPostInstall then Exit;
  if Upgrading then begin
    WizardForm.StatusLabel.Caption := 'Обновляем Tokenplan. Если потребуется вход, подтвердите его в браузере.';
    // The panel outlives setup. Its working directory must survive cleanup of Stage.
    Reason := RunSetupCaptured(Stage + '\runtime\node.exe',
      '"' + Stage + '\windows-setup.mjs" upgrade "' + ExpandConstant('{app}') + '"' + LoginMode(), ExpandConstant('{app}'), Code);
    Connected := Code = 0;
    CatalogUnavailable := Code = 21;
    if not Connected then begin
      RegistryRestored := RegWriteStringValue(HKCU, UninstallKey, 'DisplayVersion', PriorVersion);
      FinishHeading := 'Обновление Tokenplan не завершено';
      if CatalogUnavailable then
        FinishText := 'Нет доступных моделей Tokenplan. Повторите установку, когда модели станут доступны, или обратитесь в поддержку и укажите код 21.'
      else if Reason <> '' then
        FinishText := Reason
      else
        FinishText := 'Обновление не завершено. Повторите установку.';
      if not RegistryRestored then
        FinishText := Trim(FinishText + ' Не удалось вернуть прежний номер версии в списке приложений Windows.');
    end;
  end else begin
    WizardForm.StatusLabel.Caption := 'Сверьте код в окне входа и подтвердите подключение в браузере.';
    Reason := RunSetupCaptured(NodePath(),
      '"' + ExpandConstant('{app}\windows-setup.mjs') + '" install "' + Stage + '"' + LoginMode(), ExpandConstant('{app}'), Code);
    Connected := Code = 0;
    CatalogUnavailable := Code = 21;
    if not Connected then begin
      Log('Tokenplan connection failed');
      FinishHeading := 'Tokenplan не подключён';
      if CatalogUnavailable then
        FinishText := 'Tokenplan не вернул доступных моделей. Обратитесь в поддержку Tokenplan и укажите код 21. Повторите установку, когда модели станут доступны.'
      else if Reason <> '' then
        FinishText := Reason
      else
        FinishText := 'Файлы установлены, но подключение не завершено. Проверьте вход и запустите тот же установщик Tokenplan.';
    end;
  end;
  if Connected and Automatic then StartMenuEntry(False);
  if Connected and not Automatic then begin
    FinishHeading := 'Tokenplan установлен';
    FinishText := 'Нажмите «Завершить», и мастер откроет Codex. В новом чате выберите модель с меткой Tokenplan.' + #13#10 + #13#10;
    if StartMenuEntry(False) then
      FinishText := FinishText + 'В следующий раз выберите «Codex с Tokenplan» в меню «Пуск».'
    else
      FinishText := FinishText + 'Не удалось создать ярлык в меню «Пуск». Для повторного запуска панели обратитесь в поддержку.';
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and (FinishHeading <> '') then begin
    WizardForm.FinishedHeadingLabel.Caption := FinishHeading;
    WizardForm.FinishedLabel.Caption := FinishText;
    WizardForm.FinishedLabel.Height := WizardForm.FinishedPage.ClientHeight - WizardForm.FinishedLabel.Top - ScaleY(12);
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
      Reason := 'Закройте Codex Desktop, проверьте интернет и повторите удаление через установленные приложения Windows.';
    SuppressibleMsgBox('Удаление Tokenplan не завершено.' + #13#10 + Reason + #13#10 + 'Файлы и данные Tokenplan сохранены для повтора.', mbError, MB_OK, IDOK);
    Abort;
  end;
  if Reason <> '' then
    SuppressibleMsgBox(Reason, mbInformation, MB_OK, IDOK);
  StartMenuEntry(True);
  RegDeleteValue(HKCU, ShortcutKey, 'TokenplanShortcutSHA256');
  RegDeleteValue(HKCU, ShortcutKey, 'TokenplanDesktopShortcutSHA256');
  RegDeleteKeyIfEmpty(HKCU, ShortcutKey);
end;
