// Encrypts 2FA secrets at rest (Security-2): AES-256-GCM, a random 12-byte IV per
// value, stored as "v1:<keyId>:<iv>:<tag>:<ciphertext>" (base64url parts). keyId is
// derived from the key (first 8 hex characters of its SHA-256), so a value names the
// key that sealed it and the key can be changed with TWOFA_ENCRYPTION_KEY_OLD.
//
// A stored value without the "v1:" prefix is a plaintext secret from before
// Security-2; open() returns it unchanged so 2FA keeps working, and it is sealed on
// the user's next successful code (utils/totp.js) or by scripts/migrate-2fa-secrets.js.
//
// Errors never contain the secret, the key or the stored value.
const crypto = require("crypto");

const env = require("../config/env");
const { decodeKey } = require("./secretKey");

const VERSION = "v1";
const AAD = Buffer.from("quickconvert-2fa-secret-v1");

class SecretBoxError extends Error {
  constructor(reason) {
    super(`2FA secret could not be decrypted (${reason})`);
    this.name = "SecretBoxError";
    this.code = "TWOFA_DECRYPT_FAILED";
  }
}

const keyId = key => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);

// Read on every call (cheap), so the configured keys are always the current ones.
function keyring() {
  return [env.twoFactorKeys.current, env.twoFactorKeys.old]
    .filter(Boolean)
    .map(decodeKey)
    .filter(Boolean)
    .map(key => ({ id: keyId(key), key }));
}

const isSealed = value => typeof value === "string" && value.startsWith(`${VERSION}:`);

function seal(plain) {
  const [{ id, key }] = keyring();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [VERSION, id, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(":");
}

function open(value) {
  if (!isSealed(value)) return value;
  const parts = value.split(":");
  if (parts.length !== 5) throw new SecretBoxError("malformed");
  const [, id, iv, tag, data] = parts;
  const entry = keyring().find(k => k.id === id);
  if (!entry) throw new SecretBoxError("unknown key");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", entry.key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretBoxError("authentication failed");
  }
}

module.exports = { seal, open, isSealed, SecretBoxError };
