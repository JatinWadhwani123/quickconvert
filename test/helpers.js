// Shared test setup. Must be required before any app module.
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/quickconvert-test-never-connects";
process.env.JWT_SECRET = "test-secret-".padEnd(48, "x");
process.env.ENABLE_REQUEST_LOGS = "false";
process.env.JOB_CONCURRENCY = process.env.JOB_CONCURRENCY || "2";
// The production default queue (3) is covered by pool.test.js and the Render Free
// simulation; the general suites send bursts of up to 6 and expect them all to run.
process.env.JOB_QUEUE_LIMIT = process.env.JOB_QUEUE_LIMIT || "10";
process.env.MAX_UPLOAD_MB = process.env.MAX_UPLOAD_MB || "5";
process.env.MAX_TOTAL_UPLOAD_MB = process.env.MAX_TOTAL_UPLOAD_MB || "12";
// TWOFA_*: tests always use the fixed test-only key in utils/secretKey.js.
for (const key of ["RESEND_API_KEY", "MAIL_FROM", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "EMAIL_USER", "MAIL_TO", "TWOFA_ENCRYPTION_KEY", "TWOFA_ENCRYPTION_KEY_OLD", "ALERT_EMAIL", "ALERT_TEST"]) {
  delete process.env[key];
}
// Every test process works in its own temporary uploads folder (QC_UPLOADS_DIR),
// never in the project's real uploads/; child processes inherit it.
const isolatedUploads = require("./isolatedUploads");

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const mongoose = require("mongoose");
const sharp = require("sharp");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const ROOT = path.join(__dirname, "..");
const UPLOADS = isolatedUploads.dir; // this test process's isolated uploads folder (not ROOT/uploads)

/* ------------------------------------------------- in-memory fake database */

// Lets account routes run real Mongoose documents (schema defaults, validation,
// methods) without a MongoDB server. It follows MongoDB semantics for the parts
// the routes use, because the security fixes depend on them:
//  * filters: equality (null also matches a missing field), $ne, $lt/$lte/$gt/$gte,
//    $in, $elemMatch, $or, $and, array membership, and dotted paths into arrays of
//    subdocuments; updates: $set, $inc, $unset, $push, $pull (value or condition),
//    $addToSet;
//  * findOneAndUpdate / updateOne run synchronously, so each one is atomic with
//    respect to concurrent requests (as a single-document update is in MongoDB);
//  * save() of an existing document writes only the modified paths ($set), like
//    Mongoose, so it never overwrites fields changed atomically elsewhere;
//  * unique indexes on User.email and the sparse User.googleId;
//  * extra "live" indexes a test adds with addIndex() (e.g. a legacy unique index left
//    over in production, incident 2026-12-14): listed by Model.collection.indexes() and,
//    when unique, enforced on every insert and update with MongoDB's rule that a missing
//    field counts as null (unless sparse). Model.init() resolves at once.
const comparable = value => {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === "object" && value._bsontype === "ObjectId") return String(value);
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return Date.parse(value);
  return value;
};
const isNil = value => value === null || value === undefined;
const same = (a, b) => (isNil(a) && isNil(b)) || (!isNil(a) && !isNil(b) && String(comparable(a)) === String(comparable(b)));

function getPath(doc, key) {
  return key.split(".").reduce((values, part) => values.flatMap(value => {
    if (Array.isArray(value)) return value.map(item => item?.[part]);
    return [value?.[part]];
  }), [doc]);
}

