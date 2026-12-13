# QuickConvert

Free online PDF and image tools: compress PDF, compress / resize images, image → PDF,
merge and split PDF, PDF → Word, Word → PDF, PDF → JPG / PNG. Express 5 + MongoDB.

## Run locally

Requires **Node.js 22.13+**.

```bash
npm install
cp .env.example .env   # fill in MONGO_URI and JWT_SECRET at minimum
npm start              # http://localhost:3000
npm test               # 120+ tests; never uses .env, a real database or real email
```

File tools work without MongoDB; account features return `503` until the
database is reachable (`/health` = process up, `/health/ready` = DB + workers).

## How processing works

- Uploads go to `uploads/job-*` (per request), are validated by magic bytes, then
  processed in a **worker-thread pool** (`services/jobPool.js`) so the web server
  stays responsive. Each job has a timeout, the queue has a limit (`503 SERVER_BUSY`),
  and jobs are cancelled when the client disconnects.
- The result is streamed back and **every temporary file is deleted** in a `finally`
  block; a cron sweep removes anything older than `TEMP_FILE_TTL_MINUTES`.
- Nothing is stored, so there are no file URLs that another user could fetch.
- PDF → JPG / PNG runs entirely in the browser (self-hosted pdf.js).

Resource limits (Phase 2.6): files are pre-checked for decompression bombs
(`utils/pdfSafety.js`, `utils/zipSafety.js`), image decoding is bounded by pixel
limits, split output by page/byte budgets, and a memory watchdog in the pool stops
any job that pushes the process past `JOB_MEMORY_LIMIT_MB` (the file gets a 422,
the server keeps running). Native child processes (Ghostscript, LibreOffice) are
killed with their job. `npm test` includes isolated memory tests (each case in its
own capped child process; `QC_SKIP_MEMORY_TESTS=1` skips them).

Render Free sizing (Phase 2.7): by default one conversion runs at a time, at most
3 requests wait (20 s each at most), jobs stop after 75 s, the process memory
ceiling is 400 MB and uploads are limited to 15 MB per file / 40 MB per request.
The worker is replaced after a job when memory stays above 80% of the ceiling. The
startup log line "Resource limits" shows the values in force and the memory limit
Node detected. `npm test` includes a whole-server simulation under 512 MB.

## Accounts and sessions

Sign-in uses a server-side session in an `HttpOnly; Secure; SameSite=Lax`
cookie (`__Host-qc_sid` in production), stored hashed in MongoDB (`sessions`), with
a 7-day idle / 30-day absolute lifetime and 24-hour id rotation. State-changing
account requests need our Origin and the session's `X-CSRF-Token`; pages use
`public/js/core/session.js` (`QCSession.api`) for that. No token is ever stored in
`localStorage`. Users can see and sign out devices in the dashboard. All page
scripts are external files, so the CSP has no `'unsafe-inline'` for scripts.

Optional engines, auto-detected: **Ghostscript** (stronger PDF compression) and
**LibreOffice** (`soffice`, high-fidelity Word → PDF and legacy `.doc`). Without
them, pure-Node fallbacks are used.

## Layout

```
server.js            process: DB connect with retry, cleanup cron, graceful shutdown
app.js               express app (createApp) – used by server.js and tests
config/              env validation (zod), passport
middleware/          security headers/CSP, upload validation, rate limits, errors
routes/              pages, tools, auth, google auth, reset, team, contact
services/            job pool, worker, processors (image, pdf, word)
public/              static site; js/core/toolClient.js drives all tool pages
test/                node:test suites (tools, auth, sessions, google, browser, memory,
                     mongo — the last runs only with QC_TEST_MONGO_URI set)
project-audit/       audit reports and bug-fix checklist
```

## Deployment notes (Render)

- Build `npm install`, start `npm start`, health check path `/health/ready`.
- Set `NODE_ENV=production`, `SITE_URL=https://quickconvert.online`, and secrets in
  the Render dashboard.
- Render Free (512 MB): the defaults are sized for it, but set
  `JOB_MEMORY_LIMIT_MB=400` explicitly and check the "Resource limits" log line.
- Start command: `node server.js` (not `npm start`, which keeps an extra npm
  process of about 66 MB resident in the container).
- Also set `MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=131072` and
  `MALLOC_TRIM_THRESHOLD_=131072` (glibc settings). Measured on Linux under a 512 MB
  limit: without them, memory freed after a large job is not returned and later
  jobs fail; with them, every case passed (`project-audit/PHASE_2_8_REPORT.md`).
  Settings for 1 GB / 2 GB instances: `project-audit/PHASE_2_7_REPORT.md` §5.
- Do not add keep-alive pings: the free instance sleeps after 15 minutes idle,
  and the first request after that is slow (cold start).

### Real-database tests

`npm test` uses an in-memory stand-in for MongoDB. To run `test/mongo.test.js`
against a real server, point it at a **dedicated, disposable** database whose name
contains "test" (it is dropped before and after the run):

```
QC_TEST_MONGO_URI=mongodb://127.0.0.1:27017/quickconvert_test npm test
```

### Client IP behind Cloudflare

Use `TRUST_PROXY=loopback, uniquelocal` (the default). On Render a request passes
Cloudflare's edge, Render's load balancer (a private 10.x address) and a local proxy
(loopback); trusting only the loopback and private hops makes `req.ip` the Cloudflare
edge server. With `TRUST_PROXY=1`, `req.ip` was Render's internal address, shared by
every visitor (measured 2026-12-13).
Rate limits use `CF-Connecting-IP` instead, **only** when that peer is inside
Cloudflare's published ranges (`utils/clientIp.js`), so a client calling the
`*.onrender.com` origin directly cannot forge it. If Cloudflare publishes new
ranges, update the list or set `CLOUDFLARE_IP_RANGES`. To verify in production:
temporarily log `req.ip` and `clientIp(req)` for one request and check the second
matches your own public IP. Re-check after any change in front of Render (for example
your own Cloudflare zone), because it adds a hop.

### Google sign-in

Authorised redirect URI: `${SITE_URL}/auth/google/callback`. Google accounts are
matched by Google's account id. An existing email/password account is never linked
automatically: its owner signs in and uses "Connect Google account" in the dashboard.
