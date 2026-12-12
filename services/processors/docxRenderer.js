// Lays out the semantic HTML that mammoth produces from a DOCX onto PDF pages.
// Used when LibreOffice is not installed. It keeps headings, bold/italic/underline,
// lists, tables, line breaks and images; it does not reproduce exact Word layout.

const fs = require("fs");
const path = require("path");

globalThis.regeneratorRuntime ||= require("regenerator-runtime");
const fontkit = require("@pdf-lib/fontkit");
const sharp = require("sharp");
const { PDFDocument, rgb } = require("pdf-lib");

const { HttpError } = require("../../utils/httpError");

const FONT_DIR = path.join(__dirname, "..", "..", "assets", "fonts");
const FONT_FILES = {
  latin: {
    regular: "NotoSans-Regular.ttf",
    bold: "NotoSans-Bold.ttf",
    italic: "NotoSans-Italic.ttf",
    boldItalic: "NotoSans-BoldItalic.ttf"
  },
  deva: {
    regular: "NotoSansDevanagari-Regular.ttf",
    bold: "NotoSansDevanagari-Bold.ttf"
  }
};

const fontBytes = {};
const fontkitFonts = {};
function readFont(file) {
  fontBytes[file] ||= fs.readFileSync(path.join(FONT_DIR, file));
  return fontBytes[file];
}
function glyphChecker(file) {
  fontkitFonts[file] ||= fontkit.create(readFont(file));
  return fontkitFonts[file];
}

const PAGE = { width: 595.28, height: 841.89, margin: 56 };

// Resource limits. An embedded picture is measured from its header before it is
// decoded; anything larger than maxSide is downscaled by sharp (which streams the
// decode), so pdf-lib never has to inflate a 10000×10000 PNG into raw pixels.
const LIMITS = {
  imageInputPixels: 100_000_000, // larger pictures are skipped…
  jpegInputPixels: 268_402_689,  // …except JPEG, which libjpeg shrinks while decoding
  imageTotalPixels: 800_000_000, // all pictures in one document
  imageMaxSide: 2000,            // ≈ 300 dpi across a full A4 text column
  directPngPixels: 4_000_000,    // small PNGs are embedded without re-encoding
  maxDepth: 100,                 // HTML nesting
  maxPages: 3000
};
const BLOCK_STYLE = {
  p: { size: 11, before: 0, after: 7 },
  h1: { size: 22, before: 12, after: 8, bold: true },
  h2: { size: 18, before: 11, after: 6, bold: true },
  h3: { size: 15, before: 10, after: 5, bold: true },
  h4: { size: 13, before: 8, after: 4, bold: true },
  h5: { size: 12, before: 8, after: 4, bold: true },
  h6: { size: 11, before: 8, after: 4, bold: true }
};

/* ----------------------------------------------------------- HTML parsing */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

const VOID = new Set(["br", "img", "hr"]);

