#!/usr/bin/env node
// Review aid for the study: renders what a reader sees around each finding, to judge by eye whether
// it is a redaction box (and not, say, a dark design element). It renders pixels only; it never
// extracts text. Output goes to study/private/crops/, which is gitignored and never published.
//
//   node study/inspect.mjs [study/private/documents-<seed>-<n>.jsonl]          crops around findings
//   node study/inspect.mjs --boxes [study/private/documents-<seed>-<n>.jsonl]  contact sheets of the
//     redaction-like boxes (up to 4 per filing), to check that what the study counts as a box is one
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { analyzeDocument, analyzePage, openPdf } from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRIVATE = path.join(HERE, "private");
const OUT = path.join(PRIVATE, "crops");
const BUCKET = "https://com-courtlistener-storage.s3.amazonaws.com";
const KINDS = new Set(["box-over-text", "image-over-text", "annotation-over-text", "unapplied-redaction", "invisible-text-on-dark", "text-matches-dark-background"]);

const boxesMode = process.argv.includes("--boxes");
const args = process.argv.slice(2).filter((a) => a !== "--boxes");
const file =
  args[0] ??
  path.join(PRIVATE, readdirSync(PRIVATE).filter((f) => /^documents-\d+-\d+\.jsonl$/.test(f)).sort((a, b) => Number(b.split("-")[2].split(".")[0]) - Number(a.split("-")[2].split(".")[0]))[0]);
const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
mkdirSync(OUT, { recursive: true });

const cached = (url) => {
  const h = createHash("sha1").update(url).digest("hex");
  const f = path.join(HERE, "cache", h.slice(0, 2), h);
  return existsSync(f) ? readFileSync(f) : null;
};

/** Render a page at `scale` and return the canvas region around `bbox` (PDF points), padded by `pad`. */
async function renderCrop(page, bbox, pad, scale = 2) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, annotationMode: 1 }).promise;
  const [a, b, c, d, e, g] = viewport.transform;
  const to = (x, y) => [a * x + c * y + e, b * x + d * y + g];
  const [x0, y0] = to(bbox[0] - pad, bbox[1] - pad);
  const [x1, y1] = to(bbox[2] + pad, bbox[3] + pad);
  const left = Math.max(0, Math.floor(Math.min(x0, x1)));
  const top = Math.max(0, Math.floor(Math.min(y0, y1)));
  const w = Math.max(1, Math.min(canvas.width - left, Math.ceil(Math.abs(x1 - x0))));
  const h = Math.max(1, Math.min(canvas.height - top, Math.ceil(Math.abs(y1 - y0))));
  const crop = createCanvas(w, h);
  crop.getContext("2d").drawImage(canvas, left, top, w, h, 0, 0, w, h);
  return crop;
}

if (boxesMode) {
  // Contact sheets: 3 x 4 tiles of 400 x 220 px, each labelled with its tile number only.
  const TW = 400, TH = 220, COLS = 3, ROWS = 4;
  const tiles = [];
  for (const [docIndex, row] of rows.entries()) {
    if (!row.stats?.redactionLikeBoxes) continue;
    const bytes = cached(`${BUCKET}/${row.key.split("/").map(encodeURIComponent).join("/")}`);
    if (!bytes) continue;
    const { doc, close } = await openPdf(bytes);
    try {
      let optionalContentConfig = null;
      try { optionalContentConfig = await doc.getOptionalContentConfig(); } catch { /* none */ }
      let taken = 0;
      for (let p = 1; p <= Math.min(doc.numPages, 150) && taken < 4; p++) {
        const page = await doc.getPage(p);
        const r = await analyzePage(page, { listBoxes: true, optionalContentConfig });
        for (const box of r.stats.redactionLikeBoxRects ?? []) {
          if (taken >= 4) break;
          taken++;
          tiles.push({ canvas: await renderCrop(page, box, 40, 1.5), doc: docIndex, page: p, box });
        }
        page.cleanup();
      }
    } finally {
      await close();
    }
  }
  const dir = path.join(OUT, "boxes");
  mkdirSync(dir, { recursive: true });
  for (let s = 0; s * COLS * ROWS < tiles.length; s++) {
    const sheet = createCanvas(COLS * TW, ROWS * TH);
    const ctx = sheet.getContext("2d");
    ctx.fillStyle = "#888";
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    for (let t = 0; t < COLS * ROWS; t++) {
      const tile = tiles[s * COLS * ROWS + t];
      if (!tile) break;
      const x = (t % COLS) * TW, y = Math.floor(t / COLS) * TH;
      const k = Math.min((TW - 4) / tile.canvas.width, (TH - 22) / tile.canvas.height, 1);
      ctx.fillStyle = "#fff";
      ctx.fillRect(x + 2, y + 2, TW - 4, TH - 4);
      ctx.drawImage(tile.canvas, x + 2, y + 20, tile.canvas.width * k, tile.canvas.height * k);
      ctx.fillStyle = "#c00";
      ctx.font = "13px sans-serif";
      ctx.fillText(`#${s * COLS * ROWS + t + 1}  doc ${tile.doc}  p${tile.page}`, x + 6, y + 15);
    }
    writeFileSync(path.join(dir, `sheet-${String(s + 1).padStart(2, "0")}.png`), sheet.toBuffer("image/png"));
  }
  writeFileSync(path.join(dir, "index.json"), JSON.stringify(tiles.map(({ doc, page, box }, i) => ({ tile: i + 1, doc, page, box })), null, 1));
  console.error(`${tiles.length} boxes on ${Math.ceil(tiles.length / (COLS * ROWS))} sheets in ${path.relative(process.cwd(), dir)}`);
  process.exit(0);
}

let n = 0;
const index = [];
for (const [docIndex, row] of rows.entries()) {
  if (!row.findings?.some((f) => KINDS.has(f.kind))) continue;
  const bytes = cached(`${BUCKET}/${row.key.split("/").map(encodeURIComponent).join("/")}`);
  if (!bytes) continue;
  const { doc, close } = await openPdf(bytes);
  try {
    const r = await analyzeDocument(doc, { maxPages: 150 }); // no text requested
    for (const f of r.findings.filter((x) => KINDS.has(x.kind))) {
      const page = await doc.getPage(f.page);
      const crop = await renderCrop(page, f.bbox, 60);
      const name = `${String(++n).padStart(3, "0")}.png`;
      writeFileSync(path.join(OUT, name), crop.toBuffer("image/png"));
      index.push({ crop: name, doc: docIndex, page: f.page, kind: f.kind, chars: f.chars, cover: f.cover });
      page.cleanup();
    }
  } finally {
    await close();
  }
}
writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 1));
console.error(`${n} crops in ${path.relative(process.cwd(), OUT)}`);
