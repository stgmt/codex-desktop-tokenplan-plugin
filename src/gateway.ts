import { spawn } from "node:child_process";

import { normalizeTokenId } from "./credential.ts";
import { EmptyCatalogError, toCodexCatalog, type CodexCatalog } from "./models.ts";
import { VERSION } from "./version.ts";

export const DEFAULT_API_BASE = "https://tokenplan.aipomogator.ru";
export const API_URL_ENV = "TOKENPLAN_API_URL";
export const BASE_URL_ENV = "TOKENPLAN_BASE_URL";
export const NO_BROWSER_ENV = "TOKENPLAN_NO_BROWSER";
const USER_AGENT = `codex-desktop-tokenplan-plugin/${VERSION}`;

export interface GatewayConfig {
  apiBase: string;
  gatewayBase: string;
}

function safeEndpoint(address: string): URL {
  const api = URL.canParse(address) ? new URL(address) : null;
  const local = api?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(api.hostname);
  if (!api || (api.protocol !== "https:" && !local) || api.username || api.password || api.search || api.hash) {
    throw new Error("Для подключения нужен адрес HTTPS без учётных данных и параметров.");
  }
  return api;
}

export function gatewayConfig(apiBaseOverride?: string, gatewayBaseOverride?: string): GatewayConfig {
  const apiBase = trimSlash(apiBaseOverride ?? process.env[API_URL_ENV] ?? DEFAULT_API_BASE);
  const gatewayBase = trimSlash(gatewayBaseOverride ?? process.env[BASE_URL_ENV] ?? `${apiBase}/v1`);
  safeEndpoint(apiBase);
  safeEndpoint(gatewayBase);
  return { apiBase, gatewayBase };
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export interface DeviceToken {
  apiKey: string;
  tokenId: string | null;
  deviceLabel: string | null;
}

function errorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    if (parsed && typeof parsed.error === "string") return parsed.error;
  } catch {
    // fall through to status
  }
  return `HTTP ${status}`;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  safeEndpoint(url);
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

export async function deviceStart(apiBase: string): Promise<DeviceStart> {
  const api = safeEndpoint(apiBase);
  const res = await fetchWithTimeout(`${trimSlash(apiBase)}/api/client/device/start`, {
    method: "POST",
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
  }, 15_000);
  const text = await res.text();
  if (!res.ok) throw new Error(`device start failed: ${errorMessage(res.status, text)} (${res.status})`);
  const body = JSON.parse(text) as Record<string, unknown>;
  const deviceCode = String(body.device_code ?? "");
  const verificationUrl = String(body.verification_url ?? "");
  if (!deviceCode || !verificationUrl) throw new Error("device start failed: response is missing device_code/verification_url");
  const userCode = body.user_code;
  if (typeof userCode !== "string" || !/^[A-Za-z0-9-]+$/.test(userCode)
    || verificationUrl !== `${api.origin}/device?user_code=${userCode}`) {
    throw new Error("Tokenplan вернул неверный адрес подтверждения входа. Проверьте публичный адрес сервера (ServerAddress).");
  }
  return {
    deviceCode,
    userCode,
    verificationUrl,
    expiresIn: typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 600,
    interval: typeof body.interval === "number" && body.interval > 0 ? body.interval : 5,
  };
}

export function openBrowser(url: string): void {
  if (process.env[NO_BROWSER_ENV] === "1") return;
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening the browser is a convenience; the printed URL is the fallback.
  }
}

function retryAfterMs(res: Response, fallbackMs: number): number {
  const header = res.headers.get("retry-after");
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return fallbackMs;
}

const LOGIN_ERRORS = {
  LOGIN_EXPIRED: "Срок действия кода истёк. Запустите установщик заново, чтобы получить новый код.",
  LOGIN_DENIED: "Вход отменён. Чтобы подключить Tokenplan, запустите установщик заново и подтвердите вход в браузере.",
  DEVICE_LIMIT: "Достигнут лимит устройств. Отключите ненужное устройство в личном кабинете Tokenplan и повторите установку.",
  BROWSER_FAILED: "Не удалось открыть страницу входа. Выберите браузер по умолчанию в параметрах Windows и повторите установку.",
  LOGIN_UNAVAILABLE: "Не удалось подключиться к Tokenplan. Проверьте интернет и повторите установку.",
};

export class DeviceLoginError extends Error {
  readonly code: keyof typeof LOGIN_ERRORS;
  constructor(code: keyof typeof LOGIN_ERRORS) {
    super(LOGIN_ERRORS[code]);
    this.code = code;
  }
}

function loginFailure(code: string): DeviceLoginError {
  switch (code) {
    case "expired_token": return new DeviceLoginError("LOGIN_EXPIRED");
    case "access_denied": return new DeviceLoginError("LOGIN_DENIED");
    case "device_limit": return new DeviceLoginError("DEVICE_LIMIT");
    default: return new DeviceLoginError("LOGIN_UNAVAILABLE");
  }
}

