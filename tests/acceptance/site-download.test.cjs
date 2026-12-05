"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..", "..");

const EVERGREEN_MAC =
  "https://github.com/garywu000/pipkin/releases/latest/download/Pipkin-macos-arm64.dmg";
const EVERGREEN_WIN =
  "https://github.com/garywu000/pipkin/releases/latest/download/Pipkin-windows-x64-setup.exe";

const EXPECTED_CSP_DIRECTIVES = {
  "default-src": ["'self'"],
  "script-src": ["'self'"],
  "style-src": ["'self'"],
  "img-src": ["'self'", "data:"],
  "connect-src": ["https://api.github.com"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'none'"],
};

function loadSite() {
  const window = {};
  const context = vm.createContext({ window, console, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(root, "site", "app.js"), "utf8"), context);
  return window.PipkinSite;
}

const plain = (v) => JSON.parse(JSON.stringify(v));

function stripComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function parseAttributes(attrString) {
  const attrs = Object.create(null);
  const re =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrString)) !== null) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = value;
  }
  return attrs;
}

function parseOpenTags(html) {
  const cleaned = stripComments(html);
  const tags = [];
  const re = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    tags.push({
      name: m[1].toLowerCase(),
      attrs: parseAttributes(m[2]),
      raw: m[0],
    });
  }
  return tags;
}

