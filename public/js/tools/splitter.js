// Split PDF: extract pages into one PDF, or split into several PDFs (ZIP).
const splitMode = document.getElementById("splitMode");
function syncSplitFields() {
  const mode = splitMode?.value || "extract";
  document.querySelectorAll("[data-split]").forEach(el => { el.hidden = !el.dataset.split.split(" ").includes(mode); });
  const label = document.getElementById("pageRangeLabel");
  if (label) label.textContent = mode === "ranges" ? "Ranges (each becomes its own PDF)" : "Pages to extract";
}
splitMode?.addEventListener("change", syncSplitFields);
syncSplitFields();

QCTools.init({
  form: "convertForm",
  url: "/split",
  kind: "pdf",
  options: form => {
    const mode = splitMode?.value || "extract";
    if (mode === "every") {
      const every = form.querySelector("#everyN").value.trim();
      if (!/^\d+$/.test(every) || Number(every) < 1) throw new Error("Enter how many pages each part should have.");
      return { mode, every };
    }
    const pages = form.querySelector("#pageRange").value.trim();
    if (!pages) throw new Error("Enter the pages, for example 1,3-5.");
    return { mode, pages };
  }
});
