// Phase 3: the shared site header on the homepage and the ten tool pages. Checks the
// markup is the same everywhere and, in a headless browser driven with real mouse and
// keyboard input, the layout at phone/tablet/desktop widths, the current-page marker,
// the tool menus, the mobile menu and tool search. Browser tests are skipped when no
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
// Stage 5.6: pages found by the header search but not listed in the menus (same header markup).
const SEARCH_ONLY = ["/jpg-to-pdf", "/compress-pdf-to-100kb", "/compress-pdf-to-200kb", "/compress-image-to-20kb", "/compress-image-to-50kb", "/compress-image-to-100kb"]; // + Stage 5.7
const PAGES = ["/", ...TOOL_PAGES, ...SEARCH_ONLY];
const WIDTHS = [375, 768, 1280];
const MENU_OF = {
  "/image-to-pdf": "Convert", "/word-to-pdf": "Convert", "/pdf-to-word": "Convert", "/pdf-to-jpg": "Convert", "/pdf-to-png": "Convert",
  "/compress-pdf": "Optimize", "/compress-image": "Optimize", "/image-resizer": "Optimize",
  "/merge-pdf": "Organize", "/split-pdf": "Organize", "/rotate-pdf": "Organize", "/organize-pdf": "Organize", "/add-page-numbers": "Organize", "/add-watermark": "Organize"
};

const headerOf = html => {
  const match = html.match(/<header class="qch"[\s\S]*?<\/header>/g);
  assert.equal(match?.length, 1, "exactly one shared header");
  return match[0];
};

