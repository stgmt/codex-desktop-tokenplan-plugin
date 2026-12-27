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
                self.send_error(401)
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
                "gateway_base": f"http://127.0.0.1:{server.server_port}/v1", "api_key": f"test-only-{user}",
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
            if len(requests) > 5:
                self.send_error(401)
                return
            tiny = 100 / 15_000_000
            week, month = [(20, 40), (21.3, 41.3), (0, 0), (tiny, tiny), (0, 0)][len(requests) - 1]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "account": {"plan": "Pro", "period_end": "2027-01-15T00:00:00Z",
                            "has_active_subscription": len(requests) < 5},
                "weekly": {"used_percent": week, "limit_percent": 50, "resets_at": "2027-01-08T00:00:00Z"},
                "monthly": {"used_percent": month, "limit_percent": 100, "resets_at": "2027-01-15T00:00:00Z"},
            }).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server, sync_playwright() as pw:
        credential.write_text(json.dumps({
            "gateway_base": f"http://127.0.0.1:{server.server_port}/v1", "api_key": key,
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
            button = panel.locator(".codex-usage-hud-main")
            expect(button).to_be_visible()
            expect(button).to_have_accessible_name("Tokenplan · нед. 20% · мес. 40%")
            contrasts = {"pill": text_contrast(button.locator(".tokenplan-pill-name:visible"))}
            capture(page, variant, "closed")
            button.click(timeout=5000)
            card = panel.locator(".codex-usage-hud-expanded-shell")
            expect(card).to_be_visible()
            expect(card).to_contain_text("План: Pro")
            expect(card).to_contain_text("Неделя: 20% месячного лимита (потолок 50%) · сброс 08.01")
            expect(card).to_contain_text("Месяц: 40% · сброс 15.01")
            expect(card).to_contain_text("Подписка до 15.01")
            collapse = card.get_by_role("button", name="Свернуть Tokenplan")
            contrasts["title"] = text_contrast(collapse.locator(".codex-usage-hud-title"))
            contrasts["chevron"] = text_contrast(collapse.locator('[aria-hidden="true"]'))
            contrasts["plan"] = text_contrast(card.locator('[data-field="tokenplanPlan"]'))
            capture(page, variant, "usage")
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            expect(card).to_be_visible()
            expect(card).to_contain_text("Неделя: 21.3%")
            expect(card).to_contain_text("Месяц: 41.3%")
            for expected in ["0", "<0.1"]:
                now += tokenplan_usage._CACHE_TTL_SECONDS + 1
                refresh()
                expect(card).to_contain_text(f"Неделя: {expected}%")
                expect(card).to_contain_text(f"Месяц: {expected}%")
                collapse.click(timeout=5000)
                expect(button).to_have_accessible_name(f"Tokenplan · нед. {expected}% · мес. {expected}%")
                button.click(timeout=5000)
                expect(card).to_be_visible()
            capture(page, variant, "first-charge")
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            expect(card).to_contain_text("Нет активной подписки")
            for old in ("%", "15.01", "08.01", "Pro"):
                expect(card).not_to_contain_text(old)
            capture(page, variant, "no-subscription")
            collapse.click(timeout=5000)
            expect(button).to_have_accessible_name("Tokenplan · нет подписки")
            button.click(timeout=5000)
            expect(card).to_be_visible()
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            assert requests == [("/api/client/usage", True)] * 6
            expect(card.locator('[data-field="tokenplanError"]')).to_be_visible()
            expect(card).to_contain_text("ключ отклонён (401)")
            expect(card).not_to_contain_text("Pro")
            expect(card).not_to_contain_text("15.01")
            expect(card).not_to_contain_text("%")
            capture(page, variant, "revoked")
            collapse.click(timeout=5000)
            expect(button).to_be_visible()
            expect(button).to_have_accessible_name("Tokenplan · нужен вход")
            expect(button).not_to_contain_text("%")
            assert min(contrasts.values()) >= 4.5, contrasts
        finally:
            server.shutdown()
            thread.join()
            browser.close()
