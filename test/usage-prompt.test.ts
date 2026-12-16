import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  USAGE_PROMPT_CONTENT,
  USAGE_PROMPT_MARKER,
  installUsagePrompt,
  removeUsagePrompt,
  usagePromptPath,
} from "../src/usage-prompt.ts";

test("usage prompt installs, updates and removes its own command", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokenplan-usage-prompt-"));
  assert.equal(await installUsagePrompt(home), "installed");
  const path = usagePromptPath(home);
  const content = await readFile(path, "utf8");
  assert.equal(content, USAGE_PROMPT_CONTENT);
  assert.match(content, /^---\ndescription: /);
  assert.match(content, /tokenplan_usage/);
  assert.ok(content.includes(USAGE_PROMPT_MARKER));

  await writeFile(path, USAGE_PROMPT_CONTENT.replace("week/month", "custom"));
  assert.equal(await installUsagePrompt(home), "updated");
  assert.equal(await readFile(path, "utf8"), USAGE_PROMPT_CONTENT);
  assert.equal(await removeUsagePrompt(home), "removed");
  assert.equal(await removeUsagePrompt(home), "absent");
});

test("foreign tokenplanusage prompt is never overwritten or removed", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokenplan-usage-prompt-foreign-"));
  await mkdir(join(home, "prompts"), { recursive: true });
  const path = usagePromptPath(home);
  const foreign = "---\ndescription: My own prompt\n---\nDo not touch.\n";
  await writeFile(path, foreign);
  assert.equal(await installUsagePrompt(home), "kept-foreign");
  assert.equal(await readFile(path, "utf8"), foreign);
  assert.equal(await removeUsagePrompt(home), "kept-foreign");
  assert.equal(await readFile(path, "utf8"), foreign);
});
