// Stage 5.7: Compress Image to 20 / 50 / 100 KB, entirely in the browser (public/js/tools/imageToTarget.js).
// - The search, in Node with fake encoders: never reports success over the target, keeps the highest
//   quality that fits, changes width and height only when needed, and respects every fixed limit
//   (30 encodes, 4 shrink rounds, 160 px long edge); Cancel stops it.
// - The pages: own title, description, canonical and H1, no size promise, FAQ markup matching the
//   visible FAQ, the browser-only script, linked from the image tools, the sitemap and the header search.
// - In a real browser against the isolated test server: real JPGs at most the target, the size line
//   matching the downloaded bytes, transparent areas white, an already-small JPG returned unchanged, a
//   damaged file refused with a clear message, the not-reached path (no automatic download, an explicit
//   one), Cancel and choosing another file during a search, and no request leaving the page.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const { startServer, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");
const T = require("../public/js/tools/imageToTarget.js");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const read = file => fs.readFileSync(path.join(PUBLIC, file), "utf8").replace(/\r\n/g, "\n");
const text = s => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const PAGES = { 20: "/compress-image-to-20kb", 50: "/compress-image-to-50kb", 100: "/compress-image-to-100kb" };
const READ_ERROR = "We couldn't read this image in your browser. Try a JPG or PNG.";

// A fake JPG encoder: size grows with pixels and quality (bpp = bytes per pixel at full quality).
const fakeEncoder = (bpp, calls = []) => async (w, h, q) => {
  calls.push({ w, h, q });
  return { size: Math.round(w * h * bpp * (0.04 + 0.5 * q * q)) };
};

