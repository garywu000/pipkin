# v2.9.0 release checklist

Branch `release/v2.9` (from v2.8.1). All 368 tests pass. Do these before publishing; tick each box.

## 1. Mac: upgrade path (≈10 min)
- [ ] Build: `mkdir -p /tmp/p29 && sh shell/package.sh /tmp/p29` → open `/tmp/p29/Pipkin.app`; the top bar shows the **● Pipkin 3** pill.
- [ ] Open the pill: the miniature plays (start page types its question, then Studio fills the plan and diff). **Join the waitlist** turns into **On the waitlist**; Esc and a click outside close it; **Not now** hides the pill for good.
- [ ] Settings › General › Beta updates on/off still works; **Try the beta** opens it highlighted.

## 2. Windows (your machine): upgrade and rollback (≈20 min)
- [ ] Install v2.8.1 from GitHub, open it once, send one chat.
- [ ] Publish v2.9.0 as a **draft** release is not visible to the updater, so test with the real release *after* step 4, or run `windows\build-windows.ps1` locally and launch the built app directly: the pill, popover and waitlist work, no console errors, layout fits at your window size.
- [ ] Rollback drill (after 2.9.0 is installed): make a copy of the install folder, then from v2.9.0 install a deliberately broken test build (e.g. delete `server.py` from a staged copy). Expected: Pipkin restores 2.9.0 by itself within ~60 s and shows "The update to vX couldn't start, so Pipkin restored v2.9.0…". Your chats remain.

## 3. Sign and publish (same as v2.8.1)
- [ ] `git -C ../pipkin-dev …` not needed: work in this worktree. Push the branch, merge into `main`, tag `v2.9.0`, push the tag (CI builds the Windows zip).
- [ ] Mac zip as in step 1; sign both: `python3 updater.py sign 2.9.0 Pipkin-macos-arm64.zip Pipkin-windows-x64.zip --optional --summary "The last 2.x release: safer one-click updates with automatic rollback, and a first look at Pipkin 3."`
- [ ] `gh release create v2.9.0 --verify-tag --latest …` (official, **not** pre-release) with the three files.

## 4. After publishing (start of the 2–3 day soak)
- [ ] From a v2.8.1 install, Settings › General › Check now offers v2.9.0 (not forced) and **Update now → Restart to update** lands on 2.9.0 with chats intact.

## For v3.0.2 official (later, from `v3.0-beta`)
Sign with `--required --summary "Pipkin 3: two layouts, a live Agent canvas and a calmer, faster interface. Your chats and settings come with you."` so 2.9 users see the explanation and **Back up first**.
