// Dashboard (moved out of an inline <script>). The session is an HttpOnly cookie;
// QCSession (/js/core/session.js) sends the CSRF token with every change.
(async () => {
  const $ = id => document.getElementById(id);
  let account = null;

  const session = await window.QCSession.load();
  if (!session.signedIn) {
    window.location.replace("/login");
    return;
  }

  function signOut(target = "/login") {
    window.location.replace(target);
  }

  async function api(method, path, body) {
    let result;
    try {
      result = await window.QCSession.api(method, path, body);
    } catch {
      throw new Error("Network error. Please check your connection and try again.");
    }
    const { res, data } = result;
    if (res.status === 401) {
      signOut();
      throw new Error("Your session has ended. Please log in again.");
    }
    if (!res.ok) throw new Error(data.error?.message || data.msg || "Something went wrong. Please try again.");
    return data;
  }

  function say(id, text, ok) {
    const el = $(id);
    el.textContent = text;
    el.className = "qc-inline-status " + (ok ? "success" : "error");
  }

  async function guarded(button, id, task) {
    if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
    try {
      const message = await task();
      if (message) say(id, message, true);
    } catch (err) {
      say(id, err.message, false);
    } finally {
      if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
    }
  }

  function icons() { if (window.lucide) window.lucide.createIcons(); }

  /* ---------------- navigation ---------------- */

  const SECTIONS = ["overview", "profile", "security", "teams", "activity", "settings", "plans"];
  const TITLES = { overview: "Overview", profile: "Profile", security: "Security", teams: "Teams", activity: "Activity", settings: "Settings", plans: "Plans" };
  // Shows one section; with focus, moves keyboard and screen-reader focus to its title.
  function showSection(section, focus = false) {
    if (!SECTIONS.includes(section)) section = "overview";
    $("dashTitle").textContent = TITLES[section];
    document.title = `${TITLES[section]} | Dashboard | QuickConvert`;
    document.querySelectorAll(".section").forEach(el => el.classList.toggle("active", el.id === section + "Section"));
    document.querySelectorAll(".qc-sidebar a[data-section]").forEach(link => {
      link.classList.toggle("active", link.dataset.section === section);
      if (link.dataset.section === section) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    // On small screens the sections are a scrolling strip: keep the current one in view.
    document.querySelector(`.qc-sidebar a[data-section="${section}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (section === "teams" || section === "overview") loadTeams();
    icons();
    if (focus) $("dashTitle").focus();
  }
  // Sidebar links and in-page links (data-goto) switch sections without reloading.
  document.querySelectorAll(".qc-sidebar a[data-section], a[data-goto]").forEach(link => {
    link.addEventListener("click", event => {
      event.preventDefault();
      const section = link.dataset.section || link.dataset.goto;
      history.replaceState(null, "", "#" + section);
      showSection(section, true);
    });
  });

  /* ---------------- account ---------------- */

  function renderAccount() {
    const name = account.name || "";
    $("userEmail").value = account.email || "";
    $("userEmail2").textContent = account.email || "Account";
    $("userName").value = name;
    $("overviewName").textContent = name || "Not set";
    $("overviewEmail").textContent = account.email || "Not available";
    $("welcomeTitle").textContent = name ? `Welcome back, ${name}` : "Welcome back";
    $("welcomeText").textContent = account.email ? `Signed in as ${account.email}.` : "You are signed in.";
    $("overviewVerified").textContent = account.emailVerified ? "Verified" : "Not verified";
    $("overviewTwoFactor").textContent = account.twoFactorEnabled ? "On" : "Off";
    $("overviewGoogle").textContent = account.googleLinked ? "Connected" : "Not connected";
    const since = account.createdAt ? new Date(account.createdAt) : null;
    $("overviewSince").textContent = since && !Number.isNaN(since.getTime())
      ? since.toLocaleDateString(undefined, { dateStyle: "medium" }) : "Not available";

    const on = Boolean(account.twoFactorEnabled);
    $("twoFactorTitle").textContent = on ? "Two-factor authentication is on" : "Authenticator app";
    $("twoFactorState").hidden = on;
    $("twoFactorStartBtn").hidden = on;
    $("twoFactorDisableForm").hidden = !on;
    if (on) $("twoFactorSetup").hidden = true;

    const verified = Boolean(account.emailVerified);
    $("emailVerifyState").textContent = verified
      ? `Your email address ${account.email} is verified.`
      : `Your email address ${account.email} is not verified yet. Verify it to turn on two-factor authentication and to accept team invites.`;
    $("emailVerifyBox").hidden = verified;
    $("googleLinkState").textContent = account.googleLinked
      ? "A Google account is connected. You can sign in with Google."
      : "Connect a Google account to sign in with Google. If it uses the same email address, this also verifies your email.";
    $("googleLinkBtn").hidden = Boolean(account.googleLinked);

    $("deleteLabel").textContent = account.hasPassword ? "Your password" : "Type your email address to confirm";
    $("deleteConfirm").type = account.hasPassword ? "password" : "email";
  }

  async function loadUser() {
    account = await api("GET", "/api/me");
    renderAccount();
  }

  $("logoutBtn").addEventListener("click", async () => {
    try { await window.QCSession.logout(); } catch { /* the server ends it on the next request anyway */ }
    signOut("/");
  });

  $("emailVerifySendBtn").addEventListener("click", event => guarded(event.currentTarget, "emailVerifyMsg", async () => {
    const data = await api("POST", "/api/auth/verify-email/send");
    if (data.verified) {
      account.emailVerified = true;
      renderAccount();
    } else {
      $("emailVerifyForm").hidden = false;
      $("emailVerifyCode").focus();
    }
    return data.msg;
  }));

  $("emailVerifyForm").addEventListener("submit", event => {
    event.preventDefault();
    guarded(event.submitter, "emailVerifyMsg", async () => {
      const data = await api("POST", "/api/auth/verify-email/confirm", { code: $("emailVerifyCode").value.trim() });
      account.emailVerified = true;
      renderAccount();
      return data.msg;
    });
  });

  // The server sets an HttpOnly state cookie tied to this signed-in account and
  // returns Google's URL; Google then redirects back to /auth/google/callback.
  $("googleLinkBtn").addEventListener("click", event => guarded(event.currentTarget, "googleLinkMsg", async () => {
    const data = await api("POST", "/api/auth/google/link");
    window.location.assign(data.url);
    return "Opening Google…";
  }));

  const GOOGLE_RESULTS = {
    linked: ["Google account connected.", true],
    in_use: ["That Google account is already connected to a different QuickConvert account.", false],
    mismatch: ["This account is already connected to a different Google account.", false],
    expired: ["Your session changed while connecting Google. Please try again.", false],
    cancelled: ["Connecting Google was cancelled.", false],
    failed: ["Connecting Google failed. Please try again.", false]
  };
  const googleResult = new URLSearchParams(location.search).get("google");
  if (googleResult) history.replaceState(null, "", location.pathname + "#security");

  $("updateProfileBtn").addEventListener("click", event => guarded(event.currentTarget, "updateMsg", async () => {
    const data = await api("PUT", "/api/auth/update", { name: $("userName").value.trim() });
    account.name = data.name;
    renderAccount();
    return "Profile updated.";
  }));

  $("passwordForm").addEventListener("submit", event => {
    event.preventDefault();
    guarded(event.submitter, "passwordMsg", async () => {
      const data = await api("POST", "/api/auth/change-password", {
        currentPassword: $("currentPassword").value,
        newPassword: $("newPassword").value
      });
      event.target.reset();
      loadDevices();
      return data.message || "Password updated.";
    });
  });

  $("twoFactorStartBtn").addEventListener("click", event => guarded(event.currentTarget, "twoFactorMsg", async () => {
    const data = await api("GET", "/api/auth/2fa/generate");
    $("twoFactorQr").src = data.qr;
    $("twoFactorSecret").textContent = data.secret;
    $("twoFactorSetup").hidden = false;
    $("twoFactorCode").focus();
    return "";
  }));

  $("twoFactorVerifyForm").addEventListener("submit", event => {
    event.preventDefault();
    guarded(event.submitter, "twoFactorMsg", async () => {
      const data = await api("POST", "/api/auth/2fa/verify", { token: $("twoFactorCode").value.trim() });
      account.twoFactorEnabled = true;
      event.target.reset();
      $("twoFactorQr").removeAttribute("src");
      $("twoFactorSecret").textContent = "";
      renderAccount();
      loadDevices();
      return data.message;
    });
  });

  $("twoFactorDisableForm").addEventListener("submit", event => {
    event.preventDefault();
    guarded(event.submitter, "twoFactorMsg", async () => {
      const value = $("twoFactorDisableInput").value.trim();
      const body = /^\d{6}$/.test(value) ? { token: value } : { password: value };
      const data = await api("POST", "/api/auth/2fa/disable", body);
      account.twoFactorEnabled = false;
      event.target.reset();
      renderAccount();
      loadDevices();
      return data.message;
    });
  });

  $("logoutAllBtn").addEventListener("click", event => guarded(event.currentTarget, "sessionsMsg", async () => {
    await api("POST", "/api/auth/logout-all");
    signOut();
    return "";
  }));

  $("deleteForm").addEventListener("submit", event => {
    event.preventDefault();
    if (!confirm("Delete your QuickConvert account permanently?")) return;
    guarded(event.submitter, "deleteMsg", async () => {
      const value = $("deleteConfirm").value;
      await api("DELETE", "/api/auth/account", account.hasPassword ? { password: value } : { confirmEmail: value });
      signOut("/");
      return "";
    });
  });

  function el(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    for (const child of [].concat(children)) node.append(child);
    return node;
  }

  /* ---------------- signed-in devices ---------------- */

  function describeAgent(ua = "") {
    const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
      : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    const system = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows"
      : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "unknown system";
    return `${browser} on ${system}`;
  }

  const when = value => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  async function loadDevices() {
    const list = $("devicesList");
    if (!list) return;
    try {
      const devices = await api("GET", "/api/auth/sessions");
      list.replaceChildren(...devices.map(device => {
        const label = el("div", {}, [
          el("strong", { textContent: describeAgent(device.userAgent) + (device.current ? " (this browser)" : "") }),
          el("small", { textContent: ` Signed in ${when(device.signedInAt)} · last active ${when(device.lastSeenAt)}` })
        ]);
        const button = el("button", { type: "button", className: "qc-link-button", textContent: device.current ? "Sign out" : "Sign out device" });
        button.addEventListener("click", () => guarded(button, "sessionsMsg", async () => {
          const data = await api("DELETE", `/api/auth/sessions/${encodeURIComponent(device.id)}`);
          if (data.current) { signOut("/"); return ""; }
          await loadDevices();
          return "Device signed out.";
        }));
        return el("li", { className: "qc-device" }, [label, button]);
      }));
    } catch (err) {
      list.replaceChildren(el("li", { className: "qc-inline-status error", textContent: "Unable to load devices. " + err.message }));
    }
  }

  /* ---------------- teams ---------------- */

  function emptyTeams() {
    const card = el("div", { className: "card qc-dashboard-card qc-empty-state" }, [
      el("i"), el("h2", { textContent: "No teams yet" }), el("p", { textContent: "Create a team to generate invite links and collaborate." })
    ]);
    card.firstChild.setAttribute("data-lucide", "users");
    return card;
  }

  function teamCard(team) {
    const input = el("input", { type: "email", placeholder: "Member email", maxLength: 254 });
    input.setAttribute("aria-label", `Invite a member to ${team.name}`);
    const button = el("button", { type: "button", className: "qc-auth-submit qc-dashboard-submit", textContent: "Invite" });
    const result = el("div", { className: "qc-invite-result" });
    const members = team.members?.length || 0;

    button.addEventListener("click", async () => {
      const email = input.value.trim();
      result.replaceChildren();
      const status = el("p", { className: "qc-inline-status" });
      result.append(status);
      if (!email) {
        status.textContent = "Enter an email first.";
        status.classList.add("error");
        return;
      }
      button.disabled = true;
      try {
        const data = await api("POST", "/api/team/invite", { teamId: team._id, email });
        status.textContent = `Invite link created for ${email}. Only someone signed in with that verified email address can use it.`;
        status.classList.add("success");
        const link = el("input", { value: data.inviteLink, readOnly: true });
        const copy = el("button", { type: "button", textContent: "Copy" });
        copy.addEventListener("click", async () => {
          try { await navigator.clipboard.writeText(data.inviteLink); copy.textContent = "Copied"; }
          catch { link.select(); }
        });
        result.append(el("div", { className: "qc-copy-row" }, [link, copy]));
      } catch (err) {
        status.textContent = err.message;
        status.classList.add("error");
      } finally {
        button.disabled = false;
      }
    });

    return el("article", { className: "card qc-dashboard-card qc-team-card" }, [
      el("div", { className: "qc-card-heading" }, [
        el("div", {}, [el("p", { className: "qc-eyebrow", textContent: "Team" }), el("h2", { textContent: team.name })]),
        el("span", { textContent: `${members} member${members === 1 ? "" : "s"}` })
      ]),
      el("div", { className: "qc-team-invite" }, [input, button]),
      result
    ]);
  }

  async function loadTeams() {
    const container = $("teamsList");
    try {
      const teams = await api("GET", "/api/team/my");
      $("teamCount").textContent = teams.length;
      container.replaceChildren(...(teams.length ? teams.map(teamCard) : [emptyTeams()]));
      icons();
    } catch (err) {
      $("teamCount").textContent = "Unavailable";
      container.replaceChildren(el("p", { className: "qc-inline-status error", textContent: "Unable to load teams. " + err.message }));
    }
  }

  $("createTeamBtn").addEventListener("click", event => guarded(event.currentTarget, "teamMsg", async () => {
    const input = $("teamName");
    const name = input.value.trim();
    if (!name) {
      input.focus();
      throw new Error("Enter a team name.");
    }
    await api("POST", "/api/team/create", { name });
    input.value = "";
    await loadTeams();
    return "Team created.";
  }));

  loadUser().then(() => {
    showSection(location.hash.slice(1) || "overview");
    loadDevices();
    if (GOOGLE_RESULTS[googleResult]) say("googleLinkMsg", ...GOOGLE_RESULTS[googleResult]);
  }).catch(() => {});
  window.addEventListener("load", icons);
})();
