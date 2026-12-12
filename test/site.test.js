const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { startServer, ROOT } = require("./helpers");
const { PAGES, REDIRECTS } = require("../routes/pageRoutes");

const PUBLIC = path.join(ROOT, "public");
let base;
let close;

before(async () => {
  ({ base, close } = await startServer());
});
after(async () => {
  await close();
  await require("../services/jobPool").getPool().close();
});

function htmlFiles() {
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".html") && !entry.name.startsWith("google")) files.push(full);
    }
  };
  walk(PUBLIC);
  return files;
}

// Our own page scripts (not vendored libraries).
function jsFiles() {
  const files = [];
  for (const dir of ["js/core", "js/pages", "js/tools"]) {
    for (const name of fs.readdirSync(path.join(PUBLIC, dir))) if (/\.m?js$/.test(name)) files.push(path.join(PUBLIC, dir, name));
  }
  files.push(path.join(PUBLIC, "js", "auth-success.js"));
  return files;
}

describe("pages", () => {
  for (const [route, file] of Object.entries(PAGES)) {
    it(`${route} serves ${file}`, async () => {
      const res = await fetch(base + route);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /text\/html/);
      const html = await res.text();
      assert.match(html, /<meta name="viewport"/, "every page needs a viewport for mobile");
      assert.match(html, /<title>[^<]{5,}<\/title>/);
    });
  }

  it("private pages are not cached or indexed", async () => {
    for (const route of ["/login", "/register", "/dashboard", "/join-team"]) {
      const res = await fetch(base + route);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.match(res.headers.get("x-robots-tag"), /noindex/);
    }
  });

  it("each indexable page has a canonical matching its own URL", async () => {
    for (const [route, file] of Object.entries(PAGES)) {
      const html = fs.readFileSync(path.join(PUBLIC, "pages", file), "utf8");
      const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
      if (!canonical) continue;
      assert.equal(new URL(canonical).pathname, route, `${file} canonical`);
    }
  });

  it("the PDF compressor and image compressor are different pages", async () => {
    const pdf = await (await fetch(`${base}/compress-pdf`)).text();
    const image = await (await fetch(`${base}/compress-image`)).text();
    assert.match(pdf, /pdfCompressor\.js/);
    assert.match(pdf, /id="level"/);
    assert.match(image, /compressor\.js/);
    assert.match(image, /id="quality"/);
  });
});

describe("redirects", () => {
  for (const [from, to] of Object.entries(REDIRECTS)) {
    it(`${from} → ${to} (301)`, async () => {
      const res = await fetch(base + from, { redirect: "manual" });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), to);
    });
  }

  it("keeps the query string", async () => {
    const res = await fetch(`${base}/pages/login.html?error=x`, { redirect: "manual" });
    assert.equal(res.headers.get("location"), "/login?error=x");
  });

  it("unknown URLs get a real 404 page, not a soft 200", async () => {
    for (const url of ["/does-not-exist", "/pages/nope.html"]) {
      const res = await fetch(base + url, { headers: { Accept: "text/html" } });
      assert.equal(res.status, 404);
      assert.match(await res.text(), /Page not found/);
      assert.match(res.headers.get("x-robots-tag") || "", /noindex/);
    }
  });

  it("unknown API URLs get JSON 404", async () => {
    const res = await fetch(`${base}/api/nope`, { headers: { Accept: "application/json" } });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, "NOT_FOUND");
  });
});