function matchValue(actual, condition) {
  const values = Array.isArray(actual) ? (actual.length ? actual : [undefined]) : [actual];
  if (condition && typeof condition === "object" && !(condition instanceof Date) && condition._bsontype !== "ObjectId" &&
      Object.keys(condition).some(key => key.startsWith("$"))) {
    return Object.entries(condition).every(([op, operand]) => {
      switch (op) {
        case "$ne": return !values.some(value => same(value, operand));
        case "$in": return values.some(value => operand.some(item => same(value, item)));
        case "$lt": return values.some(value => !isNil(value) && comparable(value) < comparable(operand));
        case "$lte": return values.some(value => !isNil(value) && comparable(value) <= comparable(operand));
        case "$gt": return values.some(value => !isNil(value) && comparable(value) > comparable(operand));
        case "$gte": return values.some(value => !isNil(value) && comparable(value) >= comparable(operand));
        case "$exists": return values.some(value => !isNil(value)) === Boolean(operand);
        case "$elemMatch": return values.some(value => value && typeof value === "object" && matches(value, operand));
        default: throw new Error(`Fake DB does not support ${op}`);
      }
    });
  }
  return values.some(value => same(value, condition));
}

function matches(doc, query = {}) {
  return Object.entries(query).every(([key, condition]) => {
    if (key === "$or") return condition.some(sub => matches(doc, sub));
    if (key === "$and") return condition.every(sub => matches(doc, sub));
    const values = getPath(doc, key).flat();
    return matchValue(values.length === 1 ? values[0] : values, condition);
  });
}

// A plain object in $pull is a query on the array's elements (e.g. { token: "…" }).
const isCondition = value => value && typeof value === "object" && !(value instanceof Date) && value._bsontype !== "ObjectId";

function applyUpdate(raw, update) {
  for (const [op, fields] of Object.entries(update)) {
    if (!op.startsWith("$")) throw new Error("Fake DB only supports operator updates");
    for (const [field, value] of Object.entries(fields)) {
      if (op === "$set") raw[field] = value;
      else if (op === "$inc") raw[field] = (raw[field] || 0) + value;
      else if (op === "$unset") delete raw[field];
      else if (op === "$pull") raw[field] = (raw[field] || []).filter(item => !(isCondition(value) ? matches(item, value) : same(item, value)));
      else if (op === "$addToSet") raw[field] = (raw[field] || []).some(item => same(item, value)) ? raw[field] : [...(raw[field] || []), value];
      else if (op === "$push") raw[field] = [...(raw[field] || []), value];
      else if (op !== "$setOnInsert") throw new Error(`Fake DB does not support ${op}`);
    }
  }
}

