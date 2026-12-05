/* Pipkin site: picks the right download for this computer, keeps the links working when GitHub can't be reached,
   powers the real screenshot tour, permission preview and hero demo. No cookies, no analytics.
   The only external request is GitHub's public releases API. */
(function () {
  "use strict";

  const REPO = "garywu000/pipkin";
  const LATEST = "https://github.com/" + REPO + "/releases/latest/download/";
  const RELEASES = "https://github.com/" + REPO + "/releases";
  const ASSETS = {
    mac: { installer: "Pipkin-macos-arm64.dmg", zip: "Pipkin-macos-arm64.zip", kind: "dmg" },
    windows: { installer: "Pipkin-windows-x64-setup.exe", zip: "Pipkin-windows-x64.zip", kind: "exe" },
  };

  /* "mac" | "windows" | "other". iPads report a Mac browser, so a touch screen means "other". */
  function detectPlatform(info) {
    const data = info || {};
    const uaData = String(data.uaDataPlatform || "");
    const platform = String(data.platform || "");
    const ua = String(data.userAgent || "");
    const touches = Number(data.maxTouchPoints || 0);
    if (/iPhone|iPad|iPod|Android/i.test(ua) || /Android|iOS/i.test(uaData)) return "other";
    if (uaData === "macOS" || /Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return touches > 1 ? "other" : "mac";
    if (uaData === "Windows" || /^Win/i.test(platform) || /Windows NT/i.test(ua)) return "windows";
    return "other";
  }

  function pick(release, key) {
    const names = ASSETS[key];
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const find = (name) => assets.find((asset) => asset && asset.name === name && asset.browser_download_url);
    const installer = find(names.installer);
    if (installer) return { url: installer.browser_download_url, size: installer.size ?? null, kind: names.kind };
    const zip = find(names.zip);
    if (zip) return { url: zip.browser_download_url, size: zip.size ?? null, kind: "zip" };
    return { url: release.html_url || RELEASES, size: null, kind: "page" };
  }

  /* Download links for a GitHub release object, preferring the installer, then the zip, then the release page. */
  function pickAssets(release) {
    if (!release || typeof release !== "object" || !release.tag_name) {
      return {
        version: null,
        mac: { url: LATEST + ASSETS.mac.installer, size: null, kind: "dmg" },
        windows: { url: LATEST + ASSETS.windows.installer, size: null, kind: "exe" },
      };
    }
    return {
      version: String(release.tag_name).replace(/^v/i, ""),
      mac: pick(release, "mac"),
      windows: pick(release, "windows"),
    };
  }

  window.PipkinSite = { detectPlatform, pickAssets };
  if (typeof document === "undefined") return;

  /* ---------------------------------------------------------------- page wiring */
  const doc = document.documentElement;
  const $ = (id) => document.getElementById(id);
  const reduceMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  doc.classList.add("js");

  const os = detectPlatform({
    uaDataPlatform: navigator.userAgentData && navigator.userAgentData.platform,
    platform: navigator.platform,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
  });
  doc.dataset.os = os;
  const other = os === "windows" ? "mac" : "windows";
  const NAMES = { mac: "Mac", windows: "Windows" };

  function setText(id, text) { const node = $(id); if (node) node.textContent = text; }
  function megabytes(bytes) { return bytes ? Math.max(1, Math.round(bytes / 1048576)) + " MB" : ""; }

  function applyDownloads(links) {
    for (const anchor of document.querySelectorAll("a[data-os]")) {
      const target = links[anchor.dataset.os];
      if (target) anchor.href = target.url;
    }
    if (os !== "other") {
      const primary = $("download-primary");
      const final = $("download-final");
      for (const anchor of [primary, final]) {
        if (!anchor) continue;
        anchor.dataset.os = os;
        anchor.href = links[os].url;
      }
      setText("download-primary-label", "Download for " + NAMES[os]);
      setText("download-final-label", "Download for " + NAMES[os]);
      const alt = $("download-alt");
      if (alt) { alt.textContent = "Also for " + NAMES[other]; alt.href = links[other].url; }
      const size = $("download-size");
      if (size && links[os].size) { size.textContent = megabytes(links[os].size); size.hidden = false; }
    }
  }
  applyDownloads(pickAssets(null));

  /* Ask GitHub for the newest release once per visit; any failure keeps the evergreen links. */
  function fetchJSON(url) {
    const controller = "AbortController" in window ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 3500) : 0;
    return fetch(url, { headers: { Accept: "application/vnd.github+json" }, signal: controller && controller.signal, credentials: "omit", referrerPolicy: "no-referrer" })
      .then((response) => { if (!response.ok) throw new Error(String(response.status)); return response.json(); })
      .finally(() => clearTimeout(timer));
  }
  function cached(key, load) {
    try {
      const hit = sessionStorage.getItem(key);
      if (hit) return Promise.resolve(JSON.parse(hit));
    } catch (error) { /* storage blocked: just fetch */ }
    return load().then((value) => {
      try { sessionStorage.setItem(key, JSON.stringify(value)); } catch (error) { /* ignore */ }
      return value;
    });
  }
  const slim = (release) => release && ({
    tag_name: release.tag_name, html_url: release.html_url, prerelease: release.prerelease,
    assets: (release.assets || []).map((asset) => ({ name: asset.name, browser_download_url: asset.browser_download_url, size: asset.size })),
  });
  if ("fetch" in window) {
    cached("pipkin-latest", () => fetchJSON("https://api.github.com/repos/" + REPO + "/releases/latest").then(slim))
      .then((release) => {
        const links = pickAssets(release);
        applyDownloads(links);
        if (links.version) {
          setText("eyebrow-text", "Pipkin " + links.version + " · Mac & Windows · Open source");
          setText("version-line", "Version " + links.version + ", free and open source");
        }
      })
      .catch(() => {});
    cached("pipkin-beta", () => fetchJSON("https://api.github.com/repos/" + REPO + "/releases?per_page=8")
      .then((list) => slim((Array.isArray(list) ? list : []).find((release) => release && release.prerelease && !release.draft) || null)))
      .then((beta) => {
        const link = $("beta-link");
        if (link && beta && beta.html_url) { link.href = beta.html_url; link.textContent = "Try the " + beta.tag_name.replace(/^v/i, "") + " beta"; }
        /* The hero's beta pill: straight to the beta installer for this computer, or its release page. */
        const pill = $("beta-pill");
        if (pill && beta && beta.html_url) {
          const links = pickAssets(beta);
          pill.href = os !== "other" && links[os].kind !== "page" ? links[os].url : beta.html_url;
          setText("beta-pill-title", "Try the Pipkin " + links.version + " beta");
          pill.hidden = false;
          pill.classList.add("in");
        }
      })
      .catch(() => {});
  }

  /* ---------------------------------------------------------------- real screenshot feature tour */
  const tourList = $("tour-tablist");
  if (tourList) {
    const tourTabs = Array.from(tourList.querySelectorAll('[role="tab"]'));
    const tourPanels = tourTabs.map((tab) => $(tab.getAttribute("aria-controls")));
    const counter = $("tour-counter");
    let currentShot = 0;

    function selectShot(index, focusTab) {
      const total = tourTabs.length;
      if (!total) return;
      currentShot = ((index % total) + total) % total;
      tourTabs.forEach((tab, idx) => {
        const active = idx === currentShot;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        if (tourPanels[idx]) tourPanels[idx].hidden = !active;
        if (active && focusTab) tab.focus();
        if (active && tab.scrollIntoView) tab.scrollIntoView({ inline: "nearest", block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" });
      });
      if (counter) counter.textContent = (currentShot + 1) + " / " + total;
    }

    tourTabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => selectShot(idx, false));
      tab.addEventListener("keydown", (event) => {
        if (event.key === "ArrowRight") { event.preventDefault(); selectShot(idx + 1, true); }
        else if (event.key === "ArrowLeft") { event.preventDefault(); selectShot(idx - 1, true); }
        else if (event.key === "Home") { event.preventDefault(); selectShot(0, true); }
        else if (event.key === "End") { event.preventDefault(); selectShot(tourTabs.length - 1, true); }
      });
    });

    const prevBtn = $("tour-prev");
    const nextBtn = $("tour-next");
    if (prevBtn) prevBtn.addEventListener("click", () => selectShot(currentShot - 1, false));
    if (nextBtn) nextBtn.addEventListener("click", () => selectShot(currentShot + 1, false));
  }

  /* Full-size screenshot lightbox */
  const lightbox = $("lightbox");
  const lightboxImg = $("lightbox-img");
  const lightboxCap = $("lightbox-caption");
  const lightboxClose = $("lightbox-close");
  if (lightbox && lightboxImg && typeof lightbox.showModal === "function") {
    let opener = null;
    for (const btn of document.querySelectorAll(".shot-zoom")) {
      btn.addEventListener("click", () => {
        opener = btn;
        const src = btn.getAttribute("data-zoom-src");
        const caption = btn.getAttribute("data-zoom-caption") || "";
        const sourceImg = btn.parentElement && btn.parentElement.querySelector("img");
        if (src) lightboxImg.src = src;
        lightboxImg.alt = sourceImg ? sourceImg.alt : caption;
        if (lightboxCap) lightboxCap.textContent = caption;
        lightbox.showModal();
      });
    }
    const closeBox = () => {
      if (lightbox.open) lightbox.close();
      if (opener && opener.focus) opener.focus();
    };
    if (lightboxClose) lightboxClose.addEventListener("click", closeBox);
    lightbox.addEventListener("click", (event) => {
      if (event.target === lightbox) closeBox();
    });
  }

  /* ---------------------------------------------------------------- permission mode picker */
  const modeButtons = Array.from(document.querySelectorAll(".term-row[data-mode]"));
  const modeDetail = $("mode-detail");
  const MODE_COPY = {
    read: "Safe exploration: Pipkin can inspect folders, read notes and search code, but cannot write files or run commands.",
    ask: "Recommended default: Pipkin drafts every file change and command as a reviewable card before touching disk.",
    auto: "Faster iteration: file edits apply inside your chosen folder with checkpoints and undo; shell commands and connectors still ask.",
    turbo: "Hands-off local builds: file edits and sandboxed no-network commands run automatically; external writes to GitHub or Drive still ask.",
  };
  if (modeButtons.length && modeDetail) {
    modeButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.mode;
        modeButtons.forEach((otherBtn) => {
          const active = otherBtn === btn;
          otherBtn.classList.toggle("on", active);
          otherBtn.setAttribute("aria-pressed", String(active));
        });
        if (MODE_COPY[key]) modeDetail.textContent = MODE_COPY[key];
      });
    });
  }

  /* ---------------------------------------------------------------- install tabs */
  const tabs = ["mac", "windows"].map((key) => ({ key, tab: $("tab-" + key), panel: $("panel-" + key) }));
  function selectTab(key, focus) {
    for (const item of tabs) {
      if (!item.tab || !item.panel) continue;
      const on = item.key === key;
      item.tab.setAttribute("aria-selected", String(on));
      item.tab.tabIndex = on ? 0 : -1;
      item.panel.hidden = !on;
      if (on && item.panel.classList.contains("reveal")) item.panel.classList.add("in");
      if (on && focus) item.tab.focus();
    }
  }
  selectTab(os === "windows" ? "windows" : "mac", false);
  for (const item of tabs) {
    if (!item.tab) continue;
    item.tab.addEventListener("click", () => selectTab(item.key, false));
    item.tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = item.key === "mac" ? "windows" : "mac";
      selectTab(event.key === "Home" ? "mac" : event.key === "End" ? "windows" : next, true);
    });
  }
  /* "How to install" and "Also for …" lead to the matching tab. */
  for (const link of document.querySelectorAll('a[href="#install"]')) {
    link.addEventListener("click", () => { if (link.id === "download-alt") selectTab(other, false); });
  }

  /* ---------------------------------------------------------------- copy command */
  const copy = $("copy-cmd");
  if (copy) {
    copy.addEventListener("click", () => {
      const text = ($("pull-cmd") || {}).textContent || "";
      const done = () => { copy.textContent = "Copied"; copy.dataset.copied = ""; setTimeout(() => { copy.textContent = "Copy"; delete copy.dataset.copied; }, 1600); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => {});
    });
  }

  /* ---------------------------------------------------------------- reveal on scroll */
  const reveals = Array.from(document.querySelectorAll(".reveal"));
  if (reduceMotion() || !("IntersectionObserver" in window)) {
    reveals.forEach((node) => node.classList.add("in"));
  } else {
    const groups = new Map();
    reveals.forEach((node) => {
      const siblings = groups.get(node.parentElement) || 0;
      groups.set(node.parentElement, siblings + 1);
      node.style.setProperty("--delay", Math.min(siblings, 5) * 0.055 + "s");
    });
    const seen = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("in");
        seen.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -6% 0px", threshold: 0.08 });
    reveals.forEach((node) => seen.observe(node));
  }

  /* Cards follow the pointer with a soft light. */
  for (const card of document.querySelectorAll(".card")) {
    card.addEventListener("pointermove", (event) => {
      const box = card.getBoundingClientRect();
      card.style.setProperty("--mx", event.clientX - box.left + "px");
      card.style.setProperty("--my", event.clientY - box.top + "px");
    });
  }

  /* ---------------------------------------------------------------- the demo window */
  const demo = $("demo");
  if (!demo) return;
  const items = Array.from(demo.querySelectorAll("[data-at]"));
  const planRows = Array.from(demo.querySelectorAll(".plan li"));
  const clock = demo.querySelector(".clock");
  const bar = demo.querySelector(".run-bar");
  const LAST = 8;
  const STEP_MS = 1300;
  let step = 0;
  let timer = 0;
  let visible = false;

  function render(at) {
    demo.dataset.step = String(at);
    for (const node of items) {
      if (node.tagName === "LI") continue;
      node.classList.toggle("shown", Number(node.dataset.at) <= at);
    }
    planRows.forEach((row, index) => {
      const starts = Number(row.dataset.at);
      const next = planRows[index + 1] ? Number(planRows[index + 1].dataset.at) : LAST;
      row.classList.toggle("done", at >= next);
      row.classList.toggle("now", at >= starts && at < next);
    });
    const done = at >= LAST;
    demo.toggleAttribute("data-done", done);
    demo.toggleAttribute("data-approved", at >= 6);
    if (bar) bar.style.setProperty("--progress", Math.round((Math.min(at, LAST) / LAST) * 100) + "%");
    if (clock) {
      const seconds = 6 + at * 5;
      clock.textContent = "0:" + String(seconds).padStart(2, "0");
    }
  }

  function tick() {
    clearTimeout(timer);
    if (!visible || document.hidden) return;
    step = step >= LAST ? 0 : step + 1;
    render(step);
    timer = setTimeout(tick, step >= LAST ? STEP_MS * 3.2 : step === 5 ? STEP_MS * 1.6 : STEP_MS);
  }

  if (reduceMotion()) {
    render(LAST);
  } else {
    render(0);
    const watch = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) { clearTimeout(timer); timer = setTimeout(tick, 700); } else clearTimeout(timer);
    }, { threshold: 0.25 });
    watch.observe(demo);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && visible) { clearTimeout(timer); timer = setTimeout(tick, 400); } });
  }
})();
