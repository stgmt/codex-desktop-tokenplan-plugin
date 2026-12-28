"""Exercise the shipped Tokenplan panel without opening the user's Codex."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace

import pytest
from playwright.sync_api import expect, sync_playwright
from PyInstaller.archive.readers import CArchiveReader

from codex_usage_hud import tokenplan_usage
from codex_usage_hud.platforms.codex_theme import CodexThemeSnapshot, _contrast_ratio
from codex_usage_hud.renderer_catalog import renderer_hud_script_with_model_catalog
from codex_usage_hud.renderer_payload_builder import _renderer_theme_payload
from codex_usage_hud.renderer_payloads import payload_domains


ROOT = Path(__file__).resolve().parents[1]
HUD = ROOT / "plugins/codex-desktop-tokenplan/dist/hud/codex-hud.exe"
THEMES = {
    "light": {"surface": "#f7f8fb", "ink": "#171717", "accent": "#339cff"},
    "dark": {"surface": "#0f0f11", "ink": "#e3e4e6", "accent": "#5e6ad2"},
}

# РИСК: подставляем разметку поля ввода и ответы шлюза. Применение скрипта
# в самом Codex Desktop, фоновый таймер и списание по подписке тут не проверяются.
COMPOSER = """
<main class="_ComposerLayoutRoot_test" style="position:fixed; bottom:40px; left:40px; right:40px">
  <div class="ProseMirror" contenteditable="true" style="height:64px"></div>
  <div class="composer-footer" style="display:flex; justify-content:space-between">
    <button>+</button><button>Model</button>
  </div>
