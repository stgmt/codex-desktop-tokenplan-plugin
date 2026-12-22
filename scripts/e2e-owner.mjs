// Manual HTTP smoke on an isolated New API. Never choose a different exit.
const upstream = "https://opencode.ai/zen/go";
const path = "/api/owner/pool-objects";
export function standConfig(env) {
  if (env.CI || env.GITHUB_ACTIONS || env.DRONE || env.GITLAB_CI) throw Error("Manual run only.");
  const origin = env.TOKENPLAN_STAND_URL ?? "http://127.0.0.1:3001";
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/.test(origin)) throw Error("Loopback stand required.");
  const raw = env.TOKENPLAN_PROXY_URL;
  let p;
  try { p = new URL(raw); } catch { throw Error("Set TOKENPLAN_PROXY_URL to the assigned proxy."); }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(p.protocol) || !p.port ||
      !p.hostname || p.pathname.replace(/^\//, "") || p.search || p.hash ||
      /^(?:localhost|tp-e2e-proxy|0\.0\.0\.0|\[::1\]|127\..*)$/i.test(p.hostname)) {
    throw Error("Expected an explicit external proxy assigned to this test.");
  }
  const scope = env.TOKENPLAN_GO_SCOPE?.trim();
  const price = Number(env.TOKENPLAN_GO_PRICE_USD);
  if (!scope || !Number.isFinite(price) || price <= 0) throw Error("Specify the Go account scope and confirmed subscription price.");
  return { origin: new URL(origin).origin, proxy: raw, masked: p.protocol + "//" + p.host, scope, price };
}

export async function connectStandObject(cfg, request, readKey) {
  const name = "codex-e2e";
  const call = async (endpoint, method = "GET", body) => {
    const r = await request(endpoint, {method, body});
    if (r.status !== 200 || r.json?.success !== true) throw Error("Owner API failed: " + r.status);
    return r.json.data;
  };
  const registry = "/api/owner/proxies";
  const registered = async () => (await call(registry)).filter(p => p.url === cfg.masked);
  let rows = await registered();
  if (!rows.length) {
    const {results} = await call(registry, "POST", {lines: [cfg.proxy], base_url: upstream});
    if (results?.length !== 1 || results[0].status !== "imported") throw Error("Assigned proxy import failed.");
    rows = await registered();
  }
  const proxy = rows[0];
  if (rows.length !== 1 || !Number.isSafeInteger(proxy.id) || proxy.id <= 0 ||
      (proxy.assigned_object && proxy.assigned_object !== name)) throw Error("Assigned proxy unavailable or ambiguous.");
  const probe = await call(registry + "/" + proxy.id + "/probe", "POST", {base_url: upstream});
  if (probe?.probe?.ok !== true) throw Error("Go TLS probe failed.");
  const objects = await call(path);
  if (!Array.isArray(objects) || objects.length > 1 || objects.some(o => o.name !== name)) throw Error("Isolated, single-object stand required.");
  const previous = objects.length ? await call(path + "/" + name) : null;
  if (previous && (!previous.go_profile || previous.subscription?.allowance_scope_id !== cfg.scope ||
      previous.proxy_ids?.length !== 1 || previous.proxy_ids[0] !== proxy.id ||
      previous.enabled !== true || previous.base_url !== upstream || !previous.updated_at)) throw Error("Object identity changed. Stop before updating.");
  const key = readKey();
  if (!key) throw Error("OpenCode Go credential missing.");
  const body = {key, proxy_ids: [proxy.id], go_profile: {allowance_scope_id: cfg.scope, price_usd: cfg.price, confirmed: true, slots: 1}};
  if (previous) await call(path + "/" + name, "PUT", {...body, updated_at: previous.updated_at});
  else await call(path, "POST", {...body, name});
  const result = await call(path + "/" + name);
  const links = await registered();
  if (links.length !== 1 || !links[0].alive || links[0].id !== proxy.id || links[0].assigned_object !== name ||
      !result.has_key || !result.enabled || !result.go_profile || result.base_url !== upstream ||
      result.proxy_ids?.length !== 1 || result.proxy_ids[0] !== proxy.id || result.pool?.model !== "deepseek-flash") {
    throw Error("Object, proxy or model pool readback mismatch.");
  }
  const windows = result.provider_usage?.windows;
  if (result.limiting_window || !Array.isArray(windows) || windows.length !== 3 ||
      !["5h","week","month"].every(name => windows.some(w => w.name === name)) ||
      windows.some(w => w.freshness !== "fresh" || !Number.isFinite(w.percent) || w.percent < 0 || w.percent >= 100)) throw Error("Go window is closed or unconfirmed.");
  return {name, proxyId:proxy.id};
}
