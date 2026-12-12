// Google sign-in lands here after the server has set the HttpOnly session cookie.
// No credential is in the URL; this page only picks where to go next.
(() => {
  let next = null;
  try {
    next = sessionStorage.getItem("qc_next");
    sessionStorage.removeItem("qc_next");
    localStorage.removeItem("token"); // left over from the pre-cookie login
  } catch { /* storage disabled */ }
  location.replace(next && next.startsWith("/join-team?") ? next : "/dashboard");
})();
