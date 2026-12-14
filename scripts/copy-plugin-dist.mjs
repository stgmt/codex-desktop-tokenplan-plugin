import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = join(root, "plugins", "codex-desktop-tokenplan", "dist");
mkdirSync(targetDir, { recursive: true });
copyFileSync(join(root, "dist", "cli.js"), join(targetDir, "cli.js"));
