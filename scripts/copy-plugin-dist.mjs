import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = join(root, "plugins", "codex-desktop-tokenplan", "dist");
const shimSource = join(root, "shim", "codex.exe");
const hudSource = join(root, "hud", "dist", "codex-hud.exe");
const checkOnly = process.argv[2] === "--cli-only";
if (!checkOnly) {
  for (const source of [shimSource, hudSource]) {
    if (!existsSync(source)) throw new Error(`Missing Windows build input: ${source}`);
  }
}
mkdirSync(targetDir, { recursive: true });
copyFileSync(join(root, "dist", "cli.js"), join(targetDir, "cli.js"));
if (!checkOnly) {
  const shimTargetDir = join(root, "plugins", "codex-desktop-tokenplan", "shim");
  mkdirSync(shimTargetDir, { recursive: true });
  copyFileSync(shimSource, join(shimTargetDir, "codex.exe"));
  const hudRootDist = join(root, "dist", "hud");
  const hudPluginDist = join(targetDir, "hud");
  mkdirSync(hudRootDist, { recursive: true });
  mkdirSync(hudPluginDist, { recursive: true });
  copyFileSync(hudSource, join(hudRootDist, "codex-hud.exe"));
  copyFileSync(hudSource, join(hudPluginDist, "codex-hud.exe"));
}
