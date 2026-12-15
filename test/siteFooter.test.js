// Phase 3: the shared site footer on the homepage and the ten tool pages. Checks the
// markup is the same everywhere, every link goes to a page that exists (each tool once),
// the landmarks and labels, and, in a headless browser, the layout at five widths,
// link sizes, keyboard focus and contrast. Browser tests are skipped when no
// Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";

const TOOL_PAGES = [
  "/compress-pdf", "/compress-image", "/merge-pdf", "/split-pdf", "/image-to-pdf",
  "/pdf-to-jpg", "/pdf-to-png", "/pdf-to-word", "/word-to-pdf", "/image-resizer",
  "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark"
];
// Stage 5.6: pages with the shared footer that are not footer links themselves.
const NOT_LISTED = ["/jpg-to-pdf", "/compress-pdf-to-100kb", "/compress-pdf-to-200kb", "/compress-image-to-20kb", "/compress-image-to-50kb", "/compress-image-to-100kb"]; // + Stage 5.7
const PAGES = ["/", ...TOOL_PAGES, ...NOT_LISTED];
const WIDTHS = [375, 768, 1024, 1280, 1440];

const footerOf = html => {
  const match = html.match(/<footer\b[\s\S]*?<\/footer>/g);
  assert.equal(match?.length, 1, "exactly one footer");
  assert.match(match[0], /^<footer class="qcf">/);
  return match[0];
};

