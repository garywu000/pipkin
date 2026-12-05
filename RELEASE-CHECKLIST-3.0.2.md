# v3.0.2 beta checklist (Lumen) — official release becomes v3.0.3

Branch `v3.0-beta`. Pre-release only: it must never become Latest. v2.9.0 stays Latest until v3.0.3.

## 1. Before publishing (done in session unless unticked)
- [x] `python3 -m pytest -q` and `node --test tests/js/*.cjs tests/acceptance/*.cjs` pass.
- [x] Browser sweep: Deck and Studio, light and dark, 1100–1280 px; run card, unfolded step, approval.
- [ ] Mac app: `mkdir -p /tmp/p302 && sh shell/package.sh /tmp/p302` → open `/tmp/p302/Pipkin.app`; check the splash is graphite (dark) / cool grey (light), not green.

## 2. Publish the beta (needs your yes)
- [ ] Push `v3.0-beta`; tag `v3.0.2` on it and push the tag (CI builds `Pipkin-windows-x64`). Never move a published tag.
- [ ] Sign both zips as a beta (not required):
  `python3 updater.py sign 3.0.2 Pipkin-macos-arm64.zip Pipkin-windows-x64.zip --optional --summary "Pipkin 3 beta: the Lumen look and calmer Agent runs."`
- [ ] `gh release create v3.0.2 --verify-tag --prerelease --title "Pipkin v3.0.2 beta" --notes-file RELEASE-NOTES-3.0.2.md` with the three files.

## 3. On your Mac after installing
- [ ] Existing install: palette moved from Emerald to Lumen once; choosing Emerald again sticks after restart.
- [ ] Agent run with a small model: plan open, steps one line each, output only when unfolded; Enter/Esc on an approval; finished run collapses.
- [ ] Motion › Reduced: fades only.

## 4. Official v3.0.3 (later)
- Bump `APP_VERSION` to 3.0.3, merge `v3.0-beta` into `main`, sign with `--required`, publish with `--latest` (not pre-release). Run the 2.9.0 → 3.0.3 and 2.8.1 → 3.0.3 upgrade checks first.
