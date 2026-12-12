// Inputs for the Render Free simulation (see freePlan.js). The processor cases
// from cases.js are sent through their real HTTP routes, plus image tools and
// multi-file uploads, which the isolated processor cases do not cover.
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const f = require("./fixtures");
const { CASES } = require("./cases");

const ROUTES = { compressPdf: "/compress-pdf-file", splitPdf: "/split", wordToPdf: "/api/word-to-pdf", pdfToWord: "/api/pdf-to-word" };
const JPEG = "image/jpeg";
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const photo = (width, height, quality = 92) =>
  sharp({ create: { width, height, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg({ quality }).toBuffer();

const EXTRA = {
  "image:compress-12MP-jpeg (phone)": { build: () => photo(4000, 3000), route: "/compress-image", mime: JPEG, name: "phone.jpg", fields: { quality: "70" }, expect: "ok" },
  "image:compress-24MP-jpeg": { build: () => photo(6000, 4000), route: "/compress-image", mime: JPEG, name: "big.jpg", fields: { quality: "70" }, expect: "safe" },
  "image:resize-24MP-jpeg": { build: () => photo(6000, 4000), route: "/resize-image", mime: JPEG, name: "big.jpg", fields: { width: "1200" }, expect: "ok" },
  "image:10-photos-to-pdf": {
    build: async () => { const one = await photo(3000, 2000, 85); return Array.from({ length: 10 }, () => one); },
    route: "/convert", mime: JPEG, name: "photo.jpg", field: "files", expect: "ok"
  },
  "image:20-photos-to-pdf": {
    build: async () => { const one = await photo(3000, 2000, 85); return Array.from({ length: 20 }, () => one); },
    route: "/convert", mime: JPEG, name: "photo.jpg", field: "files", expect: "safe"
  },
  "merge:20-pdfs": {
    build: async () => { const one = await f.pdfThreePhotos(); return Array.from({ length: 20 }, () => one); },
    route: "/merge", mime: PDF, name: "part.pdf", field: "files", expect: "safe"
  }
};

const NAMES = [...Object.keys(CASES), ...Object.keys(EXTRA)];
const specFor = name => (CASES[name] ? { ...CASES[name], route: ROUTES[CASES[name].tool], fields: CASES[name].options } : EXTRA[name]);
const fileBase = (dir, name) => path.join(dir, name.replace(/[^a-z0-9]+/gi, "_"));

async function build(dir, names = NAMES) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    if (fs.existsSync(`${fileBase(dir, name)}.json`)) continue;
    const input = await specFor(name).build();
    const list = Array.isArray(input) ? input : [input];
    list.forEach((data, i) => fs.writeFileSync(`${fileBase(dir, name)}.${i}.bin`, data));
    fs.writeFileSync(`${fileBase(dir, name)}.json`, JSON.stringify({ count: list.length }));
  }
  const extras = { "burst.bin": () => f.textPdf(40), "warm-pdf.bin": () => f.textPdf(1), "warm-docx.bin": () => f.docxNormal() };
  for (const [file, make] of Object.entries(extras)) {
    if (!fs.existsSync(path.join(dir, file))) fs.writeFileSync(path.join(dir, file), await make());
  }
}

function load(dir, name) {
  const { count } = JSON.parse(fs.readFileSync(`${fileBase(dir, name)}.json`, "utf8"));
  const list = Array.from({ length: count }, (_, i) => fs.readFileSync(`${fileBase(dir, name)}.${i}.bin`));
  return count === 1 ? list[0] : list;
}

module.exports = { NAMES, EXTRA, specFor, build, load, MIME: { PDF, DOCX, JPEG } };

// CLI (separate process, so building big inputs never touches the server's memory):
//   node test/memory/freePlanCases.js <dir> [case,...]
if (require.main === module) {
  const [dir, only] = process.argv.slice(2);
  build(dir, only ? only.split(",") : NAMES).then(() => process.exit(0), err => { console.error(err); process.exit(1); });
}
