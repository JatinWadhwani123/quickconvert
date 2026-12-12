// Homepage behaviour (moved out of an inline <script> so the page needs no
// inline JavaScript of its own): tool search and its empty state,
// the hero "drop images here" converter and the FAQ accordion.
document.addEventListener("DOMContentLoaded", () => {
  const $ = id => document.getElementById(id);

  /* ------------------------------------------------------ tool search */
  // Filters the tool cards by name, description and keywords; a group with no
  // matching tool is hidden, and an empty state appears when nothing matches.
  const cards = Array.from(document.querySelectorAll("[data-tool]"));
  const groups = Array.from(document.querySelectorAll("[data-tool-group]"));
  const toolSearch = $("toolSearch");
  const empty = $("toolSearchEmpty");
  const searchStatus = $("toolSearchStatus");
  const cardText = card => `${card.textContent} ${card.dataset.keywords || ""}`.toLowerCase();

  function filterCards(value) {
    const words = value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    let shown = 0;
    cards.forEach(card => {
      const match = words.every(word => cardText(card).includes(word));
      card.hidden = !match;
      if (match) shown += 1;
    });
    groups.forEach(group => { group.hidden = !group.querySelector("[data-tool]:not([hidden])"); });
    if (empty) empty.hidden = shown > 0;
    if (searchStatus) {
      searchStatus.textContent = !words.length ? "" : shown ? `${shown} ${shown === 1 ? "tool" : "tools"} found` : "No tools match your search";
    }
  }

  toolSearch?.addEventListener("input", e => filterCards(e.target.value));
  // The header search (shared with the tool pages) also filters the cards here.
  $("siteSearch")?.addEventListener("input", e => filterCards(e.target.value));
  $("toolSearchClear")?.addEventListener("click", () => {
    if (toolSearch) toolSearch.value = "";
    const header = $("siteSearch");
    if (header) header.value = "";
    filterCards("");
    toolSearch?.focus();
  });
  // ?q=… (the site search declared in the page's WebSite structured data).
  const query = new URLSearchParams(location.search).get("q");
  if (query && toolSearch) {
    toolSearch.value = query.slice(0, 100);
    filterCards(toolSearch.value);
  }

  // Header menus, search suggestions and the mobile menu: /js/core/header.js.
  // Nav sign-in state and log out: /js/core/site.js.

  /* ------------------------------------------- hero quick image → PDF */
  // Uses the same server endpoint as the Image to PDF tool (/convert), so output,
  // validation and error messages match that tool exactly. Like that tool (Stage 4.8):
  // the upload limits are checked before sending, photos over 16 MP are reduced in the
  // browser first (imageDownscale.js), and a Cancel button stops the job.

  const drop = $("quickUploadDrop");
  const input = $("quickUploadInput");
  const title = $("quickUploadTitle");
  const text = $("quickUploadText");
  const progress = $("quickUploadProgress");
  const cancel = $("quickUploadCancel");
  const SUPPORTED = /\.(jpe?g|png|webp)$/i;
  const MAX_FILES = 20;
  let busy = false;
  let controller = null;

  cancel?.addEventListener("click", () => {
    if (cancel.disabled || !controller) return; // one abort per job, even on a double click
    cancel.disabled = true;
    controller.abort();
  });

  // The bar only ever shows the real upload fraction reported by QCTools.send.
  function showProgress(fraction) {
    if (!progress) return;
    progress.hidden = fraction === null;
    const percent = Math.round((fraction || 0) * 100);
    progress.setAttribute("aria-valuenow", String(percent));
    progress.firstElementChild?.style.setProperty("width", `${percent}%`);
  }

  function status(heading, detail, kind) {
    if (title) title.textContent = heading;
    if (text) text.textContent = detail;
    if (drop) drop.dataset.state = kind || "";
    if (kind !== "busy") showProgress(null);
  }

  async function convertQuickImages(fileList) {
    if (busy) return;
    const files = Array.from(fileList || []);
    const images = files.filter(file => SUPPORTED.test(file.name));
    if (!images.length) {
      status("Only images are supported", "Choose JPG, PNG or WebP files.", "error");
      return;
    }
    if (images.length > MAX_FILES) {
      status("Too many images", `Choose up to ${MAX_FILES} images at a time.`, "error");
      return;
    }
    if (!window.QCTools?.send) {
      status("Converter unavailable", "Please reload the page and try again.", "error");
      return;
    }

    busy = true;
    const skipped = files.length - images.length;
    const selected = `${images.length} image${images.length === 1 ? "" : "s"} selected`;
    // The same limit check as the tool pages, before anything is sent (skipped if the
    // limits can't be loaded; the server checks again).
    const max = window.QCTools.limitsWithin ? await window.QCTools.limitsWithin(3000) : null;
    const problem = max && window.QCTools.limitProblem(images, max);
    if (problem) {
      busy = false;
      if (input) input.value = "";
      status("Too large to upload", problem, "error");
      return;
    }
    // Photos over 16 megapixels are reduced in the browser first; on any problem the
    // originals are sent.
    let toSend = images;
    let note = "";
    if (window.QCDownscale) {
      status(selected, "Preparing…", "busy");
      try {
        const prepared = await window.QCDownscale.prepare(images);
        if (prepared && prepared.files.length === images.length) ({ files: toSend, note } = prepared);
      } catch { /* send the originals */ }
    }
    status(selected, "Uploading…", "busy");
    const form = new FormData();
    toSend.forEach(file => form.append("files", file, file.name));
    controller = new AbortController();
    if (cancel) {
      cancel.disabled = false;
      cancel.hidden = false;
    }
    try {
      const result = await window.QCTools.send("/convert", form, {
        signal: controller.signal,
        fallbackName: "quickconvert-images.pdf",
        onUpload: fraction => {
          status(selected,
            fraction < 1 ? `Uploading… ${Math.round(fraction * 100)}%` : "Creating your PDF…", "busy");
          showProgress(fraction);
        }
      });
      window.QCTools.download(result.blob, result.filename);
      status("PDF downloaded", [
        note,
        skipped ? `${skipped} unsupported file(s) were skipped.` : "",
        "Click or drop more images to convert again."
      ].filter(Boolean).join(" "), "done");
    } catch (err) {
      if (err?.cancelled) {
        // Announced by the live text; focus back to the upload area.
        status("Cancelled", "Nothing was converted. Click or drop images to try again.", "");
        input?.focus();
      } else {
        status("Conversion failed", err.message || "Something went wrong. Please try again.", "error");
      }
    } finally {
      busy = false;
      controller = null;
      if (cancel) cancel.hidden = true;
      if (input) input.value = "";
    }
  }

  input?.addEventListener("change", event => convertQuickImages(event.target.files));
  drop?.addEventListener("dragover", event => {
    event.preventDefault();
    drop.classList.add("is-dragging");
  });
  drop?.addEventListener("dragleave", () => drop.classList.remove("is-dragging"));
  drop?.addEventListener("drop", event => {
    event.preventDefault();
    drop.classList.remove("is-dragging");
    convertQuickImages(event.dataTransfer?.files);
  });

  /* ------------------------------------------------------------- FAQ */

  const faqItems = Array.from(document.querySelectorAll(".faq-item"));
  function setOpen(item, open) {
    item.classList.toggle("active", open);
    const button = item.querySelector(".faq-question");
    button?.setAttribute("aria-expanded", String(open));
    const sign = button?.querySelector("span");
    if (sign) sign.textContent = open ? "−" : "+";
  }
  faqItems.forEach(item => {
    item.querySelector(".faq-question")?.addEventListener("click", () => {
      const open = !item.classList.contains("active");
      faqItems.forEach(other => setOpen(other, other === item ? open : false));
    });
  });

  if (window.lucide) window.lucide.createIcons();
});
