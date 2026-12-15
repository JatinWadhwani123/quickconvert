// Login page: password sign-in, second factor, Google errors and password reset.
// The session is an HttpOnly cookie set by the server; nothing is stored here.
(() => {
  const $ = id => document.getElementById(id);
  const box = $("errorBox");
  const params = new URLSearchParams(location.search);

  function nextPage() {
    let next = null;
    try {
      next = sessionStorage.getItem("qc_next");
      sessionStorage.removeItem("qc_next");
    } catch { /* storage disabled */ }
    return next && next.startsWith("/join-team?") ? next : "/dashboard";
  }

  // Messages appear at the top of the panel in use, next to its fields.
  function show(message, kind = "error") {
    const active = ["loginPanel", "otpPanel", "mfaPanel"].map($).find(p => !p.hidden);
    const anchor = active && active.querySelector(".qc-auth-heading, .qc-reset-copy");
    if (anchor && anchor.nextElementSibling !== box) anchor.after(box);
    box.textContent = message;
    box.dataset.kind = kind;
    box.style.display = message ? "block" : "none";
  }

  async function api(path, body) {
    const { res, data } = await window.QCSession.api("POST", path, body);
    if (!res.ok) {
      const err = new Error(data.error?.message || data.msg || "Something went wrong. Please try again.");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function busy(button, on) {
    button.disabled = on;
    button.setAttribute("aria-busy", on ? "true" : "false");
  }

  const finish = () => window.location.replace(nextPage());

  // Marks the given empty fields invalid and focuses the first. Returns true if any.
  function missing(...ids) {
    const empty = ids.map($).filter(input => !input.value.trim());
    for (const input of empty) input.setAttribute("aria-invalid", "true");
    if (empty.length) empty[0].focus();
    return empty.length > 0;
  }
  document.addEventListener("input", event => event.target.removeAttribute?.("aria-invalid"));

  function panel(name) {
    $("loginPanel").hidden = name !== "login";
    $("otpPanel").hidden = name !== "reset";
    $("mfaPanel").hidden = name !== "mfa";
    show("");
    ({ login: $("email"), reset: $("otpEmail"), mfa: $("mfaCode") })[name].focus();
  }

  const GOOGLE_ERRORS = {
    google_unavailable: "Google sign-in is not available right now. Please use email and password.",
    google_failed: "Google sign-in failed. Please try again.",
    google_email: "Your Google account email is not verified, so it cannot be used to sign in.",
    google_link_required: "An account with this email already exists. Log in with your password (or use “Forgot password”), then connect Google from your dashboard.",
    google_mismatch: "This QuickConvert account is connected to a different Google account. Sign in with that Google account or with your password.",
    google_state: "Your Google sign-in could not be verified (it may have expired or been started elsewhere). Please try again.",
    google_cancelled: "Google sign-in was canceled."
  };

  // Already signed in: go straight on.
  window.QCSession.load().then(state => { if (state.signedIn) finish(); });

  const error = params.get("error");
  if (error) show(GOOGLE_ERRORS[error] || "Sign-in failed. Please try again.");
  // Google sign-in for an account with 2FA: the server set the pending-2FA cookie.
  if (params.get("mfa") === "1") panel("mfa");
  if (error || params.has("mfa")) history.replaceState(null, "", location.pathname);

  $("togglePassBtn").addEventListener("click", () => {
    const input = $("password");
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    $("togglePassBtn").setAttribute("aria-pressed", String(reveal));
    $("togglePassBtn").setAttribute("aria-label", reveal ? "Hide password" : "Show password");
  });
  // One eye shows or hides both new-password boxes, so they can be compared.
  $("toggleNewPassBtn").addEventListener("click", () => {
    const reveal = $("newPass").type === "password";
    for (const id of ["newPass", "newPassConfirm"]) $(id).type = reveal ? "text" : "password";
    $("toggleNewPassBtn").setAttribute("aria-pressed", String(reveal));
    $("toggleNewPassBtn").setAttribute("aria-label", reveal ? "Hide new passwords" : "Show new passwords");
  });
  $("forgotBtn").addEventListener("click", () => {
    $("otpEmail").value = $("email").value.trim();
    panel("reset");
  });
  $("backBtn").addEventListener("click", () => panel("login"));
  $("mfaBackBtn").addEventListener("click", () => panel("login"));

  $("loginForm").addEventListener("submit", async event => {
    event.preventDefault();
    const email = $("email").value.trim();
    const password = $("password").value;
    if (!email || !password) {
      show("Enter your email and password.");
      return missing("email", "password");
    }
    busy($("loginBtn"), true);
    try {
      const data = await api("/api/login", { email, password });
      if (data.requires2FA) panel("mfa");
      else finish();
    } catch (err) {
      show(err.message);
    } finally {
      busy($("loginBtn"), false);
    }
  });

  $("mfaPanel").addEventListener("submit", async event => {
    event.preventDefault();
    const token = $("mfaCode").value.replace(/\s/g, "");
    if (!/^\d{6}$/.test(token)) {
      show("Enter the 6-digit code.");
      $("mfaCode").setAttribute("aria-invalid", "true");
      return $("mfaCode").focus();
    }
    busy($("mfaBtn"), true);
    try {
      await api("/api/2fa/login", { token });
      finish();
    } catch (err) {
      if (err.status === 401) panel("login");
      show(err.status === 401 ? "That sign-in expired. Please log in again." : err.message);
    } finally {
      busy($("mfaBtn"), false);
    }
  });

  $("sendOtpBtn").addEventListener("click", async () => {
    const email = $("otpEmail").value.trim();
    if (!email) {
      show("Enter your account email first.");
      return missing("otpEmail");
    }
    busy($("sendOtpBtn"), true);
    try {
      const data = await api("/api/reset/send-otp", { email });
      show(data.msg || "If an account exists for that email, a code has been sent.", "success");
      $("otpCode").focus();
    } catch (err) {
      show(err.message);
    } finally {
      busy($("sendOtpBtn"), false);
    }
  });

  $("resetBtn").addEventListener("click", async () => {
    const email = $("otpEmail").value.trim();
    const otp = $("otpCode").value.trim();
    const newPassword = $("newPass").value;
    const confirmPassword = $("newPassConfirm").value;
    if (!email || !otp || !newPassword || !confirmPassword) {
      show("Fill in all password reset fields.");
      return missing("otpEmail", "otpCode", "newPass", "newPassConfirm");
    }
    // The same rule the server enforces (8 to 128 characters, nothing trimmed).
    if (newPassword.length < 8 || newPassword.length > 128) {
      show("Use 8 to 128 characters.");
      $("newPass").setAttribute("aria-invalid", "true");
      return $("newPass").focus();
    }
    if (newPassword !== confirmPassword) {
      show("The two passwords don't match. Type the same new password in both boxes.");
      $("newPassConfirm").setAttribute("aria-invalid", "true");
      return $("newPassConfirm").focus();
    }
    busy($("resetBtn"), true);
    try {
      await api("/api/reset/verify-reset", { email, otp, newPassword, confirmPassword });
      $("email").value = email;
      panel("login");
      show("Password reset. You can log in now.", "success");
    } catch (err) {
      show(err.message);
    } finally {
      busy($("resetBtn"), false);
    }
  });

  window.addEventListener("load", () => { if (window.lucide) window.lucide.createIcons(); });
})();
