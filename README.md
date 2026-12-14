# Tokenplan for Codex Desktop

Tokenplan provider for Codex Desktop: subscription login, catalog, separate usage.

This package connects Codex Desktop/CLI to the Tokenplan gateway: it signs
you in with the gateway device flow (or a pasted key), stores the issued key
in one credential file, writes the live model catalog and a `tokenplan`
Codex profile (`wire_api = "responses"`, key delivered by the plugin's `auth`
command), and exposes Tokenplan usage as an MCP tool (`tokenplan_usage`)
plus a `tokenplan_doctor` check.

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

3. Start Codex with the profile: `codex -p tokenplan`.

Setup also installs a SessionStart hook that refreshes the model catalog.
It tries to trust the hook programmatically via `codex app-server`; if that
fails it prints the manual step: run `codex -p tokenplan` once and approve
the SessionStart hook. Install always prints an explicit `Hook trust:` line
before the final `Start Codex with: codex -p tokenplan` instruction — one of
`trusted`, `needs manual approval`, or `no SessionStart hook installed
(--no-hook)`.

## Commands

All commands run from the bundled `dist/cli.js` (`node dist/cli.js <command>`,
or the `tokenplan-codex` bin):

| Command | What it does |
| --- | --- |
| `install` / `setup` | Device login (or `--paste`), validate key, store credential, write catalog + `tokenplan` profile, install hook |
| `refresh` | Rewrite `~/.codex/tokenplan/models.json` from `GET /v1/models` (fail-closed: an empty/failed fetch never overwrites a good catalog) and check for a newer release tag (stderr notice only) |
| `uninstall` | Restore the pre-install `tokenplan.config.toml` from `.bak` when one exists (otherwise remove the profile), roll back unchanged Tokenplan settings in Desktop's `config.toml` without restoring the whole file, and remove credentials and catalog |
| `usage [--json]` | Print subscription usage. Weekly usage is shown honestly as a percent of the **monthly** limit with its weekly cap (50%) |
| `doctor` | PASS/WARN/FAIL checks: credential file, key validation, profile, hook trust state |
| `auth` | Print the stored api_key to stdout — this is the Codex provider auth command; the key is printed nowhere else |
| `mcp` | Stdio MCP server with `tokenplan_usage` and `tokenplan_doctor` tools |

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
- `tokenplan.config.toml` — the `tokenplan` profile (previous file backed up to `.bak`)
- `tokenplan.config.toml.bak` — backup of the previous profile, if any

## Repository layout

This directory will become the standalone public repository
`stgmt/codex-desktop-tokenplan-plugin`; it is already laid out as that
repository's root:

- `src/` — installer sources (`cli.ts` entry, gateway client, profile
  writer, catalog mapper, credential store, hook trust, MCP server)
- `dist/cli.js` — committed bundled CLI (also copied by the build into
  `plugins/codex-desktop-tokenplan/dist/cli.js`)
- `plugins/codex-desktop-tokenplan/` — the Codex plugin package
  (`.codex-plugin/plugin.json`, `.mcp.json`, bundled `dist/`)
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
