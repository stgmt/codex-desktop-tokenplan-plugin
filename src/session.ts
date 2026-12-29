import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { parseCredential, pathsFor, writeAtomic, writeCredential, type Paths } from "./credential.ts";
import {
  DeviceKeyDenied, fetchModels, revokeDevice, usageRejectsKey,
  type DeviceToken, type GatewayConfig,
} from "./gateway.ts";
import { checkDesktopProvider, isManaged, parseProfile, PROVIDER } from "./profile.ts";
import { table } from "./table.ts";

const SIGNED_OUT = "tokenplan-signed-out-v1\n";

export class SessionChanged extends Error {
  constructor() { super("Подключение Tokenplan уже меняется или изменилось. Обновите состояние и повторите действие."); }
}

// The OS releases the named pipe when the CLI exits, including a killed login.
// The address is per canonical CODEX_HOME. No key or traffic uses this pipe.
export async function withSessionLock<T>(home: string, operation: () => Promise<T>): Promise<T> {
  const dir = await realpath(home).catch(() => resolve(home));
  const id = createHash("sha256").update(process.platform === "win32" ? dir.toLowerCase() : dir).digest("hex");
  const name = `tokenplan-${id}`;
  const address = process.platform === "win32" ? `\\\\.\\pipe\\${name}`
    : process.platform === "linux" ? `\0${name}` : join(tmpdir(), name.slice(0, 38));
  const lock = createServer(socket => socket.destroy());
  await new Promise<void>((ready, reject) => {
    lock.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new SessionChanged() : e));
    lock.listen(address, ready);
  });
  try { return await operation(); } finally { lock.close(); }
}

async function localFile(path: string): Promise<Buffer | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Необычный тип файла Tokenplan.");
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// A missing or unreadable key alone is not proof of an intentional logout.
async function hasLogoutMarker(p: Paths): Promise<boolean> {
  const marker = await localFile(p.signedOut);
  if (!marker) return false;
  if (marker.toString() !== SIGNED_OUT) throw new Error("Не удалось проверить запись выхода из Tokenplan.");
  return true;
}

export async function signedOut(p: Paths): Promise<boolean> {
  return await hasLogoutMarker(p) && (await localFile(p.credential)) === null;
}

function fingerprint(bytes: Buffer | null): string {
  return bytes === null ? "none" : createHash("sha256").update(bytes).digest("hex");
}

async function checkProfile(p: Paths, config: GatewayConfig) {
  const text = await readFile(p.profile, "utf8");
  const profile = parseProfile(text);
  const provider = table(table(profile.model_providers)[PROVIDER]);
  const desktop = parseProfile(await readFile(join(p.codexHome, "config.toml"), "utf8"));
  if (!isManaged(text) || profile.model_provider !== PROVIDER ||
      config.gatewayBase !== `${config.apiBase}/v1` || provider.model_catalog_url !== `${config.gatewayBase}/codex/models` ||
      !checkDesktopProvider(desktop, profile, config.gatewayBase, "install")) {
    throw new Error("Не удалось проверить установленный профиль Tokenplan.");
  }
}

