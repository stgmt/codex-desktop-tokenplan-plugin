import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

// РИСК: в одноразовом процессе останавливаем CLI после настоящей замены
// профиля. Это не проверка потери данных при отключении питания диска.
if (basename(process.argv[1]) === "cli.js" && process.argv[2] === "install") {
  assert.equal(new URL(process.env.TOKENPLAN_API_URL).hostname, "127.0.0.1");
  assert.equal(process.env.TOKENPLAN_NO_SHIM, "1");
  assert.equal(process.env.TOKENPLAN_NO_HUD, "1");
  const profile = join(process.env.CODEX_HOME, "tokenplan.config.toml");
  const rename = fs.rename;
  fs.rename = async (source, target) => {
    await rename(source, target);
    if (target === profile) process.exit(86);
  };
  syncBuiltinESMExports();
}
