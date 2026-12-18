param(
  [Parameter(Mandatory)][string]$NodeLicense,
  [Parameter(Mandatory)][string]$OutputDir,
  [string]$NodeBinary = "$env:ProgramFiles\nodejs\node.exe",
  [string]$Compiler = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
)
$ErrorActionPreference = 'Stop'
# OpenJS v24.17.0 win-x64/node.exe (official SHASUMS256.txt) and matching LICENSE.
$bin = (Resolve-Path -LiteralPath $NodeBinary).Path
$license = (Resolve-Path -LiteralPath $NodeLicense).Path
if ((Get-FileHash $bin).Hash -ne 'C6335D08331C23D68B9F2B18ADB102002D76EF150B47248E954C507E0D033664' -or
    (Get-AuthenticodeSignature $bin).Status -ne 'Valid' -or
    (Get-FileHash $license).Hash -ne '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18') { throw 'Unexpected Node.js runtime or license' }
$root = Split-Path $PSScriptRoot
$version = (Get-Content -Raw "$root/package.json" | ConvertFrom-Json).version
$plugin = "$root/plugins/codex-desktop-tokenplan"
if ((Get-Content -Raw "$plugin/.codex-plugin/plugin.json" | ConvertFrom-Json).version -ne $version) { throw 'Plugin version mismatch' }
foreach ($file in 'dist/cli.js','dist/hud/codex-hud.exe','shim/codex.exe') {
  if ((Get-FileHash "$plugin/$file").Hash -ne (Get-FileHash "$root/$file").Hash) { throw "Plugin mismatch: $file" }
}
if ((Get-FileHash "$root/hud/dist/codex-hud.exe").Hash -ne (Get-FileHash "$plugin/dist/hud/codex-hud.exe").Hash) { throw 'Build the HUD before packaging' }
& python -c "import sys; sys.path.insert(0,sys.argv[1]); from build_exe import verify_tokenplan_archive; verify_tokenplan_archive(sys.argv[2])" "$root/hud/tools" "$plugin/dist/hud/codex-hud.exe"
if ($LASTEXITCODE) { throw 'HUD does not match the current source' }
& $Compiler /Q "/DPluginVersion=$version" "/DNodeBinary=$bin" "/DNodeLicense=$license" "/O$OutputDir" "$PSScriptRoot/tokenplan.iss"
if ($LASTEXITCODE) { throw "ISCC failed: $LASTEXITCODE" }
