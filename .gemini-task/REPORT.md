# Pipkin Website Polish Report

Branch: `site-polish` (local commits only; nothing pushed, tagged, or published).

## 1. What changed

### Real App Feature Tour (`site/index.html`, `site/style.css`, `site/app.js`)
- Added an interactive **Inside the app** (`#tour`) showcase directly below the trust band featuring **8 fresh, real screenshots** captured from Pipkin v3 (Lumen dark theme):
  1. **Chat** (`site/assets/shots/chat.webp`) — Markdown, LaTeX equation, table, and expanded collapsible Thinking on `gemma3:12b`.
  2. **Agent approval** (`site/assets/shots/agent-approval.webp`) — Active plan (`1/3`), completed reads, and the amber-bordered diff approval card with `Deny [esc]` / `Apply change [↩]`.
  3. **Studio canvas** (`site/assets/shots/studio-canvas.webp`) — Studio layout with the right-hand `Plan | Changes | Output | Tools` canvas showing color-coded diffs (`✓ OK`).
  4. **Real outputs** (`site/assets/shots/outputs.webp`) — Completed Work result cards (`site/index.html`, `site/vectors.html`, `site/study-guide.pdf`) with green verification checks and cited source notes.
  5. **Model memory** (`site/assets/shots/model-memory.webp`) — Live Mac memory telemetry popover with RAM chart, breakdown, Ollama residency, and Auto-protect.
  6. **Voice & dictation** (`site/assets/shots/voice-settings.webp`) — Settings › Voice tab with on-device whisper.cpp model choices, language picker, and Advanced preview toggle.
  7. **Scheduled tasks** (`site/assets/shots/scheduled-tasks.webp`) — Scheduled dialog showing the `Waiting for you` inbox and recurring background tasks.
  8. **GitHub & Drive** (`site/assets/shots/connectors.webp`) — Settings › Connected accounts showing scoped GitHub and Google Drive cards with approval toggles.
- Implemented accessible keyboard-operable tabs (`role="tablist"`, `ArrowLeft`/`ArrowRight`/`Home`/`End`, roving `tabIndex`), Previous/Next controls, a live `1 / 8` counter (`aria-live="polite"`), horizontally scrollable tabs on mobile, and a native `<dialog>` full-size lightbox (`Expand`) with Escape/backdrop close and focus restoration.

### More Engaging Page Flow & Interactivity
- **How it works (`#how`)**: Added a 4-step sequence (*Pick a folder and a model → Read the plan before edits → Approve exact diffs → Verify checks and undo anytime*) paired with a **real 4-frame looping animated capture** (`agent-flow.webp`) of Pipkin 3 Studio stepping from Plan → Diff Approval → Changes → Verified Outputs.
  - Wrapped in `<picture>` with `<source media="(prefers-reduced-motion: no-preference)" srcset="assets/shots/agent-flow.webp">` and `<img src="assets/shots/agent-flow-static.webp">` so browsers automatically serve the static frame with zero movement under `prefers-reduced-motion: reduce`.
- **Interactive Permission Modes (`#agent`)**: Converted the four permission rows (`Read only`, `Ask first`, `Auto-edit`, `Turbo`) into real `<button>` controls with `aria-pressed` state and a live description readout (`#mode-detail`).
- **Why local (`#why-local`)**: Added a responsive side-by-side comparison table contrasting **Pipkin · Local** against **Typical cloud AI** across privacy, pricing, file editing, voice, offline work, and native footprint.
- **Smoother Scroll Reveals & Contrast**: Replaced blur-based reveal animations with lighter opacity/translate transitions (`prefers-reduced-motion: no-preference` only) and raised muted/faint text contrast across dark graphite surfaces.
- **Stronger Final CTA**: Elevated the closing section into a centered Lumen glass card with radial sage highlight, primary OS download button (`#download-final`), secondary `All releases` button, live stable/beta version line, and trust strip (`MIT licensed · Ed25519 signed updates · Zero telemetry`).
- **Strict Rules Preserved**: Exact CSP meta tag unchanged, zero inline `<script>`, zero `style=""` attributes, zero new external origins, stable release kept primary (`v2.9.0`) with Beta pill secondary, and all acceptance-test IDs/contracts intact.

## 2. Captures & How They Were Produced

All captures were produced from the real Pipkin v3 server running inside an isolated temporary `HOME` (`tempfile.mkdtemp`) so the maintainer's personal data was never touched:

```sh
HOME="<temp-dir>" python3 -B server.py --serve --port 8799
node /Users/xianhaowuschool/.claude/skills/trio-claude-gemini-codex/scripts/capture_screens.mjs <shots.json> <out-dir>
```

