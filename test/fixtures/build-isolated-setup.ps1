#requires -Version 7.0
param(
  [Parameter(Mandatory)][string]$NodeLicense,
  [Parameter(Mandatory)][string]$OutputDir,
  [string]$NodeBinary,
  [string]$Compiler
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath "$PSScriptRoot/../..").Path
$license = (Resolve-Path -LiteralPath $NodeLicense).Path
$out = (New-Item -ItemType Directory -Path $OutputDir).FullName
$inputs = Join-Path $out 'inputs'

# РИСК: отдельная регистрация Windows и тестовый путь прежнего ярлыка не проверяют обновление
# установленной RC. Проверка AppX и все файлы плагина остаются штатными.
foreach ($item in @(
  'scripts/build-windows.ps1', 'scripts/windows-setup.mjs', 'package.json',
  'LICENSE', 'NOTICE', '.agents/plugins/marketplace.json', 'plugins/codex-desktop-tokenplan',
  'dist/cli.js', 'dist/hud/codex-hud.exe', 'shim/codex.exe',
  'hud/dist/codex-hud.exe', 'hud/tools/build_exe.py', 'hud/src'
)) {
  $target = Join-Path $inputs $item
  New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
  Copy-Item -LiteralPath "$root/$item" -Destination $target -Recurse -Force
}

$iss = [IO.File]::ReadAllText("$root/scripts/tokenplan.iss")
$changes = [ordered]@{
  'AppId=Tokenplan.CodexDesktop' = 'AppId=Tokenplan.CodexDesktop.IsolatedTest'
  'Uninstall\Tokenplan.CodexDesktop_is1' = 'Uninstall\Tokenplan.CodexDesktop.IsolatedTest_is1'
  'Software\Tokenplan.CodexDesktop' = 'Software\Tokenplan.CodexDesktop.IsolatedTest'
  'AppName=Tokenplan для Codex Desktop' = 'AppName=Tokenplan Codex Isolated Test'
  'UninstallDisplayName=Tokenplan для Codex Desktop' = 'UninstallDisplayName=Tokenplan Codex Isolated Test'
  'DefaultDirName={localappdata}\Programs\TokenplanCodex' = 'DefaultDirName={localappdata}\Programs\TokenplanCodexIsolatedTest'
  'Name: "{localappdata}\TokenplanCodex\updates"' = 'Name: "{localappdata}\TokenplanCodexIsolatedTest\updates"'
  '{userprograms}\Codex с Tokenplan.lnk' = '{userprograms}\Codex с Tokenplan (тест).lnk'
  'function InitializeSetup(): Boolean;' = 'function CheckSetupParameters(): Boolean;'
  'OutputBaseFilename=Tokenplan-Codex-{#PluginVersion}-x64' = 'OutputBaseFilename=tokenplan-isolated-test-only'
}
foreach ($original in $changes.Keys) {
  if ([regex]::Matches($iss, [regex]::Escape($original)).Count -ne 1) {
    throw "Expected one installer setting: $original"
  }
  $iss = $iss.Replace($original, $changes[$original])
}

# Refuse accidental double-clicks and uninstall attempts outside the test.
$iss += @'

function IsTestProfile(): Boolean;
begin
  Result := (Pos('tp-inno-', ExtractFileName(GetEnv('CODEX_HOME'))) = 1)
    and (Pos('http://127.0.0.1:', GetEnv('TOKENPLAN_API_URL')) = 1)
    and (GetEnv('TOKENPLAN_BASE_URL') = GetEnv('TOKENPLAN_API_URL') + '/v1')
    and (GetEnv('TOKENPLAN_NO_BROWSER') = '1')
    and (GetEnv('TOKENPLAN_NO_HUD') = '1')
    and (GetEnv('TOKENPLAN_NO_SHIM') = '1');
end;

function InitializeSetup(): Boolean;
begin
  Result := CheckSetupParameters() and IsTestProfile() and (CompareText(GetEnv('TOKENPLAN_VM_ISOLATED_SHA256'),
    GetSHA256OfFile(ExpandConstant('{srcexe}'))) = 0);
end;

function InitializeUninstall(): Boolean;
begin
  Result := IsTestProfile();
end;
'@
[IO.File]::WriteAllText("$inputs/scripts/tokenplan.iss", $iss, [Text.UTF8Encoding]::new($true))

# Reuse the release compiler, runtime checks, HUD verification and package checks.
$options = @{ NodeLicense = $license; OutputDir = $out }
if ($NodeBinary) { $options.NodeBinary = $NodeBinary }
if ($Compiler) { $options.Compiler = $Compiler }
& "$inputs/scripts/build-windows.ps1" @options
$exe = Join-Path $out 'tokenplan-isolated-test-only.exe'
$digest = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
Set-Content -LiteralPath "$exe.sha256" -Value $digest -Encoding ascii
Write-Output "TOKENPLAN_VM_SETUP=$exe"
Write-Output "TOKENPLAN_VM_ISOLATED_SHA256=$digest"
