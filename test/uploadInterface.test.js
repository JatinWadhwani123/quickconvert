// Phase 3: upload interface on the ten tool pages, driven in a real headless browser
// against the isolated test server (see helpers.js). Real files are chosen through the
// page's own <input type=file> (DOM.setFileInputFiles) or dropped with a real
// DataTransfer, real jobs run, and real downloads are saved to disk and checked.
// Covers: drop area and states (hover, keyboard focus, drag-over, invalid), the
// selected-file list (name, type, size, status, remove), Merge PDF ordering,
// client-side and server-side validation messages, real upload progress followed by an
// indeterminate processing state (never a simulated percentage), PDF to JPG/PNG
// progress (pages converted in the browser, no upload), keyboard use, layout at five
// widths, single event listeners, and no page errors or CSP violations.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer, fixtures } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";

const LONG_PDF = "quarterly-report-for-the-finance-and-operations-team-final-version-2026.pdf";
// page → [files chosen in the layout check, text of the formats line, accept attribute]
const PDF_ACCEPT = ".pdf,application/pdf";
const IMAGE_ACCEPT = ".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp";
const PAGES = {
  "compress-pdf": [[LONG_PDF], "PDF"],
  "compress-image": [["photo.jpg"], "JPG, PNG or WebP", IMAGE_ACCEPT],
  "merge-pdf": [[LONG_PDF, "two-pages.pdf"], "PDF · two or more files", PDF_ACCEPT],
  "split-pdf": [[LONG_PDF], "PDF"],
  "image-to-pdf": [["photo.jpg", "logo.png"], "JPG, PNG or WebP · one or more images", IMAGE_ACCEPT],
  "pdf-to-jpg": [[LONG_PDF], "PDF"],
  "pdf-to-png": [[LONG_PDF], "PDF"],
  "pdf-to-word": [[LONG_PDF], "PDF"],
  "word-to-pdf": [["report.docx"], "DOCX", ".docx"],
  "image-resizer": [["photo.jpg"], "JPG, PNG or WebP", IMAGE_ACCEPT]
};
const WIDTHS = [375, 768, 1024, 1280, 1440];

