// Shared site header (homepage and tool pages): the mobile menu, the tool menus,
// the current-page marker and tool search. The header markup is identical on every
// page; this script adds the behaviour. Sign-in state of the account buttons is
// handled by /js/core/site.js.
document.addEventListener("DOMContentLoaded", () => {
  const header = document.getElementById("siteHeader");
  if (!header) return;

  const toggle = document.getElementById("mobileMenuBtn");
  const panel = document.getElementById("siteMenu");
  const menuButtons = [...header.querySelectorAll(".qch-menu-button")];
  const menuOf = button => document.getElementById(button.getAttribute("aria-controls"));

  /* ------------------------------------------------ current page */
  const here = location.pathname.replace(/\/+$/, "") || "/";
  header.querySelectorAll(".qch-nav a[href]").forEach(link => {
    if (link.getAttribute("href") !== here) return;
    link.setAttribute("aria-current", "page");
    link.closest(".qch-item")?.querySelector(".qch-menu-button")?.classList.add("is-current");
  });

  /* ------------------------------------------------ tool menus */
  function setMenu(button, open) {
    button.setAttribute("aria-expanded", String(open));
    menuOf(button).hidden = !open;
  }
  const closeMenus = except => menuButtons.forEach(b => { if (b !== except) setMenu(b, false); });
  const openMenuButton = () => menuButtons.find(b => b.getAttribute("aria-expanded") === "true");

  menuButtons.forEach(button => {
    const links = () => [...menuOf(button).querySelectorAll("a")];
    button.addEventListener("click", () => {
      const open = button.getAttribute("aria-expanded") !== "true";
      closeMenus(button);
      setMenu(button, open);
    });
    button.addEventListener("keydown", e => {
      if (e.key !== "ArrowDown") return;
      e.preventDefault();
      closeMenus(button);
      setMenu(button, true);
      links()[0]?.focus();
    });
    menuOf(button).addEventListener("keydown", e => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = links();
      const step = e.key === "ArrowDown" ? 1 : -1;
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
    });
    // Close when keyboard focus moves out of this menu and its button.
    button.parentElement.addEventListener("focusout", e => {
      if (!button.parentElement.contains(e.relatedTarget)) setMenu(button, false);
    });
  });

  /* ------------------------------------------------ mobile menu */
  const mobileLayout = window.matchMedia("(max-width: 1120px)");
  const panelOpen = () => panel.classList.contains("is-open");
  function setPanel(open) {
    panel.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    if (!open) closeMenus();
  }
  toggle.addEventListener("click", () => setPanel(!panelOpen()));
  mobileLayout.addEventListener?.("change", e => { if (!e.matches) setPanel(false); });

  // Choosing a destination closes everything.
  panel.addEventListener("click", e => {
    if (!e.target.closest("a[href]")) return;
    closeMenus();
    if (panelOpen()) setPanel(false);
  });

  /* ------------------------------------------------ tool search */
  const input = document.getElementById("siteSearch");
  const results = document.getElementById("siteSearchResults");
  const status = document.getElementById("siteSearchStatus");
  const tools = [...header.querySelectorAll(".qch-menu a[href]")].map(link => ({
    name: link.textContent.trim(),
    href: link.getAttribute("href"),
    text: `${link.textContent} ${link.dataset.keywords || ""}`.toLowerCase()
  }));
  // Search-only pages (Stage 5.6, 5.7): found by search, not listed in the menus.
  for (const [name, href, keywords] of [
    ["JPG to PDF", "/jpg-to-pdf", "jpeg photo picture image scan convert"],
    ["Compress PDF to 100 KB", "/compress-pdf-to-100kb", "100kb reduce shrink smaller size limit compressor"],
    ["Compress PDF to 200 KB", "/compress-pdf-to-200kb", "200kb reduce shrink smaller size limit compressor"],
    ["Compress Image to 20 KB", "/compress-image-to-20kb", "20kb jpg jpeg png webp photo picture signature reduce smaller size limit form"],
    ["Compress Image to 50 KB", "/compress-image-to-50kb", "50kb jpg jpeg png webp photo picture signature reduce smaller size limit form"],
    ["Compress Image to 100 KB", "/compress-image-to-100kb", "100kb jpg jpeg png webp photo picture signature reduce smaller size limit form"]
  ]) {
    if (!tools.some(tool => tool.href === href)) tools.push({ name, href, text: `${name} ${keywords}`.toLowerCase() });
  }
  const resultLinks = () => [...results.querySelectorAll("a")];
  const hideResults = () => { results.hidden = true; results.replaceChildren(); status.textContent = ""; };

  function search(value) {
    const words = value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (!words.length) return hideResults();
    const found = tools.filter(tool => words.every(word => tool.text.includes(word)));
    results.replaceChildren(...(found.length ? found.map(tool => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = tool.href;
      link.textContent = tool.name;
      item.append(link);
      return item;
    }) : [Object.assign(document.createElement("li"), { className: "qch-no-results", textContent: "No matching tools" })]));
    results.hidden = false;
    status.textContent = found.length ? `${found.length} matching ${found.length === 1 ? "tool" : "tools"}` : "No matching tools";
  }

  input?.addEventListener("input", () => search(input.value));
  input?.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" && resultLinks().length) {
      e.preventDefault();
      resultLinks()[0].focus();
    } else if (e.key === "Enter" && resultLinks().length) {
      e.preventDefault();
      location.href = resultLinks()[0].href;
    } else if (e.key === "Escape" && !results.hidden) {
      e.stopPropagation();
      input.value = "";
      hideResults();
    }
  });
  results.addEventListener("keydown", e => {
    const items = resultLinks();
    const index = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = index + (e.key === "ArrowDown" ? 1 : -1);
      (next < 0 ? input : items[Math.min(next, items.length - 1)]).focus();
    } else if (e.key === "Escape") {
      e.stopPropagation();
      hideResults();
      input.focus();
    }
  });

  /* ------------------------------------------------ Escape and outside clicks */
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const button = openMenuButton();
    if (button) {
      setMenu(button, false);
      button.focus();
    } else if (panelOpen()) {
      setPanel(false);
      toggle.focus();
    }
  });

  document.addEventListener("click", e => {
    if (!e.target.closest(".qch-item")) closeMenus();
    if (input && !e.target.closest(".qch-search")) hideResults();
    if (panelOpen() && !panel.contains(e.target) && !toggle.contains(e.target)) setPanel(false);
  });
});
