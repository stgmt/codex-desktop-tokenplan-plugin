import { isDeepStrictEqual } from "node:util";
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
  withProvider(profile, options);
  const hooks = table(profile.hooks);
  const sessionStart = withRefreshHook(hooks.SessionStart, options.refreshCommand);
  const { SessionStart: _, ...otherHooks } = hooks;
  profile.hooks = sessionStart.length > 0 ? { ...otherHooks, SessionStart: sessionStart } : otherHooks;
  if (Object.keys(table(profile.hooks)).length === 0) delete profile.hooks;
  if (options.refreshCommand) profile.features = { ...table(profile.features), hooks: true };
  return profile;
}

// Codex Desktop reads <CODEX_HOME>/config.toml, not a CLI profile: the provider
// must sit at the top level for the model picker to see the catalog.
export function applyDesktopConfig(existing: Table, options: ProfileOptions): Table {
  return withProvider({ ...existing }, options);
}

function providerTable(options: ProfileOptions): Table {
  return {
    name: "Tokenplan",
    base_url: options.baseUrl,
    wire_api: "responses",
    requires_openai_auth: false,
    auth: { command: "node", args: [options.cliPath, "auth"] },
  };
}

function withProvider(target: Table, options: ProfileOptions): Table {
  target.model_provider = PROVIDER;
  target.model_catalog_json = options.catalogPath;
  target.model_providers = {
    ...table(target.model_providers),
    [PROVIDER]: providerTable(options),
  };
  return target;
}

// Use the original only as a source of values we overwrote. Never replace
// the current config with it: other settings may have changed since install.
export function restoreDesktopConfig(current: Table, original: Table, installed: ProfileOptions): Table {
  const config = { ...current };
  const providers = table(current.model_providers);
  const oldProviders = table(original.model_providers);
  const provider = table(providers[PROVIDER]);
  const expected = providerTable(installed);
  const auth = { ...table(provider.auth) };
  const ours = isDeepStrictEqual({ ...provider, auth }, expected);
  if (!ours && isDeepStrictEqual(auth, expected.auth)) {
    // Deleting the credential would break this edited provider. Stop before
    // changing anything; the user can switch its auth or remove it explicitly.
    throw new Error("Desktop Tokenplan provider was modified; remove or update its Tokenplan auth in config.toml before retrying uninstall");
  }
  const active = current.model_provider === PROVIDER;
  if (ours) {
    const restored = { ...providers };
    if (Object.hasOwn(oldProviders, PROVIDER)) restored[PROVIDER] = oldProviders[PROVIDER];
    else delete restored[PROVIDER];
    if (Object.keys(restored).length > 0) config.model_providers = restored;
    else delete config.model_providers;
    if (active) restoreKey("model_provider");
  }

  if (current.model_catalog_json === installed.catalogPath) {
    if (active && ours) restoreKey("model_catalog_json");
    else delete config.model_catalog_json; // Do not attach the old catalog to a different provider.
  }
  return config;

  function restoreKey(key: string) {
    if (Object.hasOwn(original, key)) config[key] = original[key];
    else delete config[key];
  }
}

export function parseProfile(text: string): Table {
  return parse(text) as Table;
}

export function renderProfile(profile: Table): string {
  return `${HEADER}\n${stringify(profile)}\n`;
}

// The user's own config.toml keeps its own header: no plugin marker there.
export function renderConfig(config: Table): string {
  return `${stringify(config)}\n`;
}

export function isManaged(text: string): boolean {
  return text.startsWith(MARKER);
}
