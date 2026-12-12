// Image compressor: keeps the original format unless another one is chosen.
QCTools.init({
  form: "compressForm",
  url: "/compress-image",
  kind: "image",
  // Photos over 16 megapixels are reduced in the browser before upload (Stage 4.5).
  prepare: window.QCDownscale ? files => QCDownscale.prepare(files) : undefined,
  options: form => ({
    quality: form.querySelector("#quality")?.value,
    format: form.querySelector("#format")?.value
  })
});
const qualityInput = document.getElementById("quality");
if (qualityInput) {
  const out = document.getElementById("qualityValue");
  const sync = () => { if (out) out.textContent = qualityInput.value; };
  qualityInput.addEventListener("input", sync);
  sync();
}
