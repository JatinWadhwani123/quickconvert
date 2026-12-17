// Phase 3: the redesigned homepage body. Static checks of the markup (tool cards,
// links, ids and ARIA references, headings, FAQ structured data, processing claims)
// and, in a headless browser, the layout at five widths, search and its empty state,
// ?q=, keyboard focus, touch targets, contrast, reduced motion and the quick
// image-to-PDF progress bar. The upload flow itself is covered by home.test.js.
// Browser tests are skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";

const TOOLS = {
  Convert: ["/image-to-pdf", "/word-to-pdf", "/pdf-to-word", "/pdf-to-jpg", "/pdf-to-png"],
  Optimize: ["/compress-pdf", "/compress-image", "/image-resizer"],
  Organize: ["/merge-pdf", "/split-pdf", "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark"]
};
const ALL_TOOLS = Object.values(TOOLS).flat();
const WIDTHS = [375, 768, 1024, 1280, 1440];

const decode = t => t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

describe("homepage body", { timeout: 300_000 }, () => {
  let base;
  let close;
  let html;
  let main;

  before(async () => {
    ({ base, close } = await startServer());
    html = await (await fetch(base + "/")).text();
    main = html.match(/<main\b[\s\S]*?<\/main>/)[0];
  });

  after(async () => {
    await close?.();
    // The progress-bar test runs a real /convert job; stop the worker it started
    // (as home.test.js does) so the test process can exit.
    await require("../services/jobPool").getPool().close();
  });

  it("groups the ten tools as Convert, Optimize and Organize, each once, with the right names", () => {
    const groups = [...main.matchAll(/<div class="qhp-group" data-tool-group>\s*<h3>([^<]+)<\/h3>([\s\S]*?)<\/div>\s*<\/div>/g)]
      .map(m => [m[1], [...m[2].matchAll(/<a href="([^"]+)" class="qhp-tool" data-tool/g)].map(x => x[1])]);
    assert.deepEqual(Object.fromEntries(groups), TOOLS);
    const names = Object.fromEntries([...main.matchAll(/<a href="([^"]+)" class="qhp-tool"[\s\S]*?<span class="qhp-tool-name">([^<]+)</g)].map(m => [m[1], m[2]]));
    assert.equal(names["/compress-image"], "Compress Image", "the image compressor card goes to the image compressor");
    assert.equal(names["/compress-pdf"], "Compress PDF");
  });

  it("every link in the body goes to a page that exists", async () => {
    const links = [...new Set([...main.matchAll(/href="([^"]+)"/g)].map(m => m[1]))];
    for (const href of links) {
      if (href.startsWith("#")) {
        assert.match(html, new RegExp(`id="${href.slice(1)}"`), `${href} target exists`);
        continue;
      }
      assert.match(href, /^\/[a-z0-9/.-]*$/, `${href} is a site link`);
      const res = await fetch(base + href, { redirect: "manual" });
      assert.equal(res.status, 200, `${href} answers 200`);
    }
    assert.ok(links.filter(l => /^\/blog\/|guide/.test(l)).length >= 6, "the guides are linked"); // 6 since Stage 6.2 (the Gmail article was merged)
  });

  it("has unique ids, and every label and ARIA reference points to an existing id", () => {
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], "no duplicate ids");
    const refs = [...html.matchAll(/\s(?:for|aria-controls|aria-labelledby|aria-describedby)="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/));
    for (const ref of refs) assert.ok(ids.includes(ref), `reference to missing id "${ref}"`);
  });

  it("has one h1 and no skipped heading levels in the body", () => {
    const levels = [...main.matchAll(/<h([1-6])\b/g)].map(m => Number(m[1]));
    assert.equal(levels.filter(l => l === 1).length, 1);
    assert.equal(levels[0], 1);
    levels.forEach((level, i) => { if (i) assert.ok(level <= levels[i - 1] + 1, `h${levels[i - 1]} → h${level}`); });
    for (const section of main.matchAll(/<section\b([^>]*)>/g)) assert.match(section[1], /aria-labelledby="[^"]+"/, "every section is named");
  });

  it("keeps the FAQ structured data in step with the visible FAQ", () => {
    const visible = [...main.matchAll(/<button class="faq-question"[^>]*>([^<]+)<span[\s\S]*?<div class="faq-answer"[^>]*>([^<]+)<\/div>/g)]
      .map(m => [decode(m[1]), decode(m[2])]);
    const data = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1])).find(d => d["@type"] === "FAQPage");
    assert.ok(data, "FAQPage data present");
    assert.deepEqual(data.mainEntity.map(q => [q.name, q.acceptedAnswer.text]), visible);
    assert.equal(visible.length, 5);
  });

  it("describes where files are processed accurately", () => {
    const text = decode(main.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
    assert.doesNotMatch(text, /tools run from your browser/i, "the old claim that all tools run in the browser is gone");
    assert.doesNotMatch(text, /instantly|never (leave|uploaded|stored)|private by design|100% secure|encrypt/i, "no unsupported speed or privacy promise");
    // Which tools those are is checked against their scripts in test/processingClaims.test.js.
    assert.match(text, /Split PDF upload your files to our server, which processes them and deletes them after processing/);
    assert.doesNotMatch(text, /Every tool except/);
    assert.match(text, /Your images are uploaded to our server to create the PDF and deleted after processing/);
    assert.match(text, /Up to 20 images at a time/, "matches home.js's 20-image limit");
  });

  describe("in a browser", { skip }, () => {
    let browser;

    before(async () => {
      require("../config/env").corsOrigins.push(base); // the drop zone posts to /convert
      browser = await launchBrowser();
    });

    after(async () => {
      await browser?.close();
    });

    async function open(width, path = "/") {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + path);
      await browser.waitFor("document.readyState === 'complete' && !!document.querySelector('main.qhp svg.lucide')");
    }

    const visibleTools = () => browser.evaluate(`[...document.querySelectorAll("[data-tool]")].filter(c => getComputedStyle(c).display !== "none").map(c => c.getAttribute("href"))`);
    const visibleGroups = () => browser.evaluate(`[...document.querySelectorAll("[data-tool-group]")].filter(g => getComputedStyle(g).display !== "none").map(g => g.querySelector("h3").textContent)`);
    async function type(text) {
      await browser.send("Input.insertText", { text });
      await sleep(50);
    }

    for (const width of WIDTHS) {
      it(`at ${width}px nothing overflows or is clipped and controls are easy to hit`, async () => {
        await open(width);
        const s = await browser.evaluate(`(() => {
          const out = [];
          const main = document.querySelector("main");
          for (const el of main.querySelectorAll("*")) {
            const r = el.getBoundingClientRect();
            if (!r.width || getComputedStyle(el).visibility === "hidden") continue;
            if (el.closest(".qhp-sr-only, .qhp-file")) continue;
            if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push(el.tagName + "." + el.className + " " + Math.round(r.left) + "-" + Math.round(r.right));
          }
          const small = [...main.querySelectorAll("a, button, label.qhp-drop, input:not(.qhp-file)")]
            .filter(el => el.getClientRects().length && !el.closest("p"))
            .map(el => ({ name: el.id || el.getAttribute("href") || el.textContent.trim().slice(0, 30), r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.height < 44 || r.width < 44).map(({ name, r }) => name + " " + Math.round(r.width) + "x" + Math.round(r.height));
          const cards = [...document.querySelectorAll("[data-tool]")].map(c => c.getBoundingClientRect()).filter(r => r.width < 150 || r.height < 60).length;
          return { innerWidth, scrollWidth: document.documentElement.scrollWidth, outside: out.slice(0, 5), small, tinyCards: cards };
        })()`);
        assert.equal(s.innerWidth, width);
        assert.ok(s.scrollWidth <= s.innerWidth, `scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
        assert.deepEqual(s.outside, [], "no element sticks out of the window");
        assert.deepEqual(s.small, [], "controls are at least 44x44px");
        assert.equal(s.tinyCards, 0, "no squeezed tool cards");
        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }

    it("lays the tools out in columns on desktop and one column on phones", async () => {
      const columns = () => browser.evaluate(`new Set([...document.querySelectorAll('[data-tool-group] [data-tool]')].slice(0, 5).map(c => Math.round(c.getBoundingClientRect().left))).size`);
      await open(1280);
      assert.equal(await columns(), 5, "1280: the five Convert tools share a row");
      await open(375);
      assert.equal(await columns(), 1, "375: one column");
      const order = await browser.evaluate(`(() => { const top = s => document.querySelector(s).getBoundingClientRect().top; return top("#heroTitle") < top("#quickUploadDrop") && top("#quickUploadDrop") < top("#tools"); })()`);
      assert.equal(order, true, "375: headline, then the upload area, then the tools");
    });

    it("search filters the cards, hides empty groups and announces the count", async () => {
      await open(1280);
      await browser.evaluate(`document.getElementById("toolSearch").focus(); true`);
      await type("compress");
      assert.deepEqual(await visibleTools(), ["/compress-pdf", "/compress-image"]);
      assert.deepEqual(await visibleGroups(), ["Optimize"]);
      assert.equal(await browser.evaluate(`document.getElementById("toolSearchStatus").textContent`), "2 tools found");
      assert.equal(await browser.evaluate(`document.getElementById("toolSearchEmpty").hidden`), true);

      await browser.evaluate(`const i = document.getElementById("toolSearch"); i.value = ""; i.dispatchEvent(new Event("input")); i.focus(); true`);
      await type("photo jpg");
      assert.deepEqual(await visibleTools(), ["/image-to-pdf", "/pdf-to-jpg", "/compress-image"], "keywords match too, every word must match");
    });

    it("shows a helpful empty state and Clear search restores every tool", async () => {
      await open(768);
      await browser.evaluate(`document.getElementById("toolSearch").focus(); true`);
      await type("spreadsheet");
      assert.deepEqual(await visibleTools(), []);
      assert.deepEqual(await visibleGroups(), []);
      const empty = await browser.evaluate(`(() => { const e = document.getElementById("toolSearchEmpty"); const r = e.getBoundingClientRect(); return { shown: getComputedStyle(e).display !== "none" && r.height > 0, text: e.textContent.replace(/\\s+/g, " ").trim() }; })()`);
      assert.equal(empty.shown, true);
      assert.match(empty.text, /No tools match your search/);
      assert.equal(await browser.evaluate(`document.getElementById("toolSearchStatus").textContent`), "No tools match your search");

      await browser.evaluate(`document.getElementById("toolSearchClear").click(); true`);
      assert.deepEqual(await visibleTools(), ALL_TOOLS);
      assert.deepEqual(await visibleGroups(), ["Convert", "Optimize", "Organize"]);
      assert.equal(await browser.evaluate(`document.activeElement.id + "|" + document.getElementById("toolSearch").value`), "toolSearch|");
      assert.equal(await browser.evaluate(`document.getElementById("toolSearchEmpty").hidden`), true);
    });

    it("?q= opens the page with the search applied", async () => {
      await open(1280, "/?q=merge");
      assert.equal(await browser.evaluate(`document.getElementById("toolSearch").value`), "merge");
      assert.deepEqual(await visibleTools(), ["/merge-pdf"]);
    });

    it("shows keyboard focus on cards, the search box and the upload area", async () => {
      await open(1280);
      const ring = selector => browser.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.focus();
        const target = el.matches(".qhp-file") ? el.closest("label") : el;
        const cs = getComputedStyle(target);
        return document.activeElement === el && cs.outlineStyle === "solid" && parseFloat(cs.outlineWidth) >= 2;
      })()`);
      // Focus via the keyboard so :focus-visible applies to links.
      await browser.evaluate(`document.getElementById("heroTitle").setAttribute("tabindex", "-1"); document.getElementById("heroTitle").focus(); true`);
      for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      assert.equal(await ring('a[href="#tools"]'), true, "hero button");
      assert.equal(await ring('[data-tool][href="/merge-pdf"]'), true, "tool card");
      assert.equal(await ring("#toolSearch"), true, "search box");
      assert.equal(await ring("#quickUploadInput"), true, "the upload area shows focus when its file input is focused");
      assert.equal(await ring("#faq-question-1"), true, "FAQ question");
    });

    it("text in the body has at least 4.5:1 contrast against its background", async () => {
      await open(1280);
      const low = await browser.evaluate(`(() => {
        const rgb = c => c.match(/[\\d.]+/g).map(Number);
        const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bg = el => { for (; el; el = el.parentElement) { const c = rgb(getComputedStyle(el).backgroundColor); if (c.length < 4 || c[3] > 0) return c; } return [255, 255, 255]; };
        const out = [];
        const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const el = n.parentElement;
          if (!n.textContent.trim() || !el.getClientRects().length || el.closest(".qhp-sr-only")) continue;
          const l1 = lum(rgb(getComputedStyle(el).color)), l2 = lum(bg(el));
          const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          if (ratio < 4.5) out.push(n.textContent.trim().slice(0, 30) + " " + ratio.toFixed(2));
        }
        return out;
      })()`);
      assert.deepEqual(low, []);
    });

    it("turns transitions off when reduced motion is requested", async () => {
      await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      try {
        await open(1280);
        const durations = await browser.evaluate(`[".qhp-tool", ".qhp-drop", ".qhp-btn", ".faq-answer"].map(s => getComputedStyle(document.querySelector(s)).transitionDuration)`);
        assert.deepEqual(durations, ["0s", "0s", "0s", "0s"]);
      } finally {
        await browser.send("Emulation.setEmulatedMedia", { features: [] });
      }
    });

    it("the upload progress bar shows only real upload progress and hides when done", async () => {
      await open(1280);
      await browser.evaluate(`window.__downloads = []; window.QCTools.download = (blob, name) => { window.__downloads.push(name); };
        window.__progress = [];
        new MutationObserver(() => { const p = document.getElementById("quickUploadProgress"); window.__progress.push(p.hidden ? "hidden" : p.getAttribute("aria-valuenow")); })
          .observe(document.getElementById("quickUploadProgress"), { attributes: true, attributeFilter: ["hidden", "aria-valuenow"] });
        true`);
      assert.equal(await browser.evaluate(`document.getElementById("quickUploadProgress").hidden`), true, "hidden before an upload");
      await browser.evaluate(`(async () => {
        const canvas = document.createElement("canvas"); canvas.width = 60; canvas.height = 40;
        canvas.getContext("2d").fillRect(0, 0, 30, 20);
        const blob = await new Promise(r => canvas.toBlob(r, "image/png"));
        const data = new DataTransfer(); data.items.add(new File([blob], "one.png", { type: "image/png" }));
        const zone = document.getElementById("quickUploadDrop");
        zone.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await browser.waitFor(`window.__downloads.length === 1`);
      const s = await browser.evaluate(`({ title: document.getElementById("quickUploadTitle").textContent, hidden: document.getElementById("quickUploadProgress").hidden, log: window.__progress })`);
      assert.equal(s.title, "PDF downloaded");
      assert.equal(s.hidden, true, "hidden again when done");
      const values = s.log.filter(v => v !== "hidden").map(Number);
      assert.ok(values.every(v => v >= 0 && v <= 100), `progress values ${JSON.stringify(s.log)}`);
      assert.deepEqual([...values].sort((a, b) => a - b), values, "progress only moves forward");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });
  });
});
