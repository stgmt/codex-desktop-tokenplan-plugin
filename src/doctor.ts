import { readFile } from "node:fs/promises";

import { fetchModels, type GatewayConfig } from "./gateway.ts";
import { INSTALL_HINT, effectiveGatewayBase, pathsFor, readCredential } from "./credential.ts";
import { parseProfile } from "./profile.ts";
import { EmptyCatalogError } from "./models.ts";

export interface DoctorResult {
  lines: string[];
  ok: boolean;
}

export async function runDoctor(codexHome: string, config: GatewayConfig): Promise<DoctorResult> {
  const p = pathsFor(codexHome);
  const lines: string[] = [];
  let failed = false;

  const credential = await readCredential(p.credential);
  if (credential) {
    lines.push(`PASS credential: ${p.credential}`);
  } else {
    lines.push(`FAIL credential: no stored credential at ${p.credential} — ${INSTALL_HINT}`);
    failed = true;
  }

  if (credential) {
    try {
      const { catalog } = await fetchModels(effectiveGatewayBase(credential, config.gatewayBase), credential.api_key, 15_000);
      lines.push(`PASS key-validates: GET /models returned ${catalog.models.length} models`);
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof EmptyCatalogError || /rejected the key/.test(message)) {
        lines.push(`FAIL key-validates: ${message}`);
        failed = true;
      } else {
        lines.push(`WARN key-validates: could not check the key (${message})`);
      }
    }
  } else {
    lines.push("WARN key-validates: skipped, no credential");
  }

  let profileText: string | null = null;
  try {
    profileText = await readFile(p.profile, "utf8");
  } catch {
    profileText = null;
  }
  if (profileText === null) {
    lines.push(`FAIL profile: ${p.profile} is missing — run install`);
    failed = true;
  } else {
    try {
      const profile = parseProfile(profileText);
      if (profile.model_provider === "tokenplan") {
        lines.push(`PASS profile: ${p.profile} selects provider tokenplan`);
      } else {
        lines.push(`FAIL profile: ${p.profile} does not select provider tokenplan — run install`);
        failed = true;
      }
      const hooks = profile.hooks !== null && typeof profile.hooks === "object" ? (profile.hooks as Record<string, unknown>) : {};
      const state = hooks.state !== null && typeof hooks.state === "object" ? (hooks.state as Record<string, unknown>) : null;
      if (state && Object.keys(state).length > 0) {
        lines.push("PASS hook-trust: hook trust state is present in the profile");
      } else if (hooks.SessionStart) {
        lines.push("WARN hook-trust: SessionStart hook is configured but not trusted yet — run `codex -p tokenplan` once and approve it");
      } else {
        lines.push("PASS hook-trust: no SessionStart hook (the catalog is served by the gateway)");
      }
    } catch (error) {
      lines.push(`FAIL profile: ${p.profile} is not valid TOML (${(error as Error).message})`);
      failed = true;
    }
  }

  return { lines, ok: !failed };
}
