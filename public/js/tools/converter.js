// Image → PDF: processed on the server (fits each image to the page; nothing is cropped).
// Pages follow the order shown. Reorder with ↑/↓ (Stage 4.3), like Merge PDF: the
// same row classes, so the buttons are disabled while a job runs (QCTools.fileState).
(() => {
  const form = document.getElementById("convertForm");
  if (!form) return;
  let files = [];

  const input = () => document.getElementById("fileInput");
  const rows = () => [...form.querySelectorAll(".qc-files .qc-file")];

  function button(label, title, onClick, disabled, className) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.disabled = Boolean(disabled);
    if (className) b.className = className;
    b.addEventListener("click", onClick);
    return b;
  }

  function move(from, to, direction) {
    if (to < 0 || to >= files.length || from === to) return;
    const [file] = files.splice(from, 1);
    files.splice(to, 0, file);
    render();
    // Keep focus on the moved image: the same button, or the other one at either end.
    const actions = rows()[to]?.querySelectorAll(".pdf-item-actions button") || [];
    const [up, down] = actions;
    const target = direction === "up" ? (up && !up.disabled ? up : down) : (down && !down.disabled ? down : up);
    target?.focus();
    QCTools.show(form, `${file.name} moved to position ${to + 1} of ${files.length}.`, "info");
  }

  function remove(index) {
    files.splice(index, 1);
    const field = input();
    if (field) field.value = ""; // choosing the same file again works
    render();
    // Focus the row now in this place (or the last one); with no files, the file input.
    const next = rows()[Math.min(index, files.length - 1)];
    (next?.querySelector(".qc-file-remove") || field)?.focus();
  }

  function render() {
    // The shared list and drop-area text; then the order number and the order controls.
    QCTools.describe(form, files);
    rows().forEach((li, index) => {
      const file = files[index];
      li.classList.add("pdf-item");
      const badge = li.querySelector(".qc-file-badge");
      badge.removeAttribute("aria-hidden");
      badge.textContent = `${index + 1}.`;
      const actions = document.createElement("span");
      actions.className = "pdf-item-actions";
      actions.append(
        button("↑", `Move ${file.name} up`, () => move(index, index - 1, "up"), index === 0),
        button("↓", `Move ${file.name} down`, () => move(index, index + 1, "down"), index === files.length - 1),
        button("✕", `Remove ${file.name}`, () => remove(index), false, "qc-file-remove")
      );
      li.append(actions);
    });
    const list = form.querySelector(".qc-files");
    if (list) list.setAttribute("aria-label", "Selected images, in page order");
  }

  QCTools.init({
    form,
    url: "/convert",
    kind: "image",
    field: "files",
    multiple: true,
    files: () => files,
    // Photos over 16 megapixels are reduced in the browser before upload (Stage 4.5).
    prepare: window.QCDownscale ? chosen => QCDownscale.prepare(chosen) : undefined,
    // A new choice replaces the selection, as before.
    onSelect: chosen => { files = [...chosen]; render(); },
    onReset: () => {
      files = [];
      const field = input();
      if (field) field.value = "";
      render();
    },
    options: el => ({
      pageSize: el.querySelector("#pageSize")?.value,
      orientation: el.querySelector("#orientation")?.value,
      margin: el.querySelector("#margin")?.value
    })
  });
})();
