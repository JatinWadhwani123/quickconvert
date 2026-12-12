// Merge PDF: files are merged in the order shown. Reorder by dragging or with ↑/↓.
(() => {
  const list = document.getElementById("pdfList");
  let files = [];
  let dragFrom = null;

  function move(from, to) {
    if (to < 0 || to >= files.length || from === to) return;
    const [file] = files.splice(from, 1);
    files.splice(to, 0, file);
    render();
  }

  function button(label, title, onClick, disabled) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.disabled = Boolean(disabled);
    b.addEventListener("click", onClick);
    return b;
  }

  function render() {
    list.replaceChildren(...files.map((file, index) => {
      // Shared file row (name, type, size, status); the badge shows the merge order.
      const li = QCTools.fileRow(file);
      li.classList.add("pdf-item");
      li.draggable = true;
      const badge = li.querySelector(".qc-file-badge");
      badge.removeAttribute("aria-hidden");
      badge.textContent = `${index + 1}.`;
      li.querySelector(".qc-file-name").classList.add("pdf-item-name");

      const actions = document.createElement("span");
      actions.className = "pdf-item-actions";
      actions.append(
        button("↑", `Move ${file.name} up`, () => move(index, index - 1), index === 0),
        button("↓", `Move ${file.name} down`, () => move(index, index + 1), index === files.length - 1),
        button("✕", `Remove ${file.name}`, () => { files.splice(index, 1); render(); })
      );

      li.addEventListener("dragstart", event => {
        dragFrom = index;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(index));
      });
      li.addEventListener("dragover", event => { event.preventDefault(); li.classList.add("drag-over"); });
      li.addEventListener("dragleave", () => li.classList.remove("drag-over"));
      li.addEventListener("drop", event => {
        event.preventDefault();
        event.stopPropagation();
        li.classList.remove("drag-over");
        if (dragFrom !== null) move(dragFrom, index);
        dragFrom = null;
      });

      li.append(actions);
      return li;
    }));

    const text = document.getElementById("uploadText");
    const sub = document.getElementById("uploadSub");
    if (text) text.textContent = files.length ? `${files.length} PDF${files.length === 1 ? "" : "s"} added` : "Drag & drop PDF files here";
    if (sub) sub.textContent = files.length < 2 ? "Add at least 2 PDFs" : "Click or drop to add more";
  }

  const tool = QCTools.init({
    form: "mergeForm",
    url: "/merge",
    kind: "pdf",
    field: "files",
    multiple: true,
    min: 2,
    files: () => files,
    onReset: () => { files = []; render(); }, // Start over
    onSelect: added => {
      files = files.concat(added);
      render();
      const input = document.getElementById("fileInput");
      if (input) input.value = ""; // allow re-adding the same file
    }
  });
  if (tool) render();
})();
