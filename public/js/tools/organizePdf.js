// Organize PDF (Phase 4 Stage 4.4b): reorder and delete pages in the browser with a
// self-hosted pdf-lib (/vendor/pdf-lib/pdf-lib.min.js). The PDF is never uploaded.
// pdf-lib is loaded on demand by /js/core/pdfLibLoader.js (Stage 5.5).
// The output is the original document with its page list rebuilt, so the title, author,
// bookmarks, links and form fields of the pages that are kept stay. Everything that
// pointed to a deleted page is removed, and only objects still in use are written, so a
// deleted page's content is not left inside the file.
(() => {
  const form = document.getElementById("convertForm");
  if (!form || !window.QCTools || !window.QCPdfLib) return;
  let PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNull; // set from pdf-lib once it is loaded
  async function pdfLib() {
    ({ PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNull } = await QCPdfLib.ready(form, QCTools.show));
  }

  // The same memory-safety approach as PDF to JPG/PNG and Rotate PDF: a page cap.
  const MAX_PAGES = 300;
  const list = document.getElementById("pageList");
  const panel = document.getElementById("pagesPanel");
  const note = document.getElementById("pagesNote");
  const restore = document.getElementById("restorePages");

  let selected = null;   // the chosen File
  let pages = [];        // [{ number (1-based, original), label: "A4 · portrait" }]
  let order = [];        // original page numbers, in output order
  let loadError = null;  // a refusal found while reading the file
  let loading = 0;       // token: a newer choice cancels an older read
  let busy = false;

  /* ------------------------------------------------------------ reading */
  const PAPER = [["A3", 842, 1191], ["A4", 595, 842], ["A5", 420, 595], ["Letter", 612, 792], ["Legal", 612, 1008]];
  function sizeLabel(width, height, rotation) {
    const turned = rotation % 180 !== 0;
    const w = turned ? height : width;
    const h = turned ? width : height;
    const shape = Math.abs(w - h) < 1 ? "square" : w > h ? "landscape" : "portrait";
    const [short, long] = [Math.min(w, h), Math.max(w, h)];
    const paper = PAPER.find(([, a, b]) => Math.abs(short - a) <= 2 && Math.abs(long - b) <= 2);
    const mm = v => Math.round(v * 25.4 / 72);
    return `${paper ? paper[0] : `${mm(w)} × ${mm(h)} mm`} · ${shape}`;
  }

  async function load(file) {
    // No ignoreEncryption option: an encrypted PDF is refused, never rewritten.
    try {
      return await PDFDocument.load(new Uint8Array(await file.arrayBuffer()), { updateMetadata: false });
    } catch (err) {
      throw new Error(/encrypt/i.test(err?.message || "")
        ? "This PDF is encrypted or password-protected. Remove the protection and try again."
        : "This file is not a valid PDF or is damaged.");
    }
  }

  async function read(file) {
    const token = ++loading;
    pages = [];
    order = [];
    loadError = null;
    renderAll();
    try {
      await pdfLib();
      if (token !== loading) return;
      QCTools.show(form, "Reading the pages…");
      const doc = await load(file);
      const count = doc.getPageCount();
      if (count > MAX_PAGES) throw new Error(`This PDF has ${count} pages. Organize up to ${MAX_PAGES} pages at a time (use Split PDF first).`);
      if (token !== loading) return;
      pages = doc.getPages().map((page, i) => {
        const { width, height } = page.getSize();
        return { number: i + 1, label: sizeLabel(width, height, ((page.getRotation().angle % 360) + 360) % 360) };
      });
      order = pages.map(p => p.number);
      renderAll();
      QCTools.show(form, count === 1 ? "1 page found." : `${count} pages found. Move or delete pages, then select Organize PDF.`);
    } catch (err) {
      if (token !== loading) return;
      if (err.pdfLib) return QCTools.show(form, err.message, "error"); // not the file's fault: tried again on submit
      loadError = err.message;
      renderAll();
      QCTools.show(form, err.message, "error");
    }
  }

  /* ---------------------------------------------------------- page list */
  const rows = () => [...list.children];
  function button(label, className) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (className) b.className = className;
    return b;
  }
  function makeRow(page) {
    const li = document.createElement("li");
    li.className = "qc-file pdf-item";
    li.dataset.page = String(page.number);
    const badge = document.createElement("span");
    badge.className = "qc-file-badge";
    const info = document.createElement("span");
    info.className = "qc-file-info";
    const name = document.createElement("span");
    name.className = "qc-file-name";
    name.textContent = `Page ${page.number}`;
    const meta = document.createElement("span");
    meta.className = "qc-file-meta";
    meta.textContent = page.label;
    info.append(name, meta);
    const actions = document.createElement("span");
    actions.className = "pdf-item-actions";
    const up = button("↑");
    const down = button("↓");
    const del = button("✕", "qc-file-remove");
    for (const [b, text] of [[up, "up"], [down, "down"]]) {
      const label = `Move page ${page.number} ${text}`;
      b.setAttribute("aria-label", label);
      b.title = label;
      b.dataset.action = text;
    }
    del.dataset.action = "delete";
    actions.append(up, down, del);
    li.append(badge, info, actions);
    return li;
  }
  // Updates one row's position number and button states (no rebuilding).
  function refreshRow(li, index) {
    const last = order.length - 1;
    const number = li.dataset.page;
    li.querySelector(".qc-file-badge").textContent = `${index + 1}.`;
    const [up, down, del] = li.querySelectorAll(".pdf-item-actions button");
    up.disabled = busy || index === 0;
    down.disabled = busy || index === last;
    del.disabled = busy || order.length === 1;
    const label = order.length === 1 ? `Page ${number} is the only page left and cannot be deleted` : `Delete page ${number}`;
    del.setAttribute("aria-label", label);
    del.title = label;
    for (const b of [up, down, del]) delete b.dataset.busyDisabled;
  }
  function refreshFrom(from = 0, to = order.length - 1) {
    const all = rows();
    for (let i = Math.max(0, from); i <= Math.min(to, all.length - 1); i += 1) refreshRow(all[i], i);
  }
  function changed() {
    return order.length !== pages.length || order.some((n, i) => n !== i + 1);
  }
  function refreshStatus() {
    restore.disabled = busy || !changed();
    if (!pages.length) note.textContent = "";
    else if (pages.length === 1) note.textContent = "This PDF has one page, so there is nothing to reorder or delete.";
    else if (order.length === 1) note.textContent = "Only one page is left. The last page cannot be deleted; select Restore all pages to bring the others back.";
    else note.textContent = `${order.length} of ${pages.length} pages, in the order they will be saved.`;
  }
  // Full rebuild: only when a file is read or the pages are restored.
  function renderAll() {
    const byNumber = new Map(pages.map(p => [p.number, p]));
    list.replaceChildren(...order.map(n => makeRow(byNumber.get(n))));
    panel.hidden = !pages.length;
    refreshFrom();
    refreshStatus();
  }

  function move(index, to, direction) {
    if (busy || to < 0 || to >= order.length) return;
    const all = rows();
    const li = all[index];
    const [number] = order.splice(index, 1);
    order.splice(to, 0, number);
    // Swap two neighbouring rows in place.
    if (to < index) list.insertBefore(li, all[to]); else list.insertBefore(li, all[to].nextSibling);
    refreshFrom(Math.min(index, to), Math.max(index, to));
    refreshStatus();
    const [up, down] = li.querySelectorAll(".pdf-item-actions button");
    const target = direction === "up" ? (up.disabled ? down : up) : (down.disabled ? up : down);
    target.focus();
    QCTools.show(form, `Page ${number} moved to position ${to + 1} of ${order.length}.`, "info");
  }

  function remove(index) {
    if (busy) return;
    if (order.length === 1) {
      QCTools.show(form, "The last page cannot be deleted. A PDF needs at least one page.", "error");
      return;
    }
    const [number] = order.splice(index, 1);
    rows()[index].remove();
    refreshFrom(Math.max(0, index - 1));
    refreshStatus();
    // Focus the row now in this place (or the new last one).
    const next = rows()[Math.min(index, order.length - 1)];
    const del = next.querySelector(".qc-file-remove");
    (del.disabled ? next.querySelector(".pdf-item-actions button:not(:disabled)") || restore : del).focus();
    QCTools.show(form, `Page ${number} deleted. ${order.length} of ${pages.length} pages left.`, "info");
  }

  list.addEventListener("click", event => {
    const b = event.target.closest("button[data-action]");
    if (!b || b.disabled) return;
    const index = rows().indexOf(b.closest("li"));
    if (index < 0) return;
    if (b.dataset.action === "up") move(index, index - 1, "up");
    else if (b.dataset.action === "down") move(index, index + 1, "down");
    else remove(index);
  });

  restore.addEventListener("click", () => {
    if (busy || !pages.length) return;
    order = pages.map(p => p.number);
    renderAll();
    // Restore is now disabled (nothing to restore), so focus moves to the first page's controls.
    list.querySelector(".pdf-item-actions button:not(:disabled)")?.focus();
    QCTools.show(form, `All ${pages.length} pages restored, in their original order.`, "info");
  });

  /* --------------------------------------------------------- selection */
  const input = QCTools.dropzone(form, {
    kind: "pdf",
    multiple: false,
    onFiles: files => { selected = files[0] || null; showSelection(); if (selected) read(selected); }
  });
  QCPdfLib.warm(form);
  const outcome = QCTools.resultUI(form, {
    onStartOver: () => clear()
  });
  function clear() {
    selected = null;
    loading += 1;
    pages = [];
    order = [];
    loadError = null;
    input.value = "";
    showSelection();
    renderAll();
  }
  function showSelection() {
    QCTools.describe(form, selected ? [selected] : [], () => { clear(); QCTools.show(form, ""); input.focus(); });
  }

  /* ------------------------------------------------------------ output */
  // Rebuilds the page list of `doc` as `keep` (PDFPage objects, in order) and removes
  // everything that only a deleted page used.
  function organize(doc, keep) {
    const ctx = doc.context;
    const all = doc.getPages();
    const kept = new Set(keep.map(p => p.ref.toString()));
    const deleted = new Set(all.filter(p => !kept.has(p.ref.toString())).map(p => p.ref.toString()));

    // Form fields whose widgets are all on deleted pages.
    if (deleted.size && doc.catalog.get(PDFName.of("AcroForm"))) {
      const pdfForm = doc.getForm();
      for (const field of pdfForm.getFields()) {
        const on = field.acroField.getWidgets().map(w => doc.findPageForAnnotationRef(ctx.getObjectRef(w.dict))?.ref.toString());
        if (on.length && on.every(ref => deleted.has(ref))) pdfForm.removeField(field);
      }
    }

    // Each kept page gets its own copy of what it inherited from the page tree, then the
    // root lists the kept pages directly, in the new order.
    const root = doc.catalog.Pages();
    const rootRef = doc.catalog.get(PDFName.of("Pages"));
    for (const page of keep) {
      for (const key of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
        const name = PDFName.of(key);
        if (page.node.get(name)) continue;
        const inherited = page.node.getInheritableAttribute(name);
        if (inherited) page.node.set(name, inherited);
      }
      page.node.set(PDFName.of("Parent"), rootRef);
    }
    root.set(PDFName.of("Kids"), ctx.obj(keep.map(p => p.ref)));
    root.set(PDFName.of("Count"), ctx.obj(keep.length));

    // Remove every remaining reference to a deleted page (links, bookmarks, named
    // destinations, the structure tree, widgets), so nothing keeps it in the file.
    const roots = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean);
    const seen = new Set();
    const gone = v => v instanceof PDFRef && deleted.has(v.toString());
    const visit = start => {
      const stack = [start];
      while (stack.length) {
        const obj = stack.pop();
        if (obj instanceof PDFRef) {
          const key = obj.toString();
          if (seen.has(key)) continue;
          seen.add(key);
          stack.push(ctx.lookup(obj));
        } else if (obj instanceof PDFDict) {
          for (const [k, v] of obj.entries()) { if (gone(v)) obj.delete(k); else stack.push(v); }
        } else if (obj instanceof PDFArray) {
          for (let i = 0; i < obj.size(); i += 1) { const v = obj.get(i); if (gone(v)) obj.set(i, PDFNull); else stack.push(v); }
        } else if (obj && obj.dict instanceof PDFDict) {
          stack.push(obj.dict);
        }
      }
    };
    roots.forEach(visit);

    // Links and bookmarks whose target was a deleted page are removed.
    const deadDest = d => d instanceof PDFArray && d.get(0) === PDFNull;
    const destOf = dict => {
      const dest = dict.lookup(PDFName.of("Dest"));
      if (dest) return dest;
      const action = dict.lookup(PDFName.of("A"));
      return action instanceof PDFDict ? action.lookup(PDFName.of("D")) : undefined;
    };
    for (const page of keep) {
      const annots = page.node.Annots();
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i -= 1) {
        const a = ctx.lookup(annots.get(i));
        if (a instanceof PDFDict && a.get(PDFName.of("Subtype"))?.toString() === "/Link" && deadDest(destOf(a))) annots.remove(i);
      }
    }
    const setOrDelete = (dict, key, value) => { if (value) dict.set(PDFName.of(key), value); else dict.delete(PDFName.of(key)); };
    const unlink = (parent, item) => {
      const prev = item.get(PDFName.of("Prev"));
      const next = item.get(PDFName.of("Next"));
      if (prev) setOrDelete(ctx.lookup(prev, PDFDict), "Next", next); else setOrDelete(parent, "First", next);
      if (next) setOrDelete(ctx.lookup(next, PDFDict), "Prev", prev); else setOrDelete(parent, "Last", prev);
    };
    const prune = parent => {
      let count = 0;
      for (let ref = parent.get(PDFName.of("First")); ref;) {
        const item = ctx.lookup(ref, PDFDict);
        const next = item.get(PDFName.of("Next"));
        if (item.get(PDFName.of("First"))) prune(item);
        if (!deadDest(destOf(item))) count += 1;
        else if (item.get(PDFName.of("First"))) { item.delete(PDFName.of("Dest")); item.delete(PDFName.of("A")); count += 1; }
        else unlink(parent, item);
        ref = next;
      }
      if (parent.get(PDFName.of("Count"))) parent.set(PDFName.of("Count"), ctx.obj(count));
    };
    const outlines = doc.catalog.lookup(PDFName.of("Outlines"));
    if (outlines instanceof PDFDict) prune(outlines);

    // Page labels number pages by position, so after a change they would be wrong.
    doc.catalog.delete(PDFName.of("PageLabels"));

    // Write only the objects still in use: the deleted pages and their content go.
    seen.clear();
    roots.forEach(visit);
    for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.toString())) ctx.delete(ref);
  }

  const stemOf = name => String(name || "document").replace(/\.pdf$/i, "") || "document";

  function setBusy(value) {
    busy = value;
    refreshFrom();
    refreshStatus();
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    outcome.clear();
    QCTools.clearFailure(form);
    if (!selected) return QCTools.show(form, "Choose a PDF first.", "error");
    if (loadError) return QCTools.show(form, loadError, "error");
    if (!pages.length && !QCPdfLib.isReady()) return read(selected); // pdf-lib failed to load: try again
    if (!pages.length) return QCTools.show(form, "The pages are still being read. Try again in a moment.", "error");
    if (!changed()) return QCTools.show(form, "No changes yet. Move or delete pages first.", "error");

    const button = form.querySelector("button[type=submit]");
    if (button) button.disabled = true;
    setBusy(true);
    const progress = QCTools.progressUI(form);
    progress.start("Organizing pages…");
    QCTools.fileState(form, "processing");
    QCTools.show(form, "Organizing pages…");
    try {
      const doc = await load(selected);
      const all = doc.getPages();
      if (all.length !== pages.length) throw new Error("The file changed after it was chosen. Choose it again.");
      organize(doc, order.map(n => all[n - 1]));
      progress.upload(0.8, "Saving the PDF…");
      QCTools.show(form, "Saving the PDF…");
      const bytes = await doc.save({ updateFieldAppearances: false });
      const result = { blob: new Blob([bytes], { type: "application/pdf" }), filename: `${stemOf(selected.name)}-organized.pdf` };
      progress.done();
      QCTools.fileState(form, "done");
      QCTools.show(form, QCTools.successText(result), "success");
      const removed = pages.length - order.length;
      outcome.show(result, {
        facts: [`${order.length} ${order.length === 1 ? "page" : "pages"}${removed ? `, ${removed} deleted` : ", in a new order"} — organized in your browser; nothing was uploaded`]
      });
    } catch (err) {
      progress.done();
      QCTools.fileState(form, "ready");
      QCTools.failure(form, { message: err?.message || "Organizing failed." }, { retry: false });
    } finally {
      if (button) button.disabled = false;
      setBusy(false);
    }
  });
})();
