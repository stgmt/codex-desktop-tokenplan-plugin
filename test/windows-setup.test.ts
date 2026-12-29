import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

// @ts-expect-error The installer is a plain ESM script without a declaration file.
import { main, matchingCodexProcesses, runSetup } from "../scripts/windows-setup.mjs";

const PLUGIN_REL = "plugins/codex-desktop-tokenplan";
const SELECTOR = "codex-desktop-tokenplan@tokenplan";
const native = (path: string) => path.split("/").join(sep);
const hashFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const hashText = (text: string) => createHash("sha256").update(text).digest("hex");

function put(base: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    const file = join(base, native(path));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

function packageFiles(version: string, cli: string, extra: Record<string, string> = {}) {
  return {
    "runtime/node.exe": "fake-runtime",
    "windows-setup.mjs": "fake-installer-script",
    "LICENSE": "license-text",
    "NOTICE": "notice-text",
    ".agents/plugins/marketplace.json": JSON.stringify({ name: "tokenplan", plugins: [] }),
    [`${PLUGIN_REL}/.codex-plugin/plugin.json`]: JSON.stringify({ name: "codex-desktop-tokenplan", version }),
    [`${PLUGIN_REL}/dist/cli.js`]: cli,
    [`${PLUGIN_REL}/dist/hud/codex-hud.exe`]: "hud-binary",
    [`${PLUGIN_REL}/shim/codex.exe`]: "shim-binary",
    ...extra,
  };
}

function manifest(base: string, files: Record<string, string>, inno = true) {
  return Object.keys(files).map(path => ({
    path: native(path),
    hash: hashFile(join(base, native(path))),
    ...(inno ? { inno: true } : {}),
  }));
}

type Io = {
  locateCodex: () => string;
  listProcesses: () => Array<{ name: string; path: string }>;
  runCodex: (args: string[]) => string;
  configure: (action: string, info: { runtime: string; cli: string; root: string; connected: boolean; interactive: boolean;
    automatic?: { previous: string; shimHash: string; hudHash: string; priorHud: string; restore?: boolean } }) => number | null;
  warn: (message: string) => void;
  desktopTarget?: (identity: string) => void;
  error: (message: string) => void;
};

type Fixture = {
  base: string;
  root: string;
  stage: string;
  home: string;
  codexDir: string;
  oldFiles: Record<string, string>;
  newFiles: Record<string, string>;
  oldManifest: ReturnType<typeof manifest>;
  marker: string;
  cliRel: string;
  cliFile: string;
  io: Io;
  calls: { registrations: string[]; configure: string[]; warnings: string[]; errors: string[] };
};

function fixture(t: TestContext): Fixture {
  const base = mkdtempSync(join(tmpdir(), "tp-windows-setup-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const codexDir = join(base, "OpenAI.Codex");
  put(codexDir, { "app/resources/codex.exe": "fake-codex-cli" });
  const home = join(base, "home");
  mkdirSync(home);
  put(home, { "tokenplan/hud/codex-hud.exe": "hud-binary" });
  const root = join(base, "app");
  const stage = join(base, "stage");
  const oldFiles = packageFiles("1.0.0", "old-cli");
  const newFiles = packageFiles("1.1.0", "new-cli", { [`${PLUGIN_REL}/dist/release.txt`]: "added-new" });
  put(root, oldFiles);
  put(stage, newFiles);
  const oldManifest = manifest(root, oldFiles);
  const marker = join(root, "connected-profile.json");
  writeFileSync(marker, JSON.stringify({ home, phase: "active", files: oldManifest }));
  const cliRel = `${PLUGIN_REL}/dist/cli.js`;
  const calls = { registrations: [] as string[], configure: [] as string[], warnings: [] as string[], errors: [] as string[] };
  const io: Io = {
    locateCodex: () => codexDir,
    listProcesses: () => [],
    runCodex: args => {
      if (args[0] === "marketplace" && args[1] === "list") {
        return JSON.stringify({ marketplaces: [{ name: "tokenplan", root }] });
      }
      if (args[0] === "add") {
        const manifestText = readFileSync(join(root, native(`${PLUGIN_REL}/.codex-plugin/plugin.json`)), "utf8");
        const version = (JSON.parse(manifestText) as { version: string }).version;
        calls.registrations.push(version);
        return JSON.stringify({ pluginId: SELECTOR, version, installedPath: join(root, native(PLUGIN_REL)) });
      }
      return "";
    },
    configure: action => {
      calls.configure.push(action);
      return 0;
    },
    warn: message => calls.warnings.push(message),
    error: message => calls.errors.push(message),
  };
  return { base, root, stage, home, codexDir, oldFiles, newFiles, oldManifest, marker, cliRel, cliFile: join(root, native(cliRel)), io, calls };
}

const options = (ctx: Fixture, stageDir: string) => ({
  stageDir,
  env: { CODEX_HOME: ctx.home, SystemRoot: "C:\\Windows" },
  io: ctx.io,
});

function readMarker(ctx: Fixture) {
  return JSON.parse(readFileSync(ctx.marker, "utf8")) as {
    home: string;
    phase: string;
    files: Array<{ path: string; hash: string; inno?: boolean }>;
    rollback?: {
      dir: string;
      previousVersion: string;
      needsRegister: boolean;
      changes: Array<{ path: string; oldHash: string | null; newHash: string }>;
    };
  };
}

const automaticArgs = (ctx: Fixture, before = "1.0.0", after = "1.1.0", command = "upgrade") =>
  [command, ctx.root, "auto", before, after];

// РИСК: регистрация Codex и процесс настройки заменены двойниками. Проверяем
// журнал, замену настоящих файлов и повторный запуск с тем же номером версии.
test("automatic upgrade requires the exact active version and commits only once", t => {
  const ctx = fixture(t);
  const opts = options(ctx, ctx.stage);
  const initial = readFileSync(ctx.marker);
  assert.equal(main(automaticArgs(ctx, "1.0.0", "1.1.0", "check-auto"), opts), 0);
  assert.deepEqual(readFileSync(ctx.marker), initial);
  assert.deepEqual(ctx.calls.registrations, []);
  let observed: Parameters<Io["configure"]>[1] | undefined;
  ctx.io.configure = (_, info) => { observed = info; return 0; };
  assert.equal(main(automaticArgs(ctx), opts), 0);
  assert.equal(observed?.automatic?.previous, "1.0.0");
  assert.equal(observed?.automatic?.hudHash, hashText("hud-binary"));
  assert.equal(observed?.automatic?.shimHash, hashText("shim-binary"));
  assert.equal(observed?.interactive, false);
  assert.equal(observed?.connected, true);
  assert.equal(readMarker(ctx).phase, "active");
  assert.equal(readFileSync(ctx.cliFile, "utf8"), "new-cli");
  const upgraded = readFileSync(ctx.marker);
  assert.equal(main(automaticArgs(ctx), opts), 1);
  assert.deepEqual(readFileSync(ctx.marker), upgraded);
  assert.deepEqual(ctx.calls.registrations, ["1.1.0"]);
});

test("the 1.5.6 active journal permits the next stable minor release", t => {
  const ctx = fixture(t);
  const previous = packageFiles("1.5.6", "previous");
  put(ctx.root, previous);
  put(ctx.stage, packageFiles("1.6.0", "candidate"));
  writeFileSync(ctx.marker, JSON.stringify({ home: ctx.home, phase: "active", files: manifest(ctx.root, previous) }));
  const args = automaticArgs(ctx, "1.5.6", "1.6.0");
  assert.equal(main(args, options(ctx, ctx.stage)), 0);
  assert.equal(readMarker(ctx).phase, "active");
  assert.deepEqual(ctx.calls.registrations, ["1.6.0"]);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), "candidate");
});

test("automatic upgrade rejects fresh install, interrupted journal, missing files, tampering, replay and downgrade", t => {
  for (const reason of ["absent", "connecting", "rollback", "applying", "market", "files", "missing", "foreign",
    "incomplete", "version", "package", "same", "older", "invalid", "oversize", "leading-zero"]) {
    const ctx = fixture(t);
    const record = readMarker(ctx);
    let args = automaticArgs(ctx);
    if (reason === "absent") unlinkSync(ctx.marker);
    else if (reason === "missing") unlinkSync(ctx.cliFile);
    else if (reason === "foreign") writeFileSync(ctx.cliFile, "other");
    else if (reason === "incomplete") {
      record.files = record.files.filter(file => file.path !== native(ctx.cliRel));
      writeFileSync(ctx.marker, JSON.stringify(record));
    } else if (reason === "version") args = automaticArgs(ctx, "1.0.9");
    else if (reason === "package") args = automaticArgs(ctx, "1.0.0", "1.2.0");
    else if (["same", "older", "invalid", "oversize", "leading-zero"].includes(reason)) {
      const after = ({ same: "1.0.0", older: "0.9.9", invalid: "2.0.0-rc.1", oversize: "1000000.1.1", "leading-zero": "02.0.0" } as Record<string, string>)[reason]!;
      put(ctx.stage, packageFiles(after, "other"));
      args = automaticArgs(ctx, "1.0.0", after);
    } else writeFileSync(ctx.marker, JSON.stringify({ ...record, phase: reason }));
    const prior = existsSync(ctx.marker) ? readFileSync(ctx.marker) : null;
    const cli = existsSync(ctx.cliFile) ? readFileSync(ctx.cliFile) : null;
    assert.equal(main(args, options(ctx, ctx.stage)), 1, reason);
    assert.deepEqual(ctx.calls.configure, []);
    assert.deepEqual(ctx.calls.registrations, []);
    assert.deepEqual(existsSync(ctx.marker) ? readFileSync(ctx.marker) : null, prior);
    assert.deepEqual(existsSync(ctx.cliFile) ? readFileSync(ctx.cliFile) : null, cli);
  }
});

test("automatic upgrade rechecks Desktop after staging and registration and restores the original package", t => {
  for (const openedAt of [1, 2, 3, 4]) {
    const ctx = fixture(t);
    let checks = 0;
    ctx.io.listProcesses = () => ++checks === openedAt ? [{ name: "Codex", path: join(ctx.codexDir, "Codex.exe") }] : [];
    assert.equal(main(automaticArgs(ctx), options(ctx, ctx.stage)), 1);
    assert.equal(readFileSync(ctx.cliFile, "utf8"), "old-cli");
    assert.equal(readMarker(ctx).phase, "active");
    assert.deepEqual(ctx.calls.registrations, openedAt === 4 ? ["1.1.0", "1.0.0"] : []);
    assert.deepEqual(ctx.calls.configure, []);
    assert.equal(existsSync(join(ctx.root, PLUGIN_REL, "dist/release.txt")), false);
  }
});

// РИСК: переключение панели происходит на файле временного профиля.
// Прерывание процесса и открытие Desktop задаются на границе configure.
for (const cause of ["child interrupted", "Desktop opened", "restore interrupted", "unverified restore"]) {
  test(`automatic upgrade verifies local activation after ${cause}`, t => {
    const ctx = fixture(t);
    const installed = join(ctx.home, "tokenplan", "hud", "codex-hud.exe");
    put(ctx.stage, { [`${PLUGIN_REL}/dist/hud/codex-hud.exe`]: "new-hud" });
    const phases: string[] = [];
    let running = false;
    ctx.io.listProcesses = () => running ? [{ name: "Codex", path: join(ctx.codexDir, "Codex.exe") }] : [];
    ctx.io.configure = (_, info) => {
      const auto = info.automatic;
      if (!auto) return 1;
      if (auto.restore) {
        phases.push("restore");
        if (cause === "restore interrupted") return null;
        if (cause !== "unverified restore") writeFileSync(installed, readFileSync(auto.priorHud));
        return 0;
      }
      phases.push("activate");
      writeFileSync(installed, "new-hud");
      running = cause === "Desktop opened";
      return running ? 0 : null;
    };
    const opts = options(ctx, ctx.stage);
    assert.equal(main(automaticArgs(ctx), opts), 1);
    assert.deepEqual(phases, ["activate", "restore"]);
    const state = readMarker(ctx);
    if (cause === "child interrupted" || cause === "Desktop opened") {
      assert.equal(state.phase, "active");
      assert.equal(readFileSync(installed, "utf8"), "hud-binary");
      assert.equal(readFileSync(ctx.cliFile, "utf8"), "old-cli");
      assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_STATE=RESTORED$/m);
      assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.0.0"]);
    } else {
      assert.equal(state.phase, "applying");
      assert.equal(readFileSync(ctx.cliFile, "utf8"), "new-cli");
      assert.ok(existsSync(join(ctx.root, state.rollback!.dir)));
      assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
      assert.doesNotMatch(ctx.calls.errors[0]!, /TOKENPLAN_STATE=RESTORED/);
      assert.equal(main(automaticArgs(ctx), opts), 1);
      ctx.io.configure = () => 0;
      assert.equal(main(["upgrade", ctx.root], opts), 0);
      assert.equal(readMarker(ctx).phase, "active");
      assert.equal(existsSync(join(ctx.root, state.rollback!.dir)), false);
    }
  });
}

