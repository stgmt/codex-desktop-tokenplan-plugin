#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { lstat, open, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { activateHud, hudEnvironment } from "./hud-lifecycle.ts";
import { isHudRunning } from "./hud-process.ts";
import { setTimeout as delay } from "node:timers/promises";

import { codexHomeOf, effectiveApiBase, effectiveGatewayBase, pathsFor, readCredential, writeAtomic, writeCredential, INSTALL_HINT } from "./credential.ts";
import { changeSession, SessionChanged, signedOut, withSessionLock } from "./session.ts";
import { installUsagePrompt, removeUsagePrompt, usagePromptPath } from "./usage-prompt.ts";
import { runDoctor } from "./doctor.ts";
import {
  deviceStart,
  DeviceLoginError,
  DeviceRevokeError,
  DeviceKeyDenied,
  fetchModels,
  fetchUsage,
  formatUsage,
  gatewayConfig,
  newerTagNotice,
  openBrowser,
  pollDeviceToken,
  revokeDevice,
  usageRejectsKey,
  type GatewayConfig,
} from "./gateway.ts";
import { applyDesktopProvider, applyProfile, checkDesktopProvider, desktopProviderToRestore, isManaged, parseProfile, PROVIDER, renderConfig, renderProfile, restoreDesktopConfig } from "./profile.ts";
import { table } from "./table.ts";
import { newerVersion } from "./update.ts";
import { automaticUpdate } from "./windows-update.ts";
import { VERSION } from "./version.ts";
import { EmptyCatalogError } from "./models.ts";

const HOOK_TIMEOUT_MS = 5_000;
const FETCH_TIMEOUT_MS = 15_000;

// The bundled cli.js this process runs as; the profile auth command and the
// provider auth command points here, so plugin copies keep working from their own dist/.
export const SELF_CLI = (() => {
  const self = fileURLToPath(import.meta.url);
  return self.endsWith("cli.js") ? self : resolve(join(dirname(self), "..", "dist", "cli.js"));
})();

// Merged-picker shim binary shipped next to dist/ (see shim/main.go).
const SELF_SHIM = join(dirname(SELF_CLI), "..", "shim", "codex.exe");

// HUD fork binary shipped next to dist/ (hud/ submodule build, DEC-CODEX-HUD-FORK):
// Native Tokenplan usage panel for Codex Desktop.
const SELF_HUD = join(dirname(SELF_CLI), "hud", "codex-hud.exe");

// A CODEX_CLI_PATH value is ours when it points into our shim directory and
// names a shim binary we installed (versioned codex-<ver>.exe or the older
// codex.exe). A foreign CLI override is never touched.
function isOurShimPath(value: string | null, shimDir: string): boolean {
  if (value === null) return false;
  const dir = dirname(value).toLowerCase();
  if (dir !== shimDir.toLowerCase()) return false;
  const name = basename(value).toLowerCase();
  return name === "codex.exe" || /^codex-[\w.-]+\.exe$/.test(name);
}

export interface Options {
  codexHome: string;
  apiBase?: string;
  gatewayBase?: string;
  paste: boolean;
  json: boolean;
  hook: boolean;
  noHook: boolean;
  noTrust: boolean;
  noShim: boolean;
  noBrowser: boolean;
}

const USAGE = `usage: tokenplan-codex <install|login|logout|refresh|uninstall|usage|doctor|auth> [options]

  install (setup)  device login (or --paste), validate the key, write the credential,
                   the model catalog and the "tokenplan" provider (native default untouched);
                   on Windows also installs the merged-picker shim via CODEX_CLI_PATH
  login            войти в Tokenplan в уже установленном профиле Codex
  logout           отключить это устройство, сохранив плагин и настройки Codex
  refresh          rewrite the catalog from GET /v1/models and check for a newer release
  uninstall        roll back Tokenplan settings and remove the credential and catalog
  usage            остаток подписки Tokenplan на неделю и месяц (--json для точных значений)
  doctor           check credential, key and profile
  auth             print the stored api_key to stdout (the Codex provider auth command)

options:
  --paste            read the api key from stdin instead of the device flow (install)
  --no-shim          do not install the merged-picker shim or set CODEX_CLI_PATH (install)
  --codex-home <dir> default: $CODEX_HOME or ~/.codex
  --api-url <url>    default: $TOKENPLAN_API_URL or https://tokenplan.aipomogator.ru
  --base-url <url>   default: $TOKENPLAN_BASE_URL or <apiBase>/v1
`;

class UsageError extends Error {}

function parseArgs(argv: string[]): { command: string | undefined; options: Options } {
  const options: Options = {
    codexHome: codexHomeOf(),
    paste: false,
    json: false,
    hook: false,
    noHook: false,
    noTrust: false,
    noShim: false,
    noBrowser: false,
  };
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg === "--paste") options.paste = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--hook") options.hook = true;
    else if (arg === "--no-hook") options.noHook = true;
    else if (arg === "--no-trust") options.noTrust = true;
    else if (arg === "--no-shim") options.noShim = true;
    else if (arg === "--no-browser") options.noBrowser = true;
    else if (arg === "--api-url" || arg === "--api-base") options.apiBase = value();
    else if (arg === "--base-url" || arg === "--gateway-base") options.gatewayBase = value();
    else if (arg === "--codex-home") options.codexHome = resolve(value());
    else if (arg === "-h" || arg === "--help") command = "help";
    else if (!command && arg && !arg.startsWith("-")) command = arg;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return { command, options };
}

