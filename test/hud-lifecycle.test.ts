import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { activateHud, hudEnvironment } from "../src/hud-lifecycle.ts";
import { isHudRunning } from "../src/hud-process.ts";

function shellPath(): string {
  return join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
}

function powershell(command: string): string {
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`;
  const result = spawnSync(shellPath(), ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`PowerShell exit ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

test("Windows HUD accepts a stale PID after the previous process exited", { skip: process.platform !== "win32" }, () => {
  const previous = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
  assert.equal(previous.status, 0);
  assert.equal(isHudRunning(String(previous.pid), process.execPath, powershell), false);
});

test("Windows HUD only accepts a live PID belonging to the expected executable", { skip: process.platform !== "win32" }, () => {
  const pid = String(process.pid);
  assert.equal(isHudRunning(pid, process.execPath.toUpperCase(), powershell), true);
  const other = spawn(shellPath(), ["-NoProfile", "-NonInteractive", "-Command", "[Console]::ReadLine()"], { windowsHide: true });
  try {
    assert.ok(other.pid);
    assert.throws(() => isHudRunning(String(other.pid), process.execPath, powershell), /Запущена другая панель/);
  } finally {
    other.stdin.end();
  }
  // РИСК: подставляем недоступный путь процесса без изменения прав в Windows.
  const unreadable = (command: string) => powershell(`function Get-Process { [pscustomobject]@{ Path=$null } }; ${command}`);
  assert.throws(() => isHudRunning(pid, process.execPath, unreadable), /определить владельца/);
  const denied = (command: string) => powershell(`function Get-Process { throw 'access denied' }; ${command}`);
  assert.throws(() => isHudRunning(pid, process.execPath, denied), /access denied/);
});

test("HUD refuses invalid PIDs before invoking PowerShell", () => {
  for (const pid of ["", "0", "-1", "2147483648", "1; exit"]) {
    assert.throws(() => isHudRunning(pid, "panel.exe", () => assert.fail("unexpected command")), /определить владельца/);
  }
});

test("HUD starts with the newly registered picker, including after rollback", () => {
  // РИСК: проверяем окружение запуска, а не фактические процессы и HKCU гостя.
  const inherited = { Codex_Cli_Path: "rc.exe", CODEX_HOME: "other", Path: "tools" };
  const updated = hudEnvironment(inherited, "installed", "release.exe");
  assert.deepEqual(updated, { CODEX_HOME: "installed", CODEX_CLI_PATH: "release.exe", Path: "tools" });
  assert.equal(hudEnvironment(updated, "installed", "rc.exe").CODEX_CLI_PATH, "rc.exe");
  assert.equal(hudEnvironment(updated, "installed", null).CODEX_CLI_PATH, undefined);
  assert.equal(inherited.Codex_Cli_Path, "rc.exe");
});

for (const active of [false, true]) for (const failure of ["write", "startup"]) {
  test(`HUD ${failure} rollback restores previous running state (${active})`, async () => {
    // РИСК: моделируем состояние процесса, не подключение к окну Desktop.
    let running = active;
    let executable = "previous";
    let profile = "candidate";
    const undo = [async () => { profile = "previous"; }];
    await assert.rejects(activateHud({
      running: async () => running,
      fingerprint: async () => executable,
      stop: async () => { assert.ok(running); running = false; },
      start: async () => {
        assert.equal(profile, executable);
        running = true;
        if (executable === "candidate") throw new Error("startup");
      },
    }, async () => {
      assert.equal(running, false);
      if (failure === "write") throw new Error("write");
      executable = "candidate";
      undo.push(async () => { assert.equal(running, false); executable = "previous"; });
    }, undo), new RegExp(failure));
    for (const restore of undo.reverse()) await restore();
    assert.equal(running, active);
    assert.equal(executable, "previous");
    assert.equal(profile, "previous");
  });
}

test("automatic replacement stops an existing HUD and keeps Desktop closed even on rollback", async () => {
  for (const fail of [true, false]) {
    const calls: string[] = [];
    const undo: Array<() => Promise<void>> = [];
    const result = activateHud({
      // РИСК: список вызовов проверяет порядок, реальные процессы не стартуют.
      running: async () => true,
      stop: async () => { calls.push("stop"); },
      start: async () => { calls.push("start"); },
      fingerprint: async () => "old",
    }, async () => {
      calls.push("replace");
      if (fail) throw new Error("locked");
    }, undo, "keep-closed");
    if (fail) await assert.rejects(result, /locked/);
    else await result;
    for (const restore of undo.reverse()) await restore();
    assert.deepEqual(calls, ["stop", "replace"]);
  }
});

test("failed file restoration cannot restart the rejected binary", async () => {
  let running = true;
  let binary = "old";
  let starts = 0;
  const undo: Array<() => Promise<void>> = [];
  await assert.rejects(activateHud({
    running: async () => running,
    fingerprint: async () => binary,
    stop: async () => {running = false;},
    start: async () => {starts++; throw new Error("startup");},
  }, async () => { binary = "new"; }, undo), /startup/);
  await assert.rejects(async () => { for (const restore of undo.reverse()) await restore(); }, /не восстановлен/);
  assert.equal(starts, 1);
});
