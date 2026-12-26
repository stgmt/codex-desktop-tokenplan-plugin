import assert from "node:assert/strict";
import { main } from "../../scripts/windows-setup.mjs";

// РИСК: на Windows Server нет пакета Desktop. Задаём только путь к
// официальному CLI в тесте, не добавляя переопределение в установщик.
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.ok(process.env.CODEX_HOME);
const [stageDir, location, ...args] = process.argv.slice(2);
process.exitCode = main(args, { stageDir, io: { locateCodex: () => location } });
