// The key that encrypts 2FA secrets at rest (Security-2). No dependencies, so
// config/env.js can validate it at startup without a require cycle.
//
//  * TWOFA_ENCRYPTION_KEY: 32 random bytes, base64 or base64url. Required outside
//    test mode; the app refuses to start without a valid one.
//  * TWOFA_ENCRYPTION_KEY_OLD (optional): the previous key while changing keys.
//    Secrets sealed with it can still be read; new ones use the current key.
//  * Test mode with no key uses TEST_ONLY_KEY, a fixed and public value, so no test
//    needs a real secret. It must never protect real data.

const TEST_ONLY_KEY = Buffer.alloc(32, "test-only-2fa-key").toString("base64");

// Decodes a key setting; returns a 32-byte Buffer or null. Never includes the
// value in any error.
function decodeKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value.trim())) return null;
  const bytes = Buffer.from(value.trim().replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return bytes.length === 32 ? bytes : null;
}

// Returns the key settings to use, or throws a message naming the setting only.
function resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY, TWOFA_ENCRYPTION_KEY_OLD }) {
  const current = TWOFA_ENCRYPTION_KEY || (NODE_ENV === "test" ? TEST_ONLY_KEY : undefined);
  if (!current) {
    throw new Error("TWOFA_ENCRYPTION_KEY is required (32 random bytes, base64); it encrypts 2FA secrets");
  }
  if (!decodeKey(current)) throw new Error("TWOFA_ENCRYPTION_KEY must be 32 bytes encoded as base64");
  if (NODE_ENV !== "test" && decodeKey(current).equals(decodeKey(TEST_ONLY_KEY))) {
    throw new Error("TWOFA_ENCRYPTION_KEY must not be the public test-only key");
  }
  if (TWOFA_ENCRYPTION_KEY_OLD !== undefined) {
    const old = decodeKey(TWOFA_ENCRYPTION_KEY_OLD);
    if (!old) throw new Error("TWOFA_ENCRYPTION_KEY_OLD must be 32 bytes encoded as base64");
    if (old.equals(decodeKey(current))) throw new Error("TWOFA_ENCRYPTION_KEY_OLD must differ from TWOFA_ENCRYPTION_KEY");
  }
  return { current, old: TWOFA_ENCRYPTION_KEY_OLD };
}

module.exports = { decodeKey, resolveTwoFactorKeys, TEST_ONLY_KEY };
