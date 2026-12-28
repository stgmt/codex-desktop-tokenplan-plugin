import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  USAGE_PROMPT_MARKER,
  installUsagePrompt,
  removeUsagePrompt,
  usagePromptContent,
  usagePromptPath,
} from "../src/usage-prompt.ts";

test("usage prompt installs, updates and removes its own command", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokenplan-usage-prompt-"));
  const cli = "/pkg/dist/cli.js";
  const expected = usagePromptContent(cli);
  assert.equal(await installUsagePrompt(home, cli), "installed");
  const path = usagePromptPath(home);
  const content = await readFile(path, "utf8");
  assert.equal(content, expected);
  assert.match(content, /^---\ndescription: .*Tokenplan.*терминал/);
  assert.match(content, /только эту команду/);
  assert.doesNotMatch(content, /Show Tokenplan|потолок|сброс/);
  assert.match(content, /node "\/pkg\/dist\/cli\.js" usage/);
  assert.doesNotMatch(content, /tokenplan_usage|MCP|mcp/);
  assert.ok(content.includes(USAGE_PROMPT_MARKER));

  await writeFile(path, expected.replace("терминал", "custom"));
  assert.equal(await installUsagePrompt(home, cli), "updated");
  assert.equal(await readFile(path, "utf8"), expected);
  assert.equal(await removeUsagePrompt(home), "removed");
  assert.equal(await removeUsagePrompt(home), "absent");
});

test("foreign tokenplanusage prompt is never overwritten or removed", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokenplan-usage-prompt-foreign-"));
  await mkdir(join(home, "prompts"), { recursive: true });
  const path = usagePromptPath(home);
  const foreign = "---\ndescription: My own prompt\n---\nDo not touch.\n";
  await writeFile(path, foreign);
  assert.equal(await installUsagePrompt(home, "/pkg/dist/cli.js"), "kept-foreign");
  assert.equal(await readFile(path, "utf8"), foreign);
  assert.equal(await removeUsagePrompt(home), "kept-foreign");
  assert.equal(await readFile(path, "utf8"), foreign);
});
