import { parse, stringify } from "smol-toml";

import { table, type Table } from "./table.ts";

export const PROFILE = "tokenplan";
export const PROVIDER = "tokenplan";
export const MARKER = "# Managed by codex-desktop-tokenplan-plugin.";

const HEADER = `${MARKER}
# tokenplan-codex install sets the provider, catalog and refresh hook here and keeps everything else:
# Codex writes the model you pick, hook trust and project trust into this file too.
`;

export interface ProfileOptions {
  baseUrl: string;
  catalogPath: string;
  // Absolute path to the bundled cli.js the provider auth command runs.
  cliPath: string;
  // The refresh command the SessionStart hook runs. Omitted: our hook is removed.
  refreshCommand?: string;
}

export const isRefreshHook = (handler: unknown) => {
  const command = String(table(handler).command ?? "");
  // Только наш собственный хук: бандл cli.js + подкоманда refresh + флаг --hook.
  // Чужие команды со словом refresh (npm run refresh, make refresh) не трогаем.
  return command.includes("cli.js") && /\brefresh\b/.test(command) && command.includes("--hook");
};

// Codex trusts a hook by its position (`<file>:session_start:<group>:<handler>`), so ours keeps its place.
function withRefreshHook(groups: unknown, command: string | undefined): Table[] {
  const list = (Array.isArray(groups) ? groups : []).map(table);
  const ours = { type: "command", command, timeout: 15 };
  let placed = false;
  const kept = list
    .map((group) => {
      const handlers = (Array.isArray(group.hooks) ? group.hooks : []).flatMap((handler) => {
        if (!isRefreshHook(handler)) return [handler];
        if (!command || placed) return [];
        placed = true;
        return [ours];
      });
      return { ...group, hooks: handlers };
    })
    .filter((group) => group.hooks.length > 0);
  if (command && !placed) kept.push({ hooks: [ours] });
  return kept;
}

// Codex reads <CODEX_HOME>/<profile>.config.toml for `codex -p <profile>`.
export function applyProfile(existing: Table, options: ProfileOptions): Table {
  const profile: Table = { ...existing };
  profile.model_provider = PROVIDER;
  profile.model_catalog_json = options.catalogPath;
  profile.model_providers = {
    ...table(profile.model_providers),
    [PROVIDER]: {
      name: "Tokenplan",
      base_url: options.baseUrl,
      wire_api: "responses",
      requires_openai_auth: false,
      auth: { command: "node", args: [options.cliPath, "auth"] },
    },
  };
  const hooks = table(profile.hooks);
  const sessionStart = withRefreshHook(hooks.SessionStart, options.refreshCommand);
  const { SessionStart: _, ...otherHooks } = hooks;
  profile.hooks = sessionStart.length > 0 ? { ...otherHooks, SessionStart: sessionStart } : otherHooks;
  if (Object.keys(table(profile.hooks)).length === 0) delete profile.hooks;
  if (options.refreshCommand) profile.features = { ...table(profile.features), hooks: true };
  return profile;
}

export function parseProfile(text: string): Table {
  return parse(text) as Table;
}

export function renderProfile(profile: Table): string {
  return `${HEADER}\n${stringify(profile)}\n`;
}

export function isManaged(text: string): boolean {
  return text.startsWith(MARKER);
}
