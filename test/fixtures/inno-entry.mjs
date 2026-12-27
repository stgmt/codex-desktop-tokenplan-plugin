import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// РИСК: только для одноразовой тестовой сборки Inno. Вместо AppX указываем
// каталог настоящего CLI. Код проверок в поставку не включается.
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.ok(process.env.CODEX_HOME);
assert.equal(process.env.TOKENPLAN_NO_SHIM, "1");
assert.equal(process.env.TOKENPLAN_NO_HUD, "1");
assert.equal(new URL(process.env.TOKENPLAN_API_URL).hostname, "127.0.0.1");
const { main } = await import(pathToFileURL(join(process.env.GITHUB_WORKSPACE, "scripts/windows-setup.mjs")));
process.exitCode = main(process.argv.slice(2), {
  stageDir: import.meta.dirname,
  io: { locateCodex: () => join(process.env.RUNNER_TEMP, "inno-fixture/cli") },
});
