import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nodeCommand } from "./runtime.ts";

// Codex Desktop reads custom prompts from <CODEX_HOME>/prompts/*.md and
// exposes them in the slash menu as /prompts:<file-name-without-.md>.
// Plugins cannot register an arbitrary /name slash command, so the usage
// command is shipped as a custom prompt named `tokenplanusage`.
export const USAGE_PROMPT_MARKER = 'x-tokenplan-managed: "tokenplanusage-v1"';

export function usagePromptContent(cliPath: string): string {
  const node = nodeCommand(cliPath);
  const invoke = node === "node" ? `node "${cliPath}"` : `& '${node.replaceAll("'", "''")}' '${cliPath.replaceAll("'", "''")}'`;
  return `---
description: Show Tokenplan subscription usage (week/month limits and reset dates)
${USAGE_PROMPT_MARKER}
---
Run this command with the terminal tool and show its output to the user verbatim:
${invoke} usage

Use only this command; do not use built-in Codex usage or invent values.
`;
}

export function usagePromptPath(codexHome: string): string {
  return join(codexHome, "prompts", "tokenplanusage.md");
}

export type UsagePromptInstallResult = "installed" | "updated" | "kept-foreign";

export async function installUsagePrompt(codexHome: string, cliPath: string): Promise<UsagePromptInstallResult> {
  const path = usagePromptPath(codexHome);
  let existing: string | null = null;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== null && !existing.includes(USAGE_PROMPT_MARKER)) {
    return "kept-foreign";
  }
  await mkdir(join(codexHome, "prompts"), { recursive: true });
  await writeFile(path, usagePromptContent(cliPath), { mode: 0o644 });
  return existing === null ? "installed" : "updated";
}

export async function removeUsagePrompt(codexHome: string): Promise<"removed" | "absent" | "kept-foreign"> {
  const path = usagePromptPath(codexHome);
  let existing: string;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  if (!existing.includes(USAGE_PROMPT_MARKER)) return "kept-foreign";
  await rm(path, { force: true });
  return "removed";
}
