import assert from "node:assert/strict";
import { main } from "../../scripts/windows-setup.mjs";

// РИСК: на Windows Server нет пакета Desktop. Задаём только путь к
// официальному CLI в тесте, не добавляя переопределение в установщик.
assert.ok(process.env.CODEX_HOME);
const [stageDir, location, ...args] = process.argv.slice(2);
if (process.env.TOKENPLAN_VM_APPX === "1") {
  assert.equal(new URL(process.env.TOKENPLAN_API_URL).hostname, "127.0.0.1");
  assert.equal(process.env.TOKENPLAN_BASE_URL, process.env.TOKENPLAN_API_URL + "/v1");
  assert.equal(process.env.TOKENPLAN_NO_SHIM, "1");
  assert.equal(process.env.TOKENPLAN_NO_HUD, "1");
  process.exitCode = main(args, { stageDir });
} else {
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  process.exitCode = main(args, { stageDir, io: { locateCodex: () => location } });
}
