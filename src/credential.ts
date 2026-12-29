import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Credential {
  version: 1;
  api_key: string;
  token_id: string | null;
  device_label: string | null;
  gateway_base: string;
  pending_profile_backup?: string;
}

export interface Paths {
  codexHome: string;
  tokenplanDir: string;
  credential: string;
  signedOut: string;
  catalog: string;
  profile: string;
  profileBak: string;
}

export function codexHomeOf(override?: string): string {
  return override ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function pathsFor(codexHome: string): Paths {
  const tokenplanDir = join(codexHome, "tokenplan");
  return {
    codexHome,
    tokenplanDir,
    credential: join(tokenplanDir, "credential.json"),
    signedOut: join(tokenplanDir, "signed-out"),
    catalog: join(tokenplanDir, "models.json"),
    profile: join(codexHome, "tokenplan.config.toml"),
    profileBak: join(codexHome, "tokenplan.config.toml.bak"),
  };
}

export async function readCredential(path: string): Promise<Credential | null> {
  try {
    return parseCredential(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export function parseCredential(text: string): Credential | null {
  try {
    const parsed = JSON.parse(text) as Partial<Credential>;
    if (!parsed || typeof parsed.api_key !== "string" || parsed.api_key === "") return null;
    return {
      version: 1,
      api_key: parsed.api_key,
      token_id: normalizeTokenId(parsed.token_id),
      device_label: typeof parsed.device_label === "string" ? parsed.device_label : null,
      gateway_base: typeof parsed.gateway_base === "string" ? parsed.gateway_base : "",
      ...(typeof parsed.pending_profile_backup === "string" && { pending_profile_backup: parsed.pending_profile_backup }),
    };
  } catch {
    return null;
  }
}

// Шлюз отдаёт token_id числом (TokenID int в omp_device.go); принимаем число и строку.
export function normalizeTokenId(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

// Сохранённый при установке gateway_base выигрывает у текущего конфига:
// hook и usage после установки обязаны ходить в тот же шлюз, что и install.
export function effectiveGatewayBase(credential: Credential | null, configured: string): string {
  return credential?.gateway_base ? credential.gateway_base : configured;
}

export function effectiveApiBase(credential: Credential | null, configured: string): string {
  const stored = credential?.gateway_base ?? "";
  if (!stored) return configured;
  return stored.endsWith("/v1") ? stored.slice(0, -3) : stored;
}

// The credential file is the only place the key is stored: owner-only where the OS supports it.
export async function writeCredential(path: string, credential: Credential): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  await writeAtomic(path, `${JSON.stringify(credential, null, 2)}\n`);
  await chmod(path, 0o600).catch(() => undefined);
}

export async function writeAtomic(path: string, text: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const file = await open(tmp, "wx", 0o600);
  try {
    try { await file.writeFile(text); } finally { await file.close(); }
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export const INSTALL_HINT = "После выхода нажмите шестерёнку в Codex или выполните node dist/cli.js login. Для первой установки выполните node dist/cli.js install.";
