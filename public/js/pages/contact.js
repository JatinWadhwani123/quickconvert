// Contact form (moved out of an inline <script>; see the Content-Security-Policy).
document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("contactForm");
  const btn = document.getElementById("sendBtn");
  const toast = document.getElementById("toast");
  if (!form || !btn) return;

  function showToast(message, success = true) {
    toast.textContent = message;
    toast.style.background = success ? "#2e7d32" : "#e53935";
    toast.classList.add("show");
    setTimeout(() => toast.classList.remove("show"), 3000);
  }

  function setLoading(loading) {
    btn.classList.toggle("btn-loading", loading);
    btn.disabled = loading;
    btn.textContent = loading ? "Sending…" : "Send Message";
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const body = {
      name: fields.get("name"),
      email: fields.get("email"),
      subject: fields.get("subject"),
      message: fields.get("message")
    };
    setLoading(true);
    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        credentials: "same-origin",
        // Required on account and contact APIs (CSRF defence, see middleware/csrf.js).
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "none" },
        body: JSON.stringify(body)
      });
      const result = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast("✅ Message sent successfully!");
        form.reset();
      } else {
        showToast(`❌ ${result.error?.message || result.msg || "Could not send the message."}`, false);
      }
    } catch {
      showToast("⚠️ Network error. Try again.", false);
    } finally {
      setLoading(false);
    }
  });
});
