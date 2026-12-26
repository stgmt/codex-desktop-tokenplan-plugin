import assert from "node:assert/strict";
import { test } from "node:test";
import { activateHud, hudEnvironment } from "../src/hud-lifecycle.ts";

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
