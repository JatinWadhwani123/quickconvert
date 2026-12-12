// Registration page. The server signs the browser in with an HttpOnly cookie.
(() => {
  const form = document.getElementById("registerForm");
  const button = document.getElementById("registerBtn");
  const status = document.getElementById("status");
  const say = (text, kind = "") => {
    status.textContent = text;
    status.className = `status qc-status ${kind}`.trim();
  };
  const nextPage = () => {
    let next = null;
    try {
      next = sessionStorage.getItem("qc_next");
      sessionStorage.removeItem("qc_next");
    } catch { /* storage disabled */ }
    return next && next.startsWith("/join-team?") ? next : "/dashboard";
  };

  window.QCSession.load().then(state => { if (state.signedIn) window.location.replace("/dashboard"); });

  const email = document.getElementById("email");
  const password = document.getElementById("password");
  const toggle = document.getElementById("togglePassBtn");
  toggle.addEventListener("click", () => {
    const reveal = password.type === "password";
    password.type = reveal ? "text" : "password";
    toggle.setAttribute("aria-pressed", String(reveal));
    toggle.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
  });
  // Marks a field invalid and focuses it.
  const invalid = input => { input.setAttribute("aria-invalid", "true"); input.focus(); };
  form.addEventListener("input", event => event.target.removeAttribute("aria-invalid"));
  const busy = on => { button.disabled = on; button.setAttribute("aria-busy", on ? "true" : "false"); };

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const emailValue = email.value.trim();
    const passwordValue = password.value;
    if (!emailValue || !passwordValue) {
      say("Enter your email and password.", "error");
      if (!passwordValue) password.setAttribute("aria-invalid", "true");
      return invalid(emailValue ? password : email);
    }
    if (passwordValue.length < 8) {
      say("Use at least 8 characters for your password.", "error");
      return invalid(password);
    }

    busy(true);
    say("Creating account…");
    try {
      const { res, data } = await window.QCSession.api("POST", "/api/register", { email: emailValue, password: passwordValue });
      if (!res.ok || !data.signedIn) throw new Error(data.error?.message || data.msg || "Registration failed. Please try again.");
      say("Account created. Redirecting…", "success");
      window.location.replace(nextPage());
    } catch (err) {
      say(err.message === "Failed to fetch" ? "Network error. Please try again." : err.message, "error");
      busy(false);
    }
  });

  window.addEventListener("load", () => { if (window.lucide) window.lucide.createIcons(); });
})();
