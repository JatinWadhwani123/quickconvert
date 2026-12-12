// Browser side of cookie sessions. The session itself is an HttpOnly cookie that
// page scripts cannot read; this file only:
//  * asks the server whether the browser is signed in (GET /api/auth/session),
//  * keeps the CSRF token the server hands out and sends it as X-CSRF-Token on
//    every state-changing request,
//  * deletes any pre-cookie login token an old build left in localStorage (it is
//    never sent anywhere), and
//  * reads the "qc_signed_in" hint cookie, which carries no authority and only
//    lets the nav show the right buttons before the server answers.
(() => {
  const LEGACY_KEY = "token";
  let state = null;

  const hinted = () => document.cookie.split(";").some(part => part.trim() === "qc_signed_in=1");

  async function fetchJson(url, options = {}) {
    const res = await fetch(url, { credentials: "same-origin", ...options });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }

  // Old builds kept a login token in localStorage. It no longer signs anyone in
  // (Security-1), so it is only deleted, on every page that loads this file.
  try {
    localStorage.removeItem(LEGACY_KEY);
    sessionStorage.removeItem("qc_mfa");
  } catch { /* storage disabled */ }

  function load(force = false) {
    if (!state || force) {
      state = (async () => {
        const { res, data } = await fetchJson("/api/auth/session", { headers: { Accept: "application/json" } });
        if (!res.ok) return { signedIn: false, unavailable: res.status >= 500 };
        return data.signedIn ? data : { signedIn: false };
      })().catch(() => ({ signedIn: false, unavailable: true }));
    }
    return state;
  }

  // Remembers what a sign-in response returned, so no extra round trip is needed.
  function remember(data) {
    if (data?.signedIn) state = Promise.resolve(data);
    else if (data?.csrfToken && state) state = state.then(current => ({ ...current, csrfToken: data.csrfToken }));
  }

  // fetch() for account APIs: same-origin cookies, JSON body, CSRF header.
  // Resolves to { res, data }; network errors reject.
  async function api(method, url, body) {
    const current = await load();
    const headers = { Accept: "application/json", "X-CSRF-Token": current.csrfToken || "none" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const result = await fetchJson(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (result.res.ok) remember(result.data);
    if (result.res.status === 401) state = Promise.resolve({ signedIn: false });
    return result;
  }

  async function logout() {
    try {
      await api("POST", "/api/auth/logout");
    } finally {
      state = Promise.resolve({ signedIn: false });
    }
  }

  window.QCSession = { hinted, load, api, remember, logout };
})();
