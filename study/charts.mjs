#!/usr/bin/env node
// Draws the study's charts from study/results.json into study/charts/*.svg. Same input, same bytes.
//
//   node study/charts.mjs [results.json]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const results = JSON.parse(readFileSync(process.argv[2] ?? path.join(HERE, "results.json"), "utf8"));
const OUT = path.join(HERE, "charts");
mkdirSync(OUT, { recursive: true });

// Roles, light and dark (validated: blue/orange adjacent CVD ΔE 26.6 light; orange is under 3:1 on white,
// so every orange mark carries a visible label and the post carries a table).
const STYLE = `<style>
  .viz { --surface:#ffffff; --ink:#191919; --ink-2:#666666; --rule:#e3e3e3; --base:#d6d6d6; --s1:#257de0; --s2:#f47230; }
  @media (prefers-color-scheme: dark) {
    .viz { --surface:#191919; --ink:#efefef; --ink-2:#9c9c9c; --rule:#333333; --base:#3d3d3d; --s1:#338ced; --s2:#e76624; }
  }
  .viz text { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; fill: var(--ink); }
  .viz .t { font-size: 17px; font-weight: 600; }
  .viz .sub, .viz .note { fill: var(--ink-2); }
  .viz .sub { font-size: 13px; }
  .viz .note { font-size: 11px; }
  .viz .lab { font-size: 12.5px; }
  .viz .val { font-size: 12.5px; font-variant-numeric: tabular-nums; }
</style>`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pct = (r, digits = 1) => `${(r * 100).toFixed(digits)}%`;
const fmt = (n) => n.toLocaleString("en-US");
const SOURCE = [
  `Source: ${results.sample.documents.toLocaleString("en-US")} filings sampled from the RECAP archive (Free Law Project), seed ${results.sample.seed}.`,
  `Checked with ${results.tool}.`,
];
const source = (x, y) => SOURCE.map((line, i) => `<text class="note" x="${x}" y="${y + i * 15}">${esc(line)}</text>`).join("\n");

function svg(w, h, title, desc, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" class="viz" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="title desc">
<title id="title">${esc(title)}</title>
<desc id="desc">${esc(desc)}</desc>
${STYLE}
<rect width="${w}" height="${h}" fill="var(--surface)"/>
${body}
</svg>
`;
}

/** A rounded-end horizontal bar from x0: square at the baseline, 4px radius at the data end. */
function hbar(x0, y, len, h, fill) {
  if (len <= 0) return "";
  const r = Math.min(4, len, h / 2);
  return `<path d="M${x0} ${y}h${len - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(len - r)}z" fill="${fill}"/>`;
}

// 1. Every filing as a dot: no black-box redaction / a redaction done right / text still under a box.
{
  const n = results.documents.checked;
  const redacted = results.redactions.documentsWithBlackBoxRedactions.k;
  const leaking = results.leaks.leakingDocuments.k;
  const leakingRedacted = results.leaks.leakingAmongDocumentsWithRedactions.k;
  const doneRight = redacted - leakingRedacted;
  const cols = 40;
  const pitch = 13;
  const r = 4.5;
  const left = 24;
  const top = 130;
  const rows = Math.ceil(n / cols);
  const w = left * 2 + cols * pitch;
  const h = top + rows * pitch + 62;
  const dots = [];
  for (let i = 0; i < n; i++) {
    const fill = i < leaking ? "var(--s2)" : i < leaking + doneRight ? "var(--s1)" : "var(--base)";
    const cx = left + (i % cols) * pitch + pitch / 2;
    const cy = top + Math.floor(i / cols) * pitch + pitch / 2;
    dots.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`);
  }
  const legend = [
    ["var(--s2)", `Text still under a black box: ${fmt(leaking)}`],
    ["var(--s1)", `Black-box redaction, done right: ${fmt(doneRight)}`],
    ["var(--base)", `No black-box redaction: ${fmt(n - leaking - doneRight)}`],
  ];
  const legendSvg = legend
    .map(([fill, label], i) => {
      const y = 70 + i * 18;
      return `<circle cx="${left + 5}" cy="${y + 1}" r="${r}" fill="${fill}"/><text class="lab" x="${left + 15}" y="${y + 5}">${esc(label)}</text>`;
    })
    .join("\n");
  const title = `${fmt(redacted)} of ${fmt(n)} random federal court filings had a black-box redaction`;
  const sub = leaking ? `One dot per filing; ${fmt(leaking)} still had text under a box` : "One dot per filing; none had text left under a box";
  writeFileSync(
    path.join(OUT, "documents.svg"),
    svg(
      w,
      h,
      title,
      `${fmt(n)} filings checked. ${fmt(redacted)} had a black-box redaction; ${fmt(leaking)} still had text under a black box or other cover.`,
      `<text class="t" x="${left}" y="32">${esc(title)}</text>
<text class="sub" x="${left}" y="54">${esc(sub)}</text>
${legendSvg}
${dots.join("\n")}
${source(left, h - 30)}`,
    ),
  );
}

// 2. What the box rule flagged, by what a person saw on the rendered page.
{
  const labels = { form: "A printed form's heading tab", graphics: "A logo or drawing", redaction: "A redaction", unreviewed: "Not reviewed" };
  const entries = Object.entries(results.redactions.candidatesByReview).sort((a, b) => b[1] - a[1]);
  const left = 24;
  const labelW = 200;
  const barMax = 300;
  const rowH = 34;
  const barH = 18;
  const top = 84;
  const w = left + labelW + barMax + 70;
  const h = top + entries.length * rowH + 58;
  const max = Math.max(...entries.map(([, v]) => v), 1);
  const total = entries.reduce((t, [, v]) => t + v, 0);
  const bars = entries
    .map(([k, v], i) => {
      const y = top + i * rowH;
      const len = (v / max) * barMax;
      return `<text class="lab" x="${left}" y="${y + barH / 2 + 4.5}">${esc(labels[k] ?? k)}</text>
${hbar(left + labelW, y, len, barH, "var(--s1)")}
<line x1="${left + labelW}" x2="${left + labelW}" y1="${y - 4}" y2="${y + barH + 4}" stroke="var(--rule)"/>
<text class="val" x="${left + labelW + len + 8}" y="${y + barH / 2 + 4.5}">${fmt(v)}</text>`;
    })
    .join("\n");
  const real = results.redactions.candidatesByReview.redaction ?? 0;
  const title = `Of ${fmt(total)} filings with black boxes, ${fmt(real)} ${real === 1 ? "was a redaction" : "were redactions"}`;
  const sub = "What a person saw on each page our box rule flagged";
  writeFileSync(
    path.join(OUT, "box-review.svg"),
    svg(w, h, title, entries.map(([k, v]) => `${labels[k] ?? k}: ${v}`).join("; "), `<text class="t" x="${left}" y="32">${esc(title)}</text>
<text class="sub" x="${left}" y="54">${esc(sub)}</text>
${bars}
${source(left, h - 30)}`),
  );
}
console.error(`charts written to ${path.relative(process.cwd(), OUT)}`);
