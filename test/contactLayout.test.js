// Phase 3 P0-1: the contact page must fit the window. Its two columns (.contact-left
// and .contact-form-card) sat in a flex row that never wrapped, so at phone width the
// form card was pushed past the right edge (x 299–487 at 375px) and overflow-x: clip
// hid it. Checked in a real headless browser at phone, tablet and desktop widths.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1280];
const FIELDS = ['input[name="name"]', 'input[name="email"]', 'select[name="subject"]', 'textarea[name="message"]', "#sendBtn"];

// Runs in the page: sizes of the document, the card and every form control. Each
// control is scrolled into view and must be the element actually hit at its centre
// (visible and not covered), fully inside the window, and of usable width.
const MEASURE = `(async () => {
  const card = document.querySelector(".contact-form-card");
  const r = card.getBoundingClientRect();
  const fields = [];
  for (const selector of ${JSON.stringify(FIELDS)}) {
    const el = document.querySelector(selector);
    if (!el) { fields.push({ selector, missing: true }); continue; }
    el.scrollIntoView({ block: "center", inline: "nearest" });
    await new Promise(resolve => requestAnimationFrame(() => resolve()));
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    fields.push({ selector, left: box.left, right: box.right, width: box.width, hit: !!hit && (hit === el || el.contains(hit)) });
  }
  scrollTo(0, 0);
  return { scrollWidth: document.documentElement.scrollWidth, innerWidth: innerWidth, card: { left: r.left, right: r.right }, fields };
})()`;

describe("contact page fits the window (no horizontal overflow)", { skip, timeout: 120_000 }, () => {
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

  for (const width of WIDTHS) {
    it(`at ${width}px, the page, the form card and every form field are inside the window and usable`, async () => {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(`${base}/contact`);
      const m = await browser.evaluate(MEASURE);
      assert.equal(m.innerWidth, width, `the window is ${width}px wide`);
      assert.ok(m.scrollWidth <= m.innerWidth, `document scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`);
      assert.ok(m.card.left >= 0, `form card left edge ${m.card.left} is off-screen`);
      assert.ok(m.card.right <= m.innerWidth, `form card right edge ${m.card.right} > ${m.innerWidth}`);
      for (const f of m.fields) {
        assert.ok(!f.missing, `${f.selector} is missing`);
        assert.ok(f.left >= 0 && f.right <= m.innerWidth, `${f.selector} spans x ${Math.round(f.left)}–${Math.round(f.right)}, outside 0–${m.innerWidth}`);
        assert.ok(f.width >= 100, `${f.selector} is only ${Math.round(f.width)}px wide`);
        assert.ok(f.hit, `${f.selector} is hidden or covered at its centre`);
      }
    });
  }
});