</main>
"""


def text_contrast(label):
    expect(label).to_be_visible()
    # Draw two pixels with the actual CSS backgrounds, adding the text colour
    # and label opacity only to the second pixel. The pill itself is transparent.
    pixels = label.evaluate("""node => {
        const ctx = new OffscreenCanvas(2, 1).getContext('2d');
        const layers = [];
        for (let el = node; el; el = el.parentElement) layers.unshift(getComputedStyle(el));
        for (const style of layers) {
            ctx.fillStyle = style.backgroundColor;
            ctx.fillRect(0, 0, 2, 1);
        }
        ctx.fillStyle = getComputedStyle(node).color;
        ctx.globalAlpha = Number(getComputedStyle(node).opacity);
        ctx.fillRect(1, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 2, 1).data);
    }""")
    return _contrast_ratio("#" + bytes(pixels[:3]).hex(), "#" + bytes(pixels[4:7]).hex())


def capture(page, variant, state):
    destination = os.environ.get("TOKENPLAN_HUD_ARTIFACTS")
    if destination:
        page.screenshot(path=Path(destination) / f"{variant}-{state}.png",
                        clip={"x": 20, "y": 350, "width": 800, "height": 240})


# РИСК: сервер возвращает расход двух тестовых подписок и задерживает ответ.
# Проверяем клиентский кэш, а не списания на сервере или переключение Windows.
@pytest.fixture
def usage_pair(tmp_path, monkeypatch):
    a, b = tmp_path / "first", tmp_path / "second"
    monkeypatch.setenv("CODEX_HOME", str(a))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setattr(tokenplan_usage, "_cache", {})
    state = SimpleNamespace(first=a, second=b, now=0, calls=[], delay_first=False,
                            waiting=Event(), release=Event(), failure=None)
    monkeypatch.setattr(tokenplan_usage, "time", SimpleNamespace(monotonic=lambda: state.now))

    class Gateway(BaseHTTPRequestHandler):
        def do_GET(self):
            user = {"Bearer test-only-a": "A", "Bearer test-only-b": "B"}.get(self.headers.get("Authorization"))
            if self.path != "/api/client/usage" or not user:
                self.send_error(403)
                return
            state.calls.append(user)
            if state.failure == "disconnect":
                self.close_connection = True
                return
            if state.failure == "revoked":
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"type":"new_api_error","code":"","message":"invalid"}}')
                return
            if state.delay_first and len(state.calls) == 1:
                state.waiting.set()
                if not state.release.wait(timeout=6):
                    self.send_error(504)
                    return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "account": {"plan": f"Usage-{user}"},
                "weekly": {"used_percent": 11 if user == "A" else 22},
                "monthly": {"used_percent": 33 if user == "A" else 44},
            }).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server:
        for home, user in [(a, "a"), (b, "b")]:
            (home / "tokenplan").mkdir(parents=True)
            (home / "tokenplan/credential.json").write_text(json.dumps({
                "token_id": "1", "gateway_base": f"http://127.0.0.1:{server.server_port}/v1", "api_key": f"test-only-{user}",
            }), encoding="utf-8")
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            yield state
        finally:
            state.release.set()
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("failure", ["revoked", "disconnect"])
def test_snapshot_uses_current_home_and_clears_usage_after_failure(usage_pair, monkeypatch, failure):
    pair = usage_pair
    snapshot = tokenplan_usage.tokenplan_snapshot
    assert snapshot()["weekly"]["usedPercent"] == 11
    monkeypatch.setenv("CODEX_HOME", str(pair.second))
    assert snapshot()["monthly"]["usedPercent"] == 44
    assert "test-only-" not in json.dumps(snapshot())
    pair.now += tokenplan_usage._CACHE_TTL_SECONDS + 1
    pair.failure = failure
    unavailable = snapshot()
    assert not unavailable["available"]
    assert not {"weekly", "monthly", "plan"}.intersection(unavailable)
    assert pair.calls == ["A", "B", "B"]
    pair.failure = None
    monkeypatch.setenv("CODEX_HOME", str(pair.first))
    assert snapshot()["plan"] == "Usage-A"
    (pair.first / "tokenplan/credential.json").unlink()
    assert not snapshot()["available"]


@pytest.mark.parametrize("switch", ["key", "home", "revoked", "disconnect"])
def test_late_snapshot_cannot_restore_previous_usage(usage_pair, monkeypatch, switch):
    pair = usage_pair
    pair.delay_first = True
    snapshot = tokenplan_usage.tokenplan_snapshot
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(snapshot)
        try:
            assert pair.waiting.wait(timeout=4)
            if switch == "key":
                key = "tokenplan/credential.json"
                (pair.first / key).write_bytes((pair.second / key).read_bytes())
            elif switch == "home":
                monkeypatch.setenv("CODEX_HOME", str(pair.second))
            else:
                pair.failure = switch
            newer = snapshot()
            if pair.failure:
                assert not newer["available"]
                if switch == "revoked":
                    assert "401" in newer["error"]
            else:
                assert newer["plan"] == "Usage-B"
        finally:
            pair.release.set()
        late = pending.result(timeout=4)
    current = snapshot()
    assert "Usage-A" not in json.dumps({"late": late, "current": current})
    if pair.failure:
        assert not current["available"] and current["error"] == newer["error"]
    else:
        assert current["weekly"]["usedPercent"] == 22


@pytest.mark.parametrize("variant", ["light", "dark"])
def test_packaged_panel_shows_usage_and_clears_it_after_revocation(tmp_path, monkeypatch, variant):
    theme = CodexThemeSnapshot.from_probe_result({
        "mode": variant, "effectiveVariant": variant,
        "lightTheme": THEMES["light"], "darkTheme": THEMES["dark"],
    }, source="cdp")
    template = CArchiveReader(str(HUD)).extract(r"codex_usage_hud\assets\renderer.bundle.js")
    script = renderer_hud_script_with_model_catalog([], template=template.decode("utf-8"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    now = 0
    monkeypatch.setattr(tokenplan_usage, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(tokenplan_usage, "_cache", {})
    credential = tmp_path / "tokenplan/credential.json"
    credential.parent.mkdir()
    key = "test-only-hud-loopback"
    requests = []

    class Gateway(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("Authorization") == f"Bearer {key}"))
            if len(requests) > 8:
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"type":"new_api_error","code":"","message":"invalid"}}')
                return
            tiny = 14_455 * 100 / 15_000_000
            week, month = [(20, 40), (21.3, 41.3), (0, 0), (tiny, tiny), (50, 85), (50, 100), (0, 0), (0, 0)][len(requests) - 1]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "account": {"plan": "Pro", "period_end": "2027-01-15T00:00:00Z",
                            "has_active_subscription": len(requests) < 7,
                            **({"billing_source": "wallet", "wallet_units": 199.969028} if len(requests) == 8 else {})},
                "weekly": {"used_percent": week, "limit_percent": 50, "resets_at": "2027-01-08T00:00:00Z"},
                "monthly": {"used_percent": month, "limit_percent": 100, "resets_at": "2027-01-15T00:00:00Z"},
            }).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server, sync_playwright() as pw:
        credential.write_text(json.dumps({
            "token_id": "1", "gateway_base": f"http://127.0.0.1:{server.server_port}/v1", "api_key": key,
        }), encoding="utf-8")
        browser = pw.chromium.launch(headless=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            page = browser.new_page(viewport={"width": 840, "height": 600}, color_scheme=variant)
            page.route("**/*", lambda route: route.fulfill(content_type="text/html", body=COMPOSER))
            page.goto("http://127.0.0.1/")
            page.add_style_tag(content=f"html {{ background: {THEMES[variant]['surface']}; color-scheme: {variant} }}")
            page.add_script_tag(content=script)

            def refresh():
                domains = payload_domains({
                    "tokenplan": tokenplan_usage.tokenplan_snapshot(),
                    "theme": _renderer_theme_payload(theme),
                })
                assert key not in json.dumps(domains)
                assert page.evaluate("d => window.__codexUsageHudUpdate({payloadDomains: d})", domains)

            refresh()
            panel = page.locator('[data-panel="request"]')
            main = panel.locator(".codex-usage-hud-main")
            expect(main).to_be_visible()
            expect(main).to_have_accessible_name("Tokenplan · Осталось 60% месячного бюджета. За последние 7 дней потрачено 20% месячного бюджета.")
            assert main.inner_text() == "Tokenplan · Осталось 60%"
            assert text_contrast(main.locator(".tokenplan-pill-name:visible")) >= 4.5
            assert text_contrast(main.locator(".tokenplan-full")) >= 4.5
            capture(page, variant, "inline")
            editor = page.locator(".ProseMirror")
            editor.fill("Черновик")
            for _ in range(2):
                main.click()
                page.keyboard.press("Escape")
                expect(panel).to_have_attribute("data-expanded", "false")
                expect(panel.locator('[data-action="toggle"],button,.codex-usage-hud-expanded-shell')).to_have_count(0)
                expect(editor).to_have_text("Черновик")
            for name, remaining in [
                ("second", "58,7%"), ("zero", "100%"), ("first-charge", ">99,9%"),
                ("low", "15%"), ("empty", "0%"),
            ]:
                now += tokenplan_usage._CACHE_TTL_SECONDS + 1
                refresh()
                assert main.inner_text() == "Tokenplan · Осталось " + remaining
                assert text_contrast(main.locator(".tokenplan-full")) >= 4.5
                capture(page, variant, name)
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            expect(main).to_have_attribute("href", "https://tokenplan.aipomogator.ru/wallet")
            expect(main).to_contain_text("Проверить баланс")
            expect(main).not_to_contain_text("%")
            capture(page, variant, "check-wallet")
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            assert main.inner_text() == "Tokenplan · Кошелёк 199,969028 ед."
            assert main.get_attribute("href") is None
            capture(page, variant, "wallet")
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            assert requests == [("/api/client/usage", True)] * 9
            assert main.inner_text() == "Tokenplan · Войти через установщик"
            assert "199" not in main.inner_text() + main.get_attribute("aria-label")
            assert main.get_attribute("href") is None
            assert text_contrast(main.locator(".tokenplan-full")) >= 4.5
            capture(page, variant, "revoked")
        finally:
            server.shutdown()
            thread.join()
            browser.close()
