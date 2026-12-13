// Loads the self-hosted pdf-lib (525 KB) only when a browser PDF tool needs it (Stage 5.5):
// on the first sign of intent (pointer down, focus, drag or hover on the upload area or
// its file input), or when a file is chosen, whichever comes first. One shared promise:
// the script is added once. If it fails to load, the promise is dropped so the next
// attempt (another file, or the submit button) tries again. The file stays selected.
(() => {
  const SRC = "/vendor/pdf-lib/pdf-lib.min.js?v=1.17.1";
  const FAILED = "The PDF tool could not be loaded. Check your connection and try again.";
  let pending = null;

  function load() {
    if (window.PDFLib) return Promise.resolve(window.PDFLib);
    if (!pending) {
      const script = document.createElement("script");
      script.src = SRC;
      script.async = true;
      pending = new Promise((resolve, reject) => {
        script.addEventListener("load", () => (window.PDFLib ? resolve(window.PDFLib) : reject(new Error(FAILED))));
        script.addEventListener("error", () => reject(new Error(FAILED)));
        document.head.appendChild(script);
      }).catch(err => {
        pending = null;
        script.remove();
        err.pdfLib = true;
        throw err;
      });
    }
    return pending;
  }

  // Starts loading on the first intent on the form's upload area or file input.
  function warm(form) {
    const start = () => { load().catch(() => { /* reported when the tool needs it */ }); };
    const targets = [form.querySelector(".upload-area"), form.querySelector("input[type=file]")].filter(Boolean);
    for (const target of targets) {
      for (const type of ["pointerdown", "focus", "dragenter", "mouseenter"]) {
        target.addEventListener(type, start, { once: true, passive: true });
      }
    }
  }

  // pdf-lib for a tool that is about to work; shows "Preparing…" only while it is not ready yet.
  async function ready(form, show) {
    if (window.PDFLib) return window.PDFLib;
    show?.(form, "Preparing…");
    return load();
  }

  window.QCPdfLib = { load, warm, ready, isReady: () => Boolean(window.PDFLib), src: SRC };
})();