test("automatic upgrade rolls back package and native binaries without interactive setup on journal failure", t => {
  const ctx = fixture(t);
  put(ctx.stage, { [`${PLUGIN_REL}/dist/hud/codex-hud.exe`]: "candidate-hud" });
  const held = join(ctx.base, "active.json");
  const phases: boolean[] = [];
  ctx.io.configure = (_, info) => {
    const auto = info.automatic;
    if (!auto || info.interactive || readFileSync(auto.priorHud, "utf8") !== "hud-binary") return 1;
    phases.push(Boolean(auto.restore));
    // РИСК: временная блокировка журнала до отката имитируется каталогом.
    if (!auto.restore) { renameSync(ctx.marker, held); mkdirSync(ctx.marker); }
    else { rmdirSync(ctx.marker); renameSync(held, ctx.marker); }
    return 0;
  };
  assert.equal(main(automaticArgs(ctx), options(ctx, ctx.stage)), 1);
  assert.deepEqual(phases, [false, true]);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), "old-cli");
  assert.equal(readFileSync(join(ctx.root, PLUGIN_REL, "dist/hud/codex-hud.exe"), "utf8"), "hud-binary");
  assert.equal(readMarker(ctx).phase, "active");
  assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.0.0"]);
  assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_STATE=RESTORED$/m);
});

