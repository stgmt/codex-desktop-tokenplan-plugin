"""Exercise the shipped Tokenplan panel without opening the user's Codex."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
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
            if len(requests) > 2:
                self.send_error(401)
                return
            week, month = (20, 40) if len(requests) == 1 else (21.3, 41.3)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "account": {"plan": "Pro", "period_end": "2027-01-15T00:00:00Z"},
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
            now += tokenplan_usage._CACHE_TTL_SECONDS + 1
            refresh()
            assert requests == [("/api/client/usage", True)] * 3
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
