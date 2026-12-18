// Stage 5.4b-1: Consent Mode v2 defaults (public/js/core/consent.js).
// - The file: under 1 KB, no network calls, one "consent default" with all four types denied,
//   wait_for_update 500, for exactly the 32 EEA + UK + CH region codes (no default elsewhere).
// - dataLayer safety: consent.js and analytics.js both keep an existing dataLayer and gtag, so the
//   consent default stays the first entry. gtag.js (Google's, not testable offline) uses the
//   existing window.dataLayer queue and does not replace it.
// - The pages: consent.js is the first <script> in <head> on every page that loads a Google tag,
//   and on no other page; in the test browser it runs first without errors or CSP violations.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { startServer, installFakeDb } = require("./helpers");
const { launchBrowser, sleep } = require("./browser");

const PUBLIC = path.join(__dirname, "..", "public");
const CONSENT = fs.readFileSync(path.join(PUBLIC, "js", "core", "consent.js"), "utf8");
const ANALYTICS = fs.readFileSync(path.join(PUBLIC, "js", "core", "analytics.js"), "utf8");
const TAG = '<script src="/js/core/consent.js?v=1"></script>';
const REGIONS = [
  // EU 27
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV",
  "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  // rest of the EEA, then the UK and Switzerland
  "IS", "LI", "NO", "GB", "CH"
];
const DEFAULT = {
  ad_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
  analytics_storage: "denied",
  wait_for_update: 500
};

// Runs scripts in one fresh "window"; returns the window. Entries are plain arrays.
function run(...scripts) {
  const window = {};
  window.window = window;
  vm.createContext(window);
  for (const code of scripts) vm.runInContext(code, window);
  return window;
}
// Array.from in this realm, so the results compare with plain arrays (vm arrays have another prototype).
const entries = window => Array.from(window.dataLayer, e => JSON.parse(JSON.stringify(Array.from(e))));

function htmlFiles(dir = PUBLIC, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "vendor") htmlFiles(full, out); } else if (e.name.endsWith(".html")) out.push(full);
  }
  return out;
}

describe("consent defaults (Stage 5.4b-1)", () => {
  it("consent.js is small and makes no network calls", () => {
    assert.ok(Buffer.byteLength(CONSENT) < 1024, `${Buffer.byteLength(CONSENT)} bytes`);
    assert.doesNotMatch(CONSENT, /fetch|XMLHttpRequest|import|src\s*=|createElement|sendBeacon|https?:/);
  });

  it("pushes one consent default: all four denied, wait_for_update 500, exactly the 32 regions", () => {
    const list = entries(run(CONSENT));
    assert.equal(list.length, 1);
    const [command, type, settings] = list[0];
    assert.equal(command, "consent");
    assert.equal(type, "default");
    const { region, ...rest } = settings;
    assert.deepEqual(rest, DEFAULT);
    assert.equal(region.length, 32);
    assert.equal(new Set(region).size, 32, "no duplicate codes");
    assert.deepEqual([...region].sort(), [...REGIONS].sort());
  });

  it("dataLayer safety: after consent.js then analytics.js, the consent default is still the first entry", () => {
    const window = run(CONSENT);
    const queue = window.dataLayer;
    const gtag = window.gtag;
    vm.runInContext(ANALYTICS, window);
    assert.equal(window.dataLayer, queue, "analytics.js keeps the same dataLayer array");
    assert.equal(window.gtag, gtag, "analytics.js keeps the same gtag");
    const list = entries(window);
    assert.deepEqual(list.map(e => e[0]), ["consent", "js", "config"]);
    assert.equal(list[0][1], "default");
    assert.equal(list[2][1], "G-P0J95EMTB3");
  });

  it("consent.js keeps an existing dataLayer and gtag", () => {
    const window = run("window.dataLayer = [['earlier']]; window.gtag = function custom() { window.dataLayer.push(arguments); };");
    const queue = window.dataLayer;
    const gtag = window.gtag;
    vm.runInContext(CONSENT, window);
    assert.equal(window.dataLayer, queue);
    assert.equal(window.gtag, gtag);
    assert.deepEqual(entries(window).map(e => e[0]), ["earlier", "consent"]);
  });

  it("is the first script in <head> on every page with a Google tag, and on no other page", () => {
    let withTag = 0;
    for (const file of htmlFiles()) {
      const html = fs.readFileSync(file, "utf8");
      const name = path.relative(PUBLIC, file).replace(/\\/g, "/");
      const google = /googletagmanager\.com\/gtag\/js|pagead2\.googlesyndication\.com/.test(html);
      if (!google) {
        assert.ok(!html.includes("/js/core/consent.js"), `${name}: no Google tag, so no consent.js`);
        continue;
      }
      withTag += 1;
      const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
      const scripts = [...head.matchAll(/<script\b[^>]*>/g)].map(m => m[0]);
      assert.equal(scripts[0] + "</script>", TAG, `${name}: consent.js first`);
      assert.equal(html.split(TAG).length, 2, `${name}: exactly once`);
    }
    assert.equal(withTag, 37); // 31 since Stage 6.2 (4 pages merged); 34 since Stage 6.7 (3 new articles); 37 since Stage 6.8 (3 more)
  });

  describe("in the test browser", { timeout: 120_000 }, () => {
    let base, close, b, fakeDb;
    before(async () => {
      fakeDb = installFakeDb();
      ({ base, close } = await startServer());
      b = await launchBrowser();
    });
    after(async () => { if (b) await b.close(); if (close) await close(); fakeDb?.restore(); });

    for (const route of ["/", "/image-to-pdf", "/blog/"]) {
      it(`${route}: the consent default is dataLayer[0], analytics runs, no errors or CSP violations`, async () => {
        await b.navigate(base + route);
        await b.waitFor("document.readyState === 'complete'");
        await sleep(300);
        const list = JSON.parse(await b.evaluate("JSON.stringify(window.dataLayer.map(e => Array.from(e)))"));
        assert.equal(list[0][0], "consent");
        assert.equal(list[0][1], "default");
        assert.equal(list[0][2].analytics_storage, "denied");
        assert.ok(list.some(e => e[0] === "config" && e[1] === "G-P0J95EMTB3"), "analytics.js ran after it");
        assert.deepEqual(b.problems(), []);
      });
    }
  });
});