function makePending(ctx: Fixture) {
  const backupName = ".rollback-fixture";
  const backup = join(ctx.root, backupName);
  mkdirSync(backup);
  writeFileSync(join(backup, "0"), ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]!);
  const oldHash = hashText(ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]!);
  const newHash = hashText(ctx.newFiles[`${PLUGIN_REL}/dist/cli.js`]!);
  writeFileSync(ctx.cliFile, ctx.newFiles[`${PLUGIN_REL}/dist/cli.js`]!);
  const marker = {
    home: ctx.home,
    phase: "rollback",
    files: ctx.oldManifest,
    rollback: {
      dir: backupName,
      previousVersion: "1.0.0",
      needsRegister: false,
      changes: [{ path: native(ctx.cliRel), oldHash, newHash }],
    },
  };
  writeFileSync(ctx.marker, JSON.stringify(marker));
  return { marker: JSON.stringify(marker), backup, oldHash, newHash };
}

// РИСК: процесс Codex и пути его пакета смоделированы строками; реальные окна и процессы не опрашиваются.
test("the auto-start sandbox service in session zero does not mean Codex Desktop is open", () => {
  const root = "C:\\WindowsApps\\OpenAI.Codex_example";
  const service = { name: "codex-windows-sandbox-service", path: root + "\\app\\resources\\codex-windows-sandbox-service.exe", sessionId: 0 };
  assert.deepEqual(matchingCodexProcesses(root, [service]), []);
  assert.deepEqual(matchingCodexProcesses(root, [service, { name: "Codex", path: root + "\\app\\Codex.exe", sessionId: 1 }]), ["Codex"]);
  assert.deepEqual(matchingCodexProcesses(root, [{ ...service, sessionId: 1 }]), [service.name]);
  assert.deepEqual(matchingCodexProcesses(root, [{ ...service, path: root + "\\app\\other.exe" }]), [service.name]);
});

test("only ChatGPT.exe and Codex.exe inside OpenAI.Codex count as running Codex", () => {
  const packageRoot = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__abc";
  const foreign = "C:\\Users\\owner\\AppData\\Local\\Programs\\ChatGPT\\ChatGPT.exe";
  assert.deepEqual(matchingCodexProcesses(packageRoot, [
    { name: "ChatGPT", path: `${packageRoot}\\app\\ChatGPT.exe` },
    { name: "Codex", path: `${packageRoot}\\app\\resources\\codex.exe` },
    { name: "ChatGPT", path: foreign },
    { name: "ChatGPT", path: `${packageRoot}2\\app\\ChatGPT.exe` },
    { name: "ChatGPT", path: `${packageRoot.toLowerCase()}\\app\\ChatGPT.exe` },
  ]), ["ChatGPT", "Codex"]);
  assert.deepEqual(matchingCodexProcesses(packageRoot, [{ name: "ChatGPT", path: foreign }]), []);
});

// РИСК: список процессов подменён, запрос выхода к Windows не отправляется.
test("only an interactive check identifies the unique verified Desktop process for Restart Manager", t => {
  const ctx = fixture(t);
  const emitted: string[] = [];
  ctx.io.desktopTarget = value => emitted.push(value);
  const root = { name: "ChatGPT", path: join(ctx.codexDir,"app","ChatGPT.exe"), sessionId: 1,
    desktopPid: 321, created: "132585593964738729" };
  const renderer = { name: "ChatGPT", path: root.path, sessionId: 1 };
  const foreign = { ...root, path: join(ctx.codexDir + ".old","app","ChatGPT.exe") };
  const cli = { ...root, name: "codex", path: join(ctx.codexDir,"app","resources","codex.exe") };
  ctx.io.listProcesses = () => [foreign, root, renderer, cli];
  assert.equal(main(["check"], options(ctx,ctx.stage)), 1);
  assert.equal(main(automaticArgs(ctx), options(ctx,ctx.stage)), 1);
  assert.deepEqual(emitted, []);
  assert.equal(main(["check","interactive"], options(ctx,ctx.stage)), 1);
  const check = (pid: number) => [pid, Number(BigInt.asIntN(32, BigInt(root.created))), Number(BigInt(root.created) >> 32n)].join(":");
  assert.deepEqual(emitted,[check(321)]);
  const codex = {...root, name:"codex", path: join(ctx.codexDir,"app","Codex.exe"), desktopPid: 410};
  ctx.io.listProcesses = () => [codex];
  assert.equal(main(["check","interactive"], options(ctx,ctx.stage)), 1);
  assert.deepEqual(emitted,[check(321),check(410)]);
  for (const refused of [[renderer], [cli], [root, codex], [{...root,sessionId:0}], [{...root,created:"NaN"}]]) {
    ctx.io.listProcesses = () => refused;
    assert.equal(main(["check","interactive"], options(ctx,ctx.stage)), 1);
    assert.equal(emitted.length, 2);
  }
  ctx.io.listProcesses = () => [foreign];
  assert.equal(main(["check","interactive"], options(ctx,ctx.stage)), 0);
  assert.equal(emitted.length, 2);
});

test("a missing AppX package and a denied process query stop setup with distinct states", t => {
  const ctx = fixture(t);
  const opts = options(ctx,ctx.stage);
  const before = readFileSync(ctx.marker);
  ctx.io.desktopTarget = () => assert.fail("unverified process selected");
  ctx.io.locateCodex = () => "";
  assert.equal(main(["check","interactive"],opts), 2);
  ctx.io.locateCodex = () => { throw Error("unavailable"); };
  assert.equal(main(["check","interactive"],opts), 3);
  ctx.io.locateCodex = () => ctx.codexDir;
  ctx.io.listProcesses = () => { throw Error("denied"); };
  assert.equal(main(["check","interactive"],opts), 3);
  assert.equal(main(["upgrade",ctx.root,"interactive"],opts), 1);
  assert.deepEqual(ctx.calls.configure, []);
  assert.deepEqual(readFileSync(ctx.marker), before);
});

