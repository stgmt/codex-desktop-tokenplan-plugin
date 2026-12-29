import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";

import { table, type Table } from "./table.ts";
import { nodeCommand } from "./runtime.ts";

export const PROFILE = "tokenplan";
export const PROVIDER = "tokenplan";
export const MARKER = "# Managed by codex-desktop-tokenplan-plugin.";

const HEADER = `${MARKER}
# tokenplan-codex install sets the provider here and keeps everything else:
# Codex writes the model you pick, hook trust and project trust into this file too.
`;

export interface ProfileOptions {
  baseUrl: string;
  catalogPath: string;
  // Gateway Codex-format catalog endpoint (model_catalog_url). App-server
  // fetches the provider catalog itself; no local catalog file is configured.
  catalogUrl: string;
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
  // The profile layer selects our provider for CLI runs. A stale
  // model_catalog_json pointing at our old local catalog file is dropped:
  // the catalog now comes from the gateway per provider.
  profile.model_provider = PROVIDER;
  // Tokenplan's Responses bridge does not accept Codex's built-in search
  // tool. This is profile-local, so native Codex chats keep their setting.
  profile.web_search = "disabled";
  if (options.catalogPath && profile.model_catalog_json === options.catalogPath) {
    delete profile.model_catalog_json;
  }
  withProvider(profile, options);
  withSessionStartHook(profile, options.refreshCommand);
  return profile;
}

// A manual update can follow a native "Gateway or custom provider" login.
// Preserve that choice only for a verified managed pair with the server catalog.
// Old installations set a global provider and local catalog themselves.
export function applyDesktopProvider(existing: Table, options: ProfileOptions, managed = false): Table {
  const config: Table = { ...existing };
  const localCatalog = options.catalogPath && config.model_catalog_json === options.catalogPath;
  const previous = table(table(existing.model_providers)[PROVIDER]);
  const selected = managed && !localCatalog && previous.model_catalog_url === options.catalogUrl;
  if (config.model_provider === PROVIDER && !selected) delete config.model_provider;
  if (localCatalog) delete config.model_catalog_json;
  withProvider(config, options);
  removeRefreshHook(config);
  return config;
}

function removeRefreshHook(target: Table): void {
  const hooks = table(target.hooks);
  const sessionStart = withRefreshHook(hooks.SessionStart, undefined);
  const { SessionStart: _, ...otherHooks } = hooks;
  if (sessionStart.length > 0) target.hooks = { ...otherHooks, SessionStart: sessionStart };
  else if (Object.keys(otherHooks).length > 0) target.hooks = otherHooks;
  else delete target.hooks;
}

function withSessionStartHook(target: Table, refreshCommand: string | undefined): void {
  const hooks = table(target.hooks);
  const sessionStart = withRefreshHook(hooks.SessionStart, refreshCommand);
  const { SessionStart: _, ...otherHooks } = hooks;
  target.hooks = sessionStart.length > 0 ? { ...otherHooks, SessionStart: sessionStart } : otherHooks;
  if (Object.keys(table(target.hooks)).length === 0) delete target.hooks;
  if (refreshCommand) target.features = { ...table(target.features), hooks: true };
}

function providerTable(options: ProfileOptions): Table {
  return {
    name: "Tokenplan",
    base_url: options.baseUrl,
    model_catalog_url: options.catalogUrl,
    wire_api: "responses",
    supports_websockets: false,
    requires_openai_auth: false,
    auth: { command: nodeCommand(options.cliPath), args: [options.cliPath, "auth"] },
  };
}

function withProvider(target: Table, options: ProfileOptions): Table {
  target.model_providers = {
    ...table(target.model_providers),
    [PROVIDER]: providerTable(options),
  };
  return target;
}

// Installation writes the same provider into both files. Compare the actual
// installed pair, not the shape generated by whichever CLI is updating it.
export function checkDesktopProvider(current: Table, profile: Table, baseUrl: string, action: "install" | "uninstall"): boolean {
  const provider = table(current.model_providers)[PROVIDER];
  if (provider === undefined) return false;
  const installed = table(table(profile.model_providers)[PROVIDER]);
  const auth = table(installed.auth);
  if (installed.base_url !== baseUrl || !Array.isArray(auth.args) || auth.args.length !== 2
    || typeof auth.args[0] !== "string" || auth.args[1] !== "auth" || auth.command !== nodeCommand(auth.args[0])) {
    throw new Error("Cannot verify the installed Tokenplan provider in tokenplan.config.toml.");
  }
  if (isDeepStrictEqual(provider, installed)) return true;
  const desktopAuth = table(table(provider).auth);
  if (action === "install" || (Array.isArray(desktopAuth.args) && desktopAuth.args.includes(auth.args[0]))) {
    throw new Error("Desktop Tokenplan provider was modified; check [model_providers.tokenplan] in config.toml before retrying");
  }
  return false;
}

// A snapshot can itself contain a previously installed provider. Restoring
// its auth command would point Desktop at the executable we are removing.
export function desktopProviderToRestore(original: Table, profile: Table) {
  const saved = table(original.model_providers)[PROVIDER];
  const installed = table(table(profile.model_providers)[PROVIDER]);
  const previous = table(saved);
  if (installed.auth && previous.base_url === installed.base_url && isDeepStrictEqual(previous.auth, installed.auth)) {
    return undefined;
  }
  return saved;
}

// Use the original only as a source of values we overwrote. Never replace
// the current config with it: other settings may have changed since install.
export function restoreDesktopConfig(current: Table, original: Table, installed: { profile: Table; baseUrl: string; catalogPath: string }): Table {
  const config = { ...current };
  const providers = table(current.model_providers);
  const previous = desktopProviderToRestore(original, installed.profile);
  const ours = checkDesktopProvider(current, installed.profile, installed.baseUrl, "uninstall");
  const active = current.model_provider === PROVIDER && (ours || !Object.hasOwn(providers, PROVIDER));
  if (ours) {
    const restored = { ...providers };
    if (previous !== undefined) restored[PROVIDER] = previous;
    else delete restored[PROVIDER];
    if (Object.keys(restored).length > 0) config.model_providers = restored;
    else delete config.model_providers;
  }

  // Top level: only values that are still ours (old installs, or a default
  // the user later switched to Tokenplan in Desktop settings) return to the
  // pre-install original. A later foreign selection stays untouched.
  if (active) {
    if (original.model_provider === PROVIDER && previous === undefined) delete config.model_provider;
    else restoreKey("model_provider");
  }
  if (current.model_catalog_json === installed.catalogPath) {
    if (original.model_catalog_json === installed.catalogPath) delete config.model_catalog_json;
    else restoreKey("model_catalog_json");
  }

  const hooks = table(config.hooks);
  const sessionStart = withRefreshHook(hooks.SessionStart, undefined);
  if (sessionStart.length > 0) config.hooks = { ...hooks, SessionStart: sessionStart };
  else {
    const { SessionStart: _, ...otherHooks } = hooks;
    if (Object.keys(otherHooks).length > 0) config.hooks = otherHooks;
    else delete config.hooks;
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
