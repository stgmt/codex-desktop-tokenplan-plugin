import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const RELEASES = "https://github.com/stgmt/codex-desktop-tokenplan-plugin/releases";
const RELEASE_KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEB0hGCEmZSPDfiucVZqCzTbVxlJEtQpvjne7Ysgbl5oZpYNiWG6ZgWlR+TvX96x18uyXczPkX/Yy2JsR+fVV40g==";
const MAX_BYTES = 160 * 1024 * 1024;
const STABLE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export type Release = { version: string; bytes: number; sha256: string };
type Get = (url: string, options: RequestInit) => Promise<Response>;

export function newerVersion(next: string, current: string) {
  if (!STABLE.test(next) || !STABLE.test(current)) return false;
  const from = current.split(".").map(Number);
  for (const [i, part] of next.split(".").entries()) {
    if (+part !== from[i]) return +part > from[i]!;
  }
  return false;
}

export function readRelease(raw: string, publicKey?: KeyObject): Release {
  const { version, bytes, sha256, signature } = JSON.parse(raw);
  if (typeof version !== "string" || !STABLE.test(version) ||
      !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
      typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    throw Error("Invalid release metadata");
  }
  const key = publicKey ?? createPublicKey({key: Buffer.from(RELEASE_KEY, "base64"), type: "spki", format: "der"});
  const payload = ["Tokenplan-Codex-Windows-x64-v1", version, bytes, sha256].join("\n");
  if (!verify("sha256", Buffer.from(payload), {key, dsaEncoding: "ieee-p1363"}, Buffer.from(signature, "base64"))) {
    throw Error("Invalid release signature");
  }
  return {version, bytes, sha256};
}

// The feed cannot choose an executable path or an arbitrary download host.
async function* download(url: string, limit: number, timeout: number, get: Get) {
  const signal = AbortSignal.timeout(timeout);
  for (let i = 0; i < 5; i++) {
    const res = await get(url, {redirect:"manual", signal, headers:{"user-agent":"Tokenplan-Codex-Windows", "accept-encoding":"identity"}});
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      if (!location) throw Error("Missing redirect");
      const next = new URL(location, url);
      if (next.username || next.password || next.protocol !== "https:" || next.port ||
          !(next.href.startsWith(RELEASES + "/download/") ||
            next.hostname === "release-assets.githubusercontent.com" || next.hostname === "objects.githubusercontent.com")) {
        throw Error("Unexpected download location");
      }
      url = next.href;
      continue;
    }
    if (res.status !== 200 || !res.body || Number(res.headers.get("content-length")) > limit) {
      await res.body?.cancel();
      throw Error("Download unavailable");
    }
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > limit) throw Error("Release exceeds size limit");
      yield chunk;
    }
    return;
  }
  throw Error("Too many redirects");
}

async function latest(get: Get, key?: KeyObject) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of download(RELEASES + "/latest/download/tokenplan-windows.json", 2048, 20_000, get)) {
    chunks.push(chunk);
  }
  return readRelease(Buffer.concat(chunks).toString("utf8"), key);
}

async function checkInstaller(path: string, release: Release) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== release.bytes) throw Error("Invalid installer length");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== release.sha256) throw Error("Invalid installer digest");
}

export interface UpdateHost {
  cache: string;
  current: string;
  stillInstalled(): Promise<boolean>;
  waitUntilClosed(): Promise<boolean>;
  install(path: string, release: Release): Promise<"handed-off" | "not-installed">;
  report(state: string, next?: string): Promise<void>;
}

// Only the installed CLI supplies the production host. No command line or
// environment variable can override the verification key or feed.
export async function checkForUpdate(host: UpdateHost, get: Get = fetch, key?: KeyObject) {
  if (!await host.stillInstalled()) return;
  await host.report("checking");
  const release = await latest(get, key);
  if (!newerVersion(release.version, host.current)) return host.report("current");
  const name = "Tokenplan-Codex-" + release.version + "-x64.exe";
  const dir = await mkdtemp(join(host.cache, "download-"));
  const file = join(dir, name);
  let handedOff = false;
  try {
    await host.report("downloading", release.version);
    await pipeline(download(RELEASES + "/download/v" + release.version + "/" + name, release.bytes, 300_000, get),
      createWriteStream(file, { flags: "wx", mode: 0o600 }));
    await checkInstaller(file, release);
    await host.report("waiting-for-exit", release.version);
    if (!await host.waitUntilClosed() || !await host.stillInstalled()) return host.report("deferred", release.version);
    // A session can last several days. Respect a withdrawn or superseded release.
    const active = await latest(get, key);
    if (release.version !== active.version || release.sha256 !== active.sha256 || release.bytes !== active.bytes) {
      return host.report("withdrawn", release.version);
    }
    await checkInstaller(file, release);
    await host.report("installing", release.version);
    const result = await host.install(file, release);
    handedOff = result === "handed-off";
    if (!handedOff) await host.report(result, release.version);
  } finally {
    if (!handedOff) await rm(dir, {recursive:true, force:true, maxRetries:20, retryDelay:250});
  }
}
