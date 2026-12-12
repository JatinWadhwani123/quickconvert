// Team invite landing page: joins the team if signed in, otherwise asks the user
// to sign in and returns here afterwards.
(async () => {
  const status = document.getElementById("status");
  const actions = document.getElementById("actions");
  const invite = new URLSearchParams(location.search).get("token");
  const link = (href, text) => Object.assign(document.createElement("a"), { href, textContent: text, className: "qc-auth-submit" });
  const comeBack = () => {
    try { sessionStorage.setItem("qc_next", location.pathname + location.search); } catch { /* storage disabled */ }
  };

  if (!invite) {
    status.textContent = "This invite link is incomplete. Ask the team owner to send it again.";
    return;
  }

  const session = await window.QCSession.load();
  if (!session.signedIn) {
    comeBack();
    status.textContent = session.unavailable
      ? "We could not check your sign-in right now. Please try again in a moment."
      : "Log in (or create an account) with the email address the invite was sent to, then you will join the team.";
    actions.append(link("/login", "Log in"), " ", link("/register", "Create account"));
    return;
  }

  try {
    const { res, data } = await window.QCSession.api("POST", "/api/team/join", { token: invite });
    if (res.status === 401) {
      comeBack();
      status.textContent = "Your session has ended. Please log in again to join the team.";
      actions.append(link("/login", "Log in"));
      return;
    }
    if (!res.ok) throw new Error(data.error?.message || data.msg || "This invite could not be used.");
    status.textContent = "You joined the team. Redirecting to your dashboard…";
    setTimeout(() => location.replace("/dashboard#teams"), 1200);
  } catch (err) {
    status.textContent = err.message === "Failed to fetch" ? "Network error. Please try again." : err.message;
    actions.append(link("/dashboard", "Go to dashboard"));
  }
})();
