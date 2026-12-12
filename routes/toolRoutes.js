const express = require("express");

const env = require("../config/env");
const { createUpload, validateUploadedFiles } = require("../middleware/upload");
const { uploadLimiter } = require("../middleware/rateLimiters");
const { toolHandler } = require("../services/fileToolsService");

const router = express.Router();

const imageUpload = createUpload("image");
const pdfUpload = createUpload("pdf");
const wordUpload = createUpload("word");

// Accept either "file" (one) or "files" (many) for multi-image endpoints.
const imageFiles = imageUpload.fields([{ name: "file", maxCount: 1 }, { name: "files", maxCount: env.MAX_UPLOAD_FILES }]);

// The upload limits, in bytes, exactly as middleware/upload.js enforces them, so the
// browser can refuse an oversized selection before sending anything. The server still
// enforces them on every upload. Behind the app-wide globalLimiter (app.js), like the
// other read-only API routes.
router.get("/api/limits", (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({
    maxFileBytes: env.maxUploadBytes,
    maxTotalBytes: env.maxTotalUploadBytes,
    maxFiles: env.MAX_UPLOAD_FILES
  });
});

router.post("/convert", uploadLimiter, imageFiles, validateUploadedFiles("image"), toolHandler("imagesToPdf"));

router.post(["/compress", "/compress-image"], uploadLimiter, imageUpload.single("file"),
  validateUploadedFiles("image", { max: 1 }), toolHandler("compressImage"));

router.post("/resize-image", uploadLimiter, imageUpload.single("file"),
  validateUploadedFiles("image", { max: 1 }), toolHandler("resizeImage"));

router.post("/compress-pdf-file", uploadLimiter, pdfUpload.single("file"),
  validateUploadedFiles("pdf", { max: 1 }), toolHandler("compressPdf"));

router.post("/merge", uploadLimiter, pdfUpload.array("files", env.MAX_UPLOAD_FILES),
  validateUploadedFiles("pdf", { min: 2 }), toolHandler("mergePdf"));

router.post("/split", uploadLimiter, pdfUpload.single("file"),
  validateUploadedFiles("pdf", { max: 1 }), toolHandler("splitPdf"));

router.post("/api/pdf-to-word", uploadLimiter, pdfUpload.single("file"),
  validateUploadedFiles("pdf", { max: 1 }), toolHandler("pdfToWord"));

router.post("/api/word-to-pdf", uploadLimiter, wordUpload.single("file"),
  validateUploadedFiles("word", { max: 1 }), toolHandler("wordToPdf"));

module.exports = router;
