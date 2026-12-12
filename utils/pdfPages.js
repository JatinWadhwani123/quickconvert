const { badRequest } = require("./httpError");

const MAX_SELECTION_LENGTH = 500;
const MAX_PARTS = 200;

// Parses "1,3-5" into groups of zero-based page indexes.
// Every bound is validated against totalPages BEFORE expansion, so an input like
// "1-30000000" is rejected immediately instead of looping millions of times.
function parsePageGroups(selection, totalPages) {
  const raw = String(selection ?? "").replace(/\s+/g, "");
  if (!raw) throw badRequest("Enter the pages to use, for example 1,3-5.", "PAGE_RANGE_REQUIRED");
  if (raw.length > MAX_SELECTION_LENGTH) throw badRequest("Page selection is too long.", "INVALID_PAGE_RANGE");

  const parts = raw.split(",").filter(Boolean);
  if (parts.length > MAX_PARTS) throw badRequest(`Use at most ${MAX_PARTS} page ranges.`, "INVALID_PAGE_RANGE");

  return parts.map(part => {
    const match = part.match(/^(\d{1,9})(?:-(\d{1,9}))?$/);
    if (!match) throw badRequest("Use page numbers like 1,3-5.", "INVALID_PAGE_RANGE");

    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);

    if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
      throw badRequest(`Page selection must be between 1 and ${totalPages}.`, "PAGE_OUT_OF_RANGE");
    }
    if (start > end) throw badRequest("Page range start must be before the end.", "INVALID_PAGE_RANGE");

    const pages = [];
    for (let page = start; page <= end; page += 1) pages.push(page - 1);
    return { label: start === end ? String(start) : `${start}-${end}`, pages };
  });
}

// Flat, de-duplicated, sorted list (used by "extract pages").
function parsePageSelection(selection, totalPages) {
  const unique = new Set();
  for (const group of parsePageGroups(selection, totalPages)) group.pages.forEach(page => unique.add(page));
  return [...unique].sort((a, b) => a - b);
}

module.exports = {
  parsePageGroups,
  parsePageSelection
};