function installFakeDb() {
  const stores = new Map();
  const restore = [];
  // Per model: indexes added by the test, in MongoDB's listIndexes format.
  const extraIndexes = new Map();
  const indexName = key => Object.entries(key).map(([field, dir]) => `${field}_${dir}`).join("_");
  const sameKey = (a, b) => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));
  const storeFor = Model => {
    if (!stores.has(Model.modelName)) stores.set(Model.modelName, new Map());
    return stores.get(Model.modelName);
  };
  const patch = (target, key, value) => {
    const original = target[key];
    restore.push(() => { target[key] = original; });
    target[key] = value;
  };

  for (const Model of [require("../models/user"), require("../models/team"), require("../models/session")]) {
    const store = storeFor(Model);
    const hydrate = raw => (raw ? Model.hydrate(JSON.parse(JSON.stringify(raw))) : null);
    const query = result => {
      const promise = Promise.resolve(result);
      promise.sort = () => promise;
      promise.select = () => promise;
      promise.lean = () => promise;
      return promise;
    };
    const duplicate = () => Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    const assertUnique = raw => {
      for (const other of store.values()) {
        if (String(other._id) === String(raw._id)) continue;
        if (Model.modelName === "User") {
          if (other.email === raw.email) throw duplicate();
          if (!isNil(raw.googleId) && other.googleId === raw.googleId) throw duplicate();
        }
        for (const index of extraIndexes.get(Model.modelName) || []) {
          if (!index.unique) continue;
          const fields = Object.keys(index.key);
          if (index.sparse && fields.every(field => isNil(raw[field]))) continue;
          if (fields.every(field => same(raw[field], other[field]))) {
            throw Object.assign(duplicate(), { keyPattern: index.key });
          }
        }
      }
    };
    const findRaw = q => [...store.values()].find(doc => matches(doc, q));

    patch(Model.prototype, "save", async function save() {
      await this.validate();
      const full = this.toObject({ depopulate: true });
      let next;
      if (this.isNew || !store.has(String(this._id))) {
        next = full;
      } else {
        // Like Mongoose: only modified top-level paths are written.
        next = { ...store.get(String(this._id)) };
        const paths = new Set(this.modifiedPaths().map(path => path.split(".")[0]));
        for (const path of paths) {
          if (full[path] === undefined) delete next[path];
          else next[path] = full[path];
        }
        if (full.updatedAt) next.updatedAt = full.updatedAt;
      }
      assertUnique(next);
      store.set(String(this._id), next);
      this.isNew = false;
      if (typeof this.$__reset === "function") this.$__reset();
      return this;
    });
    patch(Model, "create", async data => new Model(data).save());
    patch(Model, "init", async () => {});
    // The declared indexes as MongoDB would list them, with any index the test added
    // (an added index with the same key pattern replaces the declared one).
    patch(Model.collection, "indexes", async () => {
      const extras = extraIndexes.get(Model.modelName) || [];
      const declared = Model.schema.indexes()
        .filter(([key]) => !extras.some(extra => sameKey(extra.key, key)))
        .map(([key, options]) => ({ v: 2, key, name: indexName(key), ...options }));
      return [{ v: 2, key: { _id: 1 }, name: "_id_" }, ...declared, ...extras.map(extra => ({ ...extra }))];
    });
    patch(Model, "findById", id => query(mongoose.isValidObjectId(id) ? hydrate(store.get(String(id))) : null));
    patch(Model, "findOne", q => query(hydrate(findRaw(q))));
    patch(Model, "find", q => query([...store.values()].filter(doc => matches(doc, q)).map(hydrate)));
    patch(Model, "exists", async q => (findRaw(q) ? { _id: 1 } : null));
    patch(Model, "findOneAndUpdate", (q, update, options = {}) => {
      // Synchronous read-modify-write: atomic with respect to other requests.
      const raw = findRaw(q);
      if (!raw) return query(null);
      const before = JSON.parse(JSON.stringify(raw));
      const next = { ...raw };
      applyUpdate(next, update);
      assertUnique(next);
      store.set(String(raw._id), next);
      const returnNew = options.new === true || options.returnDocument === "after";
      return query(hydrate(returnNew ? next : before));
    });
    patch(Model, "updateOne", async (q, update) => {
      const raw = findRaw(q);
      if (!raw) return { matchedCount: 0, modifiedCount: 0 };
      const next = { ...raw };
      applyUpdate(next, update);
      assertUnique(next);
      store.set(String(raw._id), next);
      return { matchedCount: 1, modifiedCount: 1 };
    });
    patch(Model, "deleteOne", async q => {
      const doc = findRaw(q);
      if (doc) store.delete(String(doc._id));
      return { deletedCount: doc ? 1 : 0 };
    });
    patch(Model, "deleteMany", async q => {
      let count = 0;
      for (const [id, doc] of store) if (matches(doc, q)) { store.delete(id); count += 1; }
      return { deletedCount: count };
    });
    patch(Model, "updateMany", async (q, update) => {
      for (const [id, doc] of store) {
        if (!matches(doc, q)) continue;
        const next = { ...doc };
        applyUpdate(next, update);
        store.set(id, next);
      }
      return {};
    });
  }

  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), "readyState");
  Object.defineProperty(mongoose.connection, "readyState", { configurable: true, get: () => 1 });
  restore.push(() => {
    delete mongoose.connection.readyState;
    if (!descriptor) return;
  });

  return {
    stores,
    users: () => [...storeFor(require("../models/user")).values()],
    teams: () => [...storeFor(require("../models/team")).values()],
    sessions: () => [...storeFor(require("../models/session")).values()],
    updateSessions: (filter, fields) => {
      const store = storeFor(require("../models/session"));
      for (const [id, doc] of store) if (matches(doc, filter)) store.set(id, { ...doc, ...fields });
    },
    // Direct store access for tests that set up or inspect state.
    updateUser: (email, fields) => {
      const store = storeFor(require("../models/user"));
      for (const [id, doc] of store) if (doc.email === email) store.set(id, { ...doc, ...fields });
    },
    // Adds an index to a collection as if it existed in the database (e.g. a legacy one).
    addIndex: (modelName, key, options = {}) => {
      const list = extraIndexes.get(modelName) || [];
      extraIndexes.set(modelName, [...list, { v: 2, key, name: options.name || indexName(key), ...options }]);
    },
    clearIndexes: () => extraIndexes.clear(),
    reset: () => stores.forEach(store => store.clear()),
    restore: () => restore.reverse().forEach(fn => fn())
  };
}

