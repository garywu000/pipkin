"""Assemble the v3.0.2 direction page: each direction is a live fragment in a scaled frame, with a light/dark toggle."""
import json, pathlib, re

here = pathlib.Path(__file__).parent
meta = {
    "claude": ("Claude", "Lumen"),
    "gemini": ("Gemini", "Clearpane"),
    "codex": ("Codex", "Clearframe"),
}
items = []
for key, (who, name) in meta.items():
    frag = here / f"dir-{key}.html"
    if not frag.exists():
        continue
    notes = here / f"dir-{key}.md"
    items.append({"id": key, "who": who, "name": name, "html": frag.read_text(),
                  "notes": notes.read_text() if notes.exists() else ""})

page = r"""<!doctype html><html><head><meta charset="utf-8"><title>Pipkin 3.0.2 — visual directions</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--pg:#f1f2f4;--ink:#14171c;--mut:#5d6570;--line:#d9dde3;--card:#fff;color-scheme:light}
:root[data-theme=dark]{--pg:#0b0c0e;--ink:#e9ecf1;--mut:#959ca8;--line:#23262b;--card:#15171a;color-scheme:dark}
body{margin:0;background:var(--pg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif}
.wrap{max-width:1260px;margin:0 auto;padding:24px 16px 60px;display:grid;gap:16px}
h1{margin:0;font-size:clamp(1.4rem,3vw,1.9rem);letter-spacing:-.03em}
.lede{margin:2px 0 0;color:var(--mut);max-width:80ch}
.bar{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;padding:10px 0;background:var(--pg)}
.seg{display:inline-flex;flex-wrap:wrap;padding:3px;border-radius:10px;background:var(--card);border:1px solid var(--line)}
.seg button{border:0;background:none;color:var(--mut);font:560 13px/1 inherit;padding:8px 13px;border-radius:7px;cursor:pointer}
.seg button[aria-pressed=true]{background:var(--ink);color:var(--pg)}
.lbl{font:600 11px/1 ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--mut)}
.stage{border-radius:14px;border:1px solid var(--line);background:var(--card);padding:12px;overflow:hidden}
.scaler{transform-origin:0 0}
.notes{white-space:pre-wrap;color:var(--mut);font-size:14px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.notes:empty{display:none}
</style></head><body><div class="wrap">
<div><h1>Pipkin 3.0.2 — visual directions</h1><p class="lede">"Glass &amp; depth": layered translucent panels, soft depth and light, refined motion. No green glows, no chat bubbles, terse copy. Each frame is the Studio layout mid Agent run, live HTML at 1180×740. Pick one (or mix parts).</p></div>
<div class="bar"><span class="lbl">Direction</span><div class="seg" id="who"></div><span class="lbl">Theme</span><div class="seg" id="theme"><button aria-pressed="true" data-t="dark">Dark</button><button aria-pressed="false" data-t="light">Light</button></div></div>
<div class="stage"><div class="scaler" id="scaler"></div></div>
<div class="notes" id="notes"></div>
</div>
<script>
const items = __DATA__;
const who = document.getElementById('who'), scaler = document.getElementById('scaler'), notes = document.getElementById('notes');
let current = items[0].id, theme = 'dark';
function mount() {
  const item = items.find(i => i.id === current);
  scaler.innerHTML = item.html;
  scaler.querySelectorAll('script').forEach(old => { const s = document.createElement('script'); s.textContent = old.textContent; old.replaceWith(s); });
  const root = scaler.firstElementChild; if (root) root.dataset.theme = theme;
  notes.textContent = item.notes;
  fit();
}
function fit() { const w = scaler.parentElement.clientWidth - 24; const k = Math.min(1, w / 1180); scaler.style.transform = 'scale(' + k + ')'; scaler.parentElement.style.height = (740 * k + 24) + 'px'; }
items.forEach(i => { const b = document.createElement('button'); b.textContent = i.who + (i.name ? ' · ' + i.name : ''); b.dataset.id = i.id; b.setAttribute('aria-pressed', String(i.id === current)); b.onclick = () => { current = i.id; who.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); mount(); }; who.append(b); });
document.getElementById('theme').querySelectorAll('button').forEach(b => b.onclick = () => { theme = b.dataset.t; document.documentElement.dataset.theme = theme; document.querySelectorAll('#theme button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); const root = scaler.firstElementChild; if (root) root.dataset.theme = theme; });
document.documentElement.dataset.theme = theme;
addEventListener('resize', fit); mount();
</script></body></html>"""
(here / "directions.html").write_text(page.replace("__DATA__", json.dumps(items).replace("</", "<\\/")))
print("built", [i["id"] for i in items])
