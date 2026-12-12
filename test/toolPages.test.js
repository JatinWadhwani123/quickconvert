// Phase 3: the shared layout of the ten tool pages (main.qtp). Static checks of
// the markup (each form keeps the ids and hooks its script uses, breadcrumb,
// "At a glance" facts, headings, ids and ARIA references, related links) and, in a
// headless browser, the layout at five widths, alignment, touch targets, focus,
// contrast and the fields that the split and resize scripts show and hide.
// Real conversions on these pages are covered by browser-tools.test.js.
// Browser tests are skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1024, 1280, 1440];

// For each page: its tool name and group (as in the header), where it processes
// files, its form and the controls its script reads.
const PAGES = {
  "/compress-pdf": { name: "Compress PDF", group: "Optimize", where: "server", form: "compressForm", script: "pdfCompressor.js", ids: ["level", "loader", "compressProgress", "compressBar"] },
  "/compress-image": { name: "Compress Image", group: "Optimize", where: "server", form: "compressForm", script: "compressor.js", ids: ["quality", "qualityValue", "format", "loader", "compressProgress", "compressBar"] },
  "/merge-pdf": { name: "Merge PDF", group: "Organize", where: "server", form: "mergeForm", script: "merger.js", ids: ["pdfList", "loader", "mergeProgress", "mergeBar"] },
  "/split-pdf": { name: "Split PDF", group: "Organize", where: "server", form: "convertForm", script: "splitter.js", ids: ["splitMode", "pageRangeLabel", "pageRange", "everyN", "loader", "convertProgress", "convertBar"] },
  "/image-to-pdf": { name: "Image to PDF", group: "Convert", where: "server", form: "convertForm", script: "converter.js", ids: ["pageSize", "orientation", "margin", "loader", "convertProgress", "convertBar"] },
  "/pdf-to-jpg": { name: "PDF to JPG", group: "Convert", where: "browser", form: "convertForm", script: "pdfToImages.mjs", ids: ["scale", "loader", "convertProgress", "convertBar"] },
  "/pdf-to-png": { name: "PDF to PNG", group: "Convert", where: "browser", form: "convertForm", script: "pdfToImages.mjs", ids: ["scale", "convertProgress", "convertBar"] },
  "/pdf-to-word": { name: "PDF to Word", group: "Convert", where: "server", form: "convertForm", script: "pdfToWord.js", ids: ["loader", "convertProgress", "convertBar"] },
  "/word-to-pdf": { name: "Word to PDF", group: "Convert", where: "server", form: "convertForm", script: "wordToPdf.js", ids: ["loader", "convertProgress", "convertBar"] },
  "/image-resizer": { name: "Image Resizer", group: "Optimize", where: "server", form: "resizeForm", script: "imageResizer.js", ids: ["resizeMode", "width", "height", "percent", "resizeProgress", "resizeBar"] },
  "/rotate-pdf": { name: "Rotate PDF", group: "Organize", where: "browser", form: "convertForm", script: "rotatePdf.js", ids: ["angle", "rotatePages", "pageRange", "convertProgress", "convertBar"] },
  "/organize-pdf": { name: "Organize PDF", group: "Organize", where: "browser", form: "convertForm", script: "organizePdf.js", ids: ["pagesPanel", "pagesNote", "restorePages", "pageList", "convertProgress", "convertBar"] },
  "/add-page-numbers": { name: "Add Page Numbers", group: "Organize", where: "browser", form: "convertForm", script: "pageNumbers.js", ids: ["position", "numberFormat", "startNumber", "numberSize", "numberPages", "skipFirst", "pageRange", "numberPreview", "convertProgress", "convertBar"] },
  "/add-watermark": { name: "Add Watermark", group: "Organize", where: "browser", form: "convertForm", script: "watermark.js", ids: ["watermarkText", "opacity", "watermarkSize", "angle", "position", "color", "watermarkPages", "pageRange", "watermarkPreview", "convertProgress", "convertBar"] }
};
const ROUTES = Object.keys(PAGES);

