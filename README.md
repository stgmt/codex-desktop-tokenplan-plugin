# Tokenplan for Codex Desktop

Tokenplan provider for Codex Desktop: subscription login, catalog, separate usage.

This package connects Codex Desktop/CLI to the Tokenplan gateway: it signs
you in with the gateway device flow (or a pasted key), stores the issued key
in one credential file, adds a `tokenplan` provider (`wire_api = "responses"`,
key delivered by the plugin's `auth` command, catalog served by the gateway
itself) and a `tokenplan` Codex profile, and exposes Tokenplan usage as an
installer/CLI `usage` command (no MCP).

Installing also writes `~/.codex/prompts/tokenplanusage.md`. Codex Desktop
shows it in the slash menu as `/prompts:tokenplanusage`; selecting it asks the
model to run the bundled `usage` CLI command and print the result. Codex does
not allow a plugin to register an arbitrary `/tokenplanusage` slash command.
When the bundled HUD exe is present (`dist/hud/codex-hud.exe`, built from the
`hud/` submodule fork), install also copies it to `~/.codex/tokenplan/hud/`
and starts it detached: the HUD daemon launches Codex Desktop with CDP and
injects only the Russian Tokenplan pill in chat (no top bar). Set
`TOKENPLAN_NO_HUD=1` to copy without starting. Re-running install updates
the bundled HUD exe (a running daemon is stopped before the copy). If Codex
Desktop is already running without the debug port, restart it once so the
daemon can inject the pill. Uninstall stops the HUD pill (`--stop`) before
removing Tokenplan files.

Your native ChatGPT login stays the default. A small local shim (pointed to
by the user environment variable `CODEX_CLI_PATH`) merges Tokenplan models
into the Desktop model picker next to the native ones and routes a new chat
to the provider of the model you picked; subscription traffic itself stays
inside the genuine Codex binary.

## Install

1. Add the marketplace and the plugin in Codex Desktop:

   - marketplace: this repository (`stgmt/codex-desktop-tokenplan-plugin`)
   - plugin: `codex-desktop-tokenplan`

2. One-time setup from a clone of this repository (no npm publish is used —
   `npx` is not involved):

   ```sh
   node dist/cli.js install
   ```

   `install` (alias `setup`) runs the device login: it prints
   `verification_url` and opens your browser (unless `TOKENPLAN_NO_BROWSER=1`)
   so you can approve the device. Use `--paste` instead to paste an existing
   Tokenplan API key on stdin. The key is validated against `GET /v1/models`
   before anything is stored; on failure nothing is written (a just-issued
   device key is revoked again to free the slot).

3. Restart Codex Desktop. Tokenplan models now sit in the same model
   picker as native ChatGPT models: pick one in a new chat and the chat
   runs on Tokenplan; native chats are untouched. A thread keeps the
   provider it started with — switching providers applies to new chats.

On Windows, setup also copies the merged-picker shim (`shim/codex.exe`
from this bundle) to `~/.codex/tokenplan/shim/` and sets the user
environment variable `CODEX_CLI_PATH` to that directory. If
`CODEX_CLI_PATH` already points somewhere else, setup leaves it unchanged
and tells you. `--no-shim` skips this step (the provider still works per
chat via the `tokenplan` profile). Uninstall removes the variable again
when it still points at our shim.

Start Codex CLI with the profile: `codex -p tokenplan`.

## Commands

All commands run from the bundled `dist/cli.js` (`node dist/cli.js <command>`,
or the `tokenplan-codex` bin):

| Command | What it does |
| --- | --- |
| `install` / `setup` | Device login (or `--paste`), validate key, store credential, write catalog + `tokenplan` profile + provider table (native default untouched), install merged-picker shim on Windows (`--no-shim` opts out) |
| `refresh` | Rewrite `~/.codex/tokenplan/models.json` from `GET /v1/models` (fail-closed: an empty/failed fetch never overwrites a good catalog) and check for a newer release tag (stderr notice only) |
| `uninstall` | Restore the pre-install `tokenplan.config.toml` from `.bak` when one exists (otherwise remove the profile), roll back unchanged Tokenplan settings in Desktop's `config.toml` without restoring the whole file, remove the shim and its `CODEX_CLI_PATH`, remove our usage prompt, and remove credentials and catalog |
| `usage [--json]` | Print subscription usage. Weekly usage is shown honestly as a percent of the **monthly** limit with its weekly cap (50%) |
| `doctor` | PASS/WARN/FAIL checks: credential file, key validation, profile |
| `auth` | Print the stored api_key to stdout — this is the Codex provider auth command; the key is printed nowhere else |

Desktop uninstall preserves other TOML settings and any newer provider or
catalog selection. TOML comments and formatting are not round-tripped when the
file is rewritten. If an edited provider still depends on Tokenplan auth,
uninstall stops without deleting the config, backup or credential.

## Configuration

- `TOKENPLAN_API_URL` — gateway API base (default `https://tokenplan.aipomogator.ru`)
- `TOKENPLAN_BASE_URL` — gateway base for `/models` and inference (default `<apiBase>/v1`)
- `TOKENPLAN_NO_BROWSER=1` — do not open the browser during device login
- `CODEX_HOME` — Codex home directory (default `~/.codex`)

Files written under `$CODEX_HOME`:

- `tokenplan/credential.json` — `{version, api_key, token_id, device_label, gateway_base}`,
  owner-only (`0600`, directory `0700`) where the OS supports it
- `tokenplan/models.json` — Codex model catalog mapped from `GET /v1/models`
  (kept fresh by `refresh`; the configured catalog itself is served by the
  gateway at `<base_url>/codex/models`)
- `tokenplan/shim/codex.exe` — merged-picker shim copy (Windows), pointed to
  by the user `CODEX_CLI_PATH` variable
- `tokenplan.config.toml` — the `tokenplan` profile (previous file backed up to `.bak`)
- `tokenplan.config.toml.bak` — backup of the previous profile, if any

## Repository layout

This directory will become the standalone public repository
`stgmt/codex-desktop-tokenplan-plugin`; it is already laid out as that
repository's root:

- `src/` — installer sources (`cli.ts` entry, gateway client, profile
  writer, catalog mapper, credential store, usage prompt)
- `shim/` — merged-picker shim sources (`main.go`) and the built Windows
  binary (`codex.exe`, copied into the plugin package by the build;
  rebuild with `go build` inside `shim/`)
- `dist/cli.js` — committed bundled CLI (also copied by the build into
  `plugins/codex-desktop-tokenplan/dist/cli.js`)
- `plugins/codex-desktop-tokenplan/` — the Codex plugin package
  (`.codex-plugin/plugin.json`, bundled `dist/`)
- `hud/` — git submodule: `stgmt/codex-usage-hud` branch `tokenplan-pill`
  (fork of `fengbuming/codex-usage-hud` v1.7.1, MIT): trimmed pill-only
  Russian Tokenplan usage HUD (renderer injection via CDP). See
  `hud/TOKENPLAN-FORK.md` for the strip list, pill requirements and upstream
  maintenance process. Installer integration is in progress (T-CDTP-16 in
  Tokenplan specs, DEC-CODEX-HUD-FORK).
- `.agents/plugins/marketplace.json` — the Tokenplan marketplace entry
- `test/` — `node --test` suites (profile writer, catalog mapper,
  credential modes, end-to-end install against a fake gateway)

The implementation is adapted from `vultr/model-provider-codex` (MIT);
see `NOTICE` and `LICENSE`.

## Development

```sh
npm install
npm run build     # esbuild src/cli.ts -> dist/cli.js (+ plugin copy)
npm run typecheck
npm test
```