describe("security headers", () => {
  it("sends a CSP that blocks inline event handlers and allows the ads/analytics origins", async () => {
    const csp = (await fetch(base + "/")).headers.get("content-security-policy");
    assert.match(csp, /script-src-attr 'none'/);
    assert.match(csp, /pagead2\.googlesyndication\.com/);
    assert.match(csp, /www\.googletagmanager\.com/);
    assert.match(csp, /object-src 'none'/);
  });

  it("script-src has no 'unsafe-inline' or 'unsafe-eval', and no page has an executable inline script", async () => {
    const csp = (await fetch(base + "/")).headers.get("content-security-policy");
    const scriptSrc = csp.split(";").map(part => part.trim()).find(part => part.startsWith("script-src "));
    assert.ok(scriptSrc, csp);
    assert.doesNotMatch(scriptSrc, /'unsafe-inline'|'unsafe-eval'/);
    const offenders = [];
    for (const file of htmlFiles()) {
      const html = fs.readFileSync(file, "utf8");
      for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        if (/\bsrc=/.test(attrs) || /type="application\/ld\+json"/.test(attrs) || !body.trim()) continue;
        offenders.push(`${path.relative(PUBLIC, file)}: ${body.trim().slice(0, 50)}`);
      }
    }
    assert.deepEqual(offenders, [], "inline scripts would be blocked by the CSP");
  });

  it("no page script writes a login token to browser storage", () => {
    const offenders = [];
    for (const file of [...htmlFiles(), ...jsFiles()]) {
      const text = fs.readFileSync(file, "utf8");
      if (/localStorage\.setItem\(|sessionStorage\.setItem\(\s*["']qc_mfa/.test(text)) offenders.push(path.relative(PUBLIC, file));
    }
    assert.deepEqual(offenders, []);
  });

  it("no page uses inline on* handler attributes (blocked by the CSP)", () => {
    const offenders = [];
    for (const file of htmlFiles()) {
      const html = fs.readFileSync(file, "utf8").replace(/<script[\s\S]*?<\/script>/g, "");
      const match = html.match(/\son[a-z]+\s*=\s*["']/i);
      if (match) offenders.push(`${path.relative(PUBLIC, file)}: ${match[0].trim()}`);
    }
    assert.deepEqual(offenders, []);
  });

  it("does not expose x-powered-by", async () => {
    assert.equal((await fetch(`${base}/health`)).headers.get("x-powered-by"), null);
  });
});

describe("links and assets", () => {
  it("every internal link, script and stylesheet resolves", async () => {
    const targets = new Map();
    for (const file of htmlFiles()) {
      const html = fs.readFileSync(file, "utf8");
      const pageUrl = "/" + path.relative(PUBLIC, file).split(path.sep).join("/");
      for (const [, url] of html.matchAll(/(?:href|src)="([^"#]+)(?:#[^"]*)?"/g)) {
        if (/^(https?:|mailto:|tel:|data:|javascript:|\/\/)/.test(url) || url.includes("${")) continue;
        const resolved = new URL(url, base + pageUrl);
        const key = resolved.pathname;
        if (!targets.has(key)) targets.set(key, new Set());
        targets.get(key).add(path.relative(PUBLIC, file));
      }
    }
    const broken = [];
    for (const [target, sources] of targets) {
      const res = await fetch(base + target, { redirect: "follow" });
      if (res.status >= 400) broken.push(`${target} (${res.status}) ← ${[...sources].join(", ")}`);
      await res.arrayBuffer();
    }
    assert.deepEqual(broken, []);
  });

  it("every sitemap URL is live and not a redirect", async () => {
    const xml = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
    const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]).pathname);
    assert.ok(urls.length > 5);
    const bad = [];
    for (const url of urls) {
      const res = await fetch(base + url, { redirect: "manual" });
      if (res.status !== 200) bad.push(`${url} → ${res.status}`);
      await res.arrayBuffer();
    }
    assert.deepEqual(bad, []);
  });

  it("serves ads.txt, robots.txt and the self-hosted pdf.js", async () => {
    assert.match(await (await fetch(`${base}/ads.txt`)).text(), /^google\.com, pub-\d+, DIRECT, f08c47fec0942fa0/);
    assert.match(await (await fetch(`${base}/robots.txt`)).text(), /Sitemap:/i);
    for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
      const res = await fetch(`${base}/vendor/pdfjs/build/${file}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /javascript/);
      await res.arrayBuffer();
    }
  });
});