// Standalone session operations never install a provider or rewrite a Codex profile.
export async function changeSession(
  action: "login" | "logout", home: string, config: GatewayConfig,
  authorize: (reconnect: boolean) => Promise<DeviceToken>,
): Promise<number> {
  const p = pathsFor(home);
  if (!(await lstat(p.tokenplanDir)).isDirectory()) throw new Error("Нет папки Tokenplan.");
  const raw = await localFile(p.credential);
  const identity = fingerprint(raw);
  const expected = process.env.TOKENPLAN_EXPECT_CREDENTIAL_SHA256;
  if (expected !== undefined && expected !== identity) throw new SessionChanged();
  const saved = raw && parseCredential(raw.toString());
  if (raw && (!saved || !saved.api_key.trim() || saved.gateway_base !== config.gatewayBase ||
      (saved.token_id === null && JSON.parse(raw.toString()).token_id !== null) ||
      (saved.token_id !== null && !/^[1-9]\d*$/.test(saved.token_id)))) {
    throw new Error("Не удалось проверить подключение Tokenplan.");
  }
  const checkCurrent = async () => {
    await checkProfile(p, config);
    if (fingerprint(await localFile(p.credential)) !== identity) throw new SessionChanged();
  };
  await checkCurrent();
  const marked = await hasLogoutMarker(p);
  const catalog = await localFile(p.catalog);
  if (action === "logout") {
    if (!saved && !marked) throw new Error("Не удалось проверить устройство Tokenplan.");
    if (catalog) await (await open(p.catalog, "r+")).close();
    let confirmed = true;
    if (saved) {
      await (await open(p.credential, "r+")).close();
      await checkCurrent();
      confirmed = saved.token_id !== null &&
        await revokeDevice(config.apiBase, saved.api_key, saved.token_id, { confirmInactive: true }) === "revoked";
      await checkCurrent();
      if (!(await localFile(p.signedOut))) await writeFile(p.signedOut, SIGNED_OUT, { flag: "wx", mode: 0o600 });
    }
    // A Windows reader can briefly keep a handle open. Retry only the local
    // cleanup, under the same lock, and never unlink a replacement login.
    for (let attempt = 0; ; attempt++) {
      try {
        await checkCurrent();
        await rm(p.catalog, { force: true });
        if (saved) await rm(p.credential);
        break;
      } catch (error) {
        if (process.platform !== "win32" || attempt >= 4 ||
            !["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "")) throw error;
        await delay(100 * (attempt + 1));
      }
    }
    console.log(confirmed ? "Вы вышли из Tokenplan." :
      "Локальный выход выполнен. Отзыв ключа не подтверждён. Проверьте устройства в личном кабинете.");
    return confirmed ? 0 : 5;
  }

  if (saved) {
    try {
      const { catalog } = await fetchModels(config.gatewayBase, saved.api_key);
      await checkCurrent();
      // The HUD only offers reconnection for an inactive credential.
      if (expected !== undefined) throw new SessionChanged();
      await writeAtomic(p.catalog, `${JSON.stringify(catalog, null, 2)}\n`);
      if (marked) await rm(p.signedOut);
      console.log("Вы уже вошли в Tokenplan.");
      return 0;
    } catch (error) {
      if (!(error instanceof DeviceKeyDenied) ||
          !await usageRejectsKey(config.apiBase, saved.api_key)) throw error;
    }
  }
  await checkCurrent();
  const token = await authorize(Boolean(saved));
  if (!token.tokenId || !/^[1-9]\d*$/.test(token.tokenId)) throw new Error("Нет номера выданного устройства.");
  try {
    const models = await fetchModels(config.gatewayBase, token.apiKey);
    await checkCurrent();
    await writeAtomic(p.catalog, `${JSON.stringify(models.catalog, null, 2)}\n`);
    try {
      if (marked) await rm(p.signedOut);
      await checkCurrent();
      await writeCredential(p.credential, {
        version: 1, api_key: token.apiKey, token_id: token.tokenId,
        device_label: token.deviceLabel, gateway_base: config.gatewayBase,
      });
    } catch (error) {
      if (fingerprint(await localFile(p.credential)) === identity) {
        if (marked) await writeAtomic(p.signedOut, SIGNED_OUT);
        if (catalog) await writeAtomic(p.catalog, catalog);
        else await rm(p.catalog, { force: true });
      }
      throw error;
    }
  } catch (error) {
    await revokeDevice(config.apiBase, token.apiKey, token.tokenId).catch(() => {
      console.error("Не удалось отозвать новое устройство. Проверьте список устройств в личном кабинете.");
    });
    throw error;
  }
  console.log("Вы вошли в Tokenplan.");
  return 0;
}