describe("Stage 5.7: compress image to a target size", () => {
  describe("the search (fake encoders)", () => {
    const cases = [
      ["a 16 MP photo for 20 KB", 4000, 4000, 0.5, 20_000],
      ["a 12 MP photo for 50 KB", 4000, 3000, 0.5, 50_000],
      ["an 800 × 600 photo for 100 KB", 800, 600, 0.5, 100_000],
      ["a small signature for 20 KB", 600, 200, 0.2, 20_000]
    ];
    for (const [name, w, h, bpp, target] of cases) {
      it(`${name}: under the target, with the highest quality that fits at that size`, async () => {
        const calls = [];
        const r = await T.search({ width: w, height: h, target, encode: fakeEncoder(bpp, calls) });
        assert.equal(r.ok, true);
        assert.ok(r.size <= target, `${r.size} <= ${target}`);
        assert.ok(r.tries <= T.LIMITS.maxTries && calls.length === r.tries);
        assert.ok(Math.max(r.width, r.height) >= T.LIMITS.minEdge);
        if (r.quality < T.LIMITS.qMax) {
          const higher = (await fakeEncoder(bpp)(r.width, r.height, Math.min(T.LIMITS.qMax, r.quality + 0.04))).size;
          assert.ok(higher > target, "a clearly higher quality would not fit (binary-search resolution)");
        }
      });
    }

    it("keeps the width and height when lowering the quality is enough", async () => {
      const r = await T.search({ width: 800, height: 600, target: 100_000, encode: fakeEncoder(0.5) });
      assert.deepEqual([r.width, r.height], [800, 600]);
    });

    it("an unreachable target: never reported as reached, the smallest version made, all limits kept", async () => {
      const calls = [];
      const r = await T.search({ width: 3000, height: 2000, target: 1000, encode: fakeEncoder(40, calls) });
      assert.equal(r.ok, false);
      assert.ok(r.size > 1000);
      assert.equal(r.size, Math.min(...await Promise.all(calls.map(c => fakeEncoder(40)(c.w, c.h, c.q).then(b => b.size)))));
      assert.ok(calls.length <= T.LIMITS.maxTries);
      const sizes = [...new Set(calls.map(c => `${c.w}x${c.h}`))];
      assert.ok(sizes.length - 1 <= T.LIMITS.maxRounds, `${sizes.length - 1} shrink rounds`);
      assert.ok(calls.every(c => Math.max(c.w, c.h) >= T.LIMITS.minEdge), "never below 160 px on the long edge");
      assert.equal(Math.max(r.width, r.height), T.LIMITS.minEdge);
    });

    it("never enlarges an image smaller than 160 px", async () => {
      const calls = [];
      const r = await T.search({ width: 100, height: 80, target: 10, encode: fakeEncoder(40, calls) });
      assert.equal(r.ok, false);
      assert.deepEqual([...new Set(calls.map(c => `${c.w}x${c.h}`))], ["100x80"]);
    });

    it("stops at once when canceled", async () => {
      const controller = new AbortController();
      const calls = [];
      const encode = async (w, h, q) => { if (calls.push(q) === 2) controller.abort(); return { size: 10 ** 9 }; };
      await assert.rejects(T.search({ width: 4000, height: 3000, target: 20_000, encode, signal: controller.signal }), e => e.cancelled === true);
      assert.equal(calls.length, 2);
    });

    it("works on at most 16 megapixels", () => {
      assert.deepEqual(T.startSize(4000, 3000), [4000, 3000]);
      const [w, h] = T.startSize(6000, 4000);
      assert.ok(w * h <= 16_000_000 && Math.abs(w / h - 1.5) < 0.01);
    });

    it("names, sizes and result lines", () => {
      assert.equal(T.targetBytes(20), 20_000);
      assert.equal(T.outputName("photo.png", 20), "photo-20kb.jpg");
      assert.equal(T.outputName("my.scan.JPEG", 50), "my.scan-50kb.jpg");
      assert.equal(T.outputName("", 100), "image-100kb.jpg");
      assert.equal(T.sized(18_842), "18.8 KB (18,842 bytes)");
      assert.equal(T.sized(842), "842 bytes");
      const base = { size: 18_400, width: 1200, height: 900, quality: 0.64, targetKb: 20 };
      assert.deepEqual(T.resultLines({ ...base, from: [1200, 900] }), ["Your image is 18.4 KB (18,400 bytes): under 20 KB", "1200 × 900 px, JPG quality 64%"]);
      assert.deepEqual(T.resultLines({ ...base, from: [4000, 3000], convertedFrom: "PNG" }), [
        "Your image is 18.4 KB (18,400 bytes): under 20 KB", "1200 × 900 px, JPG quality 64%",
        "To reach 20 KB, the image was reduced from 4000 × 3000 px to 1200 × 900 px.",
        "Saved as JPG (most forms accept JPG).", "Transparent areas, if any, became white."
      ]);
      assert.equal(T.notReachedText({ size: 23_100, width: 320, height: 240, targetKb: 20 }),
        "We couldn't get this image under 20 KB. The smallest version we could make is 23.1 KB (320 × 240 px). Try cropping it first, or use the 50 KB page if your form allows it.");
      assert.match(T.notReachedText({ size: 123_000, width: 320, height: 240, targetKb: 100 }), /Try cropping it first\.$/);
    });
  });

  describe("the pages", () => {
    for (const [kb, route] of Object.entries(PAGES)) {
      it(`${route}: own head, one H1, no size promise, the browser-only script, FAQ markup = visible FAQ`, () => {
        const h = read(`pages${route}.html`);
        const title = text(h.match(/<title>([\s\S]*?)<\/title>/)[1]);
        const description = h.match(/<meta name="description" content="([^"]+)">/)[1];
        const h1s = [...h.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map(m => text(m[1]));
        assert.equal(title, `Compress Image to ${kb} KB | QuickConvert`);
        assert.deepEqual(h1s, [`Compress Image to ${kb} KB`]);
        assert.ok(description.length <= 155);
        assert.equal(h.match(/<link rel="canonical" href="([^"]+)">/)[1], `https://quickconvert.online${route}`);
        assert.doesNotMatch(text(h), /(?<!not )guaranteed|we guarantee|exactly \d+ ?KB|always (under|below)/i);
        assert.match(h, new RegExp(`<form id="targetForm" data-target-kb="${kb}">`));
        assert.match(h, /<script src="\/js\/tools\/imageToTarget\.js\?v=1"><\/script>/);
        assert.doesNotMatch(h, /compressor\.js|imageDownscale\.js/);
        assert.match(text(h), /Processed\s*In your browser\. Your image is not uploaded\./);
        // The FAQ markup is generated from the visible questions and answers.
        const faq = JSON.parse(h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]).mainEntity;
        const visible = [...h.match(/<h3>Frequently Asked Questions<\/h3>([\s\S]*?)<\/div>/)[1].matchAll(/<h4>([\s\S]*?)<\/h4>\s*<p>([\s\S]*?)<\/p>/g)]
          .map(m => [text(m[1]), text(m[2])]);
        assert.deepEqual(faq.map(q => [q.name, q.acceptedAnswer.text]), visible);
        assert.ok(visible.length >= 4);
      });
    }

    it("the script never sends the image anywhere", () => {
      const source = fs.readFileSync(path.join(PUBLIC, "js", "tools", "imageToTarget.js"), "utf8");
      assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|sendBeacon|\burl:\s*"|QC\.send|QCTools\.send|new FormData/);
    });

    it("linked from the image tools, the sitemap and the header search; not the menus or the homepage", () => {
      const sitemap = read("sitemap.xml");
      const search = read("js/core/header.js");
      const menus = read("pages/index.html").match(/<header class="qch"[\s\S]*?<\/header>/)[0];
      for (const route of Object.values(PAGES)) {
        for (const from of ["compress-image", "image-resizer", "image-to-pdf"]) {
          assert.ok(read(`pages/${from}.html`).includes(`href="${route}"`), `${from} links ${route}`);
        }
        assert.ok(sitemap.includes(`<loc>https://quickconvert.online${route}</loc>`), `sitemap ${route}`);
        assert.ok(search.includes(`"${route}"`), `${route} is in the header search`);
        assert.ok(!menus.includes(`href="${route}"`), `${route} is not in the menus`);
      }
      assert.equal(read("pages/index.html").includes("/compress-image-to-"), false, "no homepage change");
    });
  });

  describe("in a real browser", { skip, timeout: 600_000 }, () => {
    let base, close, browser, inputs, downloads;

    before(async () => {
      ({ base, close } = await startServer());
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-target57-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-target57-downloads-"));
      const write = async (name, data) => fs.writeFileSync(path.join(inputs, name), await data);
      const noise = (w, h) => sharp(crypto.randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } });
      // A smooth photo-like gradient with some texture: compresses like a real photo.
      const photo = async (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 90, g: 140, b: 200 } } })
        .composite([{ input: Buffer.from(`<svg width="${w}" height="${h}"><defs><linearGradient id="g"><stop offset="0" stop-color="#f4b740"/><stop offset="1" stop-color="#0b6b6d"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="${h / 3}" fill="#fff" opacity="0.6"/></svg>`) },
          { input: await noise(w, h).blur(1).jpeg().toBuffer(), blend: "soft-light" }]);
      await write("photo.jpg", (await photo(3000, 2000)).jpeg({ quality: 92 }).toBuffer());
      await write("big.jpg", (await photo(4000, 3000)).jpeg({ quality: 95 }).toBuffer()); // 12 MP: the search takes a few seconds
      // A PNG whose left half is fully transparent.
      const half = Buffer.alloc(400 * 300 * 4);
      for (let y = 0; y < 300; y += 1) for (let x = 200; x < 400; x += 1) half.set([20, 60, 120, 255], (y * 400 + x) * 4);
      await write("logo.png", sharp(half, { raw: { width: 400, height: 300, channels: 4 } }).png().toBuffer());
      await write("small.jpg", (await photo(200, 150)).jpeg({ quality: 70 }).toBuffer());
      await write("broken.jpg", Buffer.from("This is not an image."));
      browser = await launchBrowser();
      await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    });

    after(async () => {
      await browser?.close();
      await close?.();
      for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    async function open(route) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCTarget && !!document.getElementById('fileInput')");
      await sleep(150);
    }
    async function choose(name) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, name)] });
      await sleep(150);
    }
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
    const mark = () => browser.events.length;
    const requestsSince = from => browser.events.slice(from)
      .filter(e => e.method === "Network.requestWillBeSent" && !/^(blob|data):/.test(e.params.request.url))
      .map(e => `${e.params.request.method} ${e.params.request.url}`);
    const downloadsStarted = () => browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;
    const facts = async () => JSON.parse(await browser.evaluate(`JSON.stringify([...document.querySelectorAll(".qc-result:not([hidden]) .qc-result-facts li")].map(li => li.textContent))`));

    // allowError: the not-reached message stays on screen while its explicit download runs.
    async function nextDownload(timeoutMs = 120_000, { allowError = false } = {}) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
        if (done) {
          done.seen = true;
          const begin = browser.events.find(e => e.method === "Browser.downloadWillBegin" && e.params.guid === done.params.guid);
          return { name: begin?.params.suggestedFilename, bytes: fs.readFileSync(path.join(downloads, done.params.guid)) };
        }
        const s = await status();
        if (s?.kind === "error" && !allowError) throw new Error(`page reported an error: ${s.text}`);
        await sleep(100);
      }
      throw new Error(`no download within ${timeoutMs} ms`);
    }

    it("20 KB: a 6 MP photo becomes a real JPG under 20,000 bytes; the lines match the file; nothing is sent", async () => {
      await open(PAGES[20]);
      await choose("photo.jpg");
      const from = mark();
      const seen = new Set();
      await submit();
      // The status line changes between encodes (the page is not frozen).
      const started = Date.now();
      while (!browser.events.slice(from).some(e => e.method === "Browser.downloadProgress" && e.params.state === "completed") && Date.now() - started < 60_000) {
        const s = await status();
        if (s && /^Trying /.test(s.text)) seen.add(s.text);
        await sleep(30);
      }
      const out = await nextDownload();
      assert.equal(out.name, "photo-20kb.jpg");
      assert.ok(out.bytes.length <= 20_000, `${out.bytes.length} bytes`);
      const meta = await sharp(out.bytes).metadata();
      assert.equal(meta.format, "jpeg");
      const lines = await facts();
      assert.equal(lines[0], `Your image is ${T.sized(out.bytes.length)}: under 20 KB`);
      assert.match(lines[1], new RegExp(`^${meta.width} × ${meta.height} px, JPG quality \\d+%$`));
      assert.equal(lines[2], `To reach 20 KB, the image was reduced from 3000 × 2000 px to ${meta.width} × ${meta.height} px.`);
      assert.ok(!lines.includes("Saved as JPG (most forms accept JPG)."), "the input was already a JPG");
      assert.equal(await browser.evaluate(`document.querySelector(".qc-result-meta").textContent`), `JPG · ${T.kb(out.bytes.length)}`);
      assert.ok(seen.size >= 2, `status updated between encodes (${seen.size} distinct steps seen)`);
      assert.deepEqual(requestsSince(from), [], "no request while compressing");
    });

    it("50 KB: a PNG with transparency is saved as a JPG with white where it was transparent", async () => {
      await open(PAGES[50]);
      await choose("logo.png");
      await submit();
      const out = await nextDownload();
      assert.equal(out.name, "logo-50kb.jpg");
      assert.ok(out.bytes.length <= 50_000);
      const { data, info } = await sharp(out.bytes).raw().toBuffer({ resolveWithObject: true });
      const at = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
      assert.ok(at(20, 20).every(v => v >= 245), `transparent area is white: ${at(20, 20)}`);
      assert.ok(at(380, 280)[2] > at(380, 280)[0] + 40, "the opaque area keeps its color");
      const lines = await facts();
      assert.ok(lines.includes("Saved as JPG (most forms accept JPG)."));
      assert.ok(lines.includes("Transparent areas, if any, became white."));
    });

    it("100 KB: a JPG already under 100 KB is returned unchanged, byte for byte", async () => {
      const original = fs.readFileSync(path.join(inputs, "small.jpg"));
      assert.ok(original.length < 100_000);
      await open(PAGES[100]);
      await choose("small.jpg");
      await submit();
      const out = await nextDownload();
      assert.equal(out.name, "small-100kb.jpg");
      assert.ok(out.bytes.equals(original));
      assert.deepEqual(await facts(), [`Your image is ${T.sized(original.length)}: under 100 KB`, "Nothing was changed: this is your original file."]);
    });

    it("a damaged file: a clear message, no download, nothing fails silently", async () => {
      await open(PAGES[20]);
      await choose("broken.jpg");
      const before = downloadsStarted();
      await submit();
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "error"`, 15_000, "an error is shown");
      assert.equal((await status()).text, READ_ERROR);
      await sleep(300);
      assert.equal(downloadsStarted(), before, "no download");
    });

    it("target not reached: says so, no automatic download, an explicit download of the smallest version", async () => {
      await open(PAGES[20]);
      await browser.evaluate(`document.getElementById("targetForm").dataset.targetKb = "1", true`); // 1,000 bytes: out of reach
      await choose("photo.jpg");
      const before = downloadsStarted();
      await submit();
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "error"`, 60_000, "the not-reached message");
      const s = await status();
      assert.match(s.text, /^We couldn't get this image under 1 KB\. The smallest version we could make is [\d.]+ KB \(\d+ × \d+ px\)\. Try cropping it first\.$/);
      await sleep(300);
      assert.equal(downloadsStarted(), before, "no automatic download");
      const label = await browser.evaluate(`document.querySelector(".qc-target-anyway")?.textContent`);
      assert.match(label, /^Download the [\d.]+ KB version anyway$/);
      await browser.evaluate(`document.querySelector(".qc-target-anyway").click(), true`);
      const out = await nextDownload(30_000, { allowError: true });
      assert.ok(out.bytes.length > 1000);
      const lines = await facts();
      assert.equal(lines[0], `Your image is ${T.sized(out.bytes.length)}: above 1 KB`);
      assert.equal(await browser.evaluate(`document.querySelector(".qc-result-note").textContent`), "This version is above 1 KB. Check your form's limit before you upload it.");
      assert.equal(await browser.evaluate(`!!document.querySelector(".qc-target-anyway")`), false, "the button is gone once used");
    });

    it("Cancel during the search stops it: no download, the image stays selected", async () => {
      await open(PAGES[20]);
      await choose("big.jpg");
      const before = downloadsStarted();
      await submit();
      await browser.waitFor(`/^Trying /.test(document.querySelector(".qc-tool-status")?.textContent || "")`, 60_000, "the search started");
      assert.equal(await browser.evaluate(`(() => { const c = document.querySelector(".qc-cancel"); return !!c && !c.hidden && !c.disabled; })()`), true);
      await browser.evaluate(`document.querySelector(".qc-cancel").click(), true`);
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.textContent === "Canceled. Your image is still selected."`, 20_000, "canceled");
      await sleep(1500);
      assert.equal(downloadsStarted(), before, "no download after Cancel");
      assert.equal(await browser.evaluate(`document.querySelector(".qc-file-name")?.textContent`), "big.jpg");
      assert.equal(await browser.evaluate(`document.querySelector("form button[type=submit]").disabled`), false);
    });

    it("choosing another file during the search replaces it; the new file then compresses", async () => {
      await open(PAGES[50]);
      await choose("big.jpg");
      const before = downloadsStarted();
      await submit();
      await browser.waitFor(`/^Trying /.test(document.querySelector(".qc-tool-status")?.textContent || "")`, 60_000, "the search started");
      await choose("small.jpg");
      await sleep(1500);
      assert.equal(downloadsStarted(), before, "the replaced search downloads nothing");
      assert.equal(await browser.evaluate(`document.querySelector(".qc-file-name")?.textContent`), "small.jpg");
      assert.notEqual((await status())?.text, "Canceled. Your image is still selected.");
      await submit();
      const out = await nextDownload();
      assert.equal(out.name, "small-50kb.jpg");
    });

    it("no page errors, console errors or CSP violations; only analytics/ads requests were blocked", () => {
      assert.deepEqual(browser.problems(), []);
      const unexpected = browser.blocked.filter(url => !/googletagmanager\.com|google-analytics\.com|googlesyndication\.com|doubleclick\.net/.test(url));
      assert.deepEqual(unexpected, [], "no other request tried to leave the machine");
      assert.ok(browser.blocked.every(url => !isLocal(url)));
    });
  });
});