/* ------------------------------------------------------------ HTTP helpers */

async function startServer(options = {}) {
  const { createApp } = require("../app");
  const app = createApp(options);
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // The test server is one of "our" origins, like the live site is in production.
  const env = require("../config/env");
  if (!env.corsOrigins.includes(base)) env.corsOrigins.push(base);
  return {
    base,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function upload(base, route, files, fields = {}, { field = "file", headers = {}, signal } = {}) {
  const form = new FormData();
  for (const file of files) form.append(file.field || field, new Blob([file.data], { type: file.type || "application/octet-stream" }), file.name);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const res = await fetch(base + route, { method: "POST", body: form, headers, signal });
  const body = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get("content-type") || "";
  return {
    status: res.status,
    headers: res.headers,
    type,
    body,
    json: type.includes("json") ? JSON.parse(body.toString() || "{}") : null,
    filename: decodeFilename(res.headers.get("content-disposition")),
    notice: res.headers.get("x-qc-notice") ? decodeURIComponent(res.headers.get("x-qc-notice")) : null,
    stats: res.headers.get("x-qc-stats") ? JSON.parse(decodeURIComponent(res.headers.get("x-qc-stats"))) : null
  };
}

function decodeFilename(header) {
  if (!header) return null;
  const star = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (star) return decodeURIComponent(star[1]);
  return header.match(/filename="([^"]+)"/i)?.[1] || null;
}

// A browser stand-in: keeps cookies like a browser does (HttpOnly or not) and the
// CSRF token the server hands out, and sends both back like /js/core/session.js.
function client() {
  return {
    cookies: new Map(),
    csrf: null,
    header() {
      return [...this.cookies].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
    },
    clone() {
      const copy = client();
      this.cookies.forEach((value, name) => copy.cookies.set(name, value));
      copy.csrf = this.csrf;
      return copy;
    }
  };
}

// Parses Set-Cookie headers into { name, value, attrs } (attribute names lowercased).
function parseSetCookies(headers) {
  return (headers.getSetCookie?.() || []).map(line => {
    const [pair, ...rest] = line.split(";");
    const index = pair.indexOf("=");
    const attrs = {};
    for (const part of rest) {
      const [key, ...value] = part.trim().split("=");
      attrs[key.toLowerCase()] = value.length ? value.join("=") : true;
    }
    return { name: pair.slice(0, index).trim(), value: decodeURIComponent(pair.slice(index + 1).trim()), attrs, raw: line };
  });
}

function storeCookies(jar, headers) {
  for (const cookie of parseSetCookies(headers)) {
    const expired = cookie.attrs["max-age"] === "0" || (cookie.attrs.expires && Date.parse(cookie.attrs.expires) <= Date.now());
    if (expired || cookie.value === "") jar.cookies.delete(cookie.name);
    else jar.cookies.set(cookie.name, cookie.value);
  }
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// JSON request as the site's own pages make it: Origin of the site, cookies of
// `session` (a client()), and X-CSRF-Token on state-changing requests. A string
// `session` is sent as an Authorization: Bearer header instead (no cookies).
// options.headers overrides or (with null values) removes default headers.
async function json(base, method, route, body, session, options = {}) {
  const jar = session && typeof session === "object" ? session : null;
  const headers = {
    Origin: base,
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(UNSAFE.has(method) ? { "X-CSRF-Token": jar?.csrf || "none" } : {}),
    ...(jar && jar.cookies.size ? { Cookie: jar.header() } : {}),
    ...(typeof session === "string" ? { Authorization: `Bearer ${session}` } : {}),
    ...(options.headers || {})
  };
  for (const key of Object.keys(headers)) if (headers[key] === null) delete headers[key];
  const res = await fetch(base + route, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: options.redirect || "follow"
  });
  if (jar) storeCookies(jar, res.headers);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (jar && res.ok && data && typeof data === "object" && data.csrfToken) jar.csrf = data.csrfToken;
  if (jar && res.ok && data && data.signedIn === false) jar.csrf = null;
  return { status: res.status, data, headers: res.headers, cookies: parseSetCookies(res.headers) };
}

// Every job directory and upload must be gone once responses have completed.
// What is in uploads/ once every tool request has finished its cleanup. Waits for
// the server's own signal (fileToolsService.settled), not a guessed delay.
async function uploadsLeft() {
  await require("../services/fileToolsService").settled();
  return uploadsNow();
}

// What is in this process's upload folder right now (uploads/p-<id>/, see
// utils/uploadOwner.js), without waiting for anything. Its ownership record is
// not a temporary file and is not listed; nor is its engine-records folder while it
// is EMPTY (a folder holding an engine record IS listed).
function uploadsNow() {
  const { uploadRoot } = require("../middleware/upload");
  const { RECORD, ENGINES_DIR } = require("../utils/uploadOwner");
  const emptyDir = name => { try { return fs.readdirSync(path.join(uploadRoot, name)).length === 0; } catch { return false; } };
  return fs.readdirSync(uploadRoot).filter(name => name !== RECORD && !(name === ENGINES_DIR && emptyDir(name)));
}

/* ---------------------------------------------------------------- fixtures */

const fixtures = {};

fixtures.jpeg = (width = 800, height = 600) => sharp({
  create: { width, height, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } }
}).jpeg({ quality: 95 }).toBuffer();