function parseHtml(html) {
  const root = { tag: "root", children: [] };
  const stack = [root];
  const re = /<(\/?)([a-zA-Z0-9]+)([^>]*?)(\/?)>|([^<]+)/g;
  let match;
  while ((match = re.exec(html))) {
    const [, closing, rawTag, attrText, selfClosing, text] = match;
    const parent = stack[stack.length - 1];
    if (text !== undefined) {
      parent.children.push({ text: decodeEntities(text) });
      continue;
    }
    const tag = rawTag.toLowerCase();
    if (closing) {
      const index = stack.map(node => node.tag).lastIndexOf(tag);
      if (index > 0) stack.length = index;
      continue;
    }
    const attrs = {};
    for (const attr of attrText.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[attr[1].toLowerCase()] = decodeEntities(attr[2]);
    const node = { tag, attrs, children: [] };
    parent.children.push(node);
    // Deeper nesting than any real document is flattened instead of recursed into.
    if (!VOID.has(tag) && !selfClosing && stack.length < LIMITS.maxDepth) stack.push(node);
  }
  return root;
}

/* --------------------------------------------------------------- renderer */

class Renderer {
  constructor(pdfDoc, fonts, images = new Map()) {
    this.pdf = pdfDoc;
    this.fonts = fonts;
    this.images = images;        // "qcimg:N" → { buffer, contentType } from mammoth
    this.imageCache = new Map(); // src → embedded image (or null when skipped)
    this.imagePixels = 0;
    this.replacedChars = 0;
    this.skippedImages = 0;      // formats we cannot draw (EMF/WMF…)
    this.largeImages = 0;        // over the size or per-document budgets
    this.page = null;
    this.y = 0;
    this.newPage();
  }

  get contentWidth() {
    return PAGE.width - PAGE.margin * 2;
  }

  newPage() {
    if (this.pdf.getPageCount() >= LIMITS.maxPages) {
      throw new HttpError(422, `This document would be longer than ${LIMITS.maxPages} pages. Split it into smaller documents and try again.`, "DOCX_TOO_LONG");
    }
    this.page = this.pdf.addPage([PAGE.width, PAGE.height]);
    this.y = PAGE.height - PAGE.margin;
  }

  ensureSpace(height) {
    if (this.y - height < PAGE.margin) this.newPage();
  }

  fontFor(script, style) {
    if (script === "deva") return style.bold ? this.fonts.deva.bold : this.fonts.deva.regular;
    if (style.bold && style.italic) return this.fonts.latin.boldItalic;
    if (style.bold) return this.fonts.latin.bold;
    if (style.italic) return this.fonts.latin.italic;
    return this.fonts.latin.regular;
  }

  // Splits text into segments per supporting font; characters no font can draw are replaced.
  segment(text, style) {
    const latin = glyphChecker(FONT_FILES.latin.regular);
    const deva = glyphChecker(FONT_FILES.deva.regular);
    const segments = [];
    let current = null;
    for (const char of text) {
      const cp = char.codePointAt(0);
      let script;
      let out = char;
      if (/\s/.test(char)) {
        script = current?.script || "latin";
        out = " ";
      } else if (cp >= 0x0900 && cp <= 0x097f && deva.hasGlyphForCodePoint(cp)) {
        script = "deva";
      } else if (latin.hasGlyphForCodePoint(cp)) {
        script = "latin";
      } else if (deva.hasGlyphForCodePoint(cp)) {
        script = "deva";
      } else if (/[​-‏⁠﻿️]/.test(char)) {
        continue; // invisible formatting characters
      } else {
        script = "latin";
        out = "?";
        this.replacedChars += 1;
      }
      if (!current || current.script !== script) {
        current = { script, text: "" };
        segments.push(current);
      }
      current.text += out;
    }
    return segments.map(seg => ({ ...seg, font: this.fontFor(seg.script, style) }));
  }

  // Lays out inline runs into wrapped lines and draws them.
  drawRuns(runs, { size, indent = 0, width = this.contentWidth, x0 = PAGE.margin, dryRun = false, startY } = {}) {
    const lineHeight = size * 1.4;
    const maxWidth = width - indent;
    const words = [];

    for (const run of runs) {
      if (run.br) {
        words.push({ br: true });
        continue;
      }
      const pieces = run.text.split(/(\s+)/);
      for (const piece of pieces) {
        if (!piece) continue;
        const segments = this.segment(piece, run).map(seg => ({
          ...seg,
          style: run,
          width: seg.font.widthOfTextAtSize(seg.text, size)
        }));
        words.push({ space: /^\s+$/.test(piece), segments, width: segments.reduce((sum, seg) => sum + seg.width, 0) });
      }
    }

    // Break over-long words (URLs etc.) by grapheme so nothing runs off the page.
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const fitted = [];
    for (const word of words) {
      if (word.br || word.space || word.width <= maxWidth) {
        fitted.push(word);
        continue;
      }
      let chunk = { segments: [], width: 0 };
      for (const seg of word.segments) {
        for (const { segment: g } of segmenter.segment(seg.text)) {
          const w = seg.font.widthOfTextAtSize(g, size);
          if (chunk.width + w > maxWidth && chunk.width > 0) {
            fitted.push(chunk);
            chunk = { segments: [], width: 0 };
          }
          const last = chunk.segments[chunk.segments.length - 1];
          if (last && last.font === seg.font && last.style === seg.style) {
            last.text += g;
            last.width += w;
          } else {
            chunk.segments.push({ ...seg, text: g, width: w });
          }
          chunk.width += w;
        }
      }
      if (chunk.segments.length) fitted.push(chunk);
    }

    const lines = [];
    let line = { words: [], width: 0 };
    for (const word of fitted) {
      if (word.br) {
        lines.push(line);
        line = { words: [], width: 0 };
        continue;
      }
      if (word.space && !line.words.length) continue;
      if (!word.space && line.width + word.width > maxWidth && line.words.length) {
        while (line.words.length && line.words[line.words.length - 1].space) line.width -= line.words.pop().width;
        lines.push(line);
        line = { words: [], width: 0 };
      }
      line.words.push(word);
      line.width += word.width;
    }
    if (line.words.length) lines.push(line);

    if (dryRun) return lines.length * lineHeight;

    let y = startY ?? this.y;
    for (const current of lines) {
      if (startY === undefined) {
        if (this.y - lineHeight < PAGE.margin) this.newPage();
        y = this.y;
      }
      let x = x0 + indent;
      const baseline = y - size;
      for (const word of current.words) {
        for (const seg of word.segments) {
          if (!word.space) {
            const color = seg.style.link ? rgb(0.05, 0.3, 0.75) : rgb(0.1, 0.1, 0.12);
            this.page.drawText(seg.text, { x, y: baseline, size, font: seg.font, color });
            if (seg.style.underline || seg.style.link) {
              this.page.drawLine({ start: { x, y: baseline - 1.5 }, end: { x: x + seg.width, y: baseline - 1.5 }, thickness: 0.6, color });
            }
            if (seg.style.strike) {
              this.page.drawLine({ start: { x, y: baseline + size * 0.3 }, end: { x: x + seg.width, y: baseline + size * 0.3 }, thickness: 0.6, color });
            }
          }
          x += seg.width;
        }
      }
      if (startY === undefined) this.y -= lineHeight;
      else y -= lineHeight;
    }
    return lines.length * lineHeight;
  }

  // Returns bytes pdf-lib can embed cheaply, or a reason the picture was skipped.
  async prepareImage(buffer) {
    let meta;
    try {
      meta = await sharp(buffer).metadata(); // header only: no pixel decoding
    } catch {
      return { skip: "format" };
    }
    const { width, height, format } = meta;
    if (!width || !height) return { skip: "format" };
    const pixels = width * height;
    const inputLimit = format === "jpeg" ? LIMITS.jpegInputPixels : LIMITS.imageInputPixels;
    if (pixels > inputLimit) return { skip: "large" };
    if (this.imagePixels + pixels > LIMITS.imageTotalPixels) return { skip: "large" };
    this.imagePixels += pixels;

    const fits = Math.max(width, height) <= LIMITS.imageMaxSide;
    if (format === "jpeg" && fits) return { kind: "jpg", bytes: buffer, width, height };
    if (format === "png" && fits && pixels <= LIMITS.directPngPixels) return { kind: "png", bytes: buffer, width, height };

    const pipeline = sharp(buffer, { limitInputPixels: inputLimit, sequentialRead: true })
      .resize({ width: LIMITS.imageMaxSide, height: LIMITS.imageMaxSide, fit: "inside", withoutEnlargement: true });
    // Keep transparency (PNG); everything opaque becomes a compact JPEG.
    const bytes = meta.hasAlpha ? await pipeline.png().toBuffer() : await pipeline.jpeg({ quality: 85 }).toBuffer();
    return { kind: meta.hasAlpha ? "png" : "jpg", bytes, width, height };
  }

  async loadImage(src) {
    if (this.imageCache.has(src)) return this.imageCache.get(src);
    let entry = null;
    let buffer = null;
    if (src.startsWith("qcimg:")) {
      buffer = this.images.get(src)?.buffer || null;
    } else {
      const match = src.match(/^data:([^;]+);base64,(.+)$/);
      if (match) buffer = Buffer.from(match[2], "base64");
    }
    if (!src) {
      this.largeImages += 1; // dropped by the per-document image limits
    } else if (!buffer) {
      this.skippedImages += 1;
    } else {
      try {
        const prepared = await this.prepareImage(buffer);
        if (prepared.skip === "large") this.largeImages += 1;
        else if (prepared.skip) this.skippedImages += 1;
        else {
          const image = prepared.kind === "png" ? await this.pdf.embedPng(prepared.bytes) : await this.pdf.embedJpg(prepared.bytes);
          entry = { image, width: prepared.width, height: prepared.height };
        }
      } catch {
        this.skippedImages += 1; // EMF/WMF and other formats sharp cannot decode
      }
    }
    this.imageCache.set(src, entry);
    return entry;
  }

  async drawImage(node, maxWidth = this.contentWidth) {
    const entry = await this.loadImage(node.attrs?.src || "");
    if (!entry) return;
    // Size from the original pixel dimensions (96 dpi), even when downscaled.
    const maxHeight = PAGE.height - PAGE.margin * 2;
    const scale = Math.min(1, maxWidth / (entry.width * 0.75), maxHeight / (entry.height * 0.75));
    const width = entry.width * 0.75 * scale;
    const height = entry.height * 0.75 * scale;
    this.ensureSpace(height + 4);
    this.page.drawImage(entry.image, { x: PAGE.margin, y: this.y - height, width, height });
    this.y -= height + 6;
  }
}

function collectRuns(node, style = {}, out = [], images = []) {
  for (const child of node.children || []) {
    if (child.text !== undefined) {
      out.push({ ...style, text: child.text.replace(/\s+/g, " ") });
      continue;
    }
    const s = { ...style };
    switch (child.tag) {
      case "strong": case "b": s.bold = true; break;
      case "em": case "i": s.italic = true; break;
      case "u": s.underline = true; break;
      case "s": case "del": case "strike": s.strike = true; break;
      case "a": s.link = Boolean(child.attrs?.href); break;
      case "br": out.push({ br: true }); continue;
      case "img": images.push(child); continue;
      default: break;
    }
    collectRuns(child, s, out, images);
  }
  return { runs: out, images };
}

async function renderBlocks(renderer, nodes, context = {}) {
  for (const node of nodes) {
    if (node.text !== undefined) {
      if (node.text.trim()) {
        renderer.drawRuns([{ text: node.text }], { size: 11, indent: context.indent || 0 });
      }
      continue;
    }
    const tag = node.tag;
    if (BLOCK_STYLE[tag]) {
      const style = BLOCK_STYLE[tag];
      const { runs, images } = collectRuns(node, { bold: style.bold });
      const hasText = runs.some(run => run.br || run.text.trim());
      if (hasText) {
        renderer.y -= renderer.y < PAGE.height - PAGE.margin ? style.before : 0;
        renderer.ensureSpace(style.size * 1.4 * 2); // keep headings with following line
        renderer.drawRuns(runs, { size: style.size, indent: context.indent || 0 });
      }
      for (const image of images) await renderer.drawImage(image);
      renderer.y -= hasText ? style.after : 0;
    } else if (tag === "ul" || tag === "ol") {
      let counter = 0;
      for (const li of node.children.filter(child => child.tag === "li")) {
        counter += 1;
        const indent = (context.indent || 0) + 18;
        const nested = li.children.filter(child => child.tag === "ul" || child.tag === "ol");
        const inline = { ...li, children: li.children.filter(child => !nested.includes(child)) };
        const { runs, images } = collectRuns(inline);
        const marker = tag === "ol" ? `${counter}. ` : "• ";
        renderer.drawRuns([{ text: marker }, ...runs], { size: 11, indent });
        for (const image of images) await renderer.drawImage(image);
        renderer.y -= 3;
        if (nested.length) await renderBlocks(renderer, nested, { indent });
      }
      renderer.y -= 4;
    } else if (tag === "table") {
      await renderTable(renderer, node);
    } else if (tag === "img") {
      await renderer.drawImage(node);
    } else if (tag === "hr") {
      renderer.ensureSpace(12);
      renderer.page.drawLine({ start: { x: PAGE.margin, y: renderer.y - 6 }, end: { x: PAGE.width - PAGE.margin, y: renderer.y - 6 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
      renderer.y -= 12;
    } else {
      await renderBlocks(renderer, node.children || [], context);
    }
  }
}

function tableRows(table) {
  const rows = [];
  const walk = node => {
    for (const child of node.children || []) {
      if (child.tag === "tr") rows.push(child.children.filter(cell => cell.tag === "td" || cell.tag === "th"));
      else if (child.tag) walk(child);
    }
  };
  walk(table);
  return rows.filter(row => row.length);
}

async function renderTable(renderer, table) {
  const rows = tableRows(table);
  if (!rows.length) return;
  const columns = Math.max(...rows.map(row => row.reduce((sum, cell) => sum + (Number(cell.attrs?.colspan) || 1), 0)));
  const colWidth = renderer.contentWidth / columns;
  const pad = 4;
  const size = 10;

  for (const row of rows) {
    const cells = [];
    let col = 0;
    for (const cell of row) {
      const span = Math.min(Number(cell.attrs?.colspan) || 1, columns - col);
      const { runs } = collectRuns(cell, { bold: cell.tag === "th" });
      const current = runs;
      const width = colWidth * span;
      const height = renderer.drawRuns(current, { size, width: width - pad * 2, dryRun: true });
      cells.push({ x: PAGE.margin + col * colWidth, width, runs: current, height });
      col += span;
    }
    const maxPageHeight = PAGE.height - PAGE.margin * 2;
    const rowHeight = Math.min(Math.max(...cells.map(cell => cell.height), size * 1.4) + pad * 2, maxPageHeight);
    renderer.ensureSpace(rowHeight);
    const top = renderer.y;
    for (const cell of cells) {
      renderer.page.drawRectangle({
        x: cell.x, y: top - rowHeight, width: cell.width, height: rowHeight,
        borderColor: rgb(0.6, 0.6, 0.65), borderWidth: 0.5
      });
      renderer.drawRuns(cell.runs, { size, width: cell.width - pad * 2, x0: cell.x + pad, startY: top - pad });
    }
    renderer.y = top - rowHeight;
  }
  renderer.y -= 8;
}

async function renderHtmlToPdf(html, { images } = {}) {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const embed = file => pdfDoc.embedFont(readFont(file), { subset: true });
  const fonts = {
    latin: {
      regular: await embed(FONT_FILES.latin.regular),
      bold: await embed(FONT_FILES.latin.bold),
      italic: await embed(FONT_FILES.latin.italic),
      boldItalic: await embed(FONT_FILES.latin.boldItalic)
    },
    deva: {
      regular: await embed(FONT_FILES.deva.regular),
      bold: await embed(FONT_FILES.deva.bold)
    }
  };

  const renderer = new Renderer(pdfDoc, fonts, images);
  await renderBlocks(renderer, parseHtml(html).children);
  pdfDoc.setProducer("QuickConvert");
  const bytes = await pdfDoc.save({ useObjectStreams: true });
  return {
    bytes,
    replacedChars: renderer.replacedChars,
    skippedImages: renderer.skippedImages,
    largeImages: renderer.largeImages
  };
}

module.exports = { renderHtmlToPdf, parseHtml, LIMITS };
