// PDF compressor: recompresses images inside the PDF; text stays sharp.
// A page with data-target-kb on the form (Compress PDF to 100 KB / 200 KB, Stage 5.6) also
// says whether the result is under that size. 1 KB = 1,024 bytes, as in the shown sizes.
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
