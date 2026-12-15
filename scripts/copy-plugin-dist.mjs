import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = join(root, "plugins", "codex-desktop-tokenplan", "dist");
mkdirSync(targetDir, { recursive: true });
copyFileSync(join(root, "dist", "cli.js"), join(targetDir, "cli.js"));
const shimSource = join(root, "shim", "codex.exe");
if (existsSync(shimSource)) {
  const shimTargetDir = join(root, "plugins", "codex-desktop-tokenplan", "shim");
  mkdirSync(shimTargetDir, { recursive: true });
  copyFileSync(shimSource, join(shimTargetDir, "codex.exe"));
}
