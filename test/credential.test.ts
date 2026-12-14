import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pathsFor, readCredential, writeCredential } from "../src/credential.ts";

test(
  "credential file is owner-only (0600) and the directory is 0700",
  { skip: process.platform === "win32" ? "POSIX modes do not apply on win32" : false },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "tokenplan-cred-"));
    const p = pathsFor(home);
    await writeCredential(p.credential, {
      version: 1,
      api_key: "tp-secret",
      token_id: "tok-1",
      device_label: "laptop",
      gateway_base: "https://example.test/v1",
    });
    assert.equal((await stat(p.credential)).mode & 0o777, 0o600);
    assert.equal((await stat(p.tokenplanDir)).mode & 0o777, 0o700);
    const read = await readCredential(p.credential);
    assert.equal(read?.api_key, "tp-secret");
    assert.equal(read?.token_id, "tok-1");
  },
);
