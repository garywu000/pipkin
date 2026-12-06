# v3.0.2 beta checklist (Lumen) — v3.0.3, v3.0.4 and v3.0.5 are also betas; the official Pipkin 3 release comes after them

Branch `v3.0-beta`. Pre-release only: it must never become Latest. v2.9.0 stays Latest until the official Pipkin 3 release.

## 1. Before publishing (done in session unless unticked)
- [x] `python3 -m pytest -q` and `node --test tests/js/*.cjs tests/acceptance/*.cjs` pass.
- [x] Browser sweep: Deck and Studio, light and dark, 1100–1280 px; run card, unfolded step, approval.
- [ ] Mac app: `mkdir -p /tmp/p302 && sh shell/package.sh /tmp/p302` → open `/tmp/p302/Pipkin.app`; check the splash is graphite (dark) / cool grey (light) with a subtle green spinner.

## 2. Publish the beta (needs your yes)
- [ ] Push `v3.0-beta`; tag `v3.0.2` on it and push the tag (CI builds `Pipkin-windows-x64`). Never move a published tag.
- [ ] Sign both zips as a beta (not required):
  `python3 updater.py sign 3.0.2 Pipkin-macos-arm64.zip Pipkin-windows-x64.zip --optional --summary "Pipkin 3 beta: the Lumen look and calmer Agent runs."`
- [ ] `gh release create v3.0.2 --verify-tag --prerelease --title "Pipkin v3.0.2 beta" --notes-file RELEASE-NOTES-3.0.2.md` with the three files.

## 3. On your Mac after installing
- [ ] Existing install: palette moved from Emerald to Lumen once; choosing Emerald again sticks after restart.
- [ ] Agent run with a small model: plan open, steps one line each, output only when unfolded; Enter/Esc on an approval; finished run collapses.
- [ ] Motion › Reduced: fades only.

## 4. Must fix before the official Pipkin 3 release (Codex backend review, 2026-12-04)
- [ ] **Required update can lock users out after staging fails** (server.py ~775): suspend the required gate after a staging error and keep Retry + access to the current build. The official release is planned as required, so this blocks it.
- [ ] **Interrupted swap can leave the install unlaunchable** (updater.py ~665): add a durable recovery that restores the previous build after a crash mid-swap.
- [ ] **Health check can commit an update after chat restore fails** (updater.py ~561): require a positive storage read before deleting the previous build.
- [ ] **Staged update can target another copy of Pipkin** (updater.py ~731): bind staged metadata to the install root.
- Not changing: a 2.9.0 user with Beta updates on is offered the beta. That is what the Beta updates switch is for.

## 5. The official Pipkin 3 release (later; version after the last beta)
- Bump `APP_VERSION` to the next version after the last beta (3.0.6 or later), merge `v3.0-beta` into `main`, sign with `--required`, publish with `--latest` (not pre-release). Run the 2.9.0 → 3.0.x and 2.8.1 → 3.0.x upgrade checks first.