// РИСК: тестовая копия node проверяет реальный опрос Windows, но не закрытие UI Codex.
test("Windows process probe distinguishes a tray process from an Electron helper", {skip: process.platform !== "win32"}, async t => {
  const ctx = fixture(t);
  const {copyFileSync, realpathSync} = await import("node:fs");
  // AppX supplies an absolute package location. TEMP on hosted Windows may
  // use a short user directory alias while Get-Process reports the long path.
  const packageRoot = realpathSync.native(ctx.codexDir);
  const exe = join(packageRoot, "app", "ChatGPT.exe");
  copyFileSync(process.execPath, exe);
  const idle = "process.stdin.once('data',()=>process.exit(0));setTimeout(()=>process.exit(1),45000);process.stdout.write('ready')";
  const target = spawn(exe, ["-e", idle], {windowsHide:true});
  const helper = spawn(exe, ["-e", idle, "--", "--type=renderer"], {windowsHide:true});
  const emitted: string[] = [];
  const opts = { stageDir:ctx.stage, env:process.env,
    io:{ locateCodex:()=>packageRoot, desktopTarget:(id:string)=>emitted.push(id) } };
  try {
    await Promise.all([target, helper].map(async child => {
      const [ready] = await once(child.stdout, "data", {signal: AbortSignal.timeout(15000)});
      assert.equal(ready.toString(), "ready");
    }));
    const ps = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const raw = execFileSync(ps, ["-NoProfile", "-Command",
      "(Get-Process -Id $PID).SessionId"], {encoding:"utf8", windowsHide:true}).trim();
    assert.match(raw, /^\d+$/);
    const session = Number(raw);
    t.diagnostic('Windows process probe: session=' + session + ' canonicalized TEMP=' + (packageRoot !== ctx.codexDir));
    assert.equal(main(["check","interactive"],opts), 1);
    // Session 0 is a noninteractive service. It must block replacement but
    // must never be selected for a Restart Manager shutdown.
    if (session === 0) {
      assert.deepEqual(emitted, []);
    } else {
      assert.equal(emitted.length, 1);
      assert.equal(Number(emitted[0]!.split(":")[0]), target.pid);
    }
    assert.equal(target.exitCode,null);
    assert.equal(helper.exitCode,null);
  } finally {
    await Promise.all([target, helper].map(async child => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end("done");
      await exited;
    }));
  }
});

// РИСК: домашняя папка настоящая, регистрацию и вход выполняют двойники.
test("first installation prepares an unopened Desktop profile before the first CLI call", t => {
  const ctx = fixture(t);
  const fresh = join(ctx.base,"unopened");
  unlinkSync(ctx.marker);
  const run = ctx.io.runCodex;
  ctx.io.runCodex = args => {
    if (args[0] === "marketplace" && args[1] === "list") {
      assert.deepEqual(readdirSync(fresh), []);
      return '{"marketplaces":[]}';
    }
    return run(args);
  };
  const opts = options(ctx,ctx.root);
  opts.env.CODEX_HOME = fresh;
  assert.equal(main(["check", "interactive"],opts), 0);
  assert.equal(existsSync(fresh),false);
  assert.equal(main(["install",ctx.root,"interactive"],opts),0,ctx.calls.errors.join(";"));
  assert.equal(readMarker(ctx).phase,"active");
  assert.equal(readMarker(ctx).home,fresh);
  assert.equal(existsSync(join(fresh,"auth.json")),false);
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("upgrade restores files from verified backup on retry after incomplete rollback", t => {
  const ctx = fixture(t);
  const oldCli = ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]!;
  const newCli = ctx.newFiles[`${PLUGIN_REL}/dist/cli.js`]!;
  const added = join(ctx.root, native(`${PLUGIN_REL}/dist/release.txt`));
  let sabotage = true;
  ctx.io.configure = action => {
    ctx.calls.configure.push(action);
    if (action === "install" && sabotage) {
      sabotage = false;
      unlinkSync(ctx.cliFile);
      mkdirSync(ctx.cliFile);
      return 1;
    }
    return 0;
  };

  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /продолжит восстановление из резервной копии/);
  const pending = readMarker(ctx);
  assert.equal(pending.phase, "rollback");
  assert.ok(pending.rollback, "pending rollback journal must survive a failed recovery");
  assert.deepEqual(pending.rollback.changes.map(change => change.path).sort(), [native(`${PLUGIN_REL}/.codex-plugin/plugin.json`), native(ctx.cliRel), native(`${PLUGIN_REL}/dist/release.txt`)].sort());
  assert.equal(readFileSync(join(ctx.root, pending.rollback.dir, "0"), "utf8").length > 0, true);
  assert.deepEqual(ctx.calls.registrations, ["1.1.0"]);
  assert.ok(existsSync(added), "new file stays until rollback can actually restore the old version");

  // Remove the obstruction and put back the new-version file the interrupted update had written.
  rmSync(ctx.cliFile, { recursive: true, force: true });
  writeFileSync(ctx.cliFile, newCli);
  assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), newCli);
  assert.equal(readFileSync(added, "utf8"), "added-new");
  assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.0.0", "1.1.0"]);
  const active = readMarker(ctx);
  assert.equal(active.phase, "active");
  assert.equal(active.rollback, undefined);
  assert.equal(JSON.parse(readFileSync(join(ctx.root, native(`${PLUGIN_REL}/.codex-plugin/plugin.json`)), "utf8")).version, "1.1.0");
  assert.deepEqual(readdirSync(ctx.root).filter(name => name.startsWith(".rollback-")), []);
  assert.ok(oldCli !== newCli);
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("pending retry verifies backup and path ownership before writing anything", t => {
  const ctx = fixture(t);
  const original = makePending(ctx);
  const victim = join(ctx.base, "foreign.txt");
  writeFileSync(victim, "keep-foreign");
  const newCli = ctx.newFiles[`${PLUGIN_REL}/dist/cli.js`]!;

  const badPath = JSON.parse(original.marker) as ReturnType<typeof readMarker>;
  badPath.rollback!.changes[0]!.path = native(`../foreign.txt`);
  writeFileSync(ctx.marker, JSON.stringify(badPath));
  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /Недопустимый путь/);
  assert.equal(readFileSync(victim, "utf8"), "keep-foreign");
  assert.equal(readFileSync(ctx.cliFile, "utf8"), newCli);
  assert.deepEqual(ctx.calls.registrations, []);

  const corrupt = JSON.parse(original.marker) as ReturnType<typeof readMarker>;
  writeFileSync(ctx.marker, JSON.stringify(corrupt));
  writeFileSync(join(original.backup, "0"), "corrupt-backup");
  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /Резервная копия обновления Tokenplan повреждена/);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), newCli);
  assert.equal(readFileSync(victim, "utf8"), "keep-foreign");
  assert.equal(readMarker(ctx).phase, "rollback");

  const linked = JSON.parse(original.marker) as ReturnType<typeof readMarker>;
  rmSync(original.backup, { recursive: true, force: true });
  const foreignBackup = join(ctx.base, "foreign-backup");
  mkdirSync(foreignBackup);
  writeFileSync(join(foreignBackup, "0"), ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]!);
  symlinkSync(foreignBackup, original.backup, "junction");
  writeFileSync(ctx.marker, JSON.stringify(linked));
  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /Резервная копия обновления Tokenplan отсутствует или заменена/);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), newCli);
  assert.equal(readMarker(ctx).phase, "rollback");
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("pending phase only permits upgrade recovery, not install or uninstall side effects", t => {
  const ctx = fixture(t);
  const original = makePending(ctx);
  const beforeMarker = readFileSync(ctx.marker);
  const beforeCli = readFileSync(ctx.cliFile);
  for (const command of ["install", "uninstall"] as const) {
    assert.equal(main([command], options(ctx, ctx.root)), 1);
    assert.match(ctx.calls.errors.at(-1)!, /Обновление Tokenplan не завершено/);
    assert.match(ctx.calls.errors.at(-1)!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
    assert.ok(readFileSync(ctx.marker).equals(beforeMarker));
    assert.ok(readFileSync(ctx.cliFile).equals(beforeCli));
    assert.deepEqual(ctx.calls.configure, []);
    assert.deepEqual(ctx.calls.registrations, []);
  }
  assert.equal(JSON.parse(original.marker).phase, "rollback");
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("failed rollback registration stays retryable and never exposes raw CLI output", t => {
  const ctx = fixture(t);
  let failOld = true;
  const baseRun = ctx.io.runCodex;
  ctx.io.runCodex = args => {
    if (args[0] === "add") {
      const manifestText = readFileSync(join(ctx.root, native(`${PLUGIN_REL}/.codex-plugin/plugin.json`)), "utf8");
      const version = (JSON.parse(manifestText) as { version: string }).version;
      if (version === "1.0.0" && failOld) {
        failOld = false;
        throw Error("SECRET_SERVER_BODY_CLI_OUTPUT");
      }
    }
    return baseRun(args);
  };
  ctx.io.configure = action => {
    ctx.calls.configure.push(action);
    return ctx.calls.configure.length === 1 ? 1 : 0;
  };

  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
  assert.equal(ctx.calls.errors.length, 1);
  assert.match(ctx.calls.errors[0]!, /продолжит восстановление из резервной копии/);
  assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_SETUP=ROLLBACK_FAILED$/m);
  assert.doesNotMatch(ctx.calls.errors[0]!, /TOKENPLAN_STATE=RESTORED/);
  assert.doesNotMatch(ctx.calls.errors[0]!, /SECRET_SERVER_BODY_CLI_OUTPUT/);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]);
  assert.equal(readMarker(ctx).phase, "rollback");
  const backupName = readMarker(ctx).rollback!.dir;
  assert.ok(existsSync(join(ctx.root, backupName)));

  ctx.calls.errors.length = 0;
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.deepEqual(ctx.calls.errors, []);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), ctx.newFiles[`${PLUGIN_REL}/dist/cli.js`]);
  assert.equal(readMarker(ctx).phase, "active");
  assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.0.0", "1.1.0"]);
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("successful rollback recovery does not hide a failed new upgrade as success", t => {
  const ctx = fixture(t);
  makePending(ctx);
  ctx.io.configure = action => {
    ctx.calls.configure.push(action);
    return 1;
  };
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]);
  const active = readMarker(ctx);
  assert.equal(active.phase, "active");
  assert.equal(active.rollback, undefined);
  assert.deepEqual(readdirSync(ctx.root).filter(name => name.startsWith(".rollback-")), []);
  assert.equal(ctx.calls.errors.length, 1);
  assert.match(ctx.calls.errors[0]!, /Предыдущая версия Tokenplan восстановлена/);
  assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_STATE=RESTORED$/m);
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("running Codex blocks install/upgrade/uninstall before changes; foreign ChatGPT does not", t => {
  const ctx = fixture(t);
  const beforeMarker = readFileSync(ctx.marker);
  const beforeCli = readFileSync(ctx.cliFile);
  ctx.io.listProcesses = () => [{ name: "ChatGPT", path: join(ctx.codexDir, "app", "ChatGPT.exe") }];

  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /Codex Desktop запущен \(ChatGPT\).*закройте Codex Desktop.*повторите обновление/);
  assert.ok(readFileSync(ctx.marker).equals(beforeMarker));
  assert.ok(readFileSync(ctx.cliFile).equals(beforeCli));
  assert.deepEqual(ctx.calls.registrations, []);
  assert.deepEqual(ctx.calls.configure, []);
  assert.deepEqual(readdirSync(ctx.root).filter(name => name.startsWith(".rollback-")), []);

  assert.throws(() => runSetup(["uninstall"], options(ctx, ctx.root)), /Codex Desktop запущен \(ChatGPT\).*повторите удаление/);
  assert.deepEqual(ctx.calls.configure, []);
  assert.ok(readFileSync(ctx.marker).equals(beforeMarker));

  assert.equal(main(["check"], options(ctx, ctx.root)), 1);
  ctx.calls.errors.length = 0;
  ctx.io.listProcesses = () => [{ name: "ChatGPT", path: join(ctx.base, "OtherChatGPT", "ChatGPT.exe") }];
  assert.equal(main(["check"], options(ctx, ctx.root)), 0);
  assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.equal(readMarker(ctx).phase, "active");
  assert.equal(JSON.parse(readFileSync(join(ctx.root, native(`${PLUGIN_REL}/.codex-plugin/plugin.json`)), "utf8")).version, "1.1.0");
});

