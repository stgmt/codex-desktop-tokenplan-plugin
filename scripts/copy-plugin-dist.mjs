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
// HUD fork exe (hud/ submodule build, DEC-CODEX-HUD-FORK): bundled next to
// dist/cli.js so the installer can copy and start it. Source precedence:
// TOKENPLAN_HUD_EXE env, then hud/dist/ (submodule build output).
const hudCandidates = [
  process.env.TOKENPLAN_HUD_EXE,
  join(root, "hud", "dist", "codex-hud.exe"),
].filter(Boolean);
const hudSource = hudCandidates.find((candidate) => existsSync(candidate));
if (hudSource) {
  const hudRootDist = join(root, "dist", "hud");
  const hudPluginDist = join(targetDir, "hud");
  mkdirSync(hudRootDist, { recursive: true });
  mkdirSync(hudPluginDist, { recursive: true });
  copyFileSync(hudSource, join(hudRootDist, "codex-hud.exe"));
  copyFileSync(hudSource, join(hudPluginDist, "codex-hud.exe"));
}
