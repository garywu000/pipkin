# v3.0.2 release checklist (official Pipkin 3)

Branch `v3.0-beta`. All Python and JS tests pass. Publish only after the v2.9.0 soak (live since 2026-12-02) and your go-ahead. Tick each box.

## 1. Mac: fresh look (≈10 min)
- [ ] Build: `mkdir -p /tmp/p302 && sh shell/package.sh /tmp/p302` → open `/tmp/p302/Pipkin.app`.
- [ ] Narrow the window to about 1000 px with the side panel open, in **both** layouts (Settings › General › Layout): top-bar buttons never overlap the panel, and the panel tabs (Plan · Changes · Output · Tools) and ✕ stay visible.
- [ ] Agent run with a small model (e.g. `llama3.2:3b`): the run card says **Planning the first step…**, then **Working on: …** once a plan exists; the Plan tab shows the same; no raw `{"name": …}` JSON ever appears as an answer.
- [ ] Motion: Reduced → only fades. Light, dark and System themes look right.

## 2. Upgrade paths (≈30 min)
- [ ] **2.9.0 → 3.0.2 (Mac):** a draft release is invisible to the updater, so run the three upgrade checks right after step 3. Expected: forced-update screen with the summary and **Back up first** → **Restart to update** → lands on 3.0.2 → **Welcome to Pipkin 3** → chats and settings intact; `~/Library/Application Support/Pipkin/upgrade-snapshots/` holds a `before-3.0.2-*.json`.
- [ ] **2.9.0 → 3.0.2 (Windows, your machine):** same as above.
- [ ] **2.8.1 → 3.0.2 (Windows or Mac):** jumps straight to 3.0.2 with the old updater (no rollback). Expected: lands on 3.0.2, Welcome card, data intact. This is the known risk path; just confirm it works once.
- [ ] **Windows rollback drill** (on 3.0.2): copy the install folder, stage a deliberately broken build (delete `server.py`) and update to it. Expected: Pipkin restores 3.0.2 within ~90 s and shows the rollback notice; chats remain.

## 3. Merge, tag, sign, publish
- [ ] Merge `v3.0-beta` into `main` (expect conflicts in version files and `dist/chat.js`: keep 3.0.2 and both sides' code). Run `python3 -m pytest -q` on the result.
- [ ] Tag `v3.0.2` on `main`, push the tag (CI builds `Pipkin-windows-x64`). Never move a published tag.
- [ ] Mac zip via `sh shell/package.sh`; sign both:
  `python3 updater.py sign 3.0.2 Pipkin-macos-arm64.zip Pipkin-windows-x64.zip --required --summary "Pipkin 3: two layouts, a live Agent canvas and a calmer, faster interface. Your chats and settings come with you."`
- [ ] `gh release create v3.0.2 --verify-tag --latest --title "Pipkin v3.0.2" --notes-file RELEASE-NOTES-3.0.2.md` with the three files (official, **not** pre-release).

## 4. After publishing
- [ ] From a 2.9.0 install, **Check now** shows the required 3.0.2 update with the summary.
- [ ] README badge and download links point at v3.0.2.