// РИСК: PowerShell, Codex CLI и CLI Tokenplan заменены функциями io; файлы и журнал настоящие во временной папке.
test("upgrade diagnostics drop server responses and include a concrete retry instruction", t => {
  const ctx = fixture(t);
  ctx.io.runCodex = () => "not-json SECRET_SERVER_BODY";
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
  assert.equal(ctx.calls.errors.length, 1);
  assert.match(ctx.calls.errors[0]!, /Codex Desktop вернул неожиданный/);
  assert.match(ctx.calls.errors[0]!, /Закройте Codex Desktop/);
  assert.doesNotMatch(ctx.calls.errors[0]!, /SECRET_SERVER_BODY/);
  assert.equal(readMarker(ctx).phase, "active");
  assert.equal(readFileSync(ctx.cliFile, "utf8"), ctx.oldFiles[`${PLUGIN_REL}/dist/cli.js`]);
});

// РИСК: журнал реальный, незавершённое удаление и процессы Codex смоделированы.
test("an interrupted uninstall cannot be converted into an active upgrade", t => {
  const ctx = fixture(t);
  const record = readMarker(ctx);
  for (const phase of ["profile", "plugin", "market", "files"]) {
    const text = JSON.stringify({ ...record, phase });
    writeFileSync(ctx.marker, text);
    for (const command of ["install", "upgrade"]) {
      assert.equal(main([command, ctx.root], options(ctx, command === "upgrade" ? ctx.stage : ctx.root)), 1);
      assert.match(ctx.calls.errors.at(-1)!, /завершите удаление/i);
      assert.match(ctx.calls.errors.at(-1)!, /^TOKENPLAN_SETUP=FINISH_UNINSTALL$/m);
      assert.equal(readFileSync(ctx.marker, "utf8"), text);
      assert.deepEqual(ctx.calls.registrations, []);
      assert.deepEqual(ctx.calls.configure, []);
    }
  }
});

// РИСК: CLI заменён функцией, проверяется реальный путь и содержимое переданного ей пакета.
test("upgrade configures the copied plugin using the installed runtime rather than the temporary directory", t => {
  const ctx = fixture(t);
  let observed: Parameters<Io["configure"]>[1] | undefined;
  ctx.io.configure = (_, info) => {
    observed = info;
    return readFileSync(info.cli, "utf8") === "new-cli" ? 0 : 1;
  };
  assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.deepEqual(observed, { root: ctx.root, cli: ctx.cliFile, runtime: join(ctx.root, "runtime", "node.exe"), connected: true, interactive: false });
});

