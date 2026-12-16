#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { codexHomeOf, effectiveApiBase, effectiveGatewayBase, pathsFor, readCredential, writeCredential, INSTALL_HINT } from "./credential.ts";
import { installUsagePrompt, removeUsagePrompt, usagePromptPath } from "./usage-prompt.ts";
import { runDoctor } from "./doctor.ts";
import {
  deviceStart,
  fetchModels,
  fetchUsage,
  formatUsage,
  gatewayConfig,
  newerTagNotice,
  openBrowser,
  pollDeviceToken,
  revokeDevice,
  type GatewayConfig,
} from "./gateway.ts";
import { applyDesktopProvider, applyProfile, isManaged, parseProfile, PROVIDER, renderConfig, renderProfile, restoreDesktopConfig } from "./profile.ts";
import { table } from "./table.ts";
import { VERSION } from "./version.ts";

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
// pill-only Russian Tokenplan usage HUD injected into Codex Desktop via CDP.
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

const USAGE = `usage: tokenplan-codex <install|refresh|uninstall|usage|doctor|auth> [options]

  install (setup)  device login (or --paste), validate the key, write the credential,
                   the model catalog and the "tokenplan" provider (native default untouched);
                   on Windows also installs the merged-picker shim via CODEX_CLI_PATH
  refresh          rewrite the catalog from GET /v1/models and check for a newer release
  uninstall        roll back Tokenplan settings and remove the credential and catalog
  usage            print Tokenplan subscription usage (--json for the raw payload)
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

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

// Windows user environment: Desktop inherits it on launch and resolves its
// app-server CLI through CODEX_CLI_PATH. Reading/writing goes through
// PowerShell so the change broadcasts to already-running shells.
function userEnvValue(name: string): string | null {
  if (process.platform !== "win32") return process.env[name] ?? null;
  const command = `[Environment]::GetEnvironmentVariable('${name}','User')`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
  const value = (result.stdout ?? "").trim();
  return value === "" ? null : value;
}

function userEnvSet(name: string, value: string | null): boolean {
  if (process.platform !== "win32") {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
    return true;
  }
  const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const rhs = value === null ? "$null" : quote(value);
  const command = `[Environment]::SetEnvironmentVariable(${quote(name)}, ${rhs}, 'User')`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
  return result.status === 0;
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

async function login(options: Options, config: GatewayConfig): Promise<LoginResult> {
  if (options.paste) {
    const apiKey = await readPastedKey();
    return { apiKey, tokenId: null, deviceLabel: "pasted key", justIssued: false };
  }
  const start = await deviceStart(config.apiBase);
  console.log(`Open this URL in your browser and approve the device login (code ${start.userCode}):`);
  console.log(start.verificationUrl);
  if (!options.noBrowser && process.env.TOKENPLAN_NO_BROWSER !== "1") openBrowser(start.verificationUrl);
  const token = await pollDeviceToken(config.apiBase, start);
  return { apiKey: token.apiKey, tokenId: token.tokenId, deviceLabel: token.deviceLabel, justIssued: true };
}

async function install(options: Options, config: GatewayConfig): Promise<void> {
  const p = pathsFor(options.codexHome);
  const loginResult = await login(options, config);

  // Fail-closed key validation before anything is stored. Любой сбой после
  // выдачи ключа (валидация, запись учёта/каталога/профиля) отзываем устройство
  // и восстанавливаем прежний файл учёта: иначе каждый повторный install сжигает слот из 5 устройств.
  let models;
  let credentialWritten = false;
  let shimExePath: string | null = null;
  let shimEnvSet = false;
  let shimNote = "";
  let promptNote = "";
  let hudNote = "";
  const previousCredential = existsSync(p.credential) ? await readFile(p.credential, "utf8").catch(() => null) : null;
  try {
    models = await fetchModels(config.gatewayBase, loginResult.apiKey, FETCH_TIMEOUT_MS);
    await writeCredential(p.credential, {
      version: 1,
      api_key: loginResult.apiKey,
      token_id: loginResult.tokenId,
      device_label: loginResult.deviceLabel,
      gateway_base: config.gatewayBase,
    });
    credentialWritten = true;

    // The payload was already fetched for validation; an empty mapping never overwrites a good catalog.
    if (models.catalog.models.length === 0) throw new Error("the gateway returned an empty model catalog");
    await writeAtomic(p.catalog, `${JSON.stringify(models.catalog, null, 2)}\n`);
    console.log(`${p.catalog}: ${models.catalog.models.length} models`);

    const existingText = existsSync(p.profile) ? await readFile(p.profile, "utf8") : null;
    // Бэкап хранит именно до-плагинный оригинал: профиль, который мы сами ведём
    // (маркер), в бэкап не копируем, иначе reinstall затёр бы оригинал своим же.
    if (existingText !== null && !isManaged(existingText) && !existsSync(p.profileBak)) {
      await copyFile(p.profile, p.profileBak);
    }
    const existing = existingText !== null && existingText.trim() !== "" ? parseProfile(existingText) : {};
    const catalogUrl = `${config.gatewayBase.replace(/\/+$/, "")}/codex/models`;
    const profileOptions = {
      baseUrl: config.gatewayBase,
      catalogPath: p.catalog,
      catalogUrl,
      cliPath: SELF_CLI,
    };
    const profile = applyProfile(existing, profileOptions);
    await writeAtomic(p.profile, renderProfile(profile));

    // Codex Desktop reads <CODEX_HOME>/config.toml, not the CLI profile: add
    // only the provider table there (the native default stays), with a
    // one-time backup of the owner's original file.
    const desktopPath = join(options.codexHome, "config.toml");
    const desktopBak = join(options.codexHome, "config.toml.bak-tokenplan");
    const desktopText = existsSync(desktopPath) ? await readFile(desktopPath, "utf8") : null;
    if (desktopText !== null && !existsSync(desktopBak)) await copyFile(desktopPath, desktopBak);
    const desktopExisting = desktopText !== null && desktopText.trim() !== "" ? parseProfile(desktopText) : {};
    await writeAtomic(desktopPath, renderConfig(applyDesktopProvider(desktopExisting, profileOptions)));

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

    // HUD fork pill (DEC-CODEX-HUD-FORK): copy the bundled codex-hud.exe to
    // ~/.codex/tokenplan/hud and start it detached; its daemon launches Codex
    // Desktop with CDP and injects only the Russian Tokenplan pill in chat.
    if (process.platform !== "win32") {
      hudNote = "HUD pill is Windows-only; the provider still works per chat";
    } else if (!existsSync(SELF_HUD)) {
      hudNote = `HUD binary not bundled at ${SELF_HUD}; pill skipped, reinstall the plugin`;
    } else {
      try {
        const hudDir = join(p.tokenplanDir, "hud");
        await mkdir(hudDir, { recursive: true });
        const hudDest = join(hudDir, "codex-hud.exe");
        if (existsSync(hudDest)) {
          // A running daemon locks its exe on Windows; stop it before replacing.
          try { spawnSync(hudDest, ["--stop"], { timeout: 30_000, windowsHide: true }); } catch { /* best effort */ }
        }
        await copyFile(SELF_HUD, hudDest);
        if (process.env.TOKENPLAN_NO_HUD === "1") {
          console.log(`${hudDest}: Tokenplan HUD pill installed (start skipped, TOKENPLAN_NO_HUD=1)`);
        } else {
          try {
            const child = spawn(hudDest, [], { detached: true, stdio: "ignore", windowsHide: true });
            child.on("error", () => undefined);
            child.unref();
            console.log(`${hudDest}: Tokenplan HUD pill installed and started (restart Codex Desktop if it is already running)`);
          } catch (spawnError) {
            hudNote = `HUD pill installed at ${hudDest} but start failed (${(spawnError as Error).message})`;
            console.log(`${hudDest}: Tokenplan HUD pill installed (start failed, see note below)`);
          }
        }
      } catch (error) {
        hudNote = `HUD pill install failed (${(error as Error).message}); the provider still works per chat`;
      }
    }

    // Merged picker: Desktop spawns its app-server binary through
    // CODEX_CLI_PATH. Point it at our shim copy; the genuine binary and the
    // ChatGPT login stay untouched. A foreign CODEX_CLI_PATH is never
    // overwritten.
    if (process.platform !== "win32") {
      shimNote = "merged-picker shim is Windows-only; the provider still works per chat";
    } else if (options.noShim || process.env.TOKENPLAN_NO_SHIM === "1") {
      shimNote = "merged-picker shim skipped (--no-shim)";
    } else if (!existsSync(SELF_SHIM)) {
      shimNote = `merged-picker shim binary not found at ${SELF_SHIM}; reinstall the plugin`;
    } else {
      try {
        const shimDir = join(p.tokenplanDir, "shim");
        await mkdir(shimDir, { recursive: true });
        // Versioned filename: the shim currently running Desktop cannot be
        // overwritten on Windows (EBUSY), and CODEX_CLI_PATH may point
        // straight at the file. The old copy is removed on uninstall.
        const dest = join(shimDir, `codex-${VERSION}.exe`);
        await copyFile(SELF_SHIM, dest);
        shimExePath = dest;
        const current = userEnvValue("CODEX_CLI_PATH");
        const ours = current !== null &&
          (current.toLowerCase() === dest.toLowerCase() || isOurShimPath(current, shimDir));
        if (current !== null && !ours) {
          shimNote = `CODEX_CLI_PATH is already set to ${current}; left unchanged — set it to ${dest} yourself for the merged picker`;
        } else if (userEnvSet("CODEX_CLI_PATH", dest)) {
          shimEnvSet = true;
        } else {
          shimNote = `could not set CODEX_CLI_PATH to ${dest}; set it yourself for the merged picker`;
        }
      } catch (error) {
        shimNote = `merged-picker shim install failed (${(error as Error).message}); the provider still works per chat without it`;
      }
    }
  } catch (error) {
    if (loginResult.justIssued && loginResult.tokenId) {
      await revokeDevice(config.apiBase, loginResult.apiKey, loginResult.tokenId).catch(() => undefined);
    }
    // Прежняя рабочая учётка обязана пережить упавший reinstall: восстанавливаем её,
    // а если её не было — удаляем только ту, что записал этот запуск.
    if (previousCredential !== null) {
      await writeAtomic(p.credential, previousCredential).catch(() => undefined);
    } else if (credentialWritten) {
      await rm(p.credential, { force: true }).catch(() => undefined);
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

async function uninstall(options: Options): Promise<void> {
  const p = pathsFor(options.codexHome);
  const desktopPath = join(options.codexHome, "config.toml");
  const desktopBak = join(options.codexHome, "config.toml.bak-tokenplan");
  if (existsSync(desktopPath)) {
    const text = await readFile(desktopPath, "utf8");
    const backup = existsSync(desktopBak) ? await readFile(desktopBak, "utf8") : null;
    // Parse before modifying any file. On invalid TOML, leave the config and
    // recovery data intact so the user can correct the file and retry.
    const current = text.trim() ? parseProfile(text) : {};
    const original = backup?.trim() ? parseProfile(backup) : {};
    const credential = await readCredential(p.credential);
    // Codex can invoke uninstall from a different installed bundle than the
    // one used during setup. Our marked profile records the original path.
    let installedCli = SELF_CLI;
    if (existsSync(p.profile)) {
      const profile = await readFile(p.profile, "utf8");
      if (isManaged(profile)) {
        const parsed = parseProfile(profile);
        const auth = table(table(table(parsed.model_providers)[PROVIDER]).auth);
        if (auth.command === "node" && Array.isArray(auth.args) && auth.args.length === 2
          && typeof auth.args[0] === "string" && auth.args[1] === "auth") {
          installedCli = auth.args[0];
        }
      }
    }
    const restored = restoreDesktopConfig(current, original, {
      baseUrl: credential?.gateway_base ?? "",
      catalogPath: p.catalog,
      catalogUrl: credential?.gateway_base ? `${credential.gateway_base.replace(/\/+$/, "")}/codex/models` : "",
      cliPath: installedCli,
    });
    if (!isDeepStrictEqual(current, restored)) {
      await writeAtomic(desktopPath, renderConfig(restored));
      console.log(`removed Tokenplan settings from ${desktopPath}`);
    }
    // Keep the original snapshot for manual recovery if a managed provider
    // was edited in place or could not be identified.
    if (backup !== null && isDeepStrictEqual(
      table(restored.model_providers)[PROVIDER], table(original.model_providers)[PROVIDER],
    )) {
      await rm(desktopBak, { force: true });
    }
  }
  if (existsSync(p.profileBak)) {
    // Профиль существовал до установки: возвращаем его содержимое, а не удаляем.
    await copyFile(p.profileBak, p.profile);
    await rm(p.profileBak, { force: true });
    console.log(`restored ${p.profile} from ${p.profileBak}`);
  } else {
    await rm(p.profile, { force: true });
    console.log(`removed ${p.profile}`);
  }
  if (process.platform === "win32") {
    const shimDir = join(p.tokenplanDir, "shim");
    const current = userEnvValue("CODEX_CLI_PATH");
    const ours = isOurShimPath(current, shimDir);
    if (ours) {
      if (userEnvSet("CODEX_CLI_PATH", null)) {
        console.log(`removed CODEX_CLI_PATH (${current})`);
      } else {
        console.log(`note: could not unset CODEX_CLI_PATH (${current}); remove it manually`);
      }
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
  if (existsSync(hudExe)) {
    try {
      const stopped = spawnSync(hudExe, ["--stop"], { timeout: 30_000, windowsHide: true });
      if (stopped.error) throw stopped.error;
      console.log(`stopped Tokenplan HUD pill (${hudExe})`);
    } catch (error) {
      console.log(`note: could not stop Tokenplan HUD pill (${(error as Error).message})`);
    }
  }
  try {
    await rm(p.tokenplanDir, { recursive: true, force: true });
    console.log(`removed ${p.tokenplanDir}`);
  } catch (error) {
    console.log(`note: could not remove ${p.tokenplanDir} (${(error as Error).message}); close Codex Desktop and remove it manually`);
  }
  if (process.env.TOKENPLAN_API_KEY) {
    console.log("note: TOKENPLAN_API_KEY is still set in your environment; the env fallback key was not removed.");
  }
}

async function usage(options: Options, config: GatewayConfig): Promise<void> {
  const p = pathsFor(options.codexHome);
  const credential = await readCredential(p.credential);
  if (!credential) throw new Error(`no stored credential at ${p.credential}; ${INSTALL_HINT}`);
  const result = await fetchUsage(effectiveApiBase(credential, config.apiBase), credential.api_key);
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
  let parsed: { command: string | undefined; options: Options };
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`tokenplan-codex: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { command, options } = parsed;
  const config = gatewayConfig(options.apiBase, options.gatewayBase);
  try {
    if (command === "install" || command === "setup") await install(options, config);
    else if (command === "refresh") {
      await refresh(options, config);
      await maybeNotifyUpdate();
    } else if (command === "uninstall") await uninstall(options);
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
    console.error(`tokenplan-codex: ${(error as Error).message}`);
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