- Seeded the isolated temp `HOME`'s `settings.json` (selecting public open model `gemma3:12b`), synthetic `schedules.json` (generic `study-notes` and `reading-list` tasks), and headless Chrome's isolated IndexedDB/localStorage with synthetic educational conversations and Agent runs.
- Every raw `1280×840 @2x` PNG was inspected visually for framing, typography, contrast, and privacy (zero personal names, real file paths, emails, tokens, or custom local model names), then optimized with Pillow (`PIL 11.1.0`) to 2x retina WebP well below the 300 KB budget:

| Asset (`site/assets/shots/`) | Dimensions | Size | Notes |
| --- | --- | --- | --- |
| `chat.webp` | 1920×1260 | 68.1 KB | Chat (Thinking, Markdown, LaTeX, table) |
| `agent-approval.webp` | 1920×1260 | 60.1 KB | Agent plan + diff approval card |
| `studio-canvas.webp` | 1920×1260 | 109.0 KB | Studio Changes tab with unified diffs |
| `outputs.webp` | 1920×1260 | 80.9 KB | Work result cards + Studio Output tab |
| `model-memory.webp` | 1920×1260 | 65.7 KB | Real Mac memory telemetry popover |
| `voice-settings.webp` | 1920×1260 | 28.7 KB | Settings › Voice dictation models |
| `scheduled-tasks.webp` | 1920×1260 | 46.1 KB | Scheduled inbox & tasks dialog |
| `connectors.webp` | 1920×1260 | 59.3 KB | Settings › Connected accounts (GitHub & Drive) |
| `agent-flow.webp` | 1440×945 | 129.4 KB | 4-frame looping animated WebP of Studio run |
| `agent-flow-static.webp` | 1440×945 | 59.0 KB | Static frame for `prefers-reduced-motion: reduce` |

## 3. What Could Not Be Done / Constraints

- **MP4/WebM video encoding**: `ffmpeg` is not installed on this machine, so instead of an encoded `<video>`, I assembled 4 real sequential Studio captures into a crisp 129 KB animated WebP (`agent-flow.webp`) paired with a static reduced-motion `<picture>` fallback (`agent-flow-static.webp`). This works without changing CSP and guarantees zero motion under `prefers-reduced-motion: reduce`.
- **Bundled speech engine in source tree**: Running directly from source (`server.py --serve`) does not include the release-packaged `whisper.cpp` binary, so `voice-settings.webp` displays the real Settings › Voice UI with its three downloadable dictation tiers and settings controls (with the source-build notice line at top).
- **Live Ollama inference during capture**: While local Ollama models were installed (`gemma3:12b`, `llama3.2:3b`), using deterministic synthetic conversations/runs seeded into the isolated Chrome profile's IndexedDB avoided exposing unrelated personal custom models on the machine and ensured exact, concise Markdown/LaTeX/diff/output states rendered by Pipkin's real UI engine.

## 4. Test & QA Results

- **Acceptance tests** (`node --test tests/acceptance/site-download.test.cjs`): **26 / 26 passed** (0 failed) — verified exact CSP meta tag, zero inline JS/CSS/handlers, `#download-primary`/`#download-mac`/`#download-windows` evergreen URLs, `#tab-mac`/`#tab-windows` tablist, exact platform requirement strings, `prefers-reduced-motion` CSS rule, and `PipkinSite` platform/asset logic.
- **Visual & Responsive QA** (headless Chrome via `capture_screens.mjs` serving `site/` locally):
  - **Desktop (`1280×860`, dark)**: Verified Hero, Feature Tour, How it works, Why local, and Final CTA. Confirmed `ArrowRight` keyboard navigation advances `#tour-counter` to `2 / 8`, permission buttons toggle `aria-pressed`, and `#lightbox` opens/closes cleanly. Zero horizontal overflow.
  - **Tablet (`768×1024`, dark)**: Verified responsive grid, wrapped tour tabs, and zero horizontal overflow.
  - **Phone (`375×812`, touch, dark)**: Verified stacked download CTAs, live GitHub release detection (`v2.9.0` stable + `v3.0.3` beta pill), horizontally scrollable tour tabs, single-line `Pipkin · Local` comparison header, and zero horizontal overflow across all sections.
- **Reduced Motion & Console/CSP Check** (headless Chrome with `prefers-reduced-motion: reduce`):
  - `hiddenReveals: 0` (all `.reveal` elements immediately visible at `opacity: 1`).
  - Hero `#demo` rendered directly in final static state (`data-step="8"`).
  - `#how` `<picture>` resolved to `agent-flow-static.webp` (no animation).
  - `errors: []` (zero JS exceptions and zero CSP violations).
