/* Shared client for QuickConvert tool pages.
 * - drag & drop + file picker with type checks
 * - real upload progress (XHR), then a processing state
 * - server error messages shown inline (no alert())
 * - downloads use the server's file name and revoke object URLs
 */
(() => {
  const KINDS = {
    image: { exts: ["jpg", "jpeg", "png", "webp"], label: "JPG, PNG or WebP images" },
    pdf: { exts: ["pdf"], label: "PDF files" },
    // Legacy .doc needs LibreOffice, which this service does not run (Phase 4,
    // Stage 4.0); the server refuses it too. It gets its own message here.
    word: {
      exts: ["docx"],
      label: "Word documents (.docx)",
      refused: { doc: "Old .doc files are not supported. Open the file in Word or Google Docs, save it as .docx, and try again." }
    }
  };

  const extOf = file => (file.name.split(".").pop() || "").toLowerCase();
  const accepts = (kind, file) => KINDS[kind].exts.includes(extOf(file));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  function statusEl(form) {
    let el = form.querySelector(".qc-tool-status");
    if (!el) {
      el = document.createElement("p");
      el.className = "qc-tool-status";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      const button = form.querySelector("button[type=submit]");
      (button ? button.parentNode : form).insertBefore(el, button ? button.nextSibling : null);
    }
    return el;
  }

  function show(form, text, kind = "info") {
    const el = statusEl(form);
    el.textContent = text;
    el.dataset.kind = kind;
    el.hidden = !text;
  }

  function filenameFrom(header, fallback) {
    if (!header) return fallback;
    const star = header.match(/filename\*=UTF-8''([^;]+)/i);
    if (star) {
      try { return decodeURIComponent(star[1]); } catch { /* fall through */ }
    }
    return header.match(/filename="([^"]+)"/i)?.[1] || fallback;
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function errorMessage(xhr) {
    if (xhr.status === 0) return "Network error. Check your connection and try again.";
    let data = null;
    try { data = JSON.parse(await xhr.response.text()); } catch { /* not JSON */ }
    const message = data?.error?.message || data?.msg;
    if (message) return message;
    if (xhr.status === 413) return "That file is too large.";
    if (xhr.status === 429) return "Too many requests. Please wait a minute and try again.";
    if (xhr.status === 503) return "The server is busy. Please try again in a few seconds.";
    return "Something went wrong while processing your file. Please try again.";
  }

  // The error a cancelled request rejects with (no message is shown for it as a failure).
  const cancelledError = () => Object.assign(new Error("Canceled."), { name: "AbortError", cancelled: true });

  // POST a FormData; resolves { blob, filename, notice, stats }. With an AbortSignal,
  // aborting it cancels the request (upload or wait), which also stops the server job.
  function send(url, formData, { onUpload, fallbackName = "download", signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelledError());
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.responseType = "blob";
      const onAbort = () => xhr.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      xhr.onloadend = () => signal?.removeEventListener("abort", onAbort);
      xhr.onabort = () => reject(cancelledError());
      xhr.upload.onprogress = event => {
        if (event.lengthComputable && onUpload) onUpload(event.loaded / event.total);
      };
      // Errors carry the HTTP status (0 = network) so the page can tell a temporary
      // failure from one that retrying will not fix.
      const failed = async () => Object.assign(new Error(await errorMessage(xhr)), { status: xhr.status });
      xhr.onerror = async () => reject(await failed());
      xhr.onload = async () => {
        if (xhr.status < 200 || xhr.status >= 300) return reject(await failed());
        const decode = name => {
          const raw = xhr.getResponseHeader(name);
          if (!raw) return null;
          try { return decodeURIComponent(raw); } catch { return null; }
        };
        let stats = null;
        try { stats = JSON.parse(decode("X-QC-Stats") || "null"); } catch { /* ignore */ }
        resolve({
          blob: xhr.response,
          filename: filenameFrom(xhr.getResponseHeader("Content-Disposition"), fallbackName),
          notice: decode("X-QC-Notice"),
          stats
        });
      };
      xhr.send(formData);
    });
  }

  // Progress bar. Only real fractions are shown: upload bytes sent (XHR) or, for
  // browser-side tools, pages done. While the server processes, the bar switches to
  // an indeterminate state with no percentage, because the server reports none.
  function progressUI(form) {
    const wrap = form.querySelector(".progress");
    const bar = wrap?.firstElementChild;
    const loader = form.querySelector(".loader");
    let label = form.querySelector(".qc-progress-label");
    if (wrap && !label) {
      label = document.createElement("p");
      label.className = "qc-progress-label";
      label.setAttribute("aria-hidden", "true"); // the status message announces phase changes
      label.hidden = true;
      wrap.after(label);
    }
    if (wrap) {
      wrap.setAttribute("role", "progressbar");
      wrap.setAttribute("aria-label", "Progress");
      wrap.setAttribute("aria-valuemin", "0");
      wrap.setAttribute("aria-valuemax", "100");
    }
    const set = (pct, text) => {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      if (bar) bar.style.width = `${value}%`;
      wrap?.setAttribute("aria-valuenow", String(value));
      if (label && text !== undefined) label.textContent = text;
    };
    return {
      start(text = "Uploading… 0%") {
        wrap?.classList.remove("hidden", "is-indeterminate");
        loader?.classList.remove("hidden");
        if (label) label.hidden = false;
        set(0, text);
      },
      upload(fraction, text) {
        const pct = Math.round(fraction * 100);
        set(pct, text === undefined ? `Uploading… ${pct}%` : text);
      },
      processing(text = "Upload complete. Processing on the server…") {
        wrap?.classList.add("is-indeterminate");
        wrap?.removeAttribute("aria-valuenow");
        if (bar) bar.style.width = "";
        if (label) label.textContent = text;
      },
      done() {
        loader?.classList.add("hidden");
        wrap?.classList.add("hidden");
        wrap?.classList.remove("is-indeterminate");
        if (label) label.hidden = true;
        set(0);
      }
    };
  }

  /* ------------------------------------------------------ upload limits */
  // The server's upload limits in bytes (GET /api/limits), loaded once per page. Until
  // they arrive, or if they cannot be loaded, nothing is checked here: the server
  // enforces the same limits on every upload anyway.
  let limits = null;
  let limitsRequest = null;
  function loadLimits() {
    limitsRequest ||= fetch("/api/limits", { credentials: "same-origin" })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        const valid = data && ["maxFileBytes", "maxTotalBytes", "maxFiles"].every(key => Number.isInteger(data[key]) && data[key] > 0);
        limits = valid ? { maxFileBytes: data.maxFileBytes, maxTotalBytes: data.maxTotalBytes, maxFiles: data.maxFiles } : null;
        return limits;
      })
      .catch(() => null);
    return limitsRequest;
  }
  // Waits at most a few seconds for the limits, so a slow answer never blocks a submit.
  const limitsWithin = ms => Promise.race([loadLimits(), new Promise(resolve => setTimeout(() => resolve(null), ms))]);

  // Limits in MB for messages only (the checks compare exact bytes, as the server does).
  function limitMb(bytes) {
    const value = bytes / 1024 / 1024;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  // A size for a limit message, rounded UP to 0.1 MB so a file just over the limit
  // never reads as equal to it (display only).
  const sizeMb = bytes => `${Math.ceil(bytes / 1024 / 1024 * 10) / 10} MB`;
  // Same boundaries as the server: a file of exactly maxFileBytes is accepted.
  const overFileLimit = (file, max) => Number.isFinite(max) && file.size > max;
  function fileTooLargeText(files, max) {
    return files.length === 1
      ? `"${files[0].name}" is ${sizeMb(files[0].size)}; the limit is ${limitMb(max)} per file.`
      : `${files.length} files are larger than the ${limitMb(max)} per-file limit and were not added.`;
  }
  // The whole task, checked just before sending: per file, file count, total size.
  function limitProblem(files, max) {
    const tooLarge = files.filter(file => overFileLimit(file, max.maxFileBytes));
    if (tooLarge.length) return fileTooLargeText(tooLarge, max.maxFileBytes);
    if (files.length > max.maxFiles) return `You chose ${files.length} files; the limit is ${max.maxFiles} per task.`;
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > max.maxTotalBytes) return `These files are ${sizeMb(total)} together; the limit is ${limitMb(max.maxTotalBytes)} per task.`;
    return null;
  }

  // Wires a drop area + file input. onFiles receives accepted files. maxFileBytes (a
  // function, server tools only) refuses files over the per-file upload limit.
  function dropzone(form, { kind, multiple, onFiles, maxFileBytes }) {
    const area = form.querySelector(".upload-area");
    const input = form.querySelector("input[type=file]");
    const take = list => {
      const files = Array.from(list || []);
      if (!files.length) return;
      const typed = files.filter(file => accepts(kind, file));
      const max = maxFileBytes?.();
      const tooLarge = typed.filter(file => overFileLimit(file, max));
      const good = typed.filter(file => !tooLarge.includes(file));
      const messages = [];
      if (typed.length < files.length) {
        // A format with its own explanation (old .doc) gets that message instead.
        const specific = files.filter(file => !accepts(kind, file))
          .map(file => KINDS[kind].refused?.[extOf(file)]).find(Boolean);
        messages.push(specific || `Only ${KINDS[kind].label} are supported${good.length ? "; other files were skipped" : ""}.`);
      }
      if (tooLarge.length) messages.push(fileTooLargeText(tooLarge, max));
      show(form, messages.join(" "), messages.length ? "error" : "info");
      if (area) area.dataset.state = good.length < files.length ? "invalid" : "";
      if (good.length) {
        results.get(form)?.clear();
        clearFailure(form);
        onFiles(multiple ? good : good.slice(0, 1));
      }
    };
    input.addEventListener("change", () => take(input.files));
    if (area) {
      const leave = () => area.classList.remove("drag-active");
      area.addEventListener("dragover", event => { event.preventDefault(); area.classList.add("drag-active"); });
      area.addEventListener("dragleave", event => { if (!area.contains(event.relatedTarget)) leave(); });
      area.addEventListener("dragend", leave);
      area.addEventListener("drop", event => {
        event.preventDefault();
        leave();
        take(event.dataTransfer.files);
      });
    }
    return input;
  }

  /* ---------------------------------------------------------- file list */
  const FILE_STATUS = { ready: "Ready", preparing: "Preparing", uploading: "Uploading", processing: "Processing", done: "Done" };
  const typeOf = file => (extOf(file) || "file").toUpperCase();

  // One row: type badge, full file name (wraps, never cut off), type · size · status,
  // and an optional remove button. Also used by Merge PDF for its ordered list.
  function fileRow(file, { onRemove, tag = "li" } = {}) {
    const row = document.createElement(tag);
    row.className = "qc-file";
    const badge = document.createElement("span");
    badge.className = "qc-file-badge";
    badge.setAttribute("aria-hidden", "true");
    badge.textContent = typeOf(file).slice(0, 4);
    const info = document.createElement("span");
    info.className = "qc-file-info";
    const name = document.createElement("span");
    name.className = "qc-file-name";
    name.textContent = file.name;
    const meta = document.createElement("span");
    meta.className = "qc-file-meta";
    const status = document.createElement("span");
    status.className = "qc-file-status";
    status.textContent = FILE_STATUS.ready;
    meta.append(`${typeOf(file)} · ${formatBytes(file.size)} · `, status);
    info.append(name, meta);
    row.append(badge, info);
    if (onRemove) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "qc-file-remove";
      remove.setAttribute("aria-label", `Remove ${file.name}`);
      remove.title = `Remove ${file.name}`;
      remove.textContent = "✕";
      remove.addEventListener("click", onRemove);
      row.append(remove);
    }
    return row;
  }

  // Shows the form's file state on every row: ready → uploading → processing → done.
  // Remove buttons are disabled while a job runs.
  function fileState(form, state) {
    form.dataset.state = state;
    const busy = state === "preparing" || state === "uploading" || state === "processing";
    form.querySelectorAll(".qc-file-status").forEach(el => { el.textContent = FILE_STATUS[state] || FILE_STATUS.ready; });
    form.querySelectorAll(".qc-file-remove, .pdf-item-actions button").forEach(button => {
      if (busy) {
        if (!button.disabled) { button.disabled = true; button.dataset.busyDisabled = "1"; }
      } else if (button.dataset.busyDisabled) {
        button.disabled = false;
        delete button.dataset.busyDisabled;
      }
    });
  }

  // Updates the drop area's text and the selected-file list. With onRemove(index),
  // each file gets a Remove button; without it the list is read-only.
  function describe(form, files, onRemove) {
    const text = form.querySelector("#uploadText");
    const sub = form.querySelector("#uploadSub");
    if (text && !text.dataset.empty) text.dataset.empty = text.textContent.trim();
    if (sub && !sub.dataset.empty) sub.dataset.empty = sub.textContent.trim();
    if (text) {
      text.textContent = !files.length ? text.dataset.empty
        : files.length === 1 ? "1 file selected" : `${files.length} files selected`;
    }
    if (sub) sub.textContent = files.length ? "Drop or choose to replace the selection" : sub.dataset.empty;

    let list = form.querySelector(".qc-files");
    if (!list) {
      list = document.createElement("ul");
      list.className = "qc-files";
      list.setAttribute("aria-label", "Selected files");
      (form.querySelector(".upload-area") || form.firstElementChild)?.after(list);
    }
    list.hidden = !files.length;
    list.replaceChildren(...files.map((file, index) => fileRow(file, onRemove ? { onRemove: () => onRemove(index) } : {})));
    form.dataset.state = "ready";
  }

  // Announced when a result is ready. It does not claim the download finished: the
  // page cannot know whether the browser saved the file.
  function successText(result) {
    const parts = [`Done: ${result.filename} (${formatBytes(result.blob.size)}) is ready. Your download should start automatically.`];
    const s = result.stats;
    if (s && s.inputBytes && s.outputBytes && s.outputBytes < s.inputBytes) {
      parts.push(`Reduced by ${Math.round((1 - s.outputBytes / s.inputBytes) * 100)}% (${formatBytes(s.inputBytes)} → ${formatBytes(s.outputBytes)}).`);
    }
    if (result.notice) parts.push(result.notice);
    return parts.join(" ");
  }

  /* ------------------------------------------------------------- results */
  // Only facts the server or the browser actually reported are shown.
  function resultFacts(result, extra = []) {
    const facts = [];
    const s = result.stats || {};
    const ext = (result.filename.split(".").pop() || "").toLowerCase();
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    if (s.inputBytes > 0 && s.outputBytes > 0 && s.outputBytes < s.inputBytes) {
      facts.push(`${Math.round((1 - s.outputBytes / s.inputBytes) * 100)}% smaller (${formatBytes(s.inputBytes)} → ${formatBytes(s.outputBytes)})`);
    }
    if (Number.isInteger(s.width) && Number.isInteger(s.height)) facts.push(`${s.width} × ${s.height} px`);
    if (Number.isInteger(s.files) && s.files > 1) facts.push(`${plural(s.files, "file")} in the ZIP`);
    if (Number.isInteger(s.pages)) {
      facts.push(ext === "docx" ? `Text from ${plural(s.pages, "PDF page")}` : `${plural(s.pages, "page")}${s.files > 1 ? " in total" : ""}`);
    }
    return facts.concat(extra);
  }

  // A tool that can open the file just produced (the user chooses it there).
  const NEXT = {
    compressPdf: { href: "/compress-pdf", name: "Compress PDF", why: "make a PDF smaller" },
    mergePdf: { href: "/merge-pdf", name: "Merge PDF", why: "combine it with other PDFs" },
    compressImage: { href: "/compress-image", name: "Compress image", why: "make an image smaller" },
    imageToPdf: { href: "/image-to-pdf", name: "Image to PDF", why: "put this image in a PDF" }
  };
  function nextTool(filename) {
    const ext = (filename.split(".").pop() || "").toLowerCase();
    const here = location.pathname.replace(/\/+$/, "");
    // A page for the same tool (e.g. /compress-pdf-to-100kb, Stage 5.6) does not suggest that tool again.
    const options = ext === "pdf" ? [NEXT.compressPdf, NEXT.mergePdf]
      : KINDS.image.exts.includes(ext) ? [NEXT.compressImage, NEXT.imageToPdf]
        : [];
    return options.find(option => here !== option.href && !here.startsWith(`${option.href}-`)) || null;
  }

  const CHECK_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const results = new WeakMap();

  // The result panel of one form, created once. show() keeps the file in an object
  // URL until the panel is left (Back, Start over, a new job or new files) or the
  // page is closed, so "Download again" works for as long as it is shown.
  function resultUI(form, { onStartOver } = {}) {
    let ui = results.get(form);
    if (ui) {
      if (onStartOver) ui.onStartOver = onStartOver;
      return ui;
    }
    const id = `qcResult-${form.id || Math.random().toString(36).slice(2)}`;
    const panel = document.createElement("section");
    panel.className = "qc-result";
    panel.hidden = true;
    panel.setAttribute("aria-labelledby", `${id}-title`);
    panel.innerHTML = `
      <div class="qc-result-head">
        <span class="qc-result-icon" aria-hidden="true">${CHECK_ICON}</span>
        <div>
          <h2 class="qc-result-title" id="${id}-title" tabindex="-1">Your file is ready</h2>
          <p class="qc-result-note"></p>
        </div>
      </div>
      <div class="qc-result-file">
        <span class="qc-file-badge" aria-hidden="true"></span>
        <span class="qc-result-file-info">
          <span class="qc-result-name"></span>
          <span class="qc-result-meta"></span>
        </span>
      </div>
      <ul class="qc-result-facts"></ul>
      <p class="qc-result-notice"></p>
      <div class="qc-result-actions">
        <a class="qc-result-download primary-btn">Download again</a>
        <button type="button" class="qc-result-back">Back to files and options</button>
        <button type="button" class="qc-result-reset">Start over</button>
      </div>
      <p class="qc-result-next"></p>`;
    form.prepend(panel);
    const $ = selector => panel.querySelector(selector);
    const link = $(".qc-result-download");
    let url = null;

    ui = {
      onStartOver,
      shown: () => !panel.hidden,
      show(result, { facts = [], note = "Your download should start automatically. If it didn't, select Download again." } = {}) {
        this.clear();
        url = URL.createObjectURL(result.blob);
        const ext = (result.filename.split(".").pop() || "file").toUpperCase();
        $(".qc-result-note").textContent = note;
        $(".qc-file-badge").textContent = ext.slice(0, 4);
        $(".qc-result-name").textContent = result.filename;
        $(".qc-result-meta").textContent = `${ext} · ${formatBytes(result.blob.size)}`;
        const list = resultFacts(result, facts);
        $(".qc-result-facts").replaceChildren(...list.map(text => Object.assign(document.createElement("li"), { textContent: text })));
        $(".qc-result-facts").hidden = !list.length;
        $(".qc-result-notice").textContent = result.notice || "";
        $(".qc-result-notice").hidden = !result.notice;
        link.href = url;
        link.download = result.filename;
        link.setAttribute("aria-label", `Download again: ${result.filename}`);
        const next = nextTool(result.filename);
        const nextEl = $(".qc-result-next");
        nextEl.hidden = !next;
        if (next) {
          const a = Object.assign(document.createElement("a"), { href: next.href, textContent: next.name });
          nextEl.replaceChildren("Next step: ", a, ` — ${next.why}. You'll choose the downloaded file there.`);
        }
        panel.hidden = false;
        form.classList.add("qc-showing-result");
        // Automatic download from the same URL; the link above stays as the fallback.
        const auto = Object.assign(document.createElement("a"), { href: url, download: result.filename, rel: "noopener" });
        document.body.appendChild(auto);
        auto.click();
        auto.remove();
        $(".qc-result-title").focus({ preventScroll: true });
        panel.scrollIntoView({ block: "nearest" });
      },
      clear() {
        if (url) URL.revokeObjectURL(url);
        url = null;
        link.removeAttribute("href");
        panel.hidden = true;
        form.classList.remove("qc-showing-result");
      },
      // Keep the files and options; go back to the form.
      back() {
        this.clear();
        fileState(form, "ready");
        show(form, "");
        form.querySelector("button[type=submit]")?.focus();
      },
      // Clear this tool's files and result (its options stay as they are).
      startOver() {
        this.clear();
        clearFailure(form);
        if (this.onStartOver) this.onStartOver();
        show(form, "");
        const input = form.querySelector("input[type=file]");
        if (input) input.value = "";
        input?.focus();
      }
    };
    $(".qc-result-back").addEventListener("click", () => ui.back());
    $(".qc-result-reset").addEventListener("click", () => ui.startOver());
    window.addEventListener("pagehide", () => { if (url) URL.revokeObjectURL(url); });
    results.set(form, ui);
    return ui;
  }

  // Shows a failed job's message plus a way forward. retry: whether sending the same
  // files again may work (network trouble, busy or failing server); defaults from the
  // HTTP status the error carries (0, 408, 429 or 5xx), else true.
  function failure(form, err, { retry } = {}) {
    show(form, err?.message || "Conversion failed.", "error");
    const status = err?.status;
    const transient = retry ?? (status === undefined || status === 0 || status === 408 || status === 429 || status >= 500);
    let help = form.querySelector(".qc-retry");
    if (!help) {
      help = document.createElement("div");
      help.className = "qc-retry";
      help.innerHTML = `<p class="qc-retry-text"></p>
        <div class="qc-retry-actions">
          <button type="button" class="qc-retry-again">Try again</button>
          <button type="button" class="qc-retry-reset">Choose different files</button>
        </div>`;
      statusEl(form).after(help);
      help.querySelector(".qc-retry-again").addEventListener("click", () => {
        const submit = form.querySelector("button[type=submit]");
        if (submit) form.requestSubmit(submit); else form.requestSubmit();
      });
      help.querySelector(".qc-retry-reset").addEventListener("click", () => resultUI(form).startOver());
    }
    help.querySelector(".qc-retry-text").textContent = transient
      ? "This may be a temporary problem. Your files are still selected, so you can try again."
      : "Your files are still selected. Choose a different file or change the options, then try again.";
    help.querySelector(".qc-retry-again").hidden = !transient;
    help.hidden = false;
    // The submit button was disabled during the job, so focus was lost: move it to
    // the way forward (the message itself is announced by the status line).
    help.querySelector(transient ? ".qc-retry-again" : ".qc-retry-reset").focus();
  }

  function clearFailure(form) {
    const help = form.querySelector(".qc-retry");
    if (help) help.hidden = true;
  }

  /* Standard server-side tool.
   * config: { form, url, kind, field, multiple, min, options(form) → object, files() → File[], onSelect(files),
   *           prepare(files) → Promise<{ files, note }> (optional: changes what is sent, never the selection) } */
  function init(config) {
    const form = typeof config.form === "string" ? document.getElementById(config.form) : config.form;
    if (!form) return null;
    const field = config.field || "file";
    const min = config.min || 1;
    let selected = [];
    loadLimits(); // early, so selections can be checked as soon as possible

    const input = dropzone(form, {
      kind: config.kind,
      multiple: Boolean(config.multiple),
      maxFileBytes: () => limits?.maxFileBytes,
      onFiles: files => {
        if (config.onSelect) return config.onSelect(files);
        selected = files;
        render();
      }
    });
    // Removing a file also clears the input, so choosing the same file again works.
    function render() {
      describe(form, selected, index => {
        selected = selected.filter((_, i) => i !== index);
        input.value = "";
        render();
      });
    }

    const button = form.querySelector("button[type=submit]");
    let busy = false;
    let job = null; // { controller } of the request in progress

    // Cancel: a real button placed under the progress bar while a request runs. One
    // abort per request; further clicks do nothing (the button is disabled at once).
    function cancelButton() {
      let cancel = form.querySelector(".qc-cancel");
      if (!cancel) {
        cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "qc-cancel";
        cancel.textContent = "Cancel";
        cancel.hidden = true;
        cancel.addEventListener("click", () => {
          if (cancel.disabled || !job) return;
          cancel.disabled = true;
          job.controller.abort();
        });
        const anchor = form.querySelector(".qc-progress-label") || form.querySelector(".progress");
        if (anchor) anchor.after(cancel); else form.append(cancel);
      }
      return cancel;
    }
    // Start over: this tool's own file list (config.onReset for tools that keep one).
    const outcome = resultUI(form, {
      onStartOver: () => {
        if (config.onReset) return config.onReset();
        selected = [];
        input.value = "";
        render();
      }
    });

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (busy) return;
      outcome.clear();
      clearFailure(form);
      const files = config.files ? config.files() : selected;
      if (files.length < min) {
        return show(form, min > 1 ? `Add at least ${min} files.` : "Choose a file first.", "error");
      }
      let options = {};
      try {
        options = config.options ? config.options(form) : {};
      } catch (err) {
        return show(form, err.message, "error");
      }

      busy = true;
      if (button) button.disabled = true;
      // The upload limits, checked before anything is sent (skipped if unknown). Once
      // loaded they are checked at once, so the page goes straight to "uploading".
      const max = limits || await limitsWithin(3000);
      const problem = max && limitProblem(files, max);
      if (problem) {
        busy = false;
        if (button) button.disabled = false;
        return show(form, problem, "error");
      }

      // Optional browser-side preparation (Stage 4.5: very large photos are reduced). The
      // selection shown keeps the originals; only what is sent changes. Falls back to the
      // originals if preparation fails.
      let toSend = files;
      let prepareNote = "";
      if (config.prepare) {
        fileState(form, "preparing"); // Remove and the order buttons are off meanwhile
        show(form, "Preparing…");
        try {
          const prepared = await config.prepare(files);
          if (prepared && Array.isArray(prepared.files) && prepared.files.length === files.length) {
            toSend = prepared.files;
            prepareNote = prepared.note || "";
          }
        } catch { /* send the originals */ }
      }

      const data = new FormData();
      for (const file of toSend) data.append(field, file, file.name);
      for (const [key, value] of Object.entries(options)) {
        if (value !== undefined && value !== null && value !== "") data.append(key, String(value));
      }

      const progress = progressUI(form);
      progress.start();
      const cancel = cancelButton();
      job = { controller: new AbortController() };
      cancel.disabled = false;
      cancel.hidden = false;
      fileState(form, "uploading");
      show(form, "Uploading…");
      let processing = false;
      try {
        const result = await send(config.url, data, {
          signal: job.controller.signal,
          onUpload: fraction => {
            if (processing) return;
            progress.upload(fraction);
            if (fraction >= 1) {
              processing = true;
              progress.processing();
              fileState(form, "processing");
              show(form, "Processing…");
            }
          }
        });
        progress.done();
        fileState(form, "done");
        if (prepareNote) result.notice = [prepareNote, result.notice].filter(Boolean).join(" ");
        show(form, successText(result), "success");
        // config.facts(result, form): extra result lines from the page (e.g. a target size, Stage 5.6).
        outcome.show(result, { facts: config.facts ? config.facts(result, form) || [] : [] }); // downloads automatically and keeps "Download again"
      } catch (err) {
        progress.done();
        fileState(form, "ready"); // the same files can be sent again
        if (err?.cancelled) {
          // Announced by the status line (role="status"); focus back to the upload area.
          show(form, "Canceled. Your files are still selected.", "info");
          input?.focus();
        } else {
          failure(form, err);
        }
      } finally {
        job = null;
        cancel.hidden = true;
        busy = false;
        if (button) button.disabled = false;
      }
    });

    return { form, show: (text, kind) => show(form, text, kind), describe: files => describe(form, files) };
  }

  window.QCTools = { init, dropzone, describe, fileRow, fileState, show, download, send, formatBytes, accepts, progressUI, successText, resultUI, failure, clearFailure, limitsWithin, limitProblem };
})();