// Polls until approval, the deadline (expires_in), or a terminal error.
// A bare 429 (rate limit, no JSON body) waits Retry-After and keeps polling.
export async function pollDeviceToken(apiBase: string, start: DeviceStart): Promise<DeviceToken> {
  const intervalMs = Math.max(1, start.interval || 5) * 1000;
  const deadline = Date.now() + start.expiresIn * 1000;
  for (;;) {
    if (Date.now() >= deadline) {
      throw new DeviceLoginError("LOGIN_EXPIRED");
    }
    let res: Response;
    try {
      res = await fetchWithTimeout(`${trimSlash(apiBase)}/api/client/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT },
        body: JSON.stringify({ device_code: start.deviceCode }),
      }, 15_000);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(Math.min(intervalMs, deadline - Date.now()));
      continue;
    }
    if (res.status === 429) {
      const bodyText = await res.text().catch(() => "");
      let code = "";
      try {
        const parsed = JSON.parse(bodyText) as { error?: unknown };
        if (parsed && typeof parsed.error === "string") code = parsed.error;
      } catch {
        // голый 429 без JSON — это rate limit, ниже ожидание по Retry-After
      }
      if (code) {
        // Терминальный 429 с кодом (например device_limit): не ждём дедлайна впустую.
        throw loginFailure(code);
      }
      const wait = retryAfterMs(res, intervalMs);
      if (Date.now() + wait > deadline) break;
      await sleep(wait);
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      const body = JSON.parse(text) as Record<string, unknown>;
      const apiKey = String(body.api_key ?? "");
      if (!apiKey) throw new Error("device token response is missing api_key");
      return {
        apiKey,
        tokenId: normalizeTokenId(body.token_id),
        deviceLabel: typeof body.device_label === "string" ? body.device_label : null,
      };
    }
    let code = "";
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string") code = parsed.error;
    } catch {
      // handled below
    }
    if (code === "authorization_pending") {
      await sleep(intervalMs);
      continue;
    }
    throw loginFailure(code);
  }
  throw new DeviceLoginError("LOGIN_EXPIRED");
}

export interface ModelsResult {
  catalog: CodexCatalog;
  payload: unknown;
}

export class DeviceKeyDenied extends Error {}

// Fail-closed catalog read: throws on transport error, non-200, or empty list.
export async function fetchModels(gatewayBase: string, apiKey: string, timeoutMs = 15_000): Promise<ModelsResult> {
  const res = await fetchWithTimeout(`${trimSlash(gatewayBase)}/models`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json", "user-agent": USER_AGENT },
  }, timeoutMs);
  if (res.status === 401 || res.status === 403) {
    const message = `key validation failed: the gateway rejected the key (HTTP ${res.status})`;
    if (tokenDenied(res.status, await deviceReply(res))) throw new DeviceKeyDenied(message);
    throw new Error(message);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`GET /models failed: ${errorMessage(res.status, text)} (${res.status})`);
  const payload = JSON.parse(text) as unknown;
  const catalog = toCodexCatalog(payload);
  if (catalog.models.length === 0) throw new EmptyCatalogError(payload);
  return { catalog, payload };
}

// The device controller confirms revocation with JSON. A 2xx login page or
// an incomplete response must leave the local device ID available for retry.
interface DeviceReply {
  revoked?: unknown;
  error?: { type?: unknown; code?: unknown; message?: unknown };
}

async function deviceReply(res: Response): Promise<DeviceReply | null> {
  const text = await res.text();
  if (res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  try { return JSON.parse(text); } catch { return null; }
}

function tokenDenied(status: number, reply: DeviceReply | null): boolean {
  const error = reply?.error;
  return status === 401 && error?.type === "new_api_error" && error.code === ""
    && typeof error.message === "string" && error.message.trim().length > 0;
}

export async function usageRejectsKey(apiBase: string, apiKey: string): Promise<boolean> {
  const headers = { authorization: `Bearer ${apiKey}`, "user-agent": USER_AGENT, accept: "application/json" };
  const check = await fetchWithTimeout(`${trimSlash(apiBase)}/api/client/usage`, { headers, cache: "no-store" }, 15_000);
  return tokenDenied(check.status, await deviceReply(check));
}

// A disconnected socket is different from a rejection or an invalid URL.
// Only known transport failures are eligible for a retry by the same device.
export class DeviceRevokeError extends Error {
  readonly kind: "transport" | "busy";
  constructor(kind: "transport" | "busy", status?: number) {
    super(status === undefined ? "revoke failed (network)" : `revoke failed (HTTP ${status})`);
    this.kind = kind;
  }
}

export async function revokeDevice(
  apiBase: string, apiKey: string, tokenId: string, options: { confirmInactive?: boolean } = {},
): Promise<"revoked" | "inactive"> {
  const base = trimSlash(apiBase);
  const headers = { authorization: `Bearer ${apiKey}`, "user-agent": USER_AGENT, accept: "application/json" };
  let res: Response;
  let reply: DeviceReply | null;
  try {
    res = await fetchWithTimeout(`${base}/api/client/devices/${encodeURIComponent(tokenId)}`, {
      method: "DELETE", headers,
    }, 15_000);
    if ([429, 500, 502, 503, 504].includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw new DeviceRevokeError("busy", res.status);
    }
    reply = await deviceReply(res);
  } catch (error) {
    const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
    if ((error instanceof Error && error.name === "TimeoutError") ||
        ["UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(cause?.code ?? "")) {
      throw new DeviceRevokeError("transport");
    }
    throw error;
  }
  if (res.status === 200 && reply?.revoked === true) return "revoked";
  if (options.confirmInactive && tokenDenied(res.status, reply) && await usageRejectsKey(base, apiKey)) return "inactive";
  throw new Error(`revoke failed (HTTP ${res.status})`);
}

export interface UsageWindow {
  usedPercent?: number;
  limitPercent?: number;
  resetsAt?: string;
}

export interface Usage {
  hasActiveSubscription?: boolean;
  plan?: string;
  periodEnd?: string;
  weekly: UsageWindow;
  monthly: UsageWindow;
  raw: unknown;
}

function windowOf(value: unknown): UsageWindow {
  const w = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    ...(typeof w.used_percent === "number" ? { usedPercent: w.used_percent } : {}),
    ...(typeof w.limit_percent === "number" ? { limitPercent: w.limit_percent } : {}),
    ...(typeof w.resets_at === "string" ? { resetsAt: w.resets_at } : {}),
  };
}

export async function fetchUsage(apiBase: string, apiKey: string): Promise<Usage> {
  const res = await fetchWithTimeout(`${trimSlash(apiBase)}/api/client/usage`, {
    headers: {
      authorization: `Bearer ${apiKey}`, accept: "application/json", "user-agent": USER_AGENT,
    },
  }, 15_000);
  if (res.status === 401 && tokenDenied(res.status, await deviceReply(res))) {
    throw new DeviceKeyDenied("GET /api/client/usage failed (401)");
  }
  if (!res.ok) throw new Error(`GET /api/client/usage failed (${res.status})`);
  const raw = JSON.parse(await res.text()) as Record<string, unknown>;
  const account = raw.account !== null && typeof raw.account === "object" ? (raw.account as Record<string, unknown>) : {};
  if (account.has_active_subscription === false) {
    return {
      hasActiveSubscription: false, weekly: {}, monthly: {},
      raw: { account: { has_active_subscription: false }, weekly: null, monthly: null },
    };
  }
  return {
    ...(account.has_active_subscription === true ? { hasActiveSubscription: true } : {}),
    ...(typeof account.plan === "string" ? { plan: account.plan } : {}),
    ...(typeof account.period_end === "string" ? { periodEnd: account.period_end } : {}),
    weekly: windowOf(raw.weekly),
    monthly: windowOf(raw.monthly),
    raw,
  };
}

export function formatPercent(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "—";
  return value > 0 && value < 1 ? "<1" : String(Math.floor(value));
}

export function formatUsage(usage: Usage): string {
  if (usage.hasActiveSubscription === false) return "Активировать Токенплан";
  const plan = usage.plan ? 'План «' + usage.plan + '»' : "Tokenplan";
  const lines = [usage.periodEnd ? plan + ' · до ' + usage.periodEnd : plan];
  const remaining = (used: number | undefined, limit: number | undefined) => {
    if (used === undefined || !Number.isFinite(used) || used < 0 ||
        limit === undefined || !Number.isFinite(limit) || limit <= 0) return "—";
    return formatPercent(Math.max(0, 100 - 100 * used / limit)) + "%";
  };
  lines.push("На неделю осталось " + remaining(usage.weekly.usedPercent, usage.weekly.limitPercent));
  lines.push("На месяц осталось " + remaining(usage.monthly.usedPercent, 100));
  return lines.join("\n");
}

// Only offer an installer from a published stable release. A tag alone
// doesn't mean the corresponding Windows download is available.
export async function newerTagNotice(currentVersion: string): Promise<string | null> {
  if (process.env.TOKENPLAN_NO_UPDATE_CHECK === "1") return null;
  try {
    const res = await fetchWithTimeout(
      "https://api.github.com/repos/stgmt/codex-desktop-tokenplan-plugin/releases/latest",
      { headers: { accept: "application/vnd.github+json", "user-agent": USER_AGENT } },
      5_000,
    );
    if (!res.ok) return null;
    const release = await res.json() as { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: {name:string}[] };
    const tag = release.tag_name;
    if (release.draft !== false || release.prerelease !== false || typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag)) return null;
    const version = tag.slice(1);
    const file = `Tokenplan-Codex-${version}-x64.exe`;
    if (!release.assets?.some(asset => asset.name === file)) return null;
    const [current, suffix] = currentVersion.split("-", 2);
    if (!current || !/^\d+\.\d+\.\d+$/.test(current)) return null;
    const order = version.localeCompare(current, "en", {numeric:true});
    if (order < 0 || (order === 0 && !suffix)) return null;
    return `Обновление ${tag} для Windows: закройте Codex и запустите ${file} со страницы https://github.com/stgmt/codex-desktop-tokenplan-plugin/releases/tag/${tag}`;
  } catch {
    return null;
  }
}
