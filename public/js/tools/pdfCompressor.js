// PDF compressor: recompresses images inside the PDF; text stays sharp.
QCTools.init({
  form: "compressForm",
  url: "/compress-pdf-file",
  kind: "pdf",
  options: form => ({ level: form.querySelector("input[name=level]:checked")?.value || form.querySelector("#level")?.value })
});
