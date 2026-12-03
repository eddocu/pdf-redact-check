// Node entry point: open a PDF with pdf.js and run the detector over every page.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { analyzeDocument, analyzePage, DEFAULT_OPTIONS, KINDS, KIND_DESCRIPTIONS } from "./detect.js";

export { analyzeDocument, analyzePage, DEFAULT_OPTIONS, KINDS, KIND_DESCRIPTIONS };

const require = createRequire(import.meta.url);
const pdfjsDir = path.dirname(require.resolve("pdfjs-dist/package.json"));
const asset = (dir) => path.join(pdfjsDir, dir) + path.sep;

let pdfjs;
async function loadPdfjs() {
  pdfjs ??= await import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjs;
}

/**
 * Open a PDF with pdf.js, set up for checking (no fonts loaded, no canvas, no network).
 * @param {string | Uint8Array | ArrayBuffer} input  a file path or the file's bytes
 * @returns {Promise<{doc: object, close: () => Promise<void>}>}
 */
export async function openPdf(input, { password } = {}) {
  const lib = await loadPdfjs();
  const data = typeof input === "string" ? new Uint8Array(await readFile(input)) : new Uint8Array(input);
  const task = lib.getDocument({
    data,
    password,
    standardFontDataUrl: asset("standard_fonts"),
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    wasmUrl: asset("wasm"),
    iccUrl: asset("iccs"),
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    return { doc: await task.promise, close: () => task.destroy() };
  } catch (err) {
    await task.destroy();
    throw err;
  }
}

/**
 * Check one PDF.
 * @param {string | Uint8Array | ArrayBuffer} input  a file path or the file's bytes
 * @param {object} [options]  see DEFAULT_OPTIONS, plus `password`
 * @returns {Promise<{pages: number, pagesChecked: number, findings: object[], stats: object}>}
 */
export async function checkPdf(input, options = {}) {
  const { doc, close } = await openPdf(input, options);
  try {
    return await analyzeDocument(doc, options);
  } finally {
    await close();
  }
}