function visibleText(html) {
  return stripComments(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&middot;|&#183;|&#x0*b7;/gi, "·")
    .replace(/&nbsp;|&#160;|&#x0*a0;/gi, " ")
    .replace(/\s+/g, " ");
}

function parseCsp(content) {
  const map = Object.create(null);
  for (const part of content.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const directive = tokens[0].toLowerCase();
    map[directive] = tokens.slice(1);
  }
  return map;
}

describe("site/ static files and HTML contract", () => {
  const indexPath = path.join(root, "site", "index.html");
  const stylePath = path.join(root, "site", "style.css");
  const appPath = path.join(root, "site", "app.js");

  const html = fs.readFileSync(indexPath, "utf8");
  const css = fs.readFileSync(stylePath, "utf8");
  const tags = parseOpenTags(html);

  it("includes required site files (index.html, style.css, app.js) and links CSS/JS externally", () => {
    assert.ok(fs.statSync(indexPath).size > 0, "site/index.html must be non-empty");
    assert.ok(fs.statSync(stylePath).size > 0, "site/style.css must be non-empty");
    assert.ok(fs.statSync(appPath).size > 0, "site/app.js must be non-empty");

    const hasStylesheetLink = tags.some(
      (t) =>
        t.name === "link" &&
        (t.attrs.rel || "").toLowerCase().split(/\s+/).includes("stylesheet") &&
        /(?:^|\/)style\.css(?:$|[?#])/.test(t.attrs.href || "")
    );
    assert.ok(hasStylesheetLink, "index.html must link external style.css");

    const hasAppScript = tags.some(
      (t) =>
        t.name === "script" &&
        /(?:^|\/)app\.js(?:$|[?#])/.test(t.attrs.src || "")
    );
    assert.ok(hasAppScript, "index.html must load external app.js");
  });

  it("declares the exact required Content-Security-Policy meta tag", () => {
    const cspTags = tags.filter(
      (t) =>
        t.name === "meta" &&
        (t.attrs["http-equiv"] || "").toLowerCase() === "content-security-policy"
    );
    assert.equal(cspTags.length, 1, "expected exactly one CSP meta tag");

    const actual = parseCsp(cspTags[0].attrs.content || "");
    const expectedKeys = Object.keys(EXPECTED_CSP_DIRECTIVES).sort();
    const actualKeys = Object.keys(actual).sort();
    assert.deepEqual(actualKeys, expectedKeys, "CSP directive names must match contract");

    for (const key of expectedKeys) {
      assert.deepEqual(
        [...actual[key]].sort(),
        [...EXPECTED_CSP_DIRECTIVES[key]].sort(),
        `CSP directive ${key} sources must match contract`
      );
    }
  });

  it("contains no inline <script>, <style>, style= attributes, on*= handlers, or javascript: URLs", () => {
    const cleaned = stripComments(html);

    assert.doesNotMatch(cleaned, /<style\b/i, "must not contain <style> elements");

    const scriptOpenCount = (cleaned.match(/<script\b/gi) || []).length;
    const scriptBlockRe =
      /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi;
    const scriptBlocks = [...cleaned.matchAll(scriptBlockRe)];
    assert.equal(
      scriptBlocks.length,
      scriptOpenCount,
      "all <script> tags must be properly closed"
    );
    assert.ok(scriptBlocks.length > 0, "expected at least one external <script> tag");

    for (const block of scriptBlocks) {
      const attrs = parseAttributes(block[1]);
      const body = block[2];
      assert.ok(
        "src" in attrs && attrs.src.trim().length > 0,
        `every <script> tag must have a src attribute: ${block[0]}`
      );
      assert.equal(
        body.trim(),
        "",
        `every <script> tag must have an empty body (no inline JS): ${block[0]}`
      );
    }

    for (const tag of tags) {
      assert.ok(
        !("style" in tag.attrs),
        `element <${tag.name}> must not have inline style attribute: ${tag.raw}`
      );
      for (const attrName of Object.keys(tag.attrs)) {
        assert.doesNotMatch(
          attrName,
          /^on[a-z]+$/i,
          `element <${tag.name}> must not have inline event handler ${attrName}: ${tag.raw}`
        );
      }
      for (const urlAttr of ["href", "src"]) {
        if (urlAttr in tag.attrs) {
          assert.doesNotMatch(
            tag.attrs[urlAttr].trim(),
            /^javascript:/i,
            `element <${tag.name}> must not use javascript: URL in ${urlAttr}`
          );
        }
      }
    }
  });

  it("defines download-primary, download-mac, and download-windows anchors with data-os and evergreen hrefs", () => {
    const anchors = tags.filter((t) => t.name === "a");
    const byId = (id) => anchors.filter((a) => a.attrs.id === id);

    const macAnchors = byId("download-mac");
    assert.equal(macAnchors.length, 1, "expected exactly one #download-mac anchor");
    assert.equal(macAnchors[0].attrs["data-os"], "mac");
    assert.equal(macAnchors[0].attrs.href, EVERGREEN_MAC);

    const winAnchors = byId("download-windows");
    assert.equal(winAnchors.length, 1, "expected exactly one #download-windows anchor");
    assert.equal(winAnchors[0].attrs["data-os"], "windows");
    assert.equal(winAnchors[0].attrs.href, EVERGREEN_WIN);

    const primaryAnchors = byId("download-primary");
    assert.equal(primaryAnchors.length, 1, "expected exactly one #download-primary anchor");
    const primaryOs = primaryAnchors[0].attrs["data-os"];
    assert.ok(
      primaryOs === "mac" || primaryOs === "windows",
      `#download-primary data-os must be "mac" or "windows", got ${JSON.stringify(primaryOs)}`
    );
    assert.equal(
      primaryAnchors[0].attrs.href,
      primaryOs === "mac" ? EVERGREEN_MAC : EVERGREEN_WIN,
      "#download-primary default href must match its data-os evergreen URL"
    );
  });

  it("defines the install guide role=tablist with tab-mac/tab-windows and panel-mac/panel-windows", () => {
    const tablists = tags.filter((t) => t.attrs.role === "tablist");
    assert.ok(tablists.length >= 1, 'expected at least one element with role="tablist"');

    const tabMac = tags.filter((t) => t.attrs.id === "tab-mac");
    assert.equal(tabMac.length, 1, "expected exactly one #tab-mac element");
    assert.equal(tabMac[0].attrs.role, "tab");
    assert.equal(tabMac[0].attrs["aria-controls"], "panel-mac");

    const tabWin = tags.filter((t) => t.attrs.id === "tab-windows");
    assert.equal(tabWin.length, 1, "expected exactly one #tab-windows element");
    assert.equal(tabWin[0].attrs.role, "tab");
    assert.equal(tabWin[0].attrs["aria-controls"], "panel-windows");

    const panelMac = tags.filter((t) => t.attrs.id === "panel-mac");
    assert.equal(panelMac.length, 1, "expected exactly one #panel-mac element");

    const panelWin = tags.filter((t) => t.attrs.id === "panel-windows");
    assert.equal(panelWin.length, 1, "expected exactly one #panel-windows element");
  });

  it("includes exact platform requirements strings", () => {
    const text = visibleText(html);
    assert.ok(
      text.includes("macOS 15 Sequoia or later · Apple Silicon"),
      "missing macOS requirements text"
    );
    assert.ok(
      text.includes("Windows 10 (22H2) or 11 · x64"),
      "missing Windows requirements text"
    );
  });

  it("handles prefers-reduced-motion in site/style.css", () => {
    assert.match(
      css,
      /@media[^{]*prefers-reduced-motion\s*:\s*reduce/i,
      "site/style.css must contain a prefers-reduced-motion: reduce media query"
    );
  });
});

describe("site/app.js loading without a DOM", () => {
  it("loads cleanly without document/navigator/fetch and exposes window.PipkinSite API", () => {
    const api = loadSite();
    assert.ok(api && typeof api === "object", "window.PipkinSite must be an object");
    assert.equal(typeof api.detectPlatform, "function");
    assert.equal(typeof api.pickAssets, "function");
  });
});

describe("PipkinSite.detectPlatform", () => {
  const { detectPlatform } = loadSite();

  it("detects macOS on Chrome via uaDataPlatform", () => {
    assert.equal(
      detectPlatform({
        uaDataPlatform: "macOS",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        maxTouchPoints: 0,
      }),
      "mac"
    );
    assert.equal(detectPlatform({ uaDataPlatform: "macOS" }), "mac");
  });

  it("detects macOS on Safari via UA and platform without uaDataPlatform", () => {
    assert.equal(
      detectPlatform({
        uaDataPlatform: "",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 0,
      }),
      "mac"
    );
    assert.equal(
      detectPlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 Safari/605.1.15",
      }),
      "mac"
    );
    assert.equal(detectPlatform({ platform: "MacIntel" }), "mac");
  });

  it("enforces the maxTouchPoints > 1 boundary to exclude iPadOS desktop-class UA", () => {
    // Boundary: maxTouchPoints === 1 is still Mac
    assert.equal(
      detectPlatform({
        uaDataPlatform: "",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 1,
      }),
      "mac"
    );

    // Boundary: maxTouchPoints === 2 is treated as iPad -> "other"
    assert.equal(
      detectPlatform({
        uaDataPlatform: "",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 2,
      }),
      "other"
    );

    // Real iPadOS desktop UA with maxTouchPoints: 5
    assert.equal(
      detectPlatform({
        uaDataPlatform: "",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 5,
      }),
      "other"
    );

    // Even with uaDataPlatform "macOS", maxTouchPoints > 1 must resolve to "other"
    assert.equal(
      detectPlatform({
        uaDataPlatform: "macOS",
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 5,
      }),
      "other"
    );
  });

  it("returns 'other' for iPhone, iPad, and iPod UAs even when UA contains 'like Mac OS X'", () => {
    assert.equal(
      detectPlatform({
        platform: "iPhone",
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        maxTouchPoints: 5,
      }),
      "other"
    );
    // Also with maxTouchPoints: 0 to confirm UA exclusion works independently
    assert.equal(
      detectPlatform({
        platform: "iPhone",
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        platform: "iPad",
        userAgent:
          "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        platform: "iPod",
        userAgent:
          "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      }),
      "other"
    );
  });

  it("detects Windows via Edge uaDataPlatform, UA only, platform only, and touchscreen Windows devices", () => {
    assert.equal(
      detectPlatform({
        uaDataPlatform: "Windows",
        platform: "Win32",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
        maxTouchPoints: 0,
      }),
      "windows"
    );
    assert.equal(detectPlatform({ uaDataPlatform: "Windows" }), "windows");
    assert.equal(
      detectPlatform({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0",
      }),
      "windows"
    );
    assert.equal(detectPlatform({ platform: "Win32" }), "windows");

    // Windows 2-in-1 / touchscreen laptops have maxTouchPoints > 1 and must still detect as "windows"
    assert.equal(
      detectPlatform({
        uaDataPlatform: "Windows",
        platform: "Win32",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        maxTouchPoints: 10,
      }),
      "windows"
    );
  });

  it("returns 'other' for Linux, Android, and ChromeOS", () => {
    assert.equal(
      detectPlatform({
        uaDataPlatform: "Linux",
        platform: "Linux x86_64",
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
        maxTouchPoints: 0,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        uaDataPlatform: "Android",
        platform: "Linux armv81",
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
        maxTouchPoints: 5,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; like Mac OS X) AppleWebKit/537.36",
        maxTouchPoints: 0,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        uaDataPlatform: "Chrome OS",
        platform: "Linux x86_64",
        userAgent:
          "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        maxTouchPoints: 0,
      }),
      "other"
    );
  });

  it("handles empty, missing, and nullish inputs without throwing", () => {
    assert.equal(detectPlatform({}), "other");
    assert.equal(detectPlatform(), "other");
    assert.equal(detectPlatform(null), "other");
    assert.equal(
      detectPlatform({
        uaDataPlatform: "",
        platform: "",
        userAgent: "",
        maxTouchPoints: 0,
      }),
      "other"
    );
    assert.equal(
      detectPlatform({
        uaDataPlatform: null,
        platform: null,
        userAgent: null,
        maxTouchPoints: null,
      }),
      "other"
    );
  });

  it("is idempotent and does not mutate the input object", () => {
    const info = Object.freeze({
      uaDataPlatform: "macOS",
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)",
      maxTouchPoints: 0,
    });
    assert.equal(detectPlatform(info), "mac");
    assert.equal(detectPlatform(info), "mac");
  });
});

describe("PipkinSite.pickAssets", () => {
  const { pickAssets } = loadSite();

  const EVERGREEN_FALLBACK = {
    version: null,
    mac: { url: EVERGREEN_MAC, size: null, kind: "dmg" },
    windows: { url: EVERGREEN_WIN, size: null, kind: "exe" },
  };

  const TAG_URL = "https://github.com/garywu000/pipkin/releases/tag/v1.4.2";
  const DMG_ASSET = {
    name: "Pipkin-macos-arm64.dmg",
    browser_download_url:
      "https://github.com/garywu000/pipkin/releases/download/v1.4.2/Pipkin-macos-arm64.dmg",
    size: 52428800,
  };
  const MAC_ZIP_ASSET = {
    name: "Pipkin-macos-arm64.zip",
    browser_download_url:
      "https://github.com/garywu000/pipkin/releases/download/v1.4.2/Pipkin-macos-arm64.zip",
    size: 48123456,
  };
  const EXE_ASSET = {
    name: "Pipkin-windows-x64-setup.exe",
    browser_download_url:
      "https://github.com/garywu000/pipkin/releases/download/v1.4.2/Pipkin-windows-x64-setup.exe",
    size: 41943040,
  };
  const WIN_ZIP_ASSET = {
    name: "Pipkin-windows-x64.zip",
    browser_download_url:
      "https://github.com/garywu000/pipkin/releases/download/v1.4.2/Pipkin-windows-x64.zip",
    size: 39876543,
  };
  const UPDATE_JSON_ASSET = {
    name: "pipkin-update.json",
    browser_download_url:
      "https://github.com/garywu000/pipkin/releases/download/v1.4.2/pipkin-update.json",
    size: 512,
  };

  it("selects dmg and setup exe when present, strips leading 'v', and passes sizes through", () => {
    const release = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [UPDATE_JSON_ASSET, DMG_ASSET, EXE_ASSET],
    };

    assert.deepEqual(plain(pickAssets(release)), {
      version: "1.4.2",
      mac: { url: DMG_ASSET.browser_download_url, size: 52428800, kind: "dmg" },
      windows: { url: EXE_ASSET.browser_download_url, size: 41943040, kind: "exe" },
    });
  });

  it("prefers installers over zips regardless of asset order", () => {
    const zipsFirst = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [MAC_ZIP_ASSET, WIN_ZIP_ASSET, UPDATE_JSON_ASSET, EXE_ASSET, DMG_ASSET],
    };
    const installersFirst = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [DMG_ASSET, EXE_ASSET, MAC_ZIP_ASSET, WIN_ZIP_ASSET],
    };

    const expected = {
      version: "1.4.2",
      mac: { url: DMG_ASSET.browser_download_url, size: DMG_ASSET.size, kind: "dmg" },
      windows: { url: EXE_ASSET.browser_download_url, size: EXE_ASSET.size, kind: "exe" },
    };

    assert.deepEqual(plain(pickAssets(zipsFirst)), expected);
    assert.deepEqual(plain(pickAssets(installersFirst)), expected);
  });

  it("falls back to zips when installers are absent", () => {
    const release = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [UPDATE_JSON_ASSET, MAC_ZIP_ASSET, WIN_ZIP_ASSET],
    };

    assert.deepEqual(plain(pickAssets(release)), {
      version: "1.4.2",
      mac: { url: MAC_ZIP_ASSET.browser_download_url, size: MAC_ZIP_ASSET.size, kind: "zip" },
      windows: {
        url: WIN_ZIP_ASSET.browser_download_url,
        size: WIN_ZIP_ASSET.size,
        kind: "zip",
      },
    });
  });

  it("supports mixed per-OS fallbacks (installer on one OS, zip or page on the other)", () => {
    const dmgAndWinZip = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [DMG_ASSET, WIN_ZIP_ASSET],
    };
    assert.deepEqual(plain(pickAssets(dmgAndWinZip)), {
      version: "1.4.2",
      mac: { url: DMG_ASSET.browser_download_url, size: DMG_ASSET.size, kind: "dmg" },
      windows: {
        url: WIN_ZIP_ASSET.browser_download_url,
        size: WIN_ZIP_ASSET.size,
        kind: "zip",
      },
    });

    const dmgOnly = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [DMG_ASSET],
    };
    assert.deepEqual(plain(pickAssets(dmgOnly)), {
      version: "1.4.2",
      mac: { url: DMG_ASSET.browser_download_url, size: DMG_ASSET.size, kind: "dmg" },
      windows: { url: TAG_URL, size: null, kind: "page" },
    });
  });

  it("falls back to html_url with kind 'page' and size null when no matching assets exist", () => {
    const emptyAssets = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [],
    };
    const unrelatedAssets = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [UPDATE_JSON_ASSET],
    };
    const expected = {
      version: "1.4.2",
      mac: { url: TAG_URL, size: null, kind: "page" },
      windows: { url: TAG_URL, size: null, kind: "page" },
    };

    assert.deepEqual(plain(pickAssets(emptyAssets)), expected);
    assert.deepEqual(plain(pickAssets(unrelatedAssets)), expected);
  });

  it("matches asset names exactly and ignores checksum/signature lookalikes", () => {
    const release = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [
        {
          name: "Pipkin-macos-arm64.dmg.sha256",
          browser_download_url: "https://example.invalid/Pipkin-macos-arm64.dmg.sha256",
          size: 64,
        },
        {
          name: "Pipkin-windows-x64-setup.exe.sig",
          browser_download_url: "https://example.invalid/Pipkin-windows-x64-setup.exe.sig",
          size: 256,
        },
        MAC_ZIP_ASSET,
      ],
    };

    assert.deepEqual(plain(pickAssets(release)), {
      version: "1.4.2",
      mac: { url: MAC_ZIP_ASSET.browser_download_url, size: MAC_ZIP_ASSET.size, kind: "zip" },
      windows: { url: TAG_URL, size: null, kind: "page" },
    });
  });

  it("strips only a single leading 'v' from tag_name and preserves tags without 'v'", () => {
    assert.equal(
      plain(pickAssets({ tag_name: "2.0.0", html_url: TAG_URL, assets: [] })).version,
      "2.0.0"
    );
    assert.equal(
      plain(pickAssets({ tag_name: "v2.0.0-dev.1", html_url: TAG_URL, assets: [] })).version,
      "2.0.0-dev.1"
    );
  });

  it("returns evergreen installer URLs with kind dmg/exe and null version/size for null or invalid releases", () => {
    const invalidInputs = [
      null,
      undefined,
      "v1.4.2",
      42,
      [],
      {},
      { message: "API rate limit exceeded", documentation_url: "https://docs.github.com/rest" },
    ];

    for (const input of invalidInputs) {
      assert.deepEqual(
        plain(pickAssets(input)),
        EVERGREEN_FALLBACK,
        `expected evergreen fallback for invalid release: ${JSON.stringify(input)}`
      );
    }
    assert.deepEqual(plain(pickAssets()), EVERGREEN_FALLBACK);
  });

  it("tolerates malformed/null entries inside assets array without throwing", () => {
    const release = {
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets: [null, undefined, {}, { name: 123 }, DMG_ASSET, EXE_ASSET],
    };

    assert.deepEqual(plain(pickAssets(release)), {
      version: "1.4.2",
      mac: { url: DMG_ASSET.browser_download_url, size: DMG_ASSET.size, kind: "dmg" },
      windows: { url: EXE_ASSET.browser_download_url, size: EXE_ASSET.size, kind: "exe" },
    });
  });

  it("is idempotent and does not mutate the release object or assets array", () => {
    const assets = Object.freeze([
      Object.freeze({ ...MAC_ZIP_ASSET }),
      Object.freeze({ ...DMG_ASSET }),
      Object.freeze({ ...EXE_ASSET }),
    ]);
    const release = Object.freeze({
      tag_name: "v1.4.2",
      html_url: TAG_URL,
      assets,
    });

    const first = plain(pickAssets(release));
    const second = plain(pickAssets(release));
    assert.deepEqual(first, second);
  });
});