fixtures.transparentPng = () => sharp({
  create: { width: 120, height: 80, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
}).png().toBuffer();

fixtures.webp = () => sharp({ create: { width: 300, height: 200, channels: 3, background: "#3366cc" } }).webp().toBuffer();

fixtures.textPdf = async (pages = 3, { objectStreams = true } = {}) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let i = 1; i <= pages; i += 1) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`Chapter ${i}`, { x: 56, y: 770, size: 24, font: bold });
    page.drawText(`This is body text on page ${i}. QuickConvert test document.`, { x: 56, y: 720, size: 11, font });
    page.drawText("Second line of the same paragraph continues here.", { x: 56, y: 705, size: 11, font });
  }
  return Buffer.from(await doc.save({ useObjectStreams: objectStreams }));
};

fixtures.imagePdf = async () => {
  const doc = await PDFDocument.create();
  // Large high-quality photo (~2.5 MB) — typical of scanned or camera PDFs.
  const photo = await sharp({ create: { width: 2400, height: 1800, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 18 } } })
    .blur(0.6).jpeg({ quality: 95 }).toBuffer();
  const jpg = await doc.embedJpg(photo);
  doc.addPage([600, 460]).drawImage(jpg, { x: 0, y: 0, width: 600, height: 460 });
  // A raw (Flate) RGB image as well, like many PDF producers emit.
  const raw = await sharp({ create: { width: 900, height: 700, channels: 3, noise: { type: "gaussian", mean: 120, sigma: 30 } } }).raw().toBuffer();
  const stream = doc.context.stream(zlib.deflateSync(raw), {
    Type: "XObject", Subtype: "Image", Width: 900, Height: 700,
    ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode"
  });
  const ref = doc.context.register(stream);
  const page = doc.addPage([600, 460]);
  page.node.setXObject(require("pdf-lib").PDFName.of("Im1"), ref);
  const ops = require("pdf-lib");
  page.pushOperators(ops.pushGraphicsState(), ops.concatTransformationMatrix(600, 0, 0, 460, 0, 0), ops.drawObject("Im1"), ops.popGraphicsState());
  page.drawText("Raw image page", { x: 20, y: 20, size: 10, color: rgb(1, 1, 1) });
  return Buffer.from(await doc.save());
};

