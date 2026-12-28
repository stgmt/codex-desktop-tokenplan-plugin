import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// РИСК: имитируем ответ окна Windows в отдельном CLI. Системный браузер,
// отрисовка диалога и вход в реальный аккаунт в этой проверке не участвуют.
assert.equal(new URL(process.env.TOKENPLAN_API_URL).hostname, "127.0.0.1");
assert.equal(process.env.TOKENPLAN_NO_SHIM, "1");
assert.equal(process.env.TOKENPLAN_NO_HUD, "1");
process.env.SystemRoot ??= process.env.CODEX_HOME;
childProcess.spawn = () => { throw Error("Unexpected browser launch"); };
childProcess.spawnSync = (file, args, options) => {
  assert.match(file, /powershell.exe$/);
  assert.ok(args.includes("-Command"));
  assert.doesNotMatch(args.join(" "), /USER1|dev-code-1|\/device\?|127\.0\.0\.1/);
  assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
  assert.deepEqual(JSON.parse(options.input), {
    url: process.env.TOKENPLAN_API_URL + "/device?user_code=USER1",
    reconnect: process.env.TOKENPLAN_REQUIRE_PROFILE === "1",
  });
  return { status: Number(process.env.TEST_LOGIN_CHOICE) };
};
syncBuiltinESMExports();
