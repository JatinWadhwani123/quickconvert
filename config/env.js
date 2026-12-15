// Tests must never pick up real credentials (email, OAuth, database) from .env.
if (process.env.NODE_ENV !== "test") require("dotenv").config({ quiet: true });

const os = require("os");
const { z } = require("zod");

// z.coerce.boolean() treats the string "false" as true, so parse explicitly.
const booleanFlag = defaultValue => z
  .enum(["true", "false", "1", "0", "yes", "no", ""])
  .optional()
  .transform(value => {
    if (value === undefined || value === "") return defaultValue;
    return value === "true" || value === "1" || value === "yes";
  });

const optionalString = z.string().trim().optional().transform(value => value || undefined);

// A blank number ("JOB_CONCURRENCY=" as in .env.example) means "use the default";
// z.coerce.number() alone would turn "" into 0 and refuse to start.
const blankToUndefined = value => (typeof value === "string" && value.trim() === "" ? undefined : value);
const number = () => z.coerce.number();
const withBlank = schema => z.preprocess(blankToUndefined, schema);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: withBlank(number().int().positive().default(3000)),
  MONGO_URI: z.string().min(1, "MONGO_URI is required"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
  SITE_URL: z.string().url().default("https://quickconvert.online"),
  CORS_ORIGINS: z.string().default("https://quickconvert.online,http://localhost:3000"),
  // Render: visitor → Cloudflare edge → Render load balancer (private 10.x) → local
  // proxy (loopback) → app. Trusting only the loopback and private hops makes req.ip
  // the Cloudflare edge, so utils/clientIp.js can use CF-Connecting-IP (measured
  // 2026-12-13, Stage 5.2b). With "1", req.ip was Render's internal address.
  TRUST_PROXY: z.string().default("loopback, uniquelocal"),
  // Use CF-Connecting-IP when (and only when) the request reached us from a
  // Cloudflare address. CLOUDFLARE_IP_RANGES overrides the built-in list.
  TRUST_CLOUDFLARE: booleanFlag(true),
  CLOUDFLARE_IP_RANGES: optionalString,
  // Production: 301 requests for other host names (e.g. *.onrender.com) to the
  // canonical site (middleware/canonicalHost.js). Set to false to switch off.
  CANONICAL_REDIRECT: booleanFlag(true),

  // Render Free sizes (measured in PHASE_2_7_REPORT.md); raise on bigger instances.
  MAX_UPLOAD_MB: withBlank(number().int().positive().default(15)),
  MAX_TOTAL_UPLOAD_MB: withBlank(number().int().positive().default(40)),
  MAX_UPLOAD_FILES: withBlank(number().int().positive().default(20)),
  TEMP_FILE_TTL_MINUTES: withBlank(number().int().positive().default(60)),

  // Defaults are sized for the smallest target, Render Free (512 MB RAM, 0.1 CPU,
  // one instance): one conversion at a time, a short queue, and a queued request
  // refused as "busy" after 20 s so queue wait + processing stays inside the
  // proxy's 100 s limit. Raise them only on bigger instances.
  JOB_CONCURRENCY: withBlank(number().int().positive().default(1)),
  JOB_QUEUE_LIMIT: withBlank(number().int().positive().default(3)),
  JOB_QUEUE_WAIT_SECONDS: withBlank(number().int().positive().default(20)),
  JOB_TIMEOUT_SECONDS: withBlank(number().int().positive().default(75)),
  // V8 heap per conversion worker (default: half the memory ceiling, 128–512 MB),
  // and the whole-process memory ceiling at which the pool terminates the job
  // using the most memory (default: 80% of a detected container limit, else
  // 400 MB, which is safe on a 512 MB instance). Set it explicitly in production:
  // whether Node can see the container limit depends on the host.
  JOB_HEAP_MB: withBlank(number().int().min(64).optional()),
  JOB_MEMORY_LIMIT_MB: withBlank(number().int().min(128).optional()),
  // Replace the worker after a job when the process RSS is still above this
  // (default: half of JOB_MEMORY_LIMIT_MB). 0 turns recycling off.
  JOB_RECYCLE_RSS_MB: withBlank(number().int().min(0).optional()),

  ENABLE_REQUEST_LOGS: booleanFlag(true),

  RESEND_API_KEY: optionalString,
  MAIL_FROM: optionalString,
  MAIL_TO: optionalString,
  EMAIL_USER: optionalString,
  // Stage 8.2: where alert emails go. Optional; without it alerts are off (logs only).
  // Set only in the host's settings, never in the repository.
  ALERT_EMAIL: optionalString,
  // "1": send one "alerts are on" email at the next start, to test the setup.
  ALERT_TEST: optionalString,
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,

  // Encrypts 2FA secrets at rest (Security-2); see utils/secretKey.js.
  TWOFA_ENCRYPTION_KEY: optionalString,
  TWOFA_ENCRYPTION_KEY_OLD: optionalString,

  // Optional native engines. When present they are used for higher-fidelity output.
  GHOSTSCRIPT_PATH: optionalString,
  SOFFICE_PATH: optionalString
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map(issue => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${details}`);
}

const env = parsed.data;

if (env.NODE_ENV === "production" && env.JWT_SECRET.length < 32) {
  throw new Error("Invalid environment configuration: JWT_SECRET must be at least 32 characters in production");
}

let twoFactorKeys;
try {
  twoFactorKeys = require("../utils/secretKey").resolveTwoFactorKeys(env);
} catch (err) {
  throw new Error(`Invalid environment configuration: ${err.message}`);
}

function parseTrustProxy(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // e.g. "loopback, 10.0.0.0/8"
}

const siteUrl = env.SITE_URL.replace(/\/+$/, "");

// Container memory limit (cgroups) when Node can see one; 0 otherwise.
function containerMemoryMb() {
  let limit = typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0;
  // Fall back to reading the cgroup files directly (Linux).
  if (!limit || limit >= os.totalmem()) limit = require("../utils/containerMemory").createContainerMemory().read()?.limitBytes || 0;
  if (!limit || limit >= os.totalmem()) return 0;
  return Math.floor(limit / 1024 / 1024);
}

const containerMb = containerMemoryMb();
const FREE_PLAN_LIMIT_MB = 400;
const jobMemoryLimitMb = env.JOB_MEMORY_LIMIT_MB || (containerMb ? Math.floor(containerMb * 0.8) : FREE_PLAN_LIMIT_MB);
const jobHeapMb = env.JOB_HEAP_MB || Math.max(128, Math.min(512, Math.floor(jobMemoryLimitMb / 2)));

module.exports = {
  ...env,
  SITE_URL: siteUrl,
  isProduction: env.NODE_ENV === "production",
  isTest: env.NODE_ENV === "test",
  trustProxy: parseTrustProxy(env.TRUST_PROXY),
  corsOrigins: [...new Set([
    siteUrl,
    ...env.CORS_ORIGINS.split(",").map(origin => origin.trim()).filter(Boolean)
  ])],
  maxUploadBytes: env.MAX_UPLOAD_MB * 1024 * 1024,
  maxTotalUploadBytes: env.MAX_TOTAL_UPLOAD_MB * 1024 * 1024,
  jobConcurrency: env.JOB_CONCURRENCY,
  jobTimeoutMs: env.JOB_TIMEOUT_SECONDS * 1000,
  jobQueueWaitMs: env.JOB_QUEUE_WAIT_SECONDS * 1000,
  jobHeapMb,
  jobMemoryLimitMb,
  // 80% of the ceiling: a safety valve, not routine. At 50% it fired after every job
  // on Linux and made small files 3-6x slower at 0.1 CPU (PHASE_2_8_REPORT.md §5.4).
  jobRecycleAboveMb: env.JOB_RECYCLE_RSS_MB ?? Math.floor(jobMemoryLimitMb * 0.8),
  // Reported at startup so the detected limit can be checked on the real host.
  memoryDetection: {
    containerLimitMb: containerMb || null,
    hostTotalMb: Math.floor(os.totalmem() / 1024 / 1024),
    source: env.JOB_MEMORY_LIMIT_MB ? "JOB_MEMORY_LIMIT_MB" : containerMb ? "container limit" : "default (no container limit visible)"
  },
  googleAuthEnabled: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  // The keys that encrypt 2FA secrets (validated above; read by utils/secretBox.js).
  twoFactorKeys,
  mailEnabled: Boolean(env.RESEND_API_KEY && env.MAIL_FROM),
  alertsEnabled: Boolean(env.RESEND_API_KEY && env.MAIL_FROM && env.ALERT_EMAIL && env.ALERT_EMAIL.includes("@")),
  // Existing behaviour: contact mail goes to EMAIL_USER. MAIL_TO is only a fallback.
  contactRecipient: env.EMAIL_USER || env.MAIL_TO
};
