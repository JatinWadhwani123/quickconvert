// Phase 3 P0-2: login and register form fields. The fields were written for floating
// labels (input placeholder=" " followed by an unlinked <label>) whose CSS was later
// removed: every input rendered 153px wide with its label beside it, and no input had
// an associated label. Checked in a real headless browser at phone, tablet and desktop
// widths, on every login panel (sign in, password reset, two-factor) and on register.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1280];
const VIEWS = [
  { name: "login: sign in", path: "/login", ids: ["email", "password"] },
  { name: "login: password reset", path: "/login", open: "forgotBtn", ids: ["otpEmail", "otpCode", "newPass", "newPassConfirm"] },
  { name: "login: two-factor", path: "/login?mfa=1", ids: ["mfaCode"] },
  { name: "register", path: "/register", ids: ["email", "password"] }
];

// Runs in the page: every visible input in <main>, with its field, label and toggle boxes.
const MEASURE = `(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
  const inputs = [...document.querySelectorAll("main input")].filter(i => i.getClientRects().length);
  return {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    inputs: inputs.map(input => {
      const field = input.closest(".qc-field");
      const eye = field && field.querySelector(".qc-eye");
      return {
        id: input.id,
        labels: input.labels.length,
        labelText: input.labels[0] ? input.labels[0].textContent.trim() : "",
        input: box(input),
        field: field ? box(field) : null,
        label: input.labels[0] ? box(input.labels[0]) : null,
        paddingRight: parseFloat(getComputedStyle(input).paddingRight),
        eye: eye ? box(eye) : null
      };
    })
  };
})()`;

describe("login and register fields: labelled, full width, usable", { skip, timeout: 180_000 }, () => {
  let base;
  let close;
  let browser;

  before(async () => {
    ({ base, close } = await startServer());
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await close?.();
  });

  async function click(x, y) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await browser.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
    await sleep(50);
  }

  for (const width of WIDTHS) {
    for (const view of VIEWS) {
      it(`${view.name} at ${width}px`, async () => {
        await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
        await browser.navigate(base + view.path);
        if (view.open) {
          await browser.evaluate(`document.getElementById(${JSON.stringify(view.open)}).click(); true`);
          await sleep(100);
        }
        const m = await browser.evaluate(MEASURE);
        assert.equal(m.innerWidth, width);
        assert.ok(m.scrollWidth <= m.innerWidth, `scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`);
        assert.deepEqual(m.inputs.map(i => i.id), view.ids, "the expected inputs are the visible ones");

        for (const f of m.inputs) {
          assert.equal(f.labels, 1, `#${f.id} has exactly one associated label`);
          assert.ok(f.labelText.length > 0, `#${f.id}'s label has text`);
          assert.ok(f.field, `#${f.id} is inside a .qc-field`);
          assert.ok(f.input.width >= 0.9 * f.field.width, `#${f.id} is ${Math.round(f.input.width)}px of a ${Math.round(f.field.width)}px field`);
          assert.ok(f.label.bottom <= f.input.top + 1, `#${f.id}'s label is above the input`);
          assert.ok(f.label.left < f.input.right && f.label.right > f.input.left, `#${f.id}'s label lines up with the input`);
          assert.ok(f.input.left >= 0 && f.input.right <= width, `#${f.id} is inside the window`);
          if (f.eye) {
            assert.ok(f.eye.left >= f.input.left && f.eye.right <= f.input.right && f.eye.top >= f.input.top && f.eye.bottom <= f.input.bottom,
              `#${f.id}'s show/hide button sits inside the input`);
            assert.ok(f.paddingRight >= f.input.right - f.eye.left, `#${f.id}'s text stops before the show/hide button`);
          }
        }

        const withEye = m.inputs.filter(f => f.eye);
        if (view.ids.includes("password") && view.path === "/login") {
          assert.equal(withEye.length, 1, "the sign-in password has a show/hide button");
          // Scroll the field into the window first: points outside it hit nothing.
          const eye = await browser.evaluate(`(() => {
            document.getElementById("password").scrollIntoView({ block: "center" });
            const r = document.getElementById("togglePassBtn").getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          })()`);
          const x = (eye.left + eye.right) / 2;
          const y = (eye.top + eye.bottom) / 2;
          assert.equal(await browser.evaluate(`document.elementFromPoint(${x}, ${y})?.closest("#togglePassBtn")?.id || null`), "togglePassBtn",
            "the show/hide button is what is under its centre (not covered)");
          await click(x, y);
          assert.equal(await browser.evaluate(`document.getElementById("password").type`), "text", "a click shows the password");
          await click(x, y);
          assert.equal(await browser.evaluate(`document.getElementById("password").type`), "password", "a second click hides it");
        }

        assert.deepEqual(browser.problems(), [], "no script errors or CSP violations");
      });
    }
  }
});
