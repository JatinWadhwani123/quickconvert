// PDF compressor: recompresses images inside the PDF; text stays sharp.
// With data-target-kb on the form the result also says whether the PDF is under that size.
// 1 KB = 1,024 bytes, as in the shown sizes. /compress-pdf#target-100kb and #target-200kb
// (the old 100 KB and 200 KB pages redirect there) set the target and the starting level;
// the user can still choose any level.
QCTools.init({
  form: "compressForm",
  url: "/compress-pdf-file",
  kind: "pdf",
  options: form => ({ level: form.querySelector("input[name=level]:checked")?.value || form.querySelector("#level")?.value }),
  facts: (result, form) => {
    const kb = Number(form.dataset.targetKb);
    if (!Number.isInteger(kb) || kb <= 0) return [];
    const size = result.blob.size;
    const limit = kb * 1024;
    const where = size < limit ? "under" : size === limit ? "exactly" : "above";
    const lines = [`Your PDF is ${QCTools.formatBytes(size)}: ${where} ${kb} KB`];
    if (where === "above") {
      const extreme = form.querySelector("#level")?.value === "extreme";
      lines.push(extreme
        ? "Still too big? Remove pages with Organize PDF, or split it with Split PDF."
        : "Still too big? Try Extreme, remove pages with Organize PDF, or split it with Split PDF.");
    }
    return lines;
  }
});

(() => {
  const TARGETS = {
    "#target-100kb": { kb: 100, level: "extreme", hint: "Extreme is selected because 100 KB is a small limit. You can choose any level." },
    "#target-200kb": { kb: 200, level: "recommended", hint: "Recommended is selected because it keeps images clearer than Extreme. You can choose any level." }
  };
  const form = document.getElementById("compressForm");
  const level = form.querySelector("#level");
  const hint = form.querySelector("#levelHint");

  function setTarget(hash) {
    const target = TARGETS[hash];
    if (!target) return false;
    form.dataset.targetKb = target.kb;
    level.value = target.level;
    hint.textContent = target.hint;
    hint.hidden = false;
    return true;
  }
  // Chosen on this page: show the tool below the sticky header and focus the level, whose
  // description is the hint. Arriving from another page changes neither focus nor scroll.
  function showTool() {
    form.style.scrollMarginTop = `${(document.getElementById("siteHeader")?.offsetHeight || 0) + 16}px`;
    form.scrollIntoView({ block: "start" });
    level.focus({ preventScroll: true });
  }

  setTarget(location.hash);
  window.addEventListener("hashchange", () => { if (setTarget(location.hash)) showTool(); });
  // The same link again: the address does not change, so there is no hashchange.
  document.addEventListener("click", event => {
    const link = event.target.closest?.("a[href]");
    if (link && link.pathname === location.pathname && link.hash === location.hash && setTarget(link.hash)) {
      event.preventDefault();
      showTool();
    }
  });
})();
