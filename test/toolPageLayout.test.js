// Phase 3 P0-4: no tool page may be wider than the window. The decorative glow
// behind the tool hero (.convert-hero::before) was positioned against the viewport
// and stuck out 50px to the right at desktop widths (scrollWidth 1315 at 1280);
// overflow-x: clip hid the scrollbar but not the extra width. Checked in a real
// headless browser at phone, tablet, small-laptop and desktop widths.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser } = require("./browser");
const { PAGES } = require("../routes/pageRoutes");

const skip = findBrowser() ? false : "no Chromium-based browser installed";

const TOOL_PAGES = [
  "/image-to-pdf", "/compress-pdf", "/compress-image", "/merge-pdf", "/split-pdf",
  "/pdf-to-jpg", "/pdf-to-png", "/pdf-to-word", "/word-to-pdf", "/image-resizer",
  "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark",
  "/jpg-to-pdf", "/compress-pdf-to-100kb", "/compress-pdf-to-200kb", // Stage 5.6
  "/compress-image-to-20kb", "/compress-image-to-50kb", "/compress-image-to-100kb" // Stage 5.7
];
const WIDTHS = [375, 768, 1024, 1280];

describe("tool pages fit the window width (no horizontal overflow)", { skip, timeout: 180_000 }, () => {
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

  it("checks every tool page that has a route", () => {
    for (const page of TOOL_PAGES) assert.ok(PAGES[page], `${page} is not a page route`);
  });

  for (const width of WIDTHS) {
    it(`at ${width}px, every tool page's document is no wider than the window`, async () => {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      const tooWide = [];
      for (const page of TOOL_PAGES) {
        await browser.navigate(base + page);
        const size = await browser.evaluate("({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })");
        assert.equal(size.innerWidth, width, `${page}: the window is ${width}px wide`);
        if (size.scrollWidth > size.innerWidth) tooWide.push(`${page}: scrollWidth ${size.scrollWidth} > innerWidth ${size.innerWidth}`);
      }
      assert.deepEqual(tooWide, []);
    });
  }
});
