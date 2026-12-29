#Requires -Version 7.2
# Offline release step on the owner's Windows account. Never put the signing key in a checkout or CI.
param(
  [Parameter(Mandatory)][string]$OutputDir,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedSha256
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath "$root/package.json" | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a stable version' }
$file = Get-Item -LiteralPath (Join-Path $OutputDir "Tokenplan-Codex-$version-x64.exe")
$hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne $ExpectedSha256) { throw 'Installer is different from the one verified on Windows' }
$path = Join-Path $env:LOCALAPPDATA 'TokenplanRelease/codex-windows-p256-v1.dpapi'
$signer = [Security.Cryptography.ECDsa]::Create()
try {
  $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), $null, 'CurrentUser')
  $used = 0
  $signer.ImportPkcs8PrivateKey($plain, [ref]$used)
  $public = [Convert]::ToBase64String($signer.ExportSubjectPublicKeyInfo())
  if (!(Get-Content -LiteralPath "$root/src/update.ts" -Raw).Contains($public)) { throw 'Unexpected signing identity' }
  $payload = [Text.Encoding]::ASCII.GetBytes(('Tokenplan-Codex-Windows-x64-v1', $version, $file.Length, $hash -join [char]10))
  $signature = $signer.SignData($payload, [Security.Cryptography.HashAlgorithmName]::SHA256,
    [Security.Cryptography.DSASignatureFormat]::IeeeP1363FixedFieldConcatenation)
  $manifest = [ordered]@{ version=$version; bytes=$file.Length; sha256=$hash; signature=[Convert]::ToBase64String($signature) }
  $json = Join-Path $file.DirectoryName 'tokenplan-windows.json'
  $manifest | ConvertTo-Json -Compress | Set-Content -Encoding utf8 -LiteralPath $json
  Get-FileHash -LiteralPath $json
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
  $signer.Dispose()
}
