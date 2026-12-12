// Shared page behaviour that used to be copied into an inline <script> on each
// tool page: the nav's signed-in state, log out, the "more tools" launcher menu
// and scroll-reveal animations. Needs /js/core/session.js first.
document.addEventListener("DOMContentLoaded", () => {
  const $ = id => document.getElementById(id);
  const show = (id, visible, display) => {
    const el = $(id);
    if (el) el.style.display = visible ? display : "none";
  };

  function renderNav(signedIn) {
    show("loginBtn", !signedIn, "inline-flex");
    show("signupBtn", !signedIn, "inline-flex");
    show("profileBtn", signedIn, "inline-flex");
    show("logoutBtn", signedIn, "inline-flex");
    show("menuLogin", !signedIn, "block");
    show("menuSignup", !signedIn, "block");
    show("menuLogout", signedIn, "block");
  }

  if ($("loginBtn") || $("logoutBtn") || $("menuLogout")) {
    // First paint from the hint cookie, then the server's answer. Pages without
    // the hint (never signed in here) skip the request entirely.
    renderNav(window.QCSession?.hinted());
    if (window.QCSession?.hinted()) {
      window.QCSession.load().then(state => { if (!state.unavailable) renderNav(state.signedIn); });
    }

    const logout = async event => {
      event?.preventDefault();
      try { await window.QCSession?.logout(); } catch { /* signed out locally anyway */ }
      window.location.href = "/";
    };
    $("logoutBtn")?.addEventListener("click", logout);
    $("menuLogout")?.addEventListener("click", logout);
  }

  const launcher = $("launcherMenu");
  $("dotsBtn")?.addEventListener("click", event => {
    event.stopPropagation();
    if (launcher) launcher.style.display = launcher.style.display === "block" ? "none" : "block";
  });
  document.addEventListener("click", () => { if (launcher) launcher.style.display = "none"; });

  const reveal = document.querySelectorAll(".reveal-left, .reveal-right");
  if (reveal.length && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => { if (entry.isIntersecting) entry.target.classList.add("reveal-active"); });
    }, { threshold: 0.35 });
    reveal.forEach(el => observer.observe(el));
  }
});