// РИСК: реальную копию в кэше Codex заменяет тестовый каталог, клики в мастере не выполняются.
test("interactive upgrade checks the newly installed manifest and icon before touching the session", t => {
  const icon = PLUGIN_REL + "/assets/icon.png";
  const manifest = PLUGIN_REL + "/.codex-plugin/plugin.json";
  for (const stale of [manifest, icon, null]) {
    const ctx = fixture(t);
    const cache = join(ctx.base, "cache");
    const profile = join(ctx.home, "tokenplan.config.toml");
    const session = join(ctx.home, "tokenplan/credential.json");
    put(ctx.home, { "tokenplan.config.toml": "old-profile", "tokenplan/credential.json": "old-session" });
    put(ctx.stage, { [icon]: "new-icon" });
    put(cache, { ...ctx.newFiles, [icon]: "new-icon", ...(stale && { [stale]: "old-data" }) });
    const run = ctx.io.runCodex;
    ctx.io.runCodex = args => {
      const output = run(args);
      if (args[0] !== "add") return output;
      const result = JSON.parse(output);
      if (result.version === "1.1.0") result.installedPath = join(cache, native(PLUGIN_REL));
      return JSON.stringify(result);
    };
    ctx.io.configure = (action, info) => {
      ctx.calls.configure.push(action);
      return info.connected && info.interactive ? 0 : 1;
    };
    assert.equal(main(["upgrade", ctx.root, "interactive"], options(ctx, ctx.stage)), stale ? 1 : 0);
    assert.deepEqual(ctx.calls.configure, stale ? [] : ["install"]);
    assert.deepEqual(ctx.calls.registrations, stale ? ["1.1.0", "1.0.0"] : ["1.1.0"]);
    assert.equal(readMarker(ctx).phase, "active");
    assert.equal(readFileSync(join(ctx.root, native(manifest)), "utf8"), (stale ? ctx.oldFiles : ctx.newFiles)[manifest]);
    assert.equal(readFileSync(ctx.cliFile, "utf8"), stale ? "old-cli" : "new-cli");
    assert.equal(existsSync(join(ctx.root, native(icon))), !stale);
    assert.equal(readFileSync(profile, "utf8"), "old-profile");
    assert.equal(readFileSync(session, "utf8"), "old-session");
  }
});

// РИСК: дочерний процесс после записи одного профиля смоделирован кодом
// выхода. Прерывание настоящего CLI отдельно проверяется с пакетом RC.
test("an abnormal CLI exit after replacing the profile must not roll back only the program", t => {
  for (const status of [1, 86]) {
    const ctx = fixture(t);
    const profile = join(ctx.home, "tokenplan.config.toml");
    writeFileSync(profile, "old-profile");
    ctx.io.configure = () => {
      writeFileSync(profile, "new-profile");
      return status;
    };
    assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
    assert.equal(readMarker(ctx).phase, "applying");
    assert.equal(readFileSync(ctx.cliFile, "utf8"), "new-cli");
    assert.match(ctx.calls.errors[0]!, /тот же установщик/);
    ctx.io.configure = () => 0;
    assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
    assert.equal(readMarker(ctx).phase, "active");
    assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.1.0"]);
  }
});

// РИСК: временная блокировка записи журнала смоделирована каталогом,
// а изменения профиля — одним файлом вместо запуска Codex Desktop.
test("a failed journal commit after configuration must not downgrade files underneath an updated profile", t => {
  const ctx = fixture(t);
  const held = join(ctx.base, "held.json"), profile = join(ctx.home, "profile-version");
  ctx.io.configure = () => {
    writeFileSync(profile, readFileSync(ctx.cliFile));
    renameSync(ctx.marker, held);
    mkdirSync(ctx.marker);
    return 0;
  };
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
  rmSync(ctx.marker, { recursive: true });
  renameSync(held, ctx.marker);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), readFileSync(profile, "utf8"));
  assert.deepEqual(ctx.calls.registrations, ["1.1.0"]);
  assert.doesNotMatch(ctx.calls.errors[0]!, /предыдущая версия Tokenplan восстановлена/i);
  assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
  assert.equal(main(["uninstall"], options(ctx, ctx.root)), 1);
  assert.match(ctx.calls.errors[1]!, /Обновление Tokenplan не завершено/);
  assert.match(ctx.calls.errors[1]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
  ctx.io.configure = () => 0;
  writeFileSync(ctx.cliFile, "unrelated edit");
  assert.throws(() => runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), /изменён/i);
  assert.equal(readFileSync(ctx.cliFile, "utf8"), "unrelated edit");
  assert.deepEqual(ctx.calls.registrations, ["1.1.0"]);
  writeFileSync(ctx.cliFile, readFileSync(profile));
  assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.equal(readMarker(ctx).phase, "active");
  assert.deepEqual(ctx.calls.registrations, ["1.1.0", "1.1.0"]);
  assert.deepEqual(readdirSync(ctx.root).filter(name => name.startsWith(".rollback-")), []);
});

function firstInstall(t: TestContext) {
  const ctx = fixture(t);
  unlinkSync(ctx.marker);
  put(ctx.root, ctx.newFiles);
  const commands: string[][] = [];
  const run = ctx.io.runCodex;
  let registered = false;
  ctx.io.runCodex = args => {
    commands.push(args);
    if (args[0] === "marketplace") {
      if (args[1] === "list" && !registered) return JSON.stringify({ marketplaces: [] });
      if (args[1] !== "list") registered = args[1] === "add";
    }
    return run(args);
  };
  return { ctx, commands };
}

// РИСК: имитируем недоступность журнала в момент записи результата подключения.
test("first login journal failure directs the user to the same installer", t => {
  const { ctx } = firstInstall(t);
  const held = join(ctx.base, "held.json");
  ctx.io.configure = () => {
    renameSync(ctx.marker, held);
    mkdirSync(ctx.marker);
    return 0;
  };
  assert.equal(main(["install", ctx.stage], options(ctx, ctx.root)), 1);
  assert.equal(JSON.parse(readFileSync(held, "utf8")).phase, "connecting");
  assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
  rmdirSync(ctx.marker);
  renameSync(held, ctx.marker);
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 1);
  assert.equal(JSON.parse(readFileSync(held, "utf8")).phase, "connecting");
  assert.match(ctx.calls.errors[1]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
});

