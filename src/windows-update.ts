import { execFile } from "node:child_process";
import { readFile, lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { checkForUpdate, type Release } from "./update.ts";
import { withSessionLock } from "./session.ts";
import { writeAtomic } from "./credential.ts";
import { VERSION } from "./version.ts";

const execute = promisify(execFile);

// Never quit Codex on behalf of the user. The Store app can have other
// unrelated ChatGPT.exe processes on the same machine.
const WAIT = String.raw`
$ErrorActionPreference='Stop'
$root=(Get-AppxPackage OpenAI.Codex).InstallLocation
if (!$root) {exit 2}
$root=[IO.Path]::GetFullPath($root).TrimEnd([char]92) + [char]92
$apps=Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
}
foreach($app in $apps) { $app.WaitForExit() }
`;

// Keep the exact file locked from the final digest check through process
// creation. The path never comes from the manifest or the renderer.
const INSTALL = String.raw`
$ErrorActionPreference='Stop'
$file=$env:TP_INSTALLER
$stream=$null
try {
  $stream=[IO.File]::Open($file, 'Open', 'Read', 'Read')
  $sha=[Security.Cryptography.SHA256]::Create()
  try { $actual=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') }
  finally { $sha.Dispose() }
  if ($actual -ne $env:TP_DIGEST) {throw 'Installer changed'}
  $info=[Diagnostics.ProcessStartInfo]::new()
  $info.FileName=$file
  $info.UseShellExecute=$false
  $info.CreateNoWindow=$true
  $info.Arguments='/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TPAUTO=' + $env:TP_FROM
  $p=[Diagnostics.Process]::Start($info)
  $p.WaitForExit()
  [Console]::WriteLine([int]$p.ExitCode)
} finally {
  if ($stream) { $stream.Dispose() }
}
`;

// A detached Windows PowerShell can exit with status zero without running
// its command. Keep the parent alive until setup returns its own exit code.
export async function runWindowsInstaller(file: string, hash: string, from: string, env: NodeJS.ProcessEnv): Promise<number> {
  if (!env.SystemRoot || !/^\d+\.\d+\.\d+$/.test(from)) throw Error("Invalid update environment");
  const shell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execute(shell, ["-NoProfile", "-NonInteractive", "-Command", INSTALL], {
    windowsHide: true, cwd: dirname(file),
    env: { ...env, TP_INSTALLER:file, TP_DIGEST:hash, TP_FROM:from },
  });
  const result = stdout.trim();
  if (!/^\d+$/.test(result)) throw Error("No installer receipt");
  return Number(result);
}

export async function automaticUpdate(cli: string, env = process.env) {
  if (process.platform !== "win32" || env.TOKENPLAN_NO_UPDATE_CHECK === "1" ||
      !env.LOCALAPPDATA || !env.SystemRoot || !env.CODEX_HOME) return;
  const local = await realpath(env.LOCALAPPDATA);
  const root = join(local, "Programs", "TokenplanCodex");
  const plugin = join(root, "plugins", "codex-desktop-tokenplan");
  const home = await realpath(env.CODEX_HOME);
  const node = join(root, "runtime", "node.exe");
  const setup = join(root, "windows-setup.mjs");
  const expected = join(plugin, "dist", "cli.js");
  const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
  if (!same(process.execPath, node) || !same(cli, expected)) return;
  for (const path of [node, expected, setup]) {
    if (!same(await realpath(path), path)) return;
  }
  const cache = join(local, "TokenplanCodex", "updates");
  await mkdir(cache, {recursive:true});
  if (!same(await realpath(cache), cache)) return;
  const shell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const flags = ["-NoProfile", "-NonInteractive", "-Command"];
  const marker = join(root, "connected-profile.json");
  const manifest = join(plugin, ".codex-plugin", "plugin.json");
  async function installedVersion() {
    try {
      if (!(await lstat(marker)).isFile()) return null;
      const state = JSON.parse(await readFile(marker, "utf8"));
      if (state.phase !== "active" || !same(await realpath(state.home), home)) return null;
      return JSON.parse(await readFile(manifest, "utf8")).version;
    } catch { return null; }
  }
  const stillInstalled = async () => await installedVersion() === VERSION;
  const report = (state: string, next?: string) =>
    writeAtomic(join(cache, "status.json"), JSON.stringify({state, current:VERSION, next, time:new Date().toISOString()}) + "\n");

  // A separate lock serializes update workers without blocking sign-in.
  await withSessionLock(cache, async () => {
    try {
      // The first HUD session can start before setup commits the journal.
      if (!await stillInstalled()) await delay(5000);
      await checkForUpdate({
        current:VERSION, cache, stillInstalled, report,
        async waitUntilClosed() {
          await execute(shell, [...flags, WAIT], {windowsHide:true, cwd:cache, env});
          if (!await stillInstalled()) return false;
          const { main } = await import(pathToFileURL(setup).href);
          // Give the remaining Store processes a short chance to exit too.
          for (let i=0; i<3; i++) {
            const result = main(["check"]);
            if (result !== 1) return result === 0;
            await delay(2000);
          }
          return false;
        },
        async install(path: string, release: Release) {
          if (!await stillInstalled() || dirname(dirname(path)) !== cache) return "not-installed";
          const exitCode = await runWindowsInstaller(path, release.sha256, VERSION, env);
          const installed = await installedVersion();
          await writeAtomic(join(cache, "last-install.json"), JSON.stringify({
            from:VERSION, to:release.version, installed, exitCode, time:new Date().toISOString(),
          }) + "\n");
          return exitCode === 0 && installed === release.version ? "installed" : "not-installed";
        },
      });
    } catch {
      await report("unavailable");
    }
  });
}