fixtures.encryptedPdf = async () => {
  // A minimal PDF whose trailer declares encryption (pdf-lib refuses to load it).
  const header = "%PDF-1.7\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n",
    "4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) /U (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) /P -4 >>\nendobj\n"
  ];
  let body = header;
  const offsets = [];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
};

fixtures.docx = async ({ text = "Hello world", hindi = false, table = true, image = true, emoji = false } = {}) => {
  const docx = require("docx");
  const children = [
    new docx.Paragraph({ heading: docx.HeadingLevel.HEADING_1, children: [new docx.TextRun("Quarterly Report")] }),
    new docx.Paragraph({ children: [new docx.TextRun({ text: "Bold lead. ", bold: true }), new docx.TextRun({ text: "Italic part. ", italics: true }), new docx.TextRun(text)] }),
    new docx.Paragraph({ text: "First bullet", bullet: { level: 0 } }),
    new docx.Paragraph({ text: "Second bullet", bullet: { level: 0 } })
  ];
  if (hindi) children.push(new docx.Paragraph("नमस्ते दुनिया — हिंदी पाठ का परीक्षण।"));
  if (emoji) children.push(new docx.Paragraph("Smile 🙂 and 中文"));
  if (table) {
    children.push(new docx.Table({
      rows: [
        new docx.TableRow({ children: [new docx.TableCell({ children: [new docx.Paragraph("Region")] }), new docx.TableCell({ children: [new docx.Paragraph("Revenue")] })] }),
        new docx.TableRow({ children: [new docx.TableCell({ children: [new docx.Paragraph("North")] }), new docx.TableCell({ children: [new docx.Paragraph("₹ 1,20,000")] })] })
      ]
    }));
  }
  if (image) {
    const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#cc3333" } }).png().toBuffer();
    children.push(new docx.Paragraph({ children: [new docx.ImageRun({ type: "png", data: png, transformation: { width: 200, height: 100 } })] }));
  }
  for (let i = 0; i < 60; i += 1) children.push(new docx.Paragraph(`Filler paragraph ${i + 1} to force a second page of output.`));
  return Buffer.from(await docx.Packer.toBuffer(new docx.Document({ sections: [{ children }] })));
};

const MIME = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  zip: "application/zip"
};

// Minimal ZIP reader for asserting our ZIP output is well-formed.
function readZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("No end of central directory");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("Bad central header");
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const stored = buffer.subarray(localOffset + 30 + localNameLength, localOffset + 30 + localNameLength + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`Unsupported method ${method} in ${name}`);
    const data = method === 8 ? zlib.inflateRawSync(stored) : stored;
    if (data.length !== size) throw new Error(`Size mismatch in ${name}`);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`CRC mismatch in ${name}`);
    entries.push({ name, data, method });
    offset += 46 + nameLength;
  }
  return entries;
}

module.exports = {
  ROOT,
  UPLOADS,
  installFakeDb,
  startServer,
  upload,
  json,
  client,
  parseSetCookies,
  storeCookies,
  uploadsLeft,
  uploadsNow,
  fixtures,
  MIME,
  readZip
};
