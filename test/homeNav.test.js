// Phase 3 P0-3: the homepage mobile menu. A later "global mobile fixes" rule
// (.nav-links, .qc-nav { display: flex } at ≤992px) overrode the rule that hides the
// menu, so on phones it was always open and the menu button changed aria-expanded
// without any visible effect. Driven with real mouse and keyboard input in a headless
// browser. Skipped when no Chromium-based browser is installed.
// Since the shared header (Phase 3), the button opens #siteMenu, the panel that holds
// the navigation (#primaryNav), search and account actions; the navigation links sit
// in a list, and Compress PDF is inside the Optimize menu.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const MOBILE_WIDTHS = [375, 768, 1024]; // the menu button is used up to 1120px

const STATE = `(() => {
  const nav = document.getElementById("primaryNav");
  const btn = document.getElementById("mobileMenuBtn");
  const shown = el => getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0;
  return {
    navShown: shown(nav),
    linksShown: [...nav.querySelectorAll(".qch-links > li > .qch-link")].every(shown),
    controlsNav: !!document.getElementById(btn.getAttribute("aria-controls"))?.contains(nav),
    buttonShown: shown(btn),
    expanded: btn.getAttribute("aria-expanded"),
    controls: btn.getAttribute("aria-controls"),
    focusOnButton: document.activeElement === btn,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: innerWidth
  };
})()`;

describe("homepage navigation menu", { skip, timeout: 180_000 }, () => {
  let base;
  let close;
  let browser;

  before(async () => {
    ({ base, close } = await startServer());
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await close?.();
  });

  const state = () => browser.evaluate(STATE);

  // A real left click (mouse press + release) at the centre of the element.
  async function tap(selector) {
    const point = await browser.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await browser.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
    await sleep(50);
  }

  async function pressEscape() {
    for (const type of ["keyDown", "keyUp"]) {
      await browser.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
    await sleep(50);
  }

  async function open(width) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await browser.navigate(`${base}/`);
    await browser.waitFor("!!document.getElementById('primaryNav')");
  }

  for (const width of MOBILE_WIDTHS) {
    it(`at ${width}px the menu starts closed and opens and closes predictably`, async () => {
      await open(width);
      let s = await state();
      assert.equal(s.innerWidth, width);
      assert.equal(s.buttonShown, true, "the menu button is shown");
      assert.equal(s.controls, "siteMenu", "the button names the menu it controls");
      assert.equal(s.controlsNav, true, "the menu it controls holds the navigation");
      assert.equal(s.navShown, false, "the menu starts closed");
      assert.equal(s.expanded, "false");
      assert.ok(s.scrollWidth <= s.innerWidth, `closed: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);

      await tap("#mobileMenuBtn");
      s = await state();
      assert.equal(s.navShown, true, "tapping the button opens the menu");
      assert.equal(s.linksShown, true, "its links are visible");
      assert.equal(s.expanded, "true");
      assert.ok(s.scrollWidth <= s.innerWidth, `open: scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);

      await tap("#mobileMenuBtn");
      s = await state();
      assert.equal(s.navShown, false, "tapping it again closes the menu");
      assert.equal(s.expanded, "false");

      await tap("#mobileMenuBtn");
      await pressEscape();
      s = await state();
      assert.equal(s.navShown, false, "Escape closes the menu");
      assert.equal(s.expanded, "false");
      assert.equal(s.focusOnButton, true, "focus returns to the menu button");

      await tap("#mobileMenuBtn");
      await tap('#primaryNav button[aria-controls="qchOptimize"]');
      await browser.evaluate(`document.getElementById("primaryNav").addEventListener("click", e => e.preventDefault(), { once: true }); true`); // stay on the page
      await tap('#primaryNav a[href="/compress-pdf"]');
      s = await state();
      assert.equal(s.navShown, false, "choosing a link closes the menu");
      assert.equal(s.expanded, "false");

      await tap("#mobileMenuBtn");
      assert.equal((await state()).navShown, true);
      await tap("#heroTitle");
      s = await state();
      assert.equal(s.navShown, false, "clicking outside the menu closes it");
      assert.equal(s.expanded, "false");

      assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
    });
  }

  it("at 1280px the navigation is always visible and the menu button is hidden", async () => {
    await open(1280);
    const s = await state();
    assert.equal(s.innerWidth, 1280);
    assert.equal(s.navShown, true, "desktop navigation is visible");
    assert.equal(s.linksShown, true);
    assert.equal(s.buttonShown, false, "no menu button on desktop");
    assert.ok(s.scrollWidth <= s.innerWidth, `scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
    assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
  });
});