describe("shared site footer", { timeout: 300_000 }, () => {
  let base;
  let close;
  let footer;

  before(async () => {
    ({ base, close } = await startServer());
    footer = footerOf(await (await fetch(base + "/")).text());
  });

  after(async () => {
    await close?.();
  });

  // Stage 7.4: /join-team is only the landing page for invite links (?token=…); a plain
  // link to it from any page led to "This invite link is incomplete".
  it("no page or template links to /join-team", () => {
    const fs = require("fs");
    const path = require("path");
    const found = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (file.endsWith(".html") && /href="\/join-team/.test(fs.readFileSync(file, "utf8"))) found.push(file);
      }
    };
    for (const dir of ["public", "views"]) walk(path.join(__dirname, "..", dir));
    assert.deepEqual(found, []);
  });

  it("every page in scope has the same footer markup", async () => {
    for (const page of PAGES) {
      const html = await (await fetch(base + page)).text();
      assert.equal(footerOf(html), footer, `${page}: footer differs from the homepage's`);
      assert.equal(html.match(/<\/footer>/g).length, 1, `${page}: one closing </footer>`);
    }
  });

  it("every footer link goes to a page that exists, and each tool appears once", async () => {
    const links = [...footer.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
    const tools = links.filter(href => TOOL_PAGES.includes(href));
    assert.deepEqual([...tools].sort(), [...TOOL_PAGES].sort(), "each tool exactly once");
    for (const href of ["/about", "/blog/", "/contact", "/privacy", "/terms", "/disclaimer"]) { // /blog/ since Stage 5.4a-2; /join-team removed in Stage 7.4
      assert.equal(links.filter(l => l === href).length, 1, `${href} once`);
    }
    for (const href of new Set(links)) {
      assert.match(href, /^\/[a-z0-9-]*$|^\/blog\/$/, `${href} is a site route`); // the blog index is a folder URL
      const res = await fetch(base + href, { redirect: "manual" });
      assert.equal(res.status, 200, `${href} answers 200`);
    }
  });

  it("uses labelled navigation landmarks and needs no script", () => {
    const labels = [...footer.matchAll(/<nav[^>]*aria-label="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(labels, ["Footer tools", "Company", "Legal"]);
    assert.equal(footer.match(/<nav\b/g).length, labels.length, "every nav is labelled");
    assert.doesNotMatch(footer, /<script|\son[a-z]+=|style="/i, "static markup, no script or inline styles");
    assert.deepEqual([...footer.matchAll(/<h2 class="qcf-heading">([^<]+)</g)].map(m => m[1]), ["Convert", "Optimize", "Organize", "Company"]);
  });

  describe("in a browser", { skip }, () => {
    let browser;

    before(async () => {
      browser = await launchBrowser();
    });

    after(async () => {
      await browser?.close();
    });

    async function open(page, width) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + page);
      await browser.waitFor("!!document.querySelector('footer.qcf') && document.readyState === 'complete'");
    }

    const MEASURE = `(() => {
      const footer = document.querySelector("footer.qcf");
      const fr = footer.getBoundingClientRect();
      const links = [...footer.querySelectorAll("a")].map(a => {
        const r = a.getBoundingClientRect();
        return { href: a.getAttribute("href"), w: r.width, h: r.height, left: r.left, right: r.right };
      });
      const landmark = footer.parentElement === document.body;
      return {
        innerWidth, scrollWidth: document.documentElement.scrollWidth,
        footerLeft: fr.left, footerRight: fr.right, landmark,
        textAlign: getComputedStyle(footer).textAlign, links
      };
    })()`;

    for (const width of WIDTHS) {
      it(`at ${width}px the footer fits the window on every page and its links are easy to hit`, async () => {
        for (const page of PAGES) {
          await open(page, width);
          const s = await browser.evaluate(MEASURE);
          const where = `${page} at ${width}px`;
          assert.equal(s.innerWidth, width);
          assert.ok(s.scrollWidth <= s.innerWidth, `${where}: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
          assert.equal(s.landmark, true, `${where}: the footer is a top-level landmark`);
          assert.equal(s.textAlign, "left", `${where}: old footer rules do not centre it`);
          assert.equal(s.links.length, 21); // logo, 14 tools (Rotate PDF 4.4a, Organize PDF 4.4b, Add Page Numbers 4.4c, Add Watermark 4.4d), 3 company (Blog 5.4a-2; Join the Team removed 7.4), 3 legal
          for (const l of s.links) {
            assert.ok(l.h >= 44, `${where}: ${l.href} is ${l.h}px tall`);
            assert.ok(l.w >= 44 || l.h >= 44, `${where}: ${l.href} is ${l.w}x${l.h}`);
            assert.ok(l.left >= 0 && l.right <= width + 0.5, `${where}: ${l.href} is outside the window`);
          }
        }
        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }

    it("is laid out in columns on desktop and stacked on phones", async () => {
      const columns = () => browser.evaluate(`(() => {
        const tops = sel => document.querySelector(sel).getBoundingClientRect();
        const brand = tops(".qcf-brand"), tools = tops(".qcf-tools"), company = tops(".qcf-company");
        const groups = [...document.querySelectorAll(".qcf-group")].map(g => g.getBoundingClientRect());
        return { brandBesideTools: brand.right <= tools.left && Math.abs(brand.top - tools.top) < 2,
                 brandAboveTools: brand.bottom <= tools.top,
                 groupsInOneRow: groups.every(g => Math.abs(g.top - groups[0].top) < 2),
                 groupsStacked: groups[2].top > groups[0].bottom,
                 companyBesideTools: company.left >= tools.right };
      })()`);
      await open("/merge-pdf", 1280);
      let c = await columns();
      assert.equal(c.brandBesideTools, true, "1280: brand beside the tools");
      assert.equal(c.groupsInOneRow, true, "1280: tool groups in one row");
      assert.equal(c.companyBesideTools, true, "1280: company links beside them");
      await open("/merge-pdf", 768);
      c = await columns();
      assert.equal(c.brandAboveTools, true, "768: brand above the links");
      assert.equal(c.groupsInOneRow, true, "768: tool groups still in one row");
      await open("/merge-pdf", 375);
      c = await columns();
      assert.equal(c.brandAboveTools, true, "375: brand above the links");
      assert.equal(c.groupsStacked, true, "375: tool groups wrap into rows");
    });

    it("shows a visible focus ring on every footer link when tabbing", async () => {
      await open("/split-pdf", 1280);
      const hrefs = await browser.evaluate(`[...document.querySelectorAll("footer.qcf a")].map(a => a.getAttribute("href"))`);
      // Focus the element just before the footer, then Tab through all its links.
      await browser.evaluate(`(() => { const all = [...document.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")].filter(el => !el.closest("footer") && el.tabIndex >= 0 && el.getClientRects().length); all[all.length - 1].focus(); return true; })()`);
      const seen = [];
      for (let i = 0; i < hrefs.length; i++) {
        for (const type of ["keyDown", "keyUp"]) {
          await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        }
        await sleep(30);
        seen.push(await browser.evaluate(`(() => { const a = document.activeElement; const cs = getComputedStyle(a); return { href: a.getAttribute("href"), inFooter: !!a.closest("footer.qcf"), focusVisible: a.matches(":focus-visible"), outline: cs.outlineStyle + " " + parseFloat(cs.outlineWidth) }; })()`));
      }
      assert.deepEqual(seen.map(s => s.href), hrefs, "Tab visits every footer link in order");
      for (const s of seen) {
        assert.equal(s.inFooter && s.focusVisible, true, `${s.href} has keyboard focus`);
        assert.match(s.outline, /^solid [1-9]/, `${s.href} shows a focus ring (${s.outline})`);
      }
    });

    it("text in the footer has at least 4.5:1 contrast", async () => {
      await open("/", 1280);
      const pairs = await browser.evaluate(`(() => {
        const rgb = c => c.match(/[\\d.]+/g).slice(0, 3).map(Number);
        const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bg = rgb(getComputedStyle(document.querySelector("footer.qcf")).backgroundColor);
        return [...document.querySelectorAll("footer.qcf a, footer.qcf p, footer.qcf h2")].map(el => {
          const l1 = lum(rgb(getComputedStyle(el).color)), l2 = lum(bg);
          return { text: el.textContent.trim().slice(0, 30), ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
        });
      })()`);
      assert.ok(pairs.length >= 20);
      for (const p of pairs) assert.ok(p.ratio >= 4.5, `"${p.text}" contrast ${p.ratio.toFixed(2)}`);
    });

    it("the homepage FAQ still sits above the footer and still works", async () => {
      await open("/", 1280);
      const s = await browser.evaluate(`(() => {
        const faq = document.querySelector(".qhp-faq"), footer = document.querySelector("footer.qcf");
        const q = faq.querySelector(".faq-question");
        q.click();
        return { before: !!(faq.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING), outside: !footer.contains(faq),
                 items: faq.querySelectorAll(".faq-item").length, expanded: q.getAttribute("aria-expanded") };
      })()`);
      assert.deepEqual(s, { before: true, outside: true, items: 5, expanded: "true" });
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });
  });
});
