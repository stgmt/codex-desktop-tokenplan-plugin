import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the marketplace opens a Russian Tokenplan card with a website and bundled icons", () => {
  const root = new URL("../", import.meta.url);
  const marketplace = JSON.parse(readFileSync(new URL(".agents/plugins/marketplace.json", root), "utf8"));
  const entry = marketplace.plugins.find(({ name }: { name: string }) => name === "codex-desktop-tokenplan");
  assert.equal(entry.source.source, "local");
  const plugin = new URL(entry.source.path + "/", root);
  const manifest = JSON.parse(readFileSync(new URL(".codex-plugin/plugin.json", plugin), "utf8"));
  const card = manifest.interface;
  assert.equal(manifest.name, entry.name);
  assert.match(manifest.description, /[а-я]/i);
  assert.match(card.shortDescription, /[а-я]/i);
  assert.match(card.longDescription, /новый чат.*Tokenplan ·/);
  assert.equal(card.websiteURL, "https://tokenplan.aipomogator.ru/");
  for (const asset of [card.logo, card.composerIcon]) {
    assert.match(asset, /^\.\/assets\/[\w-]+\.svg$/);
    const icon = readFileSync(new URL(asset, plugin), "utf8");
    assert.match(icon, /<svg\b/);
    assert.match(icon, /#ff7650/i);
  }
});
