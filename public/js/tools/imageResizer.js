// Image resizer: fit / exact / crop-to-fill / percentage; keeps the input format.
const resizeMode = document.getElementById("resizeMode");
function syncResizeFields() {
  const percent = resizeMode?.value === "percent";
  document.querySelectorAll("[data-resize=px]").forEach(el => { el.hidden = percent; });
  document.querySelectorAll("[data-resize=percent]").forEach(el => { el.hidden = !percent; });
}
resizeMode?.addEventListener("change", syncResizeFields);
syncResizeFields();

QCTools.init({
  form: "resizeForm",
  url: "/resize-image",
  kind: "image",
  options: form => {
    const mode = resizeMode?.value || "exact";
    if (mode === "percent") {
      const percent = Number(form.querySelector("#percent").value);
      if (!(percent >= 1 && percent <= 400)) throw new Error("Enter a percentage between 1 and 400.");
      return { mode, percent };
    }
    const width = form.querySelector("#width").value.trim();
    const height = form.querySelector("#height").value.trim();
    if (!width && !height) throw new Error("Enter a width, a height, or both.");
    if ((mode === "exact" || mode === "cover") && (!width || !height)) throw new Error("This mode needs both width and height.");
    return { mode, width, height };
  }
});