// Windows user environment: Desktop inherits it on launch and resolves its
// app-server CLI through CODEX_CLI_PATH. Reading/writing goes through
// PowerShell so the change broadcasts to already-running shells.
function windowsCommand(command: string): string {
  if (!process.env.SystemRoot) throw new Error("Windows SystemRoot is missing");
  const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`;
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding:"utf8", windowsHide:true, timeout:30000 });
  if (result.error || result.status !== 0) throw new Error("Не удалось проверить настройки Windows через PowerShell.");
  return result.stdout.trim();
}

function pickerPath(): string | null {
  return windowsCommand("[Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')") || null;
}

function changePicker(expected: string | null, value: string | null) {
  const quote = (s: string | null) => s === null ? "$null" : `'${s.replaceAll("'", "''")}'`;
  windowsCommand(`if ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User') -cne ${quote(expected)}) {throw 'changed'};
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', ${quote(value)}, 'User');
    if ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User') -cne ${quote(value)}) {throw 'write failed'}`);
}

function hudProcess(exe: string, home: string) {
  if (!process.env.LOCALAPPDATA) throw new Error("LOCALAPPDATA is missing");
  const lock = join(process.env.LOCALAPPDATA, "codex-usage-hud", "codex_usage_hud.pid");
  const env = {...process.env, CODEX_HOME:home};
  async function running() {
    let pid: string;
    try { pid = (await readFile(lock, "utf8")).trim(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    return isHudRunning(pid, exe, windowsCommand);
  }
  async function stop() {
    if (await running()) {
      const result = spawnSync(exe, ["--stop"], {timeout:30000, windowsHide:true, env});
      if (result.status !== 0) throw new Error("Не удалось остановить панель Tokenplan.");
    }
    // The recorded process can exit before the one-file loader releases the
    // same executable. Wait only for this installation, never stop by name.
    const path = exe.replaceAll("'", "''");
    windowsCommand(`$until = [DateTime]::UtcNow.AddSeconds(12)
      while (Get-Process -Name codex-hud -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${path}' }) {
        if ([DateTime]::UtcNow -ge $until) { throw 'Panel still running' }
        Start-Sleep -Milliseconds 250
      }
      exit 0`);
    if (await running()) throw new Error("Не удалось остановить панель Tokenplan.");
  }
  async function start() {
    const ticket = randomBytes(16).toString("hex");
    const pending = join(dirname(exe), `${ticket}.pending`);
    const claimed = join(dirname(exe), `${ticket}.claimed`);
    await writeFile(pending, "", {flag:"wx", mode:0o600});
    let started = false;
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const current = hudEnvironment(process.env, home, pickerPath());
      child = spawn(exe, ["--daemon", "--native-panel"], {detached:true, stdio:"ignore", windowsHide:true,
        env: {...current, TOKENPLAN_HUD_LAUNCH:ticket}});
      let failed: Error | undefined;
      child.once("error", error => { failed = error; });
      child.unref();
      const deadline = Date.now() + 20000;
      do {
        await delay(250);
        if (failed) throw failed;
        if (child.exitCode !== null && child.exitCode !== 0) break;
        // The ticket authorizes a one-shot launch. The Desktop adapter
        // starts its own observer, bound to its verified PID and FILETIME.
        if (existsSync(claimed) && child.exitCode === 0) {
          started = true;
          return;
        }
      } while (Date.now() < deadline);
      throw new Error("Не подтверждён запуск панели Tokenplan.");
    } finally {
      await rm(pending, {force:true});
      // If the bootloader is still extracting, let it observe cancellation and
      // release the executable before rollback. A claimed launch is stopped by undo.
      if (!started && !existsSync(claimed) && child?.pid) {
        const until = Date.now() + 10000;
        while (child.exitCode === null && child.signalCode === null && Date.now() < until) await delay(100);
      }
      await rm(claimed, {force:true});
    }
  }
  const fingerprint = async () => createHash("sha256").update(await readFile(exe)).digest("hex");
  return {running, stop, start, fingerprint};
}

async function readPastedKey(): Promise<string> {
  process.stderr.write("Paste your Tokenplan API key, then press Enter: ");
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  try {
    for await (const line of rl) {
      const key = line.trim();
      if (key) return key;
    }
    throw new Error("no api key was provided on stdin");
  } finally {
    rl.close();
  }
}

interface LoginResult {
  apiKey: string;
  tokenId: string | null;
  deviceLabel: string | null;
  justIssued: boolean;
}

// The verification link belongs only to the current user. Keep it out of
// installer output, command-line arguments and PowerShell script text.
function showDeviceLogin(url: string, reconnect: boolean, expiresIn: number): void {
  if (!process.env.SystemRoot) throw new DeviceLoginError("BROWSER_FAILED");
  const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    $login = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $link = [Uri]$login.url
    $code = $link.Query.Substring('?user_code='.Length)
    $question = if ($login.reconnect) { 'Старый ключ устройства больше не действует. Подключить Tokenplan заново?' } else { 'Открыть Tokenplan в браузере для подключения этого устройства?' }
    $message = $question + [Environment]::NewLine + [Environment]::NewLine + 'Ваш код входа — ' + $code + [Environment]::NewLine + 'Проверьте код и аккаунт на сайте ' + $link.Host + '. Никому не передавайте этот код.'
    # A background helper cannot rely on being the foreground process in Codex.
    $owner = New-Object System.Windows.Forms.Form
    try {
      $owner.TopMost = $true
      $owner.ShowInTaskbar = $false
      $owner.Opacity = 0
      $owner.StartPosition = 'CenterScreen'
      $owner.Show()
      $choice = [System.Windows.Forms.MessageBox]::Show($owner, $message, 'Вход в Tokenplan', 'YesNo', 'Question', 'Button2')
    } finally { $owner.Dispose() }
    if ($choice -ne 'Yes') { exit 2 }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $link.AbsoluteUri
    $start.UseShellExecute = $true
    [void][System.Diagnostics.Process]::Start($start)
  `;
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
    input: JSON.stringify({ url, reconnect }), stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
    timeout: Math.min(600, expiresIn) * 1000,
  });
  if (result.status === 2) throw new DeviceLoginError("LOGIN_DENIED");
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new DeviceLoginError("LOGIN_EXPIRED");
  if (result.error || result.status !== 0) throw new DeviceLoginError("BROWSER_FAILED");
}

async function login(options: Options, config: GatewayConfig, reconnect = false, standalone = false): Promise<LoginResult> {
  if (options.paste) {
    const apiKey = await readPastedKey();
    return { apiKey, tokenId: null, deviceLabel: "pasted key", justIssued: false };
  }
  try {
    const start = await deviceStart(config.apiBase);
    const browser = !options.noBrowser && process.env.TOKENPLAN_NO_BROWSER !== "1";
    if (browser && ((standalone && process.platform === "win32") || process.env.TOKENPLAN_SETUP_INTERACTIVE === "1")) {
      const before = Date.now();
      showDeviceLogin(start.verificationUrl, reconnect, start.expiresIn);
      start.expiresIn -= (Date.now() - before) / 1000;
    } else {
      if (process.stdout.isTTY && process.env.TOKENPLAN_SETUP_REPORT !== "1") {
        console.log(`Подтвердите вход в браузере. Никому не передавайте код ${start.userCode}.`);
        console.log(start.verificationUrl);
      }
      if (browser) openBrowser(start.verificationUrl);
    }
    const token = await pollDeviceToken(config.apiBase, start);
    return { apiKey: token.apiKey, tokenId: token.tokenId, deviceLabel: token.deviceLabel, justIssued: true };
  } catch (error) {
    // Transport and parser errors can contain private browser URLs or response data.
    throw error instanceof DeviceLoginError ? error : new DeviceLoginError("LOGIN_UNAVAILABLE");
  }
}

function backupStamp(data: Buffer | string | null): string {
  return `# tokenplan-profile-backup: ${data === null ? "none" : createHash("sha256").update(data).digest("hex")}`;
}

async function verifiedBackup(p: ReturnType<typeof pathsFor>) {
  const profile = await readFile(p.profile, "utf8");
  const file = await lstat(p.profileBak).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (file && !file.isFile()) throw new Error("Резервная копия профиля не является обычным файлом.");
  const data = file ? await readFile(p.profileBak) : null;
  const stamps = profile.split(/\r?\n/).filter(line => line.startsWith("# tokenplan-profile-backup:"));
  // An unmarked profile cannot establish ownership of any backup file.
  if (!stamps.length) {
    if (!file) return null;
    throw new Error(`В профиле нет контрольной суммы копии. Переместите «${p.profileBak}» в отдельную папку, затем удалите плагин. После удаления проверьте копию и вручную восстановите свой профиль «${p.profile}» перед новой установкой.`);
  }
  if (stamps.length !== 1 || stamps[0] !== backupStamp(data)) {
    throw new Error("Резервная копия профиля не соответствует исходной. Восстановите её перед повтором.");
  }
  return data;
}

// The wizard localizes fixed codes. Never send paths, server replies or keys
// as part of this protocol, including on Windows with a non-Cyrillic code page.
type SetupNotice = "PROFILE_MISSING" | "PROFILE_CHANGED" | "CREDENTIAL_INVALID" | "GATEWAY_UNAVAILABLE"
  | "PICKER_FAILED" | "HUD_FAILED" | "DEVICE_INACTIVE" | "CONNECT_FAILED" | "DISCONNECT_FAILED";
function reportSetup(code: SetupNotice | DeviceLoginError["code"]) {
  if (process.env.TOKENPLAN_SETUP_REPORT === "1") console.error(`TOKENPLAN_SETUP=${code}`);
}

// An automatic update uses the existing provider and session verbatim. It
// replaces only binaries owned by the previous installation, with no login,
// network requests, prompt updates or launches of the Desktop application.
async function updateDesktopBinaries(options: Options, raw: string): Promise<void> {
  const { previous, hudHash, shimHash, priorHud, restore } = JSON.parse(raw);
  if (process.platform !== "win32" || options.paste || process.env.TOKENPLAN_REQUIRE_PROFILE !== "1" ||
      process.env.TOKENPLAN_SETUP_REPORT !== "1" || process.env.TOKENPLAN_SETUP_INTERACTIVE !== "0" ||
      typeof previous !== "string" || !newerVersion(VERSION, previous) ||
      ![hudHash, shimHash].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error("Не удалось проверить предыдущее подключение.");
  }
  const p = pathsFor(options.codexHome);
  const hud = join(p.tokenplanDir, "hud", "codex-hud.exe");
  const shimDir = join(p.tokenplanDir, "shim");
  const oldPicker = join(shimDir, `codex-${previous}.exe`);
  const newPicker = join(shimDir, `codex-${VERSION}.exe`);
  const usePicker = process.env.TOKENPLAN_NO_SHIM !== "1";
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const verified = async (path: string, ...expected: string[]) => {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Установленный файл Tokenplan заменён.");
    const data = await readFile(path);
    if (!expected.includes(digest(data))) {
      throw new Error("Установленные файлы Tokenplan изменились.");
    }
    return data;
  };
  const requireClosed = () => {
    const root = resolve(SELF_CLI, "../../../..");
    if (join(root, "plugins", "codex-desktop-tokenplan", "dist", "cli.js") !== SELF_CLI ||
        spawnSync(process.execPath, [join(root, "windows-setup.mjs"), "check"], {
          timeout: 125000, windowsHide: true, stdio: "ignore",
        }).status !== 0) throw new Error("Не удалось подтвердить, что Codex закрыт.");
  };
  for (const dir of [p.tokenplanDir, dirname(hud), ...(usePicker ? [shimDir] : [])]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Не удалось проверить папку Tokenplan.");
  }
  const nextHud = await readFile(SELF_HUD);
  if (nextHud.subarray(0, 2).toString() !== "MZ") throw new Error("Invalid bundled Tokenplan HUD");
  const nextShim = usePicker ? await readFile(SELF_SHIM) : null;
  if (restore) {
    // The failed process may have stopped before or after either change.
    // Validate each component independently and accept an already restored one.
    const oldHud = await verified(priorHud, hudHash);
    const currentHud = await verified(hud, hudHash, digest(nextHud));
    if (nextShim) {
      await verified(oldPicker, shimHash);
      const current = pickerPath();
      const staged = existsSync(newPicker);
      if (staged) await verified(newPicker, digest(nextShim));
      if (current === newPicker && staged) changePicker(newPicker, oldPicker);
      if (pickerPath() !== oldPicker) throw new Error("Прежний путь выбора моделей не подтверждён.");
      if (staged) await rm(newPicker);
    }
    if (!currentHud.equals(oldHud)) await writeAtomic(hud, oldHud);
    await verified(hud, hudHash);
    if (nextShim && (pickerPath() !== oldPicker || existsSync(newPicker))) throw new Error("Не удалось восстановить выбор моделей.");
    return;
  }
  await verified(hud, hudHash);
  if (nextShim) {
    await verified(oldPicker, shimHash);
    if (pickerPath() !== oldPicker || existsSync(newPicker)) throw new Error("Настройки выбора моделей изменились.");
  }
  const undo: Array<() => Promise<void>> = [];
  try {
    if (nextShim) {
      await writeFile(newPicker, nextShim, { flag: "wx" });
      undo.push(() => rm(newPicker));
      undo.push(async () => { if (pickerPath() === newPicker) changePicker(newPicker, oldPicker); });
      requireClosed();
      changePicker(oldPicker, newPicker);
    }
    const deploy = async () => {
      // The Windows bootloader can briefly hold the file after the daemon PID exits.
      for (let attempt = 0; ; attempt++) {
        await verified(hud, hudHash);
        try { await writeAtomic(hud, nextHud); return; }
        catch (error) {
          if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await delay(250);
        }
      }
    };
    requireClosed();
    if (process.env.TOKENPLAN_NO_HUD === "1") await deploy();
    else await activateHud(hudProcess(hud, options.codexHome), deploy, undo, "keep-closed");
  } catch (error) {
    for (const restore of undo.reverse()) await restore();
    throw error;
  }
}

async function install(options: Options, config: GatewayConfig): Promise<void> {
  const automatic = process.env.TOKENPLAN_SETUP_AUTO;
  if (automatic && JSON.parse(automatic).restore === true) {
    // Recovery only verifies binaries. A malformed profile may have caused
    // the failure and must not prevent restoring an unchanged installation.
    await updateDesktopBinaries(options, automatic);
    return;
  }
  const p = pathsFor(options.codexHome);
  const savedLogin = await readCredential(p.credential);
  const desktopBak = join(options.codexHome, "config.toml.bak-tokenplan");
  const existingText = existsSync(p.profile) ? await readFile(p.profile, "utf8") : null;
  const managed = existingText !== null && isManaged(existingText);
  const savedBackup = managed ? await verifiedBackup(p) : null;
  // A crash after creating the first backup but before replacing the profile
  // leaves two identical files. Only resume with our recorded original.
  const resumeBackup = !managed && existsSync(p.profileBak) && existingText !== null &&
    savedLogin?.pending_profile_backup === backupStamp(existingText);
  if (!managed && ((existsSync(p.profileBak) && !resumeBackup) || existsSync(desktopBak))) {
    throw new Error("Уже существует резервная копия настроек Codex. Сохраните её отдельно перед установкой.");
  }
  const disconnected = managed && !savedLogin && await signedOut(p);
  if (process.env.TOKENPLAN_REQUIRE_PROFILE === "1" && ((!savedLogin && !disconnected) || !managed)) {
    reportSetup(!managed ? "PROFILE_MISSING" : "CREDENTIAL_INVALID");
    throw new Error("Установленный профиль Tokenplan повреждён или заменён. Обновление остановлено.");
  }
  if (savedLogin && savedLogin.gateway_base !== config.gatewayBase) {
    throw new Error("Gateway changed. Disconnect the previous Tokenplan profile before changing servers.");
  }
  if (process.env.TOKENPLAN_SETUP_AUTO) {
    const desktop = parseProfile(await readFile(join(options.codexHome, "config.toml"), "utf8"));
    if (!existingText || !managed || savedLogin?.pending_profile_backup || existingText.includes("# tokenplan-pending-desktop:") ||
        (!savedLogin && !disconnected) || !checkDesktopProvider(desktop, parseProfile(existingText), config.gatewayBase, "install")) {
      throw new Error("Требуется завершённая установка Tokenplan.");
    }
    await updateDesktopBinaries(options, process.env.TOKENPLAN_SETUP_AUTO);
    return;
  }
  if (disconnected && options.paste) throw new Error("Для входа в установленный профиль используйте login.");
  let loginResult: LoginResult | null = disconnected ? null : savedLogin && !options.paste
    ? {apiKey: savedLogin.api_key, tokenId: savedLogin.token_id, deviceLabel: savedLogin.device_label, justIssued: false}
    : await login(options, config);

  // Fail-closed key validation before anything is stored. Любой сбой после
  // выдачи ключа (валидация, запись учёта/каталога/профиля) отзываем устройство
  // и восстанавливаем прежний файл учёта: иначе каждый повторный install сжигает слот из 5 устройств.
  let models: Awaited<ReturnType<typeof fetchModels>> | undefined;
  const undo: Array<() => Promise<void>> = [];
  async function replace(path: string, change: () => Promise<void>) {
    const saved = existsSync(path) ? await readFile(path) : null;
    await change();
    undo.push(() => saved === null ? rm(path, {force: true}) : writeAtomic(path, saved));
  }
  let shimExePath: string | null = null;
  let shimEnvSet = false;
  let shimNote = "";
  let promptNote = "";
  let hudNote = "";
  let step: SetupNotice = "GATEWAY_UNAVAILABLE";
  try {
    if (loginResult) try {
      models = await fetchModels(config.gatewayBase, loginResult.apiKey, FETCH_TIMEOUT_MS);
    } catch (error) {
      // Reusing a valid key never starts a device flow. A previously active
      // device requires both explicit denials and an interactive confirmation.
      const active = process.env.TOKENPLAN_REQUIRE_PROFILE === "1";
      const canReconnect = active ? process.env.TOKENPLAN_SETUP_REPORT === "1" &&
        process.env.TOKENPLAN_SETUP_INTERACTIVE === "1" && !options.noBrowser && process.env.TOKENPLAN_NO_BROWSER !== "1"
        : process.env.TOKENPLAN_RESUME_LOGIN === "1";
      if (!(error instanceof DeviceKeyDenied) || !canReconnect || !savedLogin?.token_id || options.paste ||
          !(await usageRejectsKey(effectiveApiBase(savedLogin, config.apiBase), savedLogin.api_key))) throw error;
      loginResult = await login(options, config, true);
      models = await fetchModels(config.gatewayBase, loginResult.apiKey, FETCH_TIMEOUT_MS);
    }
    if (options.paste && savedLogin?.token_id) {
      throw new Error("Disconnect the linked Tokenplan device before replacing it with a pasted key.");
    }
    step = "PROFILE_CHANGED";
    const desktopPath = join(options.codexHome, "config.toml");
    const desktopText = existsSync(desktopPath) ? await readFile(desktopPath, "utf8") : null;
    const desktopExisting = desktopText?.trim() ? parseProfile(desktopText) : {};
    if ((existsSync(p.profile) ? await readFile(p.profile, "utf8") : null) !== existingText) {
      throw new Error("Профиль Codex изменился во время подключения. Повторите установку.");
    }
    const existing = existingText?.trim() ? parseProfile(existingText) : {};
    const profileOptions = {
      baseUrl: config.gatewayBase,
      catalogPath: p.catalog,
      catalogUrl: `${config.gatewayBase.replace(/\/+$/, "")}/codex/models`,
      cliPath: SELF_CLI,
    };
    const profile = applyProfile(existing, profileOptions);
    const stamp = backupStamp(managed ? savedBackup : existingText);
    const profileText = `${renderProfile(profile)}\n${stamp}\n`;
    // The profile and Desktop config are separate atomic writes. Only the exact
    // staged profile and its previously verified provider may resume mid-pair.
    const provider = table(desktopExisting.model_providers)[PROVIDER];
    const fingerprint = createHash("sha256").update(JSON.stringify(provider ?? null)).digest("hex");
    const pending = `${profileText}# tokenplan-pending-desktop: ${fingerprint}`;
    const initial = desktopText !== null && (!managed || existingText === `${pending} initial\n`);
    const changing = provider !== undefined && !isDeepStrictEqual(provider, table(profile.model_providers)[PROVIDER]);
    const staged = initial ? `${pending} initial\n` : changing ? `${pending} update\n` : profileText;
    const resuming = staged !== profileText && existingText === staged;
    if (managed && !resuming) checkDesktopProvider(desktopExisting, existing, config.gatewayBase, "install");
    const credential = loginResult && {
      version: 1 as const,
      api_key: loginResult.apiKey,
      token_id: loginResult.tokenId,
      device_label: loginResult.deviceLabel,
      gateway_base: config.gatewayBase,
    };
    const needsBackup = existingText !== null && !managed;
    step = "CONNECT_FAILED";
    if (credential && models) {
      await replace(p.credential, () => writeCredential(p.credential, needsBackup
        ? { ...credential, pending_profile_backup: stamp } : credential));
      const catalogText = `${JSON.stringify(models.catalog, null, 2)}\n`;
      await replace(p.catalog, () => writeAtomic(p.catalog, catalogText));
      console.log(`${p.catalog}: ${models.catalog.models.length} models`);
    }

    // Бэкап хранит именно до-плагинный оригинал: профиль, который мы сами ведём
    // (маркер), в бэкап не копируем, иначе reinstall затёр бы оригинал своим же.
    if (needsBackup && !resumeBackup) {
      await replace(p.profileBak, () => writeFile(p.profileBak, existingText, {flag: "wx", mode: 0o600}));
    }
    if (resumeBackup && (!(await lstat(p.profileBak)).isFile() || !(await readFile(p.profileBak)).equals(Buffer.from(existingText)))) {
      throw new Error("Копия профиля изменилась во время подключения. Проверьте её перед повтором.");
    }
    await replace(p.profile, () => writeAtomic(p.profile, staged));
    if (needsBackup && credential) await writeCredential(p.credential, credential);

    // Codex Desktop reads <CODEX_HOME>/config.toml, not the CLI profile: add
    // only the provider table there (the native default stays), with a
    // one-time backup of the owner's original file.
    // A missing file before the first install has no snapshot. A later
    // reinstall must never turn our own provider into the user's original.
    if (initial) {
      if (resuming && existsSync(desktopBak)) {
        if (await readFile(desktopBak, "utf8") !== desktopText) throw Error("Копия настроек Codex не совпадает с исходной. Проверьте её перед повтором.");
      } else {
        await replace(desktopBak, () => writeFile(desktopBak, desktopText, {flag: "wx", mode: 0o600}));
      }
    }
    await replace(desktopPath, () => writeAtomic(desktopPath, renderConfig(applyDesktopProvider(desktopExisting, profileOptions, managed))));
    if (staged !== profileText) await writeAtomic(p.profile, profileText);

    if (process.platform !== "win32") {
      shimNote = "merged-picker shim is Windows-only; the provider still works per chat";
    } else if (options.noShim || process.env.TOKENPLAN_NO_SHIM === "1") {
      shimNote = "merged-picker shim skipped (--no-shim)";
    } else {
      step = "PICKER_FAILED";
      const shimDir = join(p.tokenplanDir, "shim");
      const current = pickerPath();
      if (current !== null && !isOurShimPath(current, shimDir)) {
        throw new Error("CODEX_CLI_PATH уже задан другой программой. Настройка оставлена без изменений.");
      }
      const dest = join(shimDir, `codex-${VERSION}.exe`);
      const binary = await readFile(SELF_SHIM);
      if (!existsSync(dest) || !(await readFile(dest)).equals(binary)) {
        await replace(dest, () => writeAtomic(dest, binary));
      }
      const check = spawnSync(dest, ["--version"], {encoding:"utf8", timeout:15000, windowsHide:true, env:{...process.env, CODEX_HOME:options.codexHome}});
      if (check.status !== 0 || !check.stdout?.includes("codex-cli")) throw new Error("Не удалось запустить CLI Codex Desktop.");
      if (current !== dest) {
        undo.push(async () => { if (pickerPath() === dest) changePicker(dest, current); });
        changePicker(current, dest);
      }
      shimExePath = dest;
      shimEnvSet = true;
    }
    if (process.platform !== "win32") {
      hudNote = "HUD pill is Windows-only; the provider still works per chat";
    } else {
      step = "HUD_FAILED";
      const hudDest = join(p.tokenplanDir, "hud", "codex-hud.exe");
      const binary = await readFile(SELF_HUD);
      if (binary.subarray(0, 2).toString() !== "MZ") throw new Error("Invalid bundled Tokenplan HUD");
      const skipStart = process.env.TOKENPLAN_NO_HUD === "1";
      const deploy = () => replace(hudDest, () => writeAtomic(hudDest, binary));
      if (skipStart) {
        await deploy();
        console.log(`${hudDest}: Tokenplan HUD pill installed (start skipped, TOKENPLAN_NO_HUD=1)`);
      } else {
        // Inno must first commit the installation journal and finish its UI.
        // Direct CLI installs keep the existing immediate launch behavior.
        const deferred = process.env.TOKENPLAN_SETUP_REPORT === "1";
        await activateHud(hudProcess(hudDest, options.codexHome), deploy, undo, deferred ? "keep-closed" : "start");
        console.log(`${hudDest}: Tokenplan HUD pill installed`);
      }
    }

    // Codex Desktop custom prompt for the usage slash command. Codex shows
    // custom prompts as /prompts:<file-name>; an arbitrary /tokenplanusage
    // cannot be registered by a plugin.
    try {
      const promptResult = await installUsagePrompt(options.codexHome, SELF_CLI);
      if (promptResult === "kept-foreign") {
        promptNote = `usage prompt ${usagePromptPath(options.codexHome)} is foreign and was left unchanged`;
      } else {
        console.log(`${usagePromptPath(options.codexHome)}: usage slash command /prompts:tokenplanusage`);
      }
    } catch (error) {
      promptNote = `usage prompt install failed (${(error as Error).message})`;
    }

  } catch (error) {
    if (!(error instanceof DeviceLoginError)) reportSetup(error instanceof DeviceKeyDenied ? "CREDENTIAL_INVALID" : step);
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (failure) {
        console.error(`Tokenplan rollback incomplete: ${(failure as Error).message}`);
      }
    }
    if (loginResult?.justIssued && loginResult.tokenId) {
      await revokeDevice(config.apiBase, loginResult.apiKey, loginResult.tokenId).catch(() => {
        console.error("Tokenplan: could not revoke the new device; check your connected devices.");
      });
    }
    throw error;
  }
  console.log(`${p.profile}: profile "tokenplan", provider tokenplan`);
  console.log(`${join(options.codexHome, "config.toml")}: provider tokenplan added; native default unchanged`);
  if (shimEnvSet && shimExePath) {
    console.log(`CODEX_CLI_PATH: ${shimExePath} (merged model picker for Codex Desktop)`);
  } else if (shimNote) {
    console.log(shimNote);
  }
  if (promptNote) console.log(promptNote);
  if (hudNote) console.log(hudNote);
  console.log("\nRestart Codex Desktop to apply the merged picker, then pick a Tokenplan model in a new chat.");
  console.log("Start Codex CLI with: codex -p tokenplan");
}