// РИСК: воспроизводим состояние файлов после прерывания CLI. Сам CLI
// с прерыванием после замены профиля проверяется в integration.test.ts.
test("first install retains the journal if the CLI exits after writing the credential or profile", t => {
  for (const step of ["credential", "profile", "reused-key"]) {
    const { ctx, commands } = firstInstall(t);
    const key = join(ctx.home, "tokenplan/credential.json");
    const profile = join(ctx.home, "tokenplan.config.toml");
    if (step === "reused-key") put(ctx.home, { "tokenplan/credential.json": "fixture" });
    writeFileSync(profile, "original");
    ctx.io.configure = () => {
      put(ctx.home, { "tokenplan/credential.json": "fixture" });
      if (step !== "credential") put(ctx.home, {
        "tokenplan.config.toml.bak": "original", "tokenplan.config.toml": "prepared",
      });
      return 86;
    };
    assert.equal(main(["install", ctx.stage], options(ctx, ctx.root)), 1);
    assert.ok(existsSync(ctx.marker), `lost installation record after ${step}`);
    assert.equal(readMarker(ctx).phase, "connecting");
    assert.match(ctx.calls.errors[0]!, /тот же установщик/);
    assert.match(ctx.calls.errors[0]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
    assert.equal(main(["uninstall"], options(ctx, ctx.root)), 1);
    assert.match(ctx.calls.errors[1]!, /перед удалением/);
    assert.match(ctx.calls.errors[1]!, /^TOKENPLAN_SETUP=RETRY_SAME$/m);
    assert.ok(!commands.some(args => args.includes("remove")));
    assert.equal(readFileSync(key, "utf8"), "fixture");
    assert.equal(readFileSync(profile, "utf8"), step === "credential" ? "original" : "prepared");
    ctx.io.configure = (action, { connected }) => {
      ctx.calls.configure.push(action);
      if (action === "install") {
        assert.equal(connected, false);
        if (step === "credential") writeFileSync(`${profile}.bak`, readFileSync(profile), { flag: "wx" });
        writeFileSync(profile, "active");
      } else {
        assert.equal(connected, true);
        writeFileSync(key, "revoked");
      }
      return 0;
    };
    assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
    assert.equal(readMarker(ctx).phase, "active");
    assert.equal(runSetup(["uninstall"], options(ctx, ctx.root)), 0);
    assert.deepEqual(ctx.calls.configure, ["install", "uninstall"]);
    assert.equal(readFileSync(profile, "utf8"), "original");
    assert.ok(!existsSync(key) && !existsSync(ctx.marker));
  }
});

// РИСК: отклонённый вход до записи файлов моделируется кодом завершения CLI.
test("first install still rolls back rejected login without changing a preexisting profile", t => {
  const { ctx, commands } = firstInstall(t);
  put(ctx.home, { "tokenplan.config.toml": "original", "tokenplan/credential.json": "existing" });
  ctx.io.configure = () => 21;
  assert.equal(main(["install", ctx.stage], options(ctx, ctx.root)), 21);
  assert.ok(!existsSync(ctx.marker));
  assert.deepEqual(commands.slice(-2), [["remove", SELECTOR], ["marketplace", "remove", "tokenplan"]]);
  assert.equal(readFileSync(join(ctx.home, "tokenplan.config.toml"), "utf8"), "original");
  assert.equal(readFileSync(join(ctx.home, "tokenplan/credential.json"), "utf8"), "existing");
});

// РИСК: возвращаем снимок журнала для случая остановки самого установщика
// до выдачи ключа. Установка с ошибкой дочернего CLI проверяется отдельно.
test("interrupted setup before a browser reply can be retried or removed", t => {
  const ctx = fixture(t);
  unlinkSync(ctx.marker);
  put(ctx.root, ctx.newFiles);
  let interrupted = "";
  ctx.io.configure = () => {
    interrupted = readFileSync(ctx.marker, "utf8");
    return 1;
  };
  assert.equal(main(["install", ctx.stage], options(ctx, ctx.root)), 1);
  assert.ok(interrupted);
  writeFileSync(ctx.marker, interrupted);
  ctx.io.configure = () => 21;
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 21);
  assert.equal(readMarker(ctx).phase, "connecting");
  ctx.io.configure = (action, { connected }) => {
    ctx.calls.configure.push(action);
    return connected ? 1 : 0;
  };
  assert.equal(main(["upgrade", ctx.root], options(ctx, ctx.stage)), 0, ctx.calls.errors.join(";"));
  assert.equal(readMarker(ctx).phase, "active");
  assert.deepEqual(ctx.calls.configure, ["install"]);
  writeFileSync(ctx.marker, interrupted);
  const commands: string[][] = [];
  const run = ctx.io.runCodex;
  ctx.io.runCodex = args => { commands.push(args); return run(args); };
  assert.equal(main(["uninstall"], options(ctx, ctx.root)), 0, ctx.calls.errors.join(";"));
  assert.deepEqual(ctx.calls.configure, ["install"]);
  assert.ok(commands.some(([verb]) => verb === "remove"));
  assert.ok(commands.some(([verb, op]) => verb === "marketplace" && op === "remove"));
  assert.ok(!existsSync(ctx.marker));
});

// РИСК: имитируем обрыв установки и файл, не созданный установщиком; Codex не запускается.
test("retry removes only verified rollback copies and leaves unrelated user data", t => {
  const ctx = fixture(t);
  const { backup } = makePending(ctx);
  const personal = join(backup, "personal.txt");
  writeFileSync(personal, "do not remove");
  assert.equal(runSetup(["upgrade", ctx.root], options(ctx, ctx.stage)), 0);
  assert.equal(readFileSync(personal, "utf8"), "do not remove");
  assert.equal(existsSync(join(backup, "0")), false);
});

// Проверяем кодировку и словарь сборки. Отрисовку самого мастера проверяют в Windows.
test("Inno prepares the updater directory outside the Desktop package before first launch", () => {
  const source = readFileSync(new URL("../scripts/tokenplan.iss", import.meta.url), "utf8");
  assert.match(source, /\[Dirs\]\s+Name: "\{localappdata\}\\TokenplanCodex\\updates"\s*(?:\r?\n|$)/);
});

test("Inno uses ASCII setup codes and local UTF-8 messages for non-Cyrillic Windows", () => {
  const file = readFileSync(new URL("../scripts/tokenplan.iss", import.meta.url));
  assert.equal(file.subarray(0, 3).toString("hex"), "efbbbf");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(file);
  assert.match(source, /WelcomeLabel2=.*сам закроет приложение/);
  assert.doesNotMatch(source, /WelcomeLabel2=.*закройте/i);
  assert.match(source, /открывайте Codex как обычно/i);
  assert.doesNotMatch(source, /отладк|«Codex с Tokenplan»|CreateShellLink|\[Icons\]|--open-desktop/i);
  assert.equal((source.match(/Codex с Tokenplan/g) ?? []).length, 1, "the old name is needed only for removal");
  const messages = new Map(Array.from(source.matchAll(/'(TOKENPLAN_(?:SETUP|STATE)=[A-Z_]+)' then\s+\w+ := '([^']+)'/g),
    ([, code, message]) => [code!, message!]));
  for (const code of ["TOKENPLAN_SETUP=CONNECT_FAILED", "TOKENPLAN_SETUP=DEVICE_INACTIVE", "TOKENPLAN_STATE=RESTORED",
    "TOKENPLAN_SETUP=BROWSER_FAILED", "TOKENPLAN_SETUP=LOGIN_DENIED", "TOKENPLAN_SETUP=LOGIN_EXPIRED",
    "TOKENPLAN_SETUP=DEVICE_LIMIT", "TOKENPLAN_SETUP=LOGIN_UNAVAILABLE", "TOKENPLAN_SETUP=DISCONNECT_FAILED"]) {
    assert.ok(messages.has(code), `missing localized message for ${code}`);
  }
  assert.match(messages.get("TOKENPLAN_SETUP=RETRY_SAME")!, /тот же установщик/);
  assert.match(messages.get("TOKENPLAN_SETUP=FINISH_UNINSTALL")!, /сначала завершите удаление/i);
  for (const [code, message] of messages) {
    assert.match(message, /[А-Яа-яЁё]{4}/u, code);
    assert.doesNotMatch(message, /\?\?|\uFFFD/u, code);
  }
});