const between = (html, start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)) + end.length);
const textOf = html => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("tool page layout", { timeout: 600_000 }, () => {
  let base;
  let close;
  const html = {};

  before(async () => {
    ({ base, close } = await startServer());
    for (const route of ROUTES) html[route] = await (await fetch(base + route)).text();
  });

  after(async () => {
    await close?.();
  });

  it("every tool page uses the shared layout, in the same order", () => {
    for (const route of ROUTES) {
      const main = between(html[route], '<main class="qtp"', "</main>");
      assert.equal((html[route].match(/<main\b/g) || []).length, 1, `${route}: one <main>`);
      const order = [...main.matchAll(/<(?:section|nav|aside) class="([^"]+)"/g)].map(m => m[1]);
      const expected = ["qtp-top", "qtp-crumbs", "qtp-glance", "qtp-section", ...(route === "/pdf-to-jpg" ? [] : ["qtp-section qtp-alt"]), "qtp-section", "qtp-section qtp-alt"];
      assert.deepEqual(order, expected, route);
      assert.doesNotMatch(main, /class="(tool-hero|tool-page-heading|tool-wrapper|tool-card-main|premium-features|seo-section|related-tools|next-tools-section)\b/, `${route}: no old page-shell classes`);
    }
  });

  it("each form keeps the ids, hooks and script its tool needs", () => {
    for (const [route, page] of Object.entries(PAGES)) {
      const page_html = html[route];
      const form = between(page_html, `<form id="${page.form}"`, "</form>");
      assert.ok(form.length > 100, `${route}: #${page.form} found`);
      for (const hook of ['class="upload-area" id="uploadArea"', 'id="uploadText"', 'id="uploadSub"', 'type="file" id="fileInput"', 'type="submit" class="primary-btn"', 'class="progress hidden"']) {
        assert.ok(form.includes(hook), `${route}: form keeps ${hook}`);
      }
      for (const id of page.ids) assert.match(form, new RegExp(`id="${id}"`), `${route}: form keeps #${id}`);
      assert.match(page_html, new RegExp(`src="/js/tools/${page.script.replace(".", "\\.")}`), `${route}: loads ${page.script}`);
      assert.match(page_html, /src="\/js\/core\/toolClient\.js/, `${route}: loads toolClient.js`);
      assert.ok(between(page_html, '<div class="qtp-card">', "</form>").includes(`<form id="${page.form}"`), `${route}: the form is the workspace card's content`);
    }
  });

  it("has a breadcrumb, one h1 and no skipped heading levels", () => {
    for (const [route, page] of Object.entries(PAGES)) {
      const main = between(html[route], '<main class="qtp"', "</main>");
      const crumbs = between(main, '<nav class="qtp-crumbs" aria-label="Breadcrumb">', "</nav>");
      assert.deepEqual([...crumbs.matchAll(/href="([^"]+)"/g)].map(m => m[1]), ["/", "/#tools"], route);
      assert.match(crumbs, new RegExp(`<span aria-current="page">${page.name}</span>`), route);
      assert.match(main, new RegExp(`<p class="qtp-eyebrow">${page.group}</p>`), `${route}: group as in the header menus`);
      const levels = [...main.matchAll(/<h([1-6])\b/g)].map(m => Number(m[1]));
      assert.equal(levels.filter(l => l === 1).length, 1, route);
      assert.equal(levels[0], 1, route);
      levels.forEach((level, i) => { if (i) assert.ok(level <= levels[i - 1] + 1, `${route}: h${levels[i - 1]} → h${level}`); });
      assert.match(main, /<h1 id="toolTitle">/, route);
    }
  });

  it("'At a glance' says where each tool processes files", () => {
    for (const [route, page] of Object.entries(PAGES)) {
      const glance = textOf(between(html[route], '<aside class="qtp-glance"', "</aside>"));
      for (const term of ["Input", "Output", "Options", "Processed", "Account Not required"]) assert.ok(glance.includes(term), `${route}: ${term}`);
      if (page.where === "browser") assert.match(glance, /Processed In your browser\. The PDF is not uploaded\./, route);
      else assert.match(glance, /Processed On our server\. Files are deleted after processing\./, route);
    }
  });

  it("has unique ids, and every label and ARIA reference points to an existing id", () => {
    for (const route of ROUTES) {
      const ids = [...html[route].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], `${route}: duplicate ids`);
      const refs = [...html[route].matchAll(/\s(?:for|aria-controls|aria-labelledby|aria-describedby)="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/));
      for (const ref of refs) assert.ok(ids.includes(ref), `${route}: reference to missing id "${ref}"`);
    }
  });

  it("every link in the page body goes to a page that exists", async () => {
    const links = new Set();
    for (const route of ROUTES) for (const m of between(html[route], '<main class="qtp"', "</main>").matchAll(/href="([^"#]+)/g)) links.add(m[1]);
    for (const href of links) {
      assert.match(href, /^\/[a-z0-9/.-]*$/, `${href} is a site link`);
      const res = await fetch(base + href, { redirect: "manual" });
      assert.equal(res.status, 200, `${href} answers 200`);
    }
  });

  describe("in a browser", { skip }, () => {
    let browser;

    before(async () => {
      browser = await launchBrowser();
    });

    after(async () => {
      await browser?.close();
    });

    async function open(width, route) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
      await sleep(150); // module scripts (pdf.js pages) attach their handlers
    }

    for (const width of WIDTHS) {
      it(`at ${width}px every tool page fits, lines up and has easy-to-hit controls`, async () => {
        for (const route of ROUTES) {
          await open(width, route);
          const s = await browser.evaluate(`(() => {
            const main = document.querySelector("main.qtp");
            const outside = [];
            for (const el of main.querySelectorAll("*")) {
              const r = el.getBoundingClientRect();
              if (!r.width || el.matches("input[type=file]")) continue;
              if (r.left < -0.5 || r.right > innerWidth + 0.5) outside.push(el.tagName + "." + el.className + " " + Math.round(r.left) + "-" + Math.round(r.right));
            }
            const small = [...main.querySelectorAll("a, button, select, input:not([type=file]), label.upload-area")]
              .filter(el => el.getClientRects().length && !el.closest("p, .qtp-prose li")) // inline text links are exempt (WCAG 2.5.8)
              .map(el => ({ name: el.id || el.getAttribute("href") || el.textContent.trim().slice(0, 30), r: el.getBoundingClientRect() }))
              .filter(({ r }) => r.height < 44 || r.width < 44).map(({ name, r }) => name + " " + Math.round(r.width) + "x" + Math.round(r.height));
            const left = s => Math.round(document.querySelector(s).getBoundingClientRect().left);
            const top = s => document.querySelector(s).getBoundingClientRect().top;
            return {
              innerWidth, scrollWidth: document.documentElement.scrollWidth, outside: outside.slice(0, 5), small,
              lefts: [left(".qtp-crumbs"), left("#toolTitle"), left(".qtp-card"), left("#featuresTitle"), left("#guideTitle"), left("#relatedTitle")],
              order: top("#toolTitle") < top(".qtp-card") && top(".qtp-card") < top("#featuresTitle"),
              glanceBeside: Math.abs(top(".qtp-glance") - top(".qtp-card")) < 2 && left(".qtp-glance") > left(".qtp-card"),
              cardWidth: Math.round(document.querySelector(".qtp-card").getBoundingClientRect().width)
            };
          })()`);
          assert.ok(s.scrollWidth <= s.innerWidth, `${route} @${width}: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
          assert.deepEqual(s.outside, [], `${route} @${width}: nothing sticks out of the window`);
          assert.deepEqual(s.small, [], `${route} @${width}: controls are at least 44x44px`);
          assert.equal(new Set(s.lefts).size, 1, `${route} @${width}: breadcrumb, title, workspace and section headings share one left edge ${JSON.stringify(s.lefts)}`);
          assert.equal(s.order, true, `${route} @${width}: title, then workspace, then the rest`);
          assert.equal(s.glanceBeside, width >= 1024, `${route} @${width}: "At a glance" sits beside the workspace from 1024px, below it on smaller screens`);
          assert.ok(s.cardWidth >= Math.min(width - 40, 560), `${route} @${width}: workspace is ${s.cardWidth}px wide`);
        }
        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }

    it("Split PDF shows only the fields for the chosen mode", async () => {
      await open(375, "/split-pdf");
      const shown = () => browser.evaluate(`["pageRange", "everyN"].filter(id => document.getElementById(id).getClientRects().length)`);
      const choose = mode => browser.evaluate(`(() => { const s = document.getElementById("splitMode"); s.value = ${JSON.stringify(mode)}; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      assert.deepEqual(await shown(), ["pageRange"], "extract (default): pages to extract only");
      await choose("every");
      assert.deepEqual(await shown(), ["everyN"], "every N pages: pages per file only");
      await choose("ranges");
      assert.deepEqual(await shown(), ["pageRange"], "ranges: page ranges only");
    });

    it("Image Resizer shows only the fields for the chosen mode", async () => {
      await open(375, "/image-resizer");
      const shown = () => browser.evaluate(`["width", "height", "percent"].filter(id => document.getElementById(id).getClientRects().length)`);
      assert.deepEqual(await shown(), ["width", "height"]);
      await browser.evaluate(`(() => { const s = document.getElementById("resizeMode"); s.value = "percent"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      assert.deepEqual(await shown(), ["percent"]);
    });

    it("Merge PDF's file list fits the card and its buttons are easy to hit", async () => {
      await open(375, "/merge-pdf");
      const s = await browser.evaluate(`(() => {
        const data = new DataTransfer();
        for (const name of ["first-file-with-a-long-name.pdf", "second.pdf"]) data.items.add(new File(["%PDF-1.4"], name, { type: "application/pdf" }));
        const input = document.getElementById("fileInput"); input.files = data.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        const card = document.querySelector(".qtp-card").getBoundingClientRect();
        const items = [...document.querySelectorAll("#pdfList .pdf-item")];
        const buttons = items.flatMap(li => [...li.querySelectorAll("button")]).map(b => b.getBoundingClientRect());
        return { items: items.length, buttons: buttons.length, small: buttons.filter(r => r.width < 44 || r.height < 44).length,
                 inside: items.every(li => { const r = li.getBoundingClientRect(); return r.left >= card.left && r.right <= card.right; }) };
      })()`);
      assert.deepEqual(s, { items: 2, buttons: 6, small: 0, inside: true });
    });

    it("shows keyboard focus on the breadcrumb, options, submit button and related links", async () => {
      await open(1280, "/image-to-pdf");
      // Focus via the keyboard first so :focus-visible applies to links and buttons.
      await browser.evaluate(`document.getElementById("toolTitle").setAttribute("tabindex", "-1"); document.getElementById("toolTitle").focus(); true`);
      for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      for (const selector of [".qtp-crumbs a", "#pageSize", "#convertForm button[type=submit]", ".qtp-related a"]) {
        const ring = await browser.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)}); el.focus();
          const cs = getComputedStyle(el);
          return document.activeElement === el && cs.outlineStyle === "solid" && parseFloat(cs.outlineWidth) >= 2;
        })()`);
        assert.equal(ring, true, selector);
      }
    });

    it("text in the page body has at least 4.5:1 contrast against its background", async () => {
      for (const route of ["/compress-image", "/pdf-to-jpg", "/merge-pdf"]) {
        await open(1280, route);
        const low = await browser.evaluate(`(() => {
          const rgb = c => c.match(/[\\d.]+/g).map(Number);
          const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
          const bg = el => { for (; el; el = el.parentElement) { const c = rgb(getComputedStyle(el).backgroundColor); if (c.length < 4 || c[3] > 0) return c; } return [255, 255, 255]; };
          const out = [];
          const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const el = n.parentElement;
            if (!n.textContent.trim() || !el.getClientRects().length) continue;
            const l1 = lum(rgb(getComputedStyle(el).color)), l2 = lum(bg(el));
            const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            if (ratio < 4.5) out.push(n.textContent.trim().slice(0, 30) + " " + ratio.toFixed(2));
          }
          return out;
        })()`);
        assert.deepEqual(low, [], route);
      }
    });
  });
});