async function refresh(options: Options, config: GatewayConfig): Promise<void> {
  const p = pathsFor(options.codexHome);
  const credential = await readCredential(p.credential);
  if (!credential) throw new Error(`no stored credential at ${p.credential}; ${INSTALL_HINT}`);
  const timeoutMs = options.hook ? HOOK_TIMEOUT_MS : FETCH_TIMEOUT_MS;
  const { catalog } = await fetchModels(effectiveGatewayBase(credential, config.gatewayBase), credential.api_key, timeoutMs);
  await writeAtomic(p.catalog, `${JSON.stringify(catalog, null, 2)}\n`);
  if (!options.hook) console.log(`${p.catalog}: ${catalog.models.length} models`);
}

async function maybeNotifyUpdate(): Promise<void> {
  const notice = await newerTagNotice(VERSION).catch(() => null);
  if (notice) process.stderr.write(`tokenplan-codex: ${notice}\n`);
}

async function uninstall(options: Options, config: GatewayConfig): Promise<void> {
  const p = pathsFor(options.codexHome);
  if (!existsSync(p.profile) || !isManaged(await readFile(p.profile, "utf8"))) {
    if (process.env.TOKENPLAN_REQUIRE_PROFILE === "1") {
      reportSetup("PROFILE_MISSING");
      throw new Error("Профиль Tokenplan не найден или заменён. Восстановите его перед удалением.");
    }
    console.log("No managed Tokenplan profile; existing user files were left unchanged.");
    return;
  }
  const desktopPath = join(options.codexHome, "config.toml");
  const desktopBak = join(options.codexHome, "config.toml.bak-tokenplan");
  const credential = await readCredential(p.credential);
  const disconnected = !credential && await signedOut(p);
  if (!credential && !disconnected && process.env.TOKENPLAN_REQUIRE_PROFILE === "1") {
    reportSetup("CREDENTIAL_INVALID");
    throw new Error("Данные подключения Tokenplan недоступны. Удаление остановлено до проверки устройства.");
  }
  // Read before revoking: an inaccessible backup must not strand the user.
  const profileBackup = await verifiedBackup(p);
  async function disconnectDevice() {
    if (!credential?.token_id) return;
    if (credential.gateway_base !== config.gatewayBase || !/^\d+$/.test(credential.token_id)) {
      throw new Error("Cannot verify the original Tokenplan server or device ID. Nothing removed.");
    }
    // A read-only credential cannot record revocation on Windows.
    await (await open(p.credential, "r+")).close();
    const status = await revokeDevice(effectiveApiBase(credential, config.apiBase), credential.api_key, credential.token_id, {
      confirmInactive: true,
    }).catch(error => {
      reportSetup("DISCONNECT_FAILED");
      throw error;
    });
    if (status === "inactive") {
      reportSetup("DEVICE_INACTIVE");
      console.warn("Tokenplan: сервер больше не принимает ключ устройства. Локальное удаление продолжится. Отзыв на сервере не подтверждён. Проверьте список подключённых устройств.");
    }
    // A later failure (e.g. a locked executable) must not require a second
    // authenticated DELETE with the key that the server just revoked.
    await writeCredential(p.credential, {...credential, token_id: null});
  }
  if (existsSync(desktopPath)) {
    const text = await readFile(desktopPath, "utf8");
    const backup = existsSync(desktopBak) ? await readFile(desktopBak, "utf8") : null;
    // Parse before modifying any file. On invalid TOML, leave the config and
    // recovery data intact so the user can correct the file and retry.
    const current = text.trim() ? parseProfile(text) : {};
    const original = backup?.trim() ? parseProfile(backup) : {};
    const profile = parseProfile(await readFile(p.profile, "utf8"));
    const restored = restoreDesktopConfig(current, original, {
      profile,
      baseUrl: credential?.gateway_base ?? (disconnected ? config.gatewayBase : ""),
      catalogPath: p.catalog,
    });
    await disconnectDevice();
    if (!isDeepStrictEqual(current, restored)) {
      await writeAtomic(desktopPath, renderConfig(restored));
      console.log(`removed Tokenplan settings from ${desktopPath}`);
    }
    // Keep the original snapshot for manual recovery if a managed provider
    // was edited in place or could not be identified.
    if (backup !== null && isDeepStrictEqual(
      table(restored.model_providers)[PROVIDER], desktopProviderToRestore(original, profile),
    )) {
      await rm(desktopBak, { force: true });
    }
  } else {
    await disconnectDevice();
  }
  if (process.platform === "win32" && process.env.TOKENPLAN_NO_SHIM !== "1") {
    const shimDir = join(p.tokenplanDir, "shim");
    const current = pickerPath();
    const ours = isOurShimPath(current, shimDir);
    if (ours) {
      changePicker(current, null);
      console.log(`removed CODEX_CLI_PATH (${current})`);
    }
  }
  try {
    const promptResult = await removeUsagePrompt(options.codexHome);
    if (promptResult === "removed") {
      console.log(`removed ${usagePromptPath(options.codexHome)}`);
    } else if (promptResult === "kept-foreign") {
      console.log(`kept foreign ${usagePromptPath(options.codexHome)}`);
    }
  } catch (error) {
    console.log(`note: could not remove usage prompt (${(error as Error).message})`);
  }
  const hudExe = join(p.tokenplanDir, "hud", "codex-hud.exe");
  if (process.platform === "win32" && process.env.TOKENPLAN_NO_HUD !== "1" && existsSync(hudExe)) {
    await hudProcess(hudExe, options.codexHome).stop();
  }
  // Keep the managed profile until cleanup succeeds, so a locked file can be retried.
  const shimDir = join(p.tokenplanDir, "shim");
  if (existsSync(shimDir)) {
    for (const file of await readdir(shimDir, {withFileTypes: true})) {
      if (file.isFile() && /^codex-\d+\.\d+\.\d+(?:-[\w.-]+)?\.exe$/i.test(file.name)) {
        await rm(join(shimDir, file.name));
      }
    }
  }
  for (const file of [hudExe, p.catalog]) await rm(file, {force: true});
  for (const dir of [dirname(hudExe), shimDir]) {
    try { await rmdir(dir); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  // Windows setup journals the remaining two files before removing either.
  if (process.env.TOKENPLAN_REQUIRE_PROFILE === "1") return;
  if (disconnected) await rm(p.signedOut);
  await rm(p.credential, {force:true});
  try { await rmdir(p.tokenplanDir); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  if (profileBackup !== null) {
    await rename(p.profileBak, p.profile);
    console.log(`restored ${p.profile} from ${p.profileBak}`);
  } else {
    await rm(p.profile, { force: true });
    console.log(`removed ${p.profile}`);
  }
  if (process.env.TOKENPLAN_API_KEY) {
    console.log("note: TOKENPLAN_API_KEY is still set in your environment; the env fallback key was not removed.");
  }
}

async function usage(options: Options, config: GatewayConfig): Promise<void> {
  const p = pathsFor(options.codexHome);
  const credential = await readCredential(p.credential);
  const reconnect = "Войдите заново через меню Tokenplan или команду login.";
  if (!credential) throw new Error(`Нет входа в Tokenplan. ${reconnect}`);
  // Error bodies and JSON parser errors can contain private gateway data.
  const result = await fetchUsage(effectiveApiBase(credential, config.apiBase), credential.api_key)
    .catch((error: unknown) => error instanceof DeviceKeyDenied ? error : null);
  const active = await readCredential(p.credential);
  if (!active || active.api_key !== credential.api_key || active.token_id !== credential.token_id ||
      active.gateway_base !== credential.gateway_base) {
    throw new Error("Подключение Tokenplan изменилось. Повторите запрос остатка.");
  }
  if (result instanceof DeviceKeyDenied) {
    throw new Error(`Ключ Tokenplan отклонён. ${reconnect}`);
  }
  if (!result) throw new Error("Не удалось получить остаток Tokenplan. Проверьте подключение к интернету и повторите запрос.");
  if (options.json) console.log(JSON.stringify(result.raw, null, 2));
  else console.log(formatUsage(result));
}

async function auth(options: Options): Promise<void> {
  const p = pathsFor(options.codexHome);
  const credential = await readCredential(p.credential);
  if (!credential) throw new Error(`no stored credential at ${p.credential}; ${INSTALL_HINT}`);
  process.stdout.write(`${credential.api_key}\n`);
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "setup-launch") {
    if (argv.length !== 1 || process.platform !== "win32") return 2;
    if (process.env.TOKENPLAN_NO_HUD === "1") return 0;
    try {
      const home = resolve(codexHomeOf());
      const journal = join(dirname(SELF_CLI), "../../..", "connected-profile.json");
      const state = JSON.parse(await readFile(journal, "utf8"));
      if (state.home !== home || state.phase !== "active" || state.rollback || state.cleanup) return 1;
      const dest = join(pathsFor(home).tokenplanDir, "hud", "codex-hud.exe");
      if (!(await lstat(dest)).isFile() || !(await readFile(dest)).equals(await readFile(SELF_HUD))) return 1;
      const panel = hudProcess(dest, home);
      if (!await panel.running()) await panel.start();
      return 0;
    } catch { return 1; }
  }
  if (argv[0] === "auto-update") {
    if (argv.length !== 1) return 2;
    try { await automaticUpdate(SELF_CLI); return 0; }
    catch { return 1; }
  }
  let parsed: { command: string | undefined; options: Options };
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (argv.includes("login") || argv.includes("logout")) {
      console.error("Неверные параметры подключения Tokenplan.");
      return 2;
    }
    console.error(`tokenplan-codex: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { command, options } = parsed;
  try {
    const config = gatewayConfig(options.apiBase, options.gatewayBase);
    if (command === "login" || command === "logout") {
      if (options.paste) throw new UsageError("--paste доступен только при установке.");
      return await withSessionLock(options.codexHome, () => changeSession(command, options.codexHome, config,
        reconnect => login(options, config, reconnect, true)));
    }
    if (command === "install" || command === "setup") await withSessionLock(options.codexHome, () => install(options, config));
    else if (command === "refresh") {
      await withSessionLock(options.codexHome, () => refresh(options, config));
      await maybeNotifyUpdate();
    } else if (command === "uninstall") await withSessionLock(options.codexHome, () => uninstall(options, config));
    else if (command === "usage") await usage(options, config);
    else if (command === "doctor") {
      const result = await runDoctor(options.codexHome, config);
      for (const line of result.lines) console.log(line);
      return result.ok ? 0 : 1;
    } else if (command === "auth") await auth(options);
    else {
      (command === "help" ? console.log : console.error)(USAGE);
      return command === "help" ? 0 : 2;
    }
    return 0;
  } catch (error) {
    // A failed refresh from the hook keeps the last catalog and must not disturb the session.
    if (command === "refresh" && options.hook) return 0;
    if (error instanceof SessionChanged) { console.error(error.message); return 3; }
    if (command === "login" || command === "logout") {
      if (error instanceof UsageError) { console.error(error.message); return 2; }
      if (error instanceof DeviceLoginError && ["LOGIN_DENIED", "LOGIN_EXPIRED"].includes(error.code)) {
        console.error("Вход отменён или срок действия кода истёк.");
        return 4;
      }
      if (command === "logout" && process.env.TOKENPLAN_EXPECT_CREDENTIAL_SHA256) {
        // The HUD consumes only exit codes. Never forward a path, key or body.
        if (error instanceof DeviceRevokeError) return error.kind === "transport" ? 6 : 7;
        if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException)?.code ?? "")) return 8;
      }
      // Transport, TOML and JSON exceptions may contain a private link or key.
      console.error(command === "login" ? "Не удалось войти в Tokenplan. Повторите вход." :
        "Не удалось отключить устройство Tokenplan. Повторите выход.");
      return 1;
    }
    if (error instanceof DeviceLoginError) reportSetup(error.code);
    if (process.env.TOKENPLAN_SETUP_REPORT !== "1") console.error(`tokenplan-codex: ${(error as Error).message}`);
    if (error instanceof EmptyCatalogError && (command === 'install' || command === 'setup')) return 21;
    return 1;
  }
}

const isEntryPoint = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]!);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  process.exitCode = await main(process.argv.slice(2));
}