test("Inno retires the previous launcher only after a successful operation and a complete digest match", () => {
  const source = readFileSync(new URL("../scripts/tokenplan.iss", import.meta.url), "utf8");
  const remove = source.slice(source.indexOf("procedure RemovePreviousShortcut"), source.indexOf("procedure CurStepChanged"));
  assert.match(remove, /RegQueryStringValue\(HKCU, ShortcutKey, 'TokenplanShortcutSHA256', Digest\)[\s\S]*?CompareText\(Digest, GetSHA256OfFile\(Link\)\) = 0[\s\S]*?DeleteFile\(Link\)/);
  assert.doesNotMatch(source, /RegWriteStringValue\(HKCU, ShortcutKey/);
  assert.match(source, /if Connected then RemovePreviousShortcut\(\);/);
  assert.match(source, /procedure CurUninstallStepChanged[\s\S]*?Abort;[\s\S]*?RemovePreviousShortcut\(\);/);
});

// РИСК: реальный CLI запускается из временной установки. Ответы панели и
// PowerShell заменены, чтобы не открывать окна и не менять профиль Windows.
test("the setup launcher starts the native panel with a single-use ticket", { skip: process.platform !== "win32" }, t => {
  const ctx = fixture(t);
  const folder = join(ctx.home, "tokenplan", "hud");
  const stub = join(ctx.base, "panel.mjs");
  writeFileSync(ctx.cliFile, readFileSync(new URL("../dist/cli.js", import.meta.url)));
  writeFileSync(stub, `
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import { join } from "node:path";
    import { mkdirSync, renameSync, writeFileSync } from "node:fs";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const home = process.env.CODEX_HOME;
    const folder = join(home, "tokenplan", "hud");
    const panel = join(folder, "codex-hud.exe");
    child.spawnSync = (_, args) => ({ status: 0, stdout: args.at(-1).includes("Get-Process -Id 4242") ? panel : "" });
    child.spawn = (path, args, opts) => {
      assert.equal(path, panel);
      assert.equal(opts.env.CODEX_HOME, home);
      const ticket = opts.env.TOKENPLAN_HUD_LAUNCH;
      assert.match(ticket, /^[0-9a-f]{32}$/);
      renameSync(join(folder, ticket + ".pending"), join(folder, ticket + ".claimed"));
      writeFileSync(join(home, "args.json"), JSON.stringify(args));
      return Object.assign(new EventEmitter(), { exitCode: 0, unref() {} });
    };
    syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, [ctx.cliFile, "setup-launch"], {
    env: { ...process.env, CODEX_HOME: ctx.home, LOCALAPPDATA: ctx.base, TOKENPLAN_NO_HUD: "0",
      NODE_OPTIONS: "--import=" + pathToFileURL(stub).href },
    windowsHide: true, timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.home, "args.json"), "utf8")), ["--daemon", "--native-panel"]);
  assert.deepEqual(readdirSync(folder), ["codex-hud.exe"]);
});

// РИСК: проверяем связку сценария Inno с обработчиком. Выход из трея
// и фактический запуск приложения проверяются отдельно на гостевой Windows.
test("Inno reserves shutdown and post-commit launch for an interactive setup", () => {
  const source = readFileSync(new URL("../scripts/tokenplan.iss", import.meta.url), "utf8");
  const check = source.slice(source.indexOf("function CodexState"), source.indexOf("function PrepareToInstall"));
  assert.match(check, /if not Automatic and not WizardSilent then begin\s+if not ExecAndCaptureOutput[^;]*' interactive'/);
  assert.match(check, /if not RequestDesktopExit[^;]*then Exit;[\s\S]+RunSetupCaptured\(Exe, Params, StageDir, Code\)/);
  assert.match(source, /RmRegisterResources\(Session, 0, 0, 1, App, 0, 0\)/);
  assert.match(source, /RmShutdown\(Session, 0, 0\)/);
  assert.match(source, /finally\s+RmEndSession\(Session\)/);
  assert.match(source, /if \(Step = ssDone\) and Connected and not Automatic and not WizardSilent then begin[\s\S]*?cli\.js'[^;]*setup-launch/);
  assert.equal((source.match(/setup-launch/g) ?? []).length, 1);
});

test("Inno refuses installation and upgrade without Codex Desktop before modifying any files", {
  skip: !process.env.TOKENPLAN_CI_SETUP,
}, t => {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const checkClean = () => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; if (Get-AppxPackage OpenAI.Codex) {throw 'Expected no Desktop package'}; " +
    "if (Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tokenplan.CodexDesktop_is1') {throw 'Unexpected registration'}"]);
  checkClean();
  const base = mkdtempSync(join(tmpdir(), "tp-inno-absent-"));
  t.after(() => rmSync(base, { recursive: true, maxRetries: 5 }));
  const home = join(base, "profile"), app = join(base, "app");
  for (const upgrading of [false, true]) {
    // РИСК: маркер только выбирает путь обновления; полноценный RC проверяется отдельно.
    const stub = { "connected-profile.json": "leave intact" };
    if (upgrading) put(app, stub);
    const log = join(base, `setup-${upgrading}.log`);
    const result = spawnSync(process.env.TOKENPLAN_CI_SETUP!, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/DIR=${app}`, `/LOG=${log}`], {
      timeout: 90000, env: { ...process.env, CODEX_HOME: home, TOKENPLAN_NO_BROWSER: "1", TOKENPLAN_API_URL: "http://127.0.0.1:1" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 7);
    assert.ok(readFileSync(log, "utf8").includes("Tokenplan: Codex state=2"), "not the missing Desktop check");
    checkClean();
    assert.ok(!existsSync(home));
    if (upgrading) {
      assert.deepEqual(readdirSync(app), Object.keys(stub));
      assert.equal(readFileSync(join(app, "connected-profile.json"), "utf8"), stub["connected-profile.json"]);
    } else assert.ok(!existsSync(app));
  }
});


// РИСК: CLI заменён ответом после проверки профиля, настоящий выход проверяется в session.test.ts.
test("Windows removes a signed-out installation and restores the original profile", t => {
  const ctx = fixture(t);
  put(ctx.home, {
    "tokenplan.config.toml": "managed",
    "tokenplan.config.toml.bak": "original",
    "tokenplan/signed-out": "tokenplan-signed-out-v1\n",
  });
  assert.equal(main(["uninstall"], options(ctx, ctx.root)), 0, ctx.calls.errors.join(";"));
  assert.deepEqual(ctx.calls.configure, ["uninstall"]);
  assert.equal(readFileSync(join(ctx.home, "tokenplan.config.toml"), "utf8"), "original");
  assert.ok(!existsSync(join(ctx.home, "tokenplan/signed-out")));
  assert.ok(!existsSync(ctx.marker));
});