describe("shared site header", { timeout: 300_000 }, () => {
  let base;
  let close;

  before(async () => {
    ({ base, close } = await startServer());
  });

  after(async () => {
    await close?.();
  });

  it("every page in scope has the same header markup and loads the header script once", async () => {
    let reference;
    for (const page of PAGES) {
      const html = await (await fetch(base + page)).text();
      const header = headerOf(html);
      reference ??= header;
      assert.equal(header, reference, `${page}: header differs from the homepage's`);
      assert.equal(html.match(/<script src="\/js\/core\/header\.js[^"]*"><\/script>/g)?.length, 1, `${page}: header.js`);
      assert.equal(html.match(/<header\b/g).length, 1, `${page}: one <header>`);
    }
  });

  it("every header link goes to a page that exists, each tool once", async () => {
    const header = headerOf(await (await fetch(base + "/")).text());
    const links = [...header.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
    const tools = links.filter(href => TOOL_PAGES.includes(href));
    assert.deepEqual([...tools].sort(), [...TOOL_PAGES].sort(), "the menus list each tool exactly once");
    for (const href of new Set(links)) {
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

    async function open(page, width) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + page);
      await browser.waitFor("!!document.getElementById('siteHeader') && document.readyState === 'complete'");
    }

    // A real left click at the centre of the element.
    async function tap(selector) {
      const point = await browser.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await browser.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
      }
      await sleep(50);
    }

    const KEYS = {
      Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38
    };
    async function press(key, modifiers = 0) {
      for (const type of ["keyDown", "keyUp"]) {
        await browser.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers, ...(key === "Enter" && type === "keyDown" ? { text: "\r" } : {}) });
      }
      await sleep(50);
    }

    async function type(text) {
      await browser.send("Input.insertText", { text });
      await sleep(50);
    }

    const focusOn = selector => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus(); true`);
    const active = () => browser.evaluate(`(() => { const a = document.activeElement; return a.id || a.getAttribute("href") || a.textContent.trim(); })()`);

    const LAYOUT = `(() => {
      const shown = el => !!el && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().height > 0;
      const header = document.getElementById("siteHeader");
      const toggle = document.getElementById("mobileMenuBtn");
      const panel = document.getElementById("siteMenu");
      const current = [...header.querySelectorAll('[aria-current="page"]')].map(a => a.getAttribute("href"));
      const marked = [...header.querySelectorAll(".qch-menu-button.is-current")].map(b => b.textContent.trim());
      const targets = [...header.querySelectorAll("a, button, input")].filter(shown).map(el => {
        const r = el.getBoundingClientRect();
        return { name: el.id || el.getAttribute("href") || el.textContent.trim(), w: r.width, h: r.height, left: r.left, right: r.right };
      });
      return {
        innerWidth, scrollWidth: document.documentElement.scrollWidth,
        headerHeight: header.getBoundingClientRect().height,
        toggleShown: shown(toggle), expanded: toggle.getAttribute("aria-expanded"),
        toggleName: toggle.getAttribute("aria-label"), controls: toggle.getAttribute("aria-controls"),
        panelShown: shown(panel), navShown: shown(document.getElementById("primaryNav")),
        searchShown: shown(document.getElementById("siteSearch")),
        loginShown: shown(document.getElementById("loginBtn")), signupShown: shown(document.getElementById("signupBtn")),
        loginHref: document.getElementById("loginBtn").getAttribute("href"), signupHref: document.getElementById("signupBtn").getAttribute("href"),
        openMenus: [...header.querySelectorAll(".qch-menu")].filter(m => !m.hidden).length,
        current, marked, targets
      };
    })()`;
    const layout = () => browser.evaluate(LAYOUT);

    for (const width of WIDTHS) {
      it(`at ${width}px every page shows the header correctly and marks the current page`, async () => {
        for (const page of PAGES) {
          await open(page, width);
          const s = await layout();
          const where = `${page} at ${width}px`;
          assert.equal(s.innerWidth, width);
          assert.ok(s.scrollWidth <= s.innerWidth, `${where}: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
          assert.equal(s.openMenus, 0, `${where}: no tool menu starts open`);
          assert.equal(s.loginHref, "/login");
          assert.equal(s.signupHref, "/register");

          if (width <= 1120) {
            assert.equal(s.toggleShown, true, `${where}: menu button shown`);
            assert.equal(s.toggleName, "Menu");
            assert.equal(s.controls, "siteMenu");
            assert.equal(s.expanded, "false");
            assert.equal(s.panelShown, false, `${where}: the menu starts closed`);
            assert.ok(s.headerHeight <= 72, `${where}: compact header (${s.headerHeight}px)`);
          } else {
            assert.equal(s.toggleShown, false, `${where}: no menu button on desktop`);
            assert.equal(s.navShown, true, `${where}: navigation visible`);
            assert.equal(s.searchShown, true, `${where}: search visible`);
            assert.equal(s.loginShown && s.signupShown, true, `${where}: Login and Sign up visible`);
            assert.ok(s.headerHeight <= 72, `${where}: compact header (${s.headerHeight}px)`);
          }

          const listed = !SEARCH_ONLY.includes(page);
          assert.deepEqual(s.current, listed ? [page] : [], `${where}: aria-current marks only this page`);
          assert.deepEqual(s.marked, page === "/" || !listed ? [] : [MENU_OF[page]], `${where}: the menu holding this page is marked`);

          for (const t of s.targets) {
            assert.ok(t.h >= 44 && t.w >= 44, `${where}: ${t.name} is ${t.w}x${t.h}, under 44px`);
            assert.ok(t.left >= 0 && t.right <= width + 0.5, `${where}: ${t.name} is outside the window`);
          }
        }
        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }

    for (const width of [375, 768]) {
      it(`at ${width}px on a tool page the menu opens and closes predictably`, async () => {
        await open("/merge-pdf", width);

        await tap("#mobileMenuBtn");
        let s = await layout();
        assert.equal(s.panelShown, true, "the button opens the menu");
        assert.equal(s.expanded, "true");
        assert.equal(s.navShown && s.searchShown && s.loginShown && s.signupShown, true, "navigation, search and account actions are reachable");
        assert.ok(s.scrollWidth <= s.innerWidth, `open: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
        for (const t of s.targets) assert.ok(t.h >= 44, `${t.name} is ${t.h}px tall`);

        await tap("#mobileMenuBtn");
        s = await layout();
        assert.equal(s.panelShown, false, "the button closes it again");
        assert.equal(s.expanded, "false");

        await tap("#mobileMenuBtn");
        await tap('button[aria-controls="qchConvert"]');
        assert.equal((await layout()).openMenus, 1, "a tool menu opens inside the panel");
        await press("Escape");
        s = await layout();
        assert.equal(s.panelShown, true, "the first Escape closes only the tool menu");
        assert.equal(s.openMenus, 0);
        await press("Escape");
        s = await layout();
        assert.equal(s.panelShown, false, "the next Escape closes the menu");
        assert.equal(s.expanded, "false");
        assert.equal(await active(), "mobileMenuBtn", "focus returns to the menu button");

        await tap("#mobileMenuBtn");
        await tap("#toolTitle");
        s = await layout();
        assert.equal(s.panelShown, false, "clicking outside closes it");
        assert.equal(s.expanded, "false");

        await tap("#mobileMenuBtn");
        await tap('button[aria-controls="qchOrganize"]');
        await tap('#siteMenu a[href="/split-pdf"]');
        await browser.waitFor("location.pathname === '/split-pdf' && document.readyState === 'complete'");
        s = await layout();
        assert.equal(s.panelShown, false, "choosing a link goes there with the menu closed");
        assert.deepEqual(s.current, ["/split-pdf"]);

        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }

    it("at 1280px a tool menu works with the pointer", async () => {
      await open("/compress-image", 1280);
      await tap('button[aria-controls="qchConvert"]');
      let s = await layout();
      assert.equal(s.openMenus, 1);
      assert.equal(await browser.evaluate(`document.querySelector('[aria-controls="qchConvert"]').getAttribute("aria-expanded")`), "true");
      const box = await browser.evaluate(`(() => { const r = document.getElementById("qchConvert").getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; })()`);
      assert.ok(box.height > 0 && box.left >= 0 && box.right <= 1280, "the open menu is visible and inside the window");

      await tap('button[aria-controls="qchOptimize"]');
      s = await layout();
      assert.equal(s.openMenus, 1, "opening another menu closes the first");
      assert.equal(await browser.evaluate(`document.getElementById("qchOptimize").hidden`), false);

      await tap('button[aria-controls="qchOptimize"]');
      assert.equal((await layout()).openMenus, 0, "clicking the button again closes it");

      await tap('button[aria-controls="qchOptimize"]');
      // Outside click: the right end of the page title. Its centre lies under the
      // open Optimize menu at this width, so a click there would follow a menu link.
      const outside = await browser.evaluate(`(() => {
        const r = document.getElementById("toolTitle").getBoundingClientRect();
        const x = r.right - 16, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, onTitle: !!hit?.closest("#toolTitle"), inMenu: !!hit?.closest(".qch-menu, #siteHeader") };
      })()`);
      assert.deepEqual([outside.onTitle, outside.inMenu], [true, false], "the outside click lands on the page, not the menu");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await browser.send("Input.dispatchMouseEvent", { type, x: outside.x, y: outside.y, button: "left", clickCount: 1 });
      }
      await sleep(50);
      assert.equal((await layout()).openMenus, 0, "clicking outside closes it");

      await tap('button[aria-controls="qchOrganize"]');
      await tap('#qchOrganize a[href="/merge-pdf"]');
      await browser.waitFor("location.pathname === '/merge-pdf' && document.readyState === 'complete'");
      assert.deepEqual((await layout()).current, ["/merge-pdf"], "choosing a tool opens it");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });

    it("at 1280px a tool menu works with the keyboard", async () => {
      await open("/pdf-to-png", 1280);
      const expanded = id => browser.evaluate(`document.querySelector('[aria-controls="${id}"]').getAttribute("aria-expanded")`);

      await focusOn('button[aria-controls="qchConvert"]');
      await press("Enter");
      assert.equal(await expanded("qchConvert"), "true", "Enter opens the menu");
      await press("Escape");
      assert.equal(await expanded("qchConvert"), "false", "Escape closes it");
      assert.equal(await active(), await browser.evaluate(`document.querySelector('[aria-controls="qchConvert"]').textContent.trim()`), "focus stays on its button");

      await press("ArrowDown");
      assert.equal(await expanded("qchConvert"), "true", "ArrowDown opens the menu");
      assert.equal(await active(), "/image-to-pdf", "and focuses the first tool");
      await press("ArrowDown");
      assert.equal(await active(), "/word-to-pdf");
      await press("ArrowUp");
      await press("ArrowUp");
      assert.equal(await active(), "/pdf-to-png", "ArrowUp wraps to the last tool");

      await press("Tab");
      assert.equal(await expanded("qchConvert"), "false", "tabbing out of the menu closes it");

      const ring = await browser.evaluate(`(() => { const b = document.querySelector('[aria-controls="qchOrganize"]'); b.focus(); const cs = getComputedStyle(b); return cs.outlineStyle + " " + cs.outlineWidth; })()`);
      assert.match(ring, /^solid [1-9]/, "keyboard focus is visible");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });

    it("tool search on a tool page suggests matching tools and opens the first with Enter", async () => {
      await open("/word-to-pdf", 1280);
      const results = () => browser.evaluate(`(() => { const r = document.getElementById("siteSearchResults"); return { hidden: r.hidden, links: [...r.querySelectorAll("a")].map(a => a.getAttribute("href")), text: r.textContent.trim(), status: document.getElementById("siteSearchStatus").textContent }; })()`);

      await tap("#siteSearch");
      await type("word");
      let r = await results();
      assert.equal(r.hidden, false);
      assert.deepEqual(r.links, ["/word-to-pdf", "/pdf-to-word"]);
      assert.equal(r.status, "2 matching tools", "the result count is announced");

      await press("Escape");
      r = await results();
      assert.equal(r.hidden, true, "Escape clears the search");
      assert.equal(await browser.evaluate(`document.getElementById("siteSearch").value`), "");

      await type("shrink photo");
      r = await results();
      assert.deepEqual(r.links, ["/compress-image"], "keywords match too");

      await press("ArrowDown");
      assert.equal(await active(), "/compress-image", "ArrowDown moves into the suggestions");
      await press("ArrowUp");
      assert.equal(await active(), "siteSearch", "ArrowUp returns to the search box");

      await browser.evaluate(`document.getElementById("siteSearch").value = ""; true`);
      await type("zzzz");
      r = await results();
      assert.deepEqual(r.links, []);
      assert.equal(r.text, "No matching tools");
      await press("Enter");
      await sleep(200);
      assert.equal(await browser.evaluate("location.pathname"), "/word-to-pdf", "Enter with no match goes nowhere");

      // Search-only pages (Stage 5.6) are found too, without being in the menus.
      await browser.evaluate(`document.getElementById("siteSearch").value = ""; true`);
      await type("100 kb");
      assert.deepEqual((await results()).links, ["/compress-pdf-to-100kb", "/compress-image-to-100kb"]); // Stage 5.7
      await browser.evaluate(`document.getElementById("siteSearch").value = ""; true`);
      await type("jpg to pdf");
      assert.deepEqual((await results()).links, ["/image-to-pdf", "/pdf-to-jpg", "/jpg-to-pdf"]);

      await browser.evaluate(`document.getElementById("siteSearch").value = ""; true`);
      await type("split");
      await press("Enter");
      await browser.waitFor("location.pathname === '/split-pdf' && document.readyState === 'complete'");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });

    it("tool search on the homepage also filters the tool cards", async () => {
      await open("/", 1280);
      const cards = () => browser.evaluate(`[...document.querySelectorAll("[data-tool]")].filter(c => getComputedStyle(c).display !== "none").map(c => c.getAttribute("href"))`);
      const all = await cards();
      assert.ok(all.length >= 10);

      await tap("#siteSearch");
      await type("merge");
      assert.deepEqual(await cards(), ["/merge-pdf"], "the cards are filtered");
      assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll("#siteSearchResults a")].map(a => a.getAttribute("href"))`), ["/merge-pdf"]);

      await tap("#heroTitle");
      assert.equal(await browser.evaluate(`document.getElementById("siteSearchResults").hidden`), true, "clicking outside hides the suggestions");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });

    it("in the mobile menu, search works the same way", async () => {
      await open("/pdf-to-jpg", 375);
      await tap("#mobileMenuBtn");
      await tap("#siteSearch");
      await type("resize");
      const box = await browser.evaluate(`(() => { const r = document.getElementById("siteSearchResults").getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height, links: [...document.querySelectorAll("#siteSearchResults a")].map(a => a.getAttribute("href")) }; })()`);
      assert.deepEqual(box.links, ["/image-resizer"]);
      assert.ok(box.height > 0 && box.left >= 0 && box.right <= 375, "suggestions are visible inside the window");
      await tap('#siteSearchResults a[href="/image-resizer"]');
      await browser.waitFor("location.pathname === '/image-resizer' && document.readyState === 'complete'");
      assert.equal((await layout()).panelShown, false, "the menu is closed on the new page");
      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });
  });
});