// "rgb(r, g, b)" → [r, g, b]
const rgb = text => (text.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
const reddish = text => { const [r, g, b] = rgb(text); return r > 150 && r > g + 60 && r > b + 60; };

describe("tool-page upload interface in a real browser", { skip, timeout: 420_000 }, () => {
  let base;
  let close;
  let browser;
  let inputs;
  let downloads;

  before(async () => {
    ({ base, close } = await startServer());
    inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-tool-inputs-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-tool-downloads-"));
    const write = async (name, data) => fs.writeFileSync(path.join(inputs, name), await data);
    await write(LONG_PDF, fixtures.textPdf(1));
    await write("two-pages.pdf", fixtures.textPdf(2));
    await write("report.docx", fixtures.docx({}));
    await write("photo.jpg", fixtures.jpeg(800, 600));
    await write("logo.png", fixtures.transparentPng());
    await write("notes.txt", Buffer.from("plain text, not a PDF"));
    // Random pixels do not compress, so this PNG is ~1.4 MB: big enough for several
    // real upload-progress events under the throttled connection used below.
    await write("noise.png", sharp(Buffer.from(Array.from({ length: 800 * 600 * 3 }, () => Math.floor(Math.random() * 256))),
      { raw: { width: 800, height: 600, channels: 3 } }).png().toBuffer());
    // 6 MB: over the test server's 5 MB per-file limit (helpers.js sets MAX_UPLOAD_MB=5).
    // 6 MB + 9 bytes: the browser shows it as 6.1 MB (sizes in limit messages round up).
    await write("oversized.pdf", Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(6 * 1024 * 1024, 0x20)]));
    // Three one-page PDFs whose page widths identify them after merging.
    for (const width of [200, 300, 400]) {
      const doc = await PDFDocument.create();
      doc.addPage([width, 500]);
      await write(`w${width}.pdf`, doc.save());
    }

    browser = await launchBrowser();
    await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    // Pages load optional third-party scripts; keep the tests local.
    await browser.send("Network.setBlockedURLs", { urls: ["https://*", "http://*.com/*"] });
  });

  after(async () => {
    await browser?.close();
    await close?.();
    await require("../services/jobPool").getPool().close();
    for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function open(page, width = 1280) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await browser.navigate(`${base}/${page}`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
    await sleep(300); // module scripts (pdf.js) attach their handlers
  }

  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
    await sleep(100);
  }

  // Drops files on the drop area with a real DataTransfer, as a drag from the desktop does.
  const drop = files => browser.evaluate(`(() => {
    const data = new DataTransfer();
    for (const [name, type] of ${JSON.stringify(files)}) data.items.add(new File(["x"], name, { type }));
    const area = document.querySelector(".upload-area");
    area.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data }));
    area.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    return true;
  })()`);

  const key = async (keyName, code, vk) => {
    for (const type of ["keyDown", "keyUp"]) {
      await browser.send("Input.dispatchKeyEvent", { type, key: keyName, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && keyName === "Enter" ? { text: "\r" } : {}) });
    }
  };
  const tab = () => key("Tab", "Tab", 9);

  const files = () => browser.evaluate(`[...document.querySelectorAll(".qc-files:not([hidden]) .qc-file, #pdfList .qc-file")].map(li => ({
    name: li.querySelector(".qc-file-name").textContent,
    meta: li.querySelector(".qc-file-meta").textContent,
    badge: li.querySelector(".qc-file-badge").textContent
  }))`);

  const status = () => browser.evaluate(`(() => {
    const el = document.querySelector(".qc-tool-status");
    return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null;
  })()`);

  const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);

  async function nextDownload(timeoutMs = 60_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
      if (done) {
        done.seen = true;
        const begin = browser.events.find(e => e.method === "Browser.downloadWillBegin" && e.params.guid === done.params.guid);
        return { name: begin?.params.suggestedFilename, data: fs.readFileSync(path.join(downloads, done.params.guid)) };
      }
      const state = await status();
      if (state?.kind === "error") throw new Error(`page reported an error: ${state.text}`);
      await sleep(100);
    }
    throw new Error(`no download within ${timeoutMs} ms (status: ${JSON.stringify(await status())})`);
  }
  const downloadCount = () => browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;

  // Upload-progress events are stamped with event.timeStamp: when the browser created the
  // event, before any handler ran.
  // Records every change to the progress bar, its label, the status line, the form's
  // state and the Remove buttons, from the moment of the call.
  const record = () => browser.evaluate(`(() => {
    const form = document.querySelector("form");
    const wrap = form.querySelector(".progress");
    window.__log = [];
    window.__xhr = [];
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      this.upload.addEventListener("progress", e => window.__xhr.push({ t: e.timeStamp, loaded: e.loaded, total: e.total }));
      return send.apply(this, args);
    };
    const snap = () => {
      const label = form.querySelector(".qc-progress-label");
      const removes = [...form.querySelectorAll(".qc-file-remove, .pdf-item-actions button")];
      window.__log.push({
        t: performance.now(),
        hidden: wrap.classList.contains("hidden"),
        indeterminate: wrap.classList.contains("is-indeterminate"),
        now: wrap.getAttribute("aria-valuenow"),
        width: wrap.firstElementChild.style.width,
        label: label && !label.hidden ? label.textContent : null,
        status: form.querySelector(".qc-tool-status")?.textContent || "",
        state: form.dataset.state || "",
        fileStatus: [...form.querySelectorAll(".qc-file-status")].map(s => s.textContent).join(","),
        removeDisabled: removes.length ? removes.every(b => b.disabled) : null
      });
    };
    new MutationObserver(snap).observe(form, { subtree: true, childList: true, characterData: true, attributes: true });
    return true;
  })()`);
  const log = () => browser.evaluate("window.__log");
  const xhrProgress = () => browser.evaluate("window.__xhr");

  /* ------------------------------------------------------------ layout */

  for (const width of WIDTHS) {
    it(`at ${width}px every tool page's drop area and file list fit, read clearly and are easy to hit`, async () => {
      const problems = [];
      for (const [page, [names, formats, accept]] of Object.entries(PAGES)) {
        await open(page, width);
        const empty = await browser.evaluate(`(() => {
          const area = document.querySelector(".upload-area"), input = document.getElementById("fileInput");
          const a = area.getBoundingClientRect(), i = input.getBoundingClientRect(), style = getComputedStyle(area);
          return {
            scrollWidth: document.documentElement.scrollWidth, innerWidth,
            // inset: 0 fills the area's padding box (inside its border)
            inLabel: input.closest("label") === area, covers: Math.abs(area.clientWidth - i.width) < 1 && Math.abs(area.clientHeight - i.height) < 1,
            sizes: [area.clientWidth, area.clientHeight, i.width, i.height].map(Math.round).join(","),
            cue: area.querySelector(".qc-drop-button")?.textContent, formats: area.querySelector(".qc-drop-formats")?.textContent,
            accept: input.getAttribute("accept"), multiple: input.multiple,
            border: style.borderTopColor, background: style.backgroundColor, height: a.height
          };
        })()`);
        const where = `${page} @${width}`;
        if (empty.scrollWidth > empty.innerWidth) problems.push(`${where}: scrollWidth ${empty.scrollWidth} (empty)`);
        if (!empty.inLabel || !empty.covers) problems.push(`${where}: the file input must fill its drop area (${empty.sizes})`);
        if (empty.cue !== (empty.multiple ? "Choose files" : "Choose file")) problems.push(`${where}: choose cue "${empty.cue}"`);
        if (empty.formats !== formats) problems.push(`${where}: formats "${empty.formats}"`);
        if (accept && empty.accept !== accept) problems.push(`${where}: accept "${empty.accept}"`);
        if (reddish(empty.border)) problems.push(`${where}: red drop-area border ${empty.border}`);
        if (empty.height < 180) problems.push(`${where}: drop area only ${empty.height}px tall`);

        await choose(...names);
        const chosen = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const rows = [...document.querySelectorAll(".qc-file")];
          return {
            scrollWidth: document.documentElement.scrollWidth, innerWidth,
            rows: rows.length,
            inside: rows.every(li => { const r = li.getBoundingClientRect(); return r.left >= card.left - 0.5 && r.right <= card.right + 0.5; }),
            namesWhole: rows.every(li => { const n = li.querySelector(".qc-file-name"); return n.scrollWidth <= n.clientWidth + 1 && n.textContent.length > 0; }),
            small: rows.flatMap(li => [...li.querySelectorAll("button")]).map(b => b.getBoundingClientRect()).filter(r => r.width < 44 || r.height < 44).length
          };
        })()`);
        if (chosen.scrollWidth > chosen.innerWidth) problems.push(`${where}: scrollWidth ${chosen.scrollWidth} (selected)`);
        if (chosen.rows !== names.length) problems.push(`${where}: ${chosen.rows} file rows for ${names.length} files`);
        if (!chosen.inside) problems.push(`${where}: a file row sticks out of the card`);
        if (!chosen.namesWhole) problems.push(`${where}: a file name is cut off`);
        if (chosen.small) problems.push(`${where}: ${chosen.small} file buttons smaller than 44x44`);
      }
      assert.deepEqual(problems, []);
    });
  }

  /* ------------------------------------------------------ drop area states */

  it("the drop area turns teal on hover, keyboard focus and drag-over (no red), and red only for a rejected file", async () => {
    await open("compress-pdf");
    const primary = await browser.evaluate(`(() => { const d = document.createElement("div"); d.style.color = "var(--color-primary)"; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; })()`);
    const area = () => browser.evaluate(`(() => { const a = document.querySelector(".upload-area"), s = getComputedStyle(a);
      return { border: s.borderTopColor, style: s.borderTopStyle, outline: s.outlineStyle, outlineColor: s.outlineColor, drag: a.classList.contains("drag-active"), state: a.dataset.state || "" }; })()`);

    const rest = await area();
    assert.ok(!reddish(rest.border), `resting border ${rest.border}`);

    const box = await browser.evaluate(`(() => { const r = document.querySelector(".upload-area").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 20 }; })()`);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
    await sleep(250);
    assert.equal((await area()).border, primary, "hover border is the primary teal");
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });

    // Keyboard: Tab from the heading goes through the two size links of the intro (Stage 6.2)
    // to the file input, and the drop area shows focus.
    await browser.evaluate(`document.getElementById("toolTitle").setAttribute("tabindex", "-1"); document.getElementById("toolTitle").focus(); true`);
    for (const href of ["#compress-pdf-to-100kb", "#compress-pdf-to-200kb"]) {
      await tab();
      assert.equal(await browser.evaluate(`document.activeElement.getAttribute("href")`), href);
    }
    await tab();
    assert.equal(await browser.evaluate("document.activeElement.id"), "fileInput");
    await sleep(250);
    const focused = await area();
    assert.notEqual(focused.outline, "none", "the drop area shows a focus outline");
    assert.equal(focused.border, primary);
    await browser.evaluate("document.activeElement.blur(), true");

    // Drag-over: on while dragging, kept when the pointer moves onto the text inside,
    // cleared when it leaves the area.
    await browser.evaluate(`document.querySelector(".upload-area").dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })), true`);
    await sleep(250);
    const over = await area();
    assert.equal(over.drag, true);
    assert.equal(over.style, "solid");
    assert.equal(over.border, primary);
    await browser.evaluate(`document.querySelector(".upload-area").dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: document.getElementById("uploadText") })), true`);
    assert.equal((await area()).drag, true, "moving onto the text inside does not end drag-over");
    await browser.evaluate(`document.querySelector(".upload-area").dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: document.body })), true`);
    assert.equal((await area()).drag, false, "leaving the area ends drag-over");

    // A rejected file marks the area; choosing a valid file clears it.
    await drop([["notes.txt", "text/plain"]]);
    await sleep(250);
    const invalid = await area();
    assert.equal(invalid.state, "invalid");
    assert.ok(reddish(invalid.border), `rejected-file border ${invalid.border}`);
    await choose(LONG_PDF);
    assert.equal((await area()).state, "");
    assert.equal(await status(), null, "the error goes once a valid file is chosen");
  });

  /* ------------------------------------------------------------ validation */

  it("rejects unsupported files with the existing messages and lists nothing", async () => {
    const cases = [
      ["compress-pdf", "Only PDF files are supported."],
      ["compress-image", "Only JPG, PNG or WebP images are supported."],
      ["word-to-pdf", "Only Word documents (.docx) are supported."],
      ["pdf-to-jpg", "Only PDF files are supported."]
    ];
    for (const [page, message] of cases) {
      await open(page);
      await drop([["notes.txt", "text/plain"]]);
      assert.deepEqual(await status(), { kind: "error", text: message }, page);
      assert.deepEqual(await files(), [], `${page}: nothing listed`);
    }
    // Stage 4.1: an old .doc file gets its own explanation (this service cannot convert .doc).
    await open("word-to-pdf");
    await drop([["old.doc", "application/msword"]]);
    assert.deepEqual(await status(), { kind: "error", text: "Old .doc files are not supported. Open the file in Word or Google Docs, save it as .docx, and try again." });
    assert.deepEqual(await files(), [], "word-to-pdf: the .doc is not listed");
    // A mixed drop keeps the supported files and says the others were skipped.
    await open("image-to-pdf");
    await drop([["photo.jpg", "image/jpeg"], ["notes.txt", "text/plain"]]);
    assert.deepEqual(await status(), { kind: "error", text: "Only JPG, PNG or WebP images are supported; other files were skipped." });
    assert.deepEqual((await files()).map(f => f.name), ["photo.jpg"]);
  });

  // Stage 4.2: the per-file limit (GET /api/limits) is checked when the file is chosen,
  // so an oversized file is never uploaded. The server still enforces the limit.
  it("refuses a file over the size limit before uploading it, then lets the user choose another", async () => {
    assert.equal(process.env.MAX_UPLOAD_MB, "5", "the test server's per-file limit");
    await open("compress-pdf");
    await browser.waitFor(`performance.getEntriesByName(location.origin + "/api/limits").length > 0`, 10_000, "limits loaded");
    await choose("oversized.pdf");
    assert.deepEqual(await status(), { kind: "error", text: '"oversized.pdf" is 6.1 MB; the limit is 5 MB per file.' });
    assert.deepEqual(await files(), [], "the oversized file is not listed");
    await submit();
    await sleep(300);
    assert.deepEqual(await status(), { kind: "error", text: "Choose a file first." }, "nothing selected, so nothing to send");
    const sent = await browser.evaluate(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/compress-pdf-file")).length`);
    assert.equal(sent, 0, "no upload request was sent");
    await choose("two-pages.pdf");
    assert.equal(await status(), null, "the error goes once a valid file is chosen");
    assert.deepEqual((await files()).map(f => f.name), ["two-pages.pdf"]);
  });

  /* --------------------------------------------------- selection and removal */

  it("a single-file tool lists the file with type, size and status, and Remove clears it", async () => {
    await open("compress-image");
    const emptyText = await browser.evaluate(`[document.getElementById("uploadText").textContent.trim(), document.getElementById("uploadSub").textContent.trim()]`);
    await choose("photo.jpg");
    const size = fs.statSync(path.join(inputs, "photo.jpg")).size;
    const [row] = await files();
    assert.equal(row.name, "photo.jpg");
    assert.equal(row.meta, `JPG · ${await browser.evaluate(`QCTools.formatBytes(${size})`)} · Ready`);
    assert.equal(await browser.evaluate(`document.getElementById("uploadText").textContent`), "1 file selected");

    // Choosing another file replaces the selection (single-file tool).
    await choose("logo.png");
    assert.deepEqual((await files()).map(f => f.name), ["logo.png"]);

    await browser.evaluate(`document.querySelector(".qc-file-remove").click(), true`);
    assert.deepEqual(await files(), []);
    assert.deepEqual(await browser.evaluate(`[document.getElementById("uploadText").textContent.trim(), document.getElementById("uploadSub").textContent.trim(), document.getElementById("fileInput").value]`), [...emptyText, ""]);
    await submit();
    assert.deepEqual(await status(), { kind: "error", text: "Choose a file first." });

    // The input was cleared, so the same file can be chosen again.
    await choose("logo.png");
    assert.deepEqual((await files()).map(f => f.name), ["logo.png"]);
    assert.equal(await status(), null);
  });

  it("Image to PDF lists every image; removing one sends only the rest (real conversion)", async () => {
    await open("image-to-pdf");
    await choose("photo.jpg", "logo.png");
    assert.deepEqual((await files()).map(f => f.name), ["photo.jpg", "logo.png"]);
    assert.equal(await browser.evaluate(`document.getElementById("uploadText").textContent`), "2 files selected");
    await browser.evaluate(`document.querySelector('.qc-file-remove[aria-label="Remove photo.jpg"]').click(), true`);
    assert.deepEqual((await files()).map(f => f.name), ["logo.png"]);
    await submit();
    const pdf = await nextDownload();
    assert.equal((await PDFDocument.load(pdf.data)).getPageCount(), 1, "only the remaining image was converted");
    assert.equal(await browser.evaluate(`document.querySelector(".qc-file-status").textContent`), "Done");
  });

  it("Merge PDF keeps its order controls; the merged file follows the list order (real merge)", async () => {
    await open("merge-pdf");
    await choose("w200.pdf", "w300.pdf");
    await choose("w400.pdf"); // a second selection adds to the list
    const list = async () => (await files()).map(f => `${f.badge} ${f.name}`);
    assert.deepEqual(await list(), ["1. w200.pdf", "2. w300.pdf", "3. w400.pdf"]);
    assert.match((await files())[0].meta, /^PDF · .+ · Ready$/);

    const disabled = await browser.evaluate(`({ firstUp: document.querySelector('[aria-label="Move w200.pdf up"]').disabled, lastDown: document.querySelector('[aria-label="Move w400.pdf down"]').disabled })`);
    assert.deepEqual(disabled, { firstUp: true, lastDown: true });

    await browser.evaluate(`document.querySelector('[aria-label="Move w400.pdf up"]').click(), true`);
    assert.deepEqual(await list(), ["1. w200.pdf", "2. w400.pdf", "3. w300.pdf"]);
    await browser.evaluate(`document.querySelector('[aria-label="Remove w200.pdf"]').click(), true`);
    assert.deepEqual(await list(), ["1. w400.pdf", "2. w300.pdf"]);

    await submit();
    const merged = await PDFDocument.load((await nextDownload()).data);
    assert.deepEqual(merged.getPages().map(p => Math.round(p.getWidth())), [400, 300]);

    // Fewer than two files: the existing message, no request.
    await browser.evaluate(`document.querySelector('[aria-label="Remove w300.pdf"]').click(), true`);
    await submit();
    assert.deepEqual(await status(), { kind: "error", text: "Add at least 2 files." });
  });

  /* ---------------------------------------------------------------- progress */

  it("shows real upload progress, then an indeterminate processing state with no percentage (real job)", async () => {
    await open("compress-image");
    await choose("noise.png");
    await record();
    // ~1.4 MB at 400 KB/s: the browser reports several genuine upload-progress events.
    await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 400 * 1024 });
    try {
      await submit();
      await nextDownload(90_000);
    } finally {
      await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    await sleep(200);
    const entries = await log();
    const shown = entries.filter(e => !e.hidden);
    const uploading = shown.filter(e => !e.indeterminate);
    const processing = shown.filter(e => e.indeterminate);

    const values = uploading.map(e => Number(e.now));
    assert.ok(values.length, "progress was shown");
    assert.ok(values.every(v => Number.isInteger(v) && v >= 0 && v <= 100), `values ${values}`);
    assert.deepEqual([...values].sort((a, b) => a - b), values, "upload progress only moves forward");
    assert.ok(values.some(v => v > 0 && v < 100), `an intermediate real upload value was shown: ${[...new Set(values)]}`);
    assert.ok(uploading.every(e => e.label === `Uploading… ${e.now}%` && e.width === `${e.now}%`), "the label and bar match the real value");

    assert.ok(processing.length, "the processing state was shown");
    // The 100% step and the switch to processing happen in the same task, so 100%
    // is never painted; check the order against the browser's own progress events.
    const firstProcessing = entries.indexOf(processing[0]);
    const events = await xhrProgress();
    const complete = events.find(e => e.total > 0 && e.loaded === e.total);
    assert.ok(complete, `the browser reported the upload complete: ${JSON.stringify(events.slice(-3))}`);
    assert.ok(processing[0].t >= complete.t, "processing starts only after the browser reported the whole upload sent");
    assert.ok(events.filter(e => e.loaded < e.total).length >= 1, "the browser reported partial upload progress");
    for (const e of uploading) {
      const real = events.filter(x => x.t <= e.t).pop();
      const expected = real ? Math.round(real.loaded / real.total * 100) : 0;
      assert.equal(Number(e.now), expected, `shown ${e.now}% matches the browser's latest progress event`);
    }
    assert.ok(processing.every(e => e.now === null && e.width === "" && e.label === "Upload complete. Processing on the server…"),
      "no percentage while the server processes");
    assert.ok(entries.slice(0, firstProcessing).every(e => e.status !== "Processing…"), "the status says Processing only after the upload");

    const states = [...new Set(entries.map(e => e.state))];
    // Compress Image first checks for very large photos in the browser (Stage 4.5): a
    // short "preparing" state, as busy as the others.
    assert.deepEqual(states, ["preparing", "uploading", "processing", "done"]);
    assert.ok(entries.filter(e => e.state === "preparing" || e.state === "uploading" || e.state === "processing").every(e => e.removeDisabled === true), "Remove is disabled during the job");
    assert.ok(entries.filter(e => e.state === "preparing").every(e => e.fileStatus === "Preparing"));
    assert.ok(entries.filter(e => e.state === "uploading").every(e => e.fileStatus === "Uploading"));
    assert.ok(entries.filter(e => e.state === "processing").every(e => e.fileStatus === "Processing"));

    const end = await browser.evaluate(`({ hidden: document.querySelector(".progress").classList.contains("hidden"), label: document.querySelector(".qc-progress-label").hidden, file: document.querySelector(".qc-file-status").textContent, remove: document.querySelector(".qc-file-remove").disabled, kind: document.querySelector(".qc-tool-status").dataset.kind, role: document.querySelector(".progress").getAttribute("role") })`);
    assert.deepEqual(end, { hidden: true, label: true, file: "Done", remove: false, kind: "success", role: "progressbar" });
  });

  it("PDF to JPG shows pages converted in the browser and never claims an upload (real conversion)", async () => {
    await open("pdf-to-jpg");
    await choose("two-pages.pdf");
    await record();
    const posts = () => browser.events.filter(e => e.method === "Network.requestWillBeSent" && e.params.request.method === "POST").length;
    const postsBefore = posts();
    await submit();
    const zip = await nextDownload();
    assert.ok(zip.data.length > 0);
    const entries = await log();
    // The last page's label and the end of the job fall in the same task, so
    // "Converted 2 of 2 pages" may never paint; every label shown must be one of these, in order.
    const labels = [...new Set(entries.map(e => e.label).filter(Boolean))];
    assert.equal(labels[0], "Opening PDF…");
    assert.ok(labels.length >= 2, `labels ${labels}`);
    assert.deepEqual(labels.slice(1), ["Converted 1 of 2 pages", "Converted 2 of 2 pages"].slice(0, labels.length - 1));
    assert.ok(entries.every(e => !/upload/i.test(e.status)), "no upload wording");
    assert.equal(posts(), postsBefore, "nothing was sent to the server");
    assert.equal(await browser.evaluate(`document.querySelector(".qc-file-status").textContent`), "Done");
  });

  /* ---------------------------------------------------------------- keyboard */

  it("works from the keyboard: Tab reaches the file input and then the file's Remove button", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    await browser.evaluate(`document.getElementById("toolTitle").setAttribute("tabindex", "-1"); document.getElementById("toolTitle").focus(); true`);
    await tab();
    assert.equal(await browser.evaluate("document.activeElement.id"), "fileInput");
    await tab();
    assert.equal(await browser.evaluate(`document.activeElement.getAttribute("aria-label")`), "Remove photo.jpg");
    await sleep(200);
    assert.notEqual(await browser.evaluate(`getComputedStyle(document.activeElement).outlineStyle`), "none", "Remove shows keyboard focus");
    await key("Enter", "Enter", 13);
    assert.deepEqual(await files(), []);

    await open("merge-pdf");
    await choose("w200.pdf", "w300.pdf");
    await browser.evaluate(`document.querySelector('[aria-label="Move w300.pdf up"]').focus(), true`);
    await key("Enter", "Enter", 13);
    assert.deepEqual((await files()).map(f => f.name), ["w300.pdf", "w200.pdf"]);
  });

  /* --------------------------------------------------- listeners and errors */

  it("each page wires its upload controls once, and repeated use does not duplicate the file list or messages", async () => {
    const counts = [];
    for (const page of Object.keys(PAGES)) {
      await open(page);
      const r = await browser.send("Runtime.evaluate", {
        includeCommandLineAPI: true, returnByValue: true,
        expression: `(() => {
          const n = (el, type) => (getEventListeners(el)[type] || []).length;
          const area = document.querySelector(".upload-area"), input = document.getElementById("fileInput"), form = document.querySelector("form");
          return { change: n(input, "change"), dragover: n(area, "dragover"), dragleave: n(area, "dragleave"), drop: n(area, "drop"), submit: n(form, "submit") };
        })()`
      });
      counts.push([page, r.result.value]);
    }
    for (const [page, c] of counts) assert.deepEqual(c, { change: 1, dragover: 1, dragleave: 1, drop: 1, submit: 1 }, page);

    await open("compress-image");
    await choose("photo.jpg");
    await choose("logo.png");
    await drop([["notes.txt", "text/plain"]]);
    await choose("photo.jpg");
    const once = await browser.evaluate(`({ lists: document.querySelectorAll(".qc-files").length, rows: document.querySelectorAll(".qc-file").length, statuses: document.querySelectorAll(".qc-tool-status").length })`);
    assert.deepEqual(once, { lists: 1, rows: 1, statuses: 1 });
  });

  it("no page errors, console errors or CSP violations", () => {
    assert.deepEqual(browser.problems(), []);
    const consoleErrors = browser.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
    assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
  });
});
