#!/usr/bin/env node
// The fake redaction study: how often do public US federal court filings still hold text under
// their black boxes?
//
//   node study/run.mjs [--n 1000] [--seed 20261204] [--offline]
//
// 1. Lists the federal courts in the RECAP archive (Free Law Project's public bucket of PACER filings).
// 2. Draws a fixed-seed sample: a random court, a random position in that court's case numbers, the
//    first case after it, one random PDF from that case. One document per case.
// 3. Downloads each PDF once, politely (robots.txt, an honest user agent, one request a second), into
//    study/cache/. Every response is cached by URL, so a rerun makes no requests and gives the same numbers.
// 4. Runs pdf-redact-check over each document and writes study/results.json: counts and rates only.
//
// Hidden text never leaves memory: each finding's text is reduced to how many of its characters are
// digits and letters, then dropped. Nothing here writes, prints or keeps recovered text. Which
// documents were sampled and what each one showed stay in study/private/ (gitignored), because a list
// of leaking filings is itself a disclosure.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeDocument, openPdf } from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, "cache");
const PRIVATE = path.join(HERE, "private");
// The published numbers come from the default sample size; other sizes (pilots) write next to the manifest.
const RESULTS_FOR = (n, defaultN) => (n === defaultN ? path.join(HERE, "results.json") : path.join(PRIVATE, `results-${n}.json`));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const DEFAULT_N = 1000;
const CONFIG = {
  n: Number(arg("--n", DEFAULT_N)),
  seed: Number(arg("--seed", 20261204)),
  offline: args.includes("--offline"),
  bucket: "https://com-courtlistener-storage.s3.amazonaws.com",
  userAgent: "pdf-redact-check-study/0.1 (research; aggregate counts only)",
  minIntervalMs: 1000,
  maxBytes: 40e6,
  maxPages: 150,
  listingSize: 100,
};
const require = createRequire(import.meta.url);
const TOOL_VERSION = require("../package.json").version;
const PDFJS_VERSION = require("pdfjs-dist/package.json").version;

const log = (msg) => process.stderr.write(`${msg}\n`);

// --- polite, cached HTTP --------------------------------------------------------------------------

const sha1 = (s) => createHash("sha1").update(s).digest("hex");
let lastRequestAt = 0;
let requests = 0;

/** GET a URL once. Returns { status, body: Buffer | null }; 2xx bodies and 403/404 answers are cached. */
async function get(url) {
  const h = sha1(url);
  const file = path.join(CACHE, h.slice(0, 2), h);
  if (existsSync(file)) return { status: 200, body: readFileSync(file) };
  if (existsSync(`${file}.404`)) return { status: 404, body: null };
  if (existsSync(`${file}.403`)) return { status: 403, body: null };
  if (CONFIG.offline) throw new Error("not in the cache and --offline was given");
  if (!robotsAllow(url)) throw new Error("robots.txt disallows this URL");
  for (let attempt = 0; ; attempt++) {
    const wait = lastRequestAt + CONFIG.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    requests++;
    let res;
    try {
      res = await fetch(url, { headers: { "user-agent": CONFIG.userAgent }, signal: AbortSignal.timeout(180_000) });
    } catch (err) {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 5000 * 3 ** attempt));
        continue;
      }
      throw err;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    if (res.status === 404 || res.status === 403) {
      writeFileSync(`${file}.${res.status}`, "");
      return { status: res.status, body: null };
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 5000 * 3 ** attempt));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    writeFileSync(`${file}.part`, body);
    renameSync(`${file}.part`, file);
    return { status: 200, body };
  }
}

let robotsRules = null; // null until loaded; [] when everything is allowed
async function loadRobots() {
  const { status, body } = await get(`${CONFIG.bucket}/robots.txt`).catch(() => ({ status: 0, body: null }));
  robotsRules = [];
  if (status !== 200 || !body) return;
  let applies = false;
  for (const raw of body.toString("utf8").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const [field, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (/^user-agent$/i.test(field)) applies = value === "*" || CONFIG.userAgent.toLowerCase().startsWith(value.toLowerCase());
    else if (applies && /^disallow$/i.test(field) && value) robotsRules.push(value);
  }
}
function robotsAllow(url) {
  if (robotsRules === null) return url.endsWith("/robots.txt");
  const p = new URL(url).pathname;
  return !robotsRules.some((rule) => p.startsWith(rule));
}

// --- sampling -------------------------------------------------------------------------------------

/** mulberry32: a small, well-known seeded PRNG, so the same seed draws the same sample anywhere. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const listingUrl = (params) =>
  `${CONFIG.bucket}/?list-type=2&${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
const parseKeys = (xml) => [...xml.matchAll(/<Key>([^<]+)<\/Key>.*?<Size>(\d+)<\/Size>/gs)].map((m) => ({ key: m[1], size: Number(m[2]) }));

/** Federal courts only: district (…d), bankruptcy (…b) and the courts of appeals. */
function courtType(court) {
  if (/^ca(\d{1,2}|dc|fc)$/.test(court)) return "appellate";
  if (/^[a-z]{2,4}d$/.test(court)) return "district";
  if (/^[a-z]{2,4}b$/.test(court)) return "bankruptcy";
  return null;
}

async function listCourts() {
  const { body } = await get(listingUrl({ prefix: "recap/gov.uscourts.", delimiter: ".", "max-keys": 1000 }));
  const xml = body.toString("utf8");
  if (/<IsTruncated>true/.test(xml)) throw new Error("court listing is truncated");
  return [...xml.matchAll(/<Prefix>recap\/gov\.uscourts\.([^.<]+)\.<\/Prefix>/g)]
    .map((m) => m[1])
    .filter((c) => courtType(c))
    .sort();
}

// recap/gov.uscourts.nysd.500010/gov.uscourts.nysd.500010.104.0.pdf, or the older flat layout
// recap/gov.uscourts.akb.11266.255.0.pdf
const KEY = /^recap\/(?:gov\.uscourts\.[a-z0-9]+\.\d+\/)?gov\.uscourts\.([a-z0-9]+)\.(\d+)\.(\d+)\.(\d+)(_\d+)?\.pdf$/;

async function drawSample(courts) {
  const rand = prng(CONFIG.seed);
  const sample = [];
  const cases = new Set();
  let draws = 0;
  let misses = 0;
  while (sample.length < CONFIG.n) {
    if (draws > CONFIG.n * 10) throw new Error("too many empty draws; is the archive reachable?");
    draws++;
    // Three numbers per draw, always, so one draw's outcome never shifts the next draw.
    const court = courts[Math.floor(rand() * courts.length)];
    const position = String(1 + Math.floor(rand() * 9)) + String(Math.floor(rand() * 1e5)).padStart(5, "0");
    const pick = rand();
    const prefix = `recap/gov.uscourts.${court}.`;
    const { body } = await get(listingUrl({ prefix, "start-after": prefix + position, "max-keys": CONFIG.listingSize }));
    const keys = parseKeys(body.toString("utf8"))
      .map((k) => ({ ...k, m: KEY.exec(k.key) }))
      .filter((k) => k.m);
    const caseId = keys[0]?.m[2];
    const candidates = keys.filter((k) => k.m[2] === caseId && !k.m[5] && k.size > 0 && k.size <= CONFIG.maxBytes);
    if (!candidates.length || cases.has(`${court}.${caseId}`)) {
      misses++;
      continue;
    }
    cases.add(`${court}.${caseId}`);
    const chosen = candidates[Math.floor(pick * candidates.length)];
    sample.push({ key: chosen.key, court, bytes: chosen.size });
    if (sample.length % 50 === 0) log(`sample: ${sample.length}/${CONFIG.n} (${requests} requests so far)`);
  }
  return { sample, draws, misses };
}

// --- analysis -------------------------------------------------------------------------------------

const PRODUCERS = [
  ["Microsoft Word / Office", /microsoft|word/i],
  ["Adobe Acrobat / Distiller / PDF Library", /acrobat|distiller|adobe/i],
  ["macOS (Quartz)", /quartz|mac os|macos/i],
  ["WordPerfect", /wordperfect|corel/i],
  ["LibreOffice / OpenOffice", /libreoffice|openoffice/i],
  ["Nuance / Kofax / Tungsten Power PDF", /nuance|kofax|power ?pdf|tungsten|scansoft/i],
  ["iText", /itext/i],
  ["Ghostscript", /ghostscript|gpl/i],
  ["Foxit", /foxit/i],
  ["Nitro", /nitro/i],
  ["Bluebeam", /bluebeam/i],
  ["Chrome / Skia", /skia|chrome|chromium/i],
];
function producerFamily(info) {
  const s = `${info?.Producer ?? ""} ${info?.Creator ?? ""}`.trim();
  if (!s) return "unknown";
  for (const [name, re] of PRODUCERS) if (re.test(s)) return name;
  return "other";
}
function creationYear(info) {
  const m = /^(?:D:)?(\d{4})/.exec(info?.CreationDate ?? "");
  const y = m ? Number(m[1]) : NaN;
  return y >= 1993 && y <= 2026 ? y : null;
}

async function analyze(bytes) {
  const { doc, close } = await openPdf(bytes);
  try {
    let info = null;
    try {
      info = (await doc.getMetadata()).info;
    } catch { /* no metadata */ }
    // minChars 1: the study counts every finding, then applies its own LEAK_MIN_CHARS below.
    const r = await analyzeDocument(doc, { includeText: true, maxPages: CONFIG.maxPages, minChars: 1 });
    const findings = r.findings.map((f) => {
      const chars = [...(f.text ?? "")].filter((c) => c.trim());
      const reduced = {
        kind: f.kind,
        chars: f.chars,
        cover: f.cover.type,
        annotation: f.cover.annotation,
        digits: chars.filter((c) => /\p{Nd}/u.test(c)).length,
        letters: chars.filter((c) => /\p{L}/u.test(c)).length,
      };
      delete f.text; // the text goes no further than this line
      return reduced;
    });
    return {
      pages: r.pages,
      pagesChecked: r.pagesChecked,
      producer: producerFamily(info),
      year: creationYear(info),
      stats: r.stats,
      findings,
    };
  } finally {
    await close();
  }
}

// --- aggregation ----------------------------------------------------------------------------------

/** Wilson score interval, 95%. */
function rate(k, n) {
  if (!n) return { k, n, rate: null, ci95: null };
  const z = 1.959964;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  return { k, n, rate: r4(p), ci95: [r4(Math.max(0, c - h)), r4(Math.min(1, c + h))] };
}
const YEAR_BUCKETS = [
  ["before 2010", (y) => y < 2010],
  ["2010-2014", (y) => y < 2015],
  ["2015-2019", (y) => y < 2020],
  ["2020-2022", (y) => y < 2023],
  ["2023-2026", () => true],
];
const yearBucket = (y) => (y === null ? "unknown" : YEAR_BUCKETS.find(([, t]) => t(y))[0]);
const SIZE_BUCKETS = [[1, 3], [4, 10], [11, 30], [31, 100], [101, Infinity]];
const sizeBucket = (n) => {
  const [a, b] = SIZE_BUCKETS.find(([, hi]) => n <= hi);
  return b === Infinity ? `${a}+` : `${a}-${b}`;
};
// The kinds a reader would call a failed redaction; text-matches-dark-background is reported too, but
// separately, because black-on-black text is as often a layout slip as a redaction attempt.
const REDACTION_KINDS = ["box-over-text", "image-over-text", "annotation-over-text", "unapplied-redaction", "invisible-text-on-dark"];
const LEAK_MIN_CHARS = 4;

function sortObject(o) {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Eye verdicts on the box rule's candidates (study/review.json), when they are for this sample. */
function loadReview() {
  const file = path.join(HERE, "review.json");
  if (!existsSync(file)) return {};
  const review = JSON.parse(readFileSync(file, "utf8"));
  return review.seed === CONFIG.seed && review.n === CONFIG.n ? review.verdicts : {};
}

function aggregate(rows, meta, verdicts = {}) {
  rows = rows.map((r, i) => ({ ...r, i }));
  const ok = rows.filter((r) => !r.error);
  const leaky = (r, kinds = REDACTION_KINDS, min = LEAK_MIN_CHARS) => r.findings.some((f) => kinds.includes(f.kind) && f.chars >= min);
  const hasBoxes = (r) => r.stats.redactionLikeBoxes > 0 || r.stats.redactAnnotations > 0;
  const verdict = (r) => (hasBoxes(r) ? verdicts[r.i] ?? "unreviewed" : null);
  const redacted = (r) => verdict(r) === "redaction" || r.stats.redactAnnotations > 0;
  const groupBy = (keyOf) => {
    const out = {};
    for (const r of ok) {
      const k = keyOf(r);
      out[k] ??= { documents: 0, boxCandidates: 0, blackBoxRedactions: 0, leaking: 0 };
      out[k].documents++;
      if (hasBoxes(r)) out[k].boxCandidates++;
      if (redacted(r)) out[k].blackBoxRedactions++;
      if (leaky(r)) out[k].leaking++;
    }
    return sortObject(out);
  };
  const byKind = {};
  for (const kind of [...REDACTION_KINDS, "text-matches-dark-background"]) {
    const docs = ok.filter((r) => r.findings.some((f) => f.kind === kind && f.chars >= LEAK_MIN_CHARS));
    const fs = ok.flatMap((r) => r.findings.filter((f) => f.kind === kind && f.chars >= LEAK_MIN_CHARS));
    byKind[kind] = { documents: docs.length, findings: fs.length, hiddenChars: fs.reduce((n, f) => n + f.chars, 0) };
  }
  const leakFindings = ok.flatMap((r) => r.findings.filter((f) => REDACTION_KINDS.includes(f.kind) && f.chars >= LEAK_MIN_CHARS));
  const sizes = {};
  for (const [a, b] of SIZE_BUCKETS) sizes[b === Infinity ? `${a}+` : `${a}-${b}`] = 0;
  for (const f of leakFindings) sizes[sizeBucket(f.chars)]++;
  const hiddenChars = leakFindings.reduce((n, f) => n + f.chars, 0);
  const digits = leakFindings.reduce((n, f) => n + f.digits, 0);
  const letters = leakFindings.reduce((n, f) => n + f.letters, 0);
  const withBoxes = ok.filter(hasBoxes);
  const withRedactions = ok.filter(redacted);
  const reviewed = {};
  for (const r of withBoxes) reviewed[verdict(r)] = (reviewed[verdict(r)] ?? 0) + 1;
  const errors = {};
  for (const r of rows) if (r.error) errors[r.error] = (errors[r.error] ?? 0) + 1;
  const sum = (f) => ok.reduce((n, r) => n + f(r), 0);
  return {
    study: "Fake redactions in US federal court filings",
    tool: `pdf-redact-check ${TOOL_VERSION} (pdf.js ${PDFJS_VERSION})`,
    sample: meta,
    definitions: {
      boxCandidate: "a document with a redaction annotation, or an opaque dark rectangle that is painted (not clipped to another shape), 5-80 pt on its short side, at least 10 pt and 1.5 times that on its long side, under half the page, with no visible text on top and touching no other dark drawing except a box of the same height on the same line",
      blackBoxRedaction: "a box candidate that a person, looking at the rendered page, judged to be a black box where text was removed (study/review.json), or a redaction annotation",
      leakingDocument: `a document with at least one finding of kind ${REDACTION_KINDS.join(", ")} that hides ${LEAK_MIN_CHARS} or more characters`,
    },
    documents: {
      sampled: rows.length,
      checked: ok.length,
      couldNotCheck: sortObject(errors),
      pages: sum((r) => r.pages),
      pagesChecked: sum((r) => r.pagesChecked),
      cutAtMaxPages: ok.filter((r) => r.pagesChecked < r.pages).length,
    },
    redactions: {
      documentsWithBoxCandidates: rate(withBoxes.length, ok.length),
      boxCandidates: sum((r) => r.stats.redactionLikeBoxes),
      candidatesByReview: sortObject(reviewed),
      documentsWithBlackBoxRedactions: rate(withRedactions.length, ok.length),
      documentsWithRedactAnnotations: ok.filter((r) => r.stats.redactAnnotations > 0).length,
    },
    leaks: {
      leakingDocuments: rate(ok.filter((r) => leaky(r)).length, ok.length),
      leakingAmongDocumentsWithRedactions: rate(withRedactions.filter((r) => leaky(r)).length, withRedactions.length),
      leakingAmongBoxCandidates: rate(withBoxes.filter((r) => leaky(r)).length, withBoxes.length),
      leakingDocumentsWithoutBoxCandidates: ok.filter((r) => leaky(r) && !hasBoxes(r)).length,
      findings: leakFindings.length,
      hiddenChars,
      hiddenCharsShareDigits: hiddenChars ? Math.round((digits / hiddenChars) * 1000) / 1000 : null,
      hiddenCharsShareLetters: hiddenChars ? Math.round((letters / hiddenChars) * 1000) / 1000 : null,
      findingsByHiddenChars: sizes,
      byKind,
      anyFindingAtAll: ok.filter((r) => r.findings.length > 0).length,
    },
    byCourtType: groupBy((r) => courtType(r.court)),
    byCreationYear: groupBy((r) => yearBucket(r.year)),
    byProducer: groupBy((r) => r.producer),
  };
}

// --- main -----------------------------------------------------------------------------------------

async function main() {
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(PRIVATE, { recursive: true });
  await loadRobots();
  const courts = await listCourts();
  log(`${courts.length} federal courts in the archive`);
  const { sample, draws, misses } = await drawSample(courts);
  const manifestText = `${JSON.stringify({ seed: CONFIG.seed, n: CONFIG.n, documents: sample }, null, 1)}\n`;
  writeFileSync(path.join(PRIVATE, `manifest-${CONFIG.seed}-${CONFIG.n}.json`), manifestText);

  const rows = [];
  for (const [i, s] of sample.entries()) {
    const row = { court: s.court, bytes: s.bytes };
    try {
      const { status, body } = await get(`${CONFIG.bucket}/${s.key.split("/").map(encodeURIComponent).join("/")}`);
      if (status !== 200) row.error = `HTTP ${status}`;
      else if (body.subarray(0, 1024).indexOf("%PDF") === -1) row.error = "not a PDF";
      else Object.assign(row, await analyze(body));
    } catch (err) {
      row.error = err?.name === "PasswordException" ? "encrypted" : /offline/.test(err?.message) ? "not cached" : "unreadable";
    }
    rows.push(row);
    if ((i + 1) % 25 === 0) log(`checked ${i + 1}/${sample.length} (${requests} requests so far)`);
  }
  writeFileSync(
    path.join(PRIVATE, `documents-${CONFIG.seed}-${CONFIG.n}.jsonl`),
    rows.map((r, i) => JSON.stringify({ key: sample[i].key, ...r })).join("\n") + "\n",
  );

  const results = aggregate(rows, {
    source: "RECAP archive of PACER filings, Free Law Project (public bucket com-courtlistener-storage)",
    frame: `${courts.length} federal courts (district, bankruptcy, appellate) present in the archive`,
    design: "court drawn uniformly; random position among the court's case numbers; first case after it; one random PDF of that case (first 100 files listed); one document per case; files over 40 MB skipped",
    seed: CONFIG.seed,
    documents: sample.length,
    draws,
    emptyDraws: misses,
    maxPagesPerDocument: CONFIG.maxPages,
    manifestSha256: createHash("sha256").update(manifestText).digest("hex"),
  }, loadReview());
  const text = `${JSON.stringify(results, null, 2)}\n`;
  const out = RESULTS_FOR(CONFIG.n, DEFAULT_N);
  writeFileSync(out, text);
  log(`wrote ${path.relative(process.cwd(), out)} (sha256 ${createHash("sha256").update(text).digest("hex").slice(0, 16)}), ${requests} network requests this run`);
  const l = results.leaks;
  const x = results.redactions;
  log(`leaking documents: ${l.leakingDocuments.k} of ${l.leakingDocuments.n}; box candidates: ${x.documentsWithBoxCandidates.k} (${JSON.stringify(x.candidatesByReview)}); black-box redactions: ${x.documentsWithBlackBoxRedactions.k}, leaking among those: ${l.leakingAmongDocumentsWithRedactions.k}`);
}

main().catch((err) => {
  log(`study failed: ${err?.message ?? err}`);
  process.exitCode = 1;
});
