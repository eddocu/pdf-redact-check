#!/usr/bin/env node
// pdf-redact-check: find text still extractable under black boxes and redaction marks in PDFs.
import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { checkPdf, KIND_DESCRIPTIONS } from "../src/index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const HELP = `pdf-redact-check ${version}
Find text that is still in a PDF under black boxes, dark annotations and
redaction marks that were never applied.

Usage: pdf-redact-check [options] <file.pdf | directory | ->...

Options:
  --json             Print one JSON report on stdout
  --show-text        Include the hidden text in the output. Off by default:
                     CI logs are often public, and printing a leak publishes it.
  --min-chars <n>    Ignore findings that hide fewer than n characters (default 4;
                     1 shows every stray character)
  --any-color        Also report text under light (e.g. white) boxes
  --password <pw>    Password for encrypted PDFs
  --max-pages <n>    Check at most n pages per file
  -q, --quiet        Print only files with findings or errors
  -h, --help         Show this help
  -v, --version      Print the version

Directories are searched recursively for .pdf files; "-" reads one PDF from stdin.

Exit codes:
  0  no hidden text found
  1  hidden text found in at least one file
  2  no hidden text found, but a file could not be checked (or bad usage)
`;

function parseArgs(argv) {
  const o = { files: [], json: false, showText: false, minChars: 4, anyColor: false, password: undefined, maxPages: Infinity, quiet: false };
  const num = (flag, v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a positive whole number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case "--json": o.json = true; break;
      case "--show-text": o.showText = true; break;
      case "--min-chars": o.minChars = num(a, next()); break;
      case "--any-color": case "--any-colour": o.anyColor = true; break;
      case "--password": o.password = next(); break;
      case "--max-pages": o.maxPages = num(a, next()); break;
      case "-q": case "--quiet": o.quiet = true; break;
      case "-h": case "--help": o.help = true; break;
      case "-v": case "--version": o.version = true; break;
      case "--": o.files.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a.startsWith("-") && a !== "-") throw new Error(`unknown option ${a}`);
        o.files.push(a);
    }
  }
  return o;
}

async function expand(target) {
  if (target === "-") return ["-"];
  const s = await stat(target);
  if (!s.isDirectory()) return [target];
  const out = [];
  for (const e of await readdir(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (e.isDirectory()) out.push(...(await expand(p)));
    else if (/\.pdf$/i.test(e.name)) out.push(p);
  }
  return out.sort();
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks);
}

const colorName = (cover) => {
  if (cover.type === "redact") return "redaction mark";
  if (cover.type === "image" || cover.type === "mask") return "dark image";
  if (cover.annotation) return `${cover.annotation} annotation (${cover.color ?? "dark"})`;
  if (cover.color === "#000000") return "black box";
  return `box ${cover.color}`;
};

function describe(f, showText) {
  const [x0, y0, x1, y1] = f.bbox.map((v) => Math.round(v));
  const what = KIND_DESCRIPTIONS[f.kind] ?? f.kind;
  let line = `  p.${String(f.page).padEnd(4)} ${f.kind.padEnd(29)} ${String(f.chars).padStart(5)} chars  ${what}; ${colorName(f.cover)} at x ${x0}-${x1}, y ${y0}-${y1}`;
  if (showText && f.text != null) line += `\n         ${JSON.stringify(f.text)}`;
  return line;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`pdf-redact-check: ${e.message}\nTry --help.\n`);
    return 2;
  }
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.version) { process.stdout.write(`${version}\n`); return 0; }
  if (!opts.files.length) { process.stderr.write(HELP); return 2; }

  const reports = [];
  for (const target of opts.files) {
    let files;
    try {
      files = await expand(target);
    } catch (e) {
      reports.push({ file: target, ok: false, error: e.code === "ENOENT" ? "no such file or directory" : e.message, findings: [] });
      if (!opts.json) printHuman(reports.at(-1), opts);
      continue;
    }
    for (const file of files) {
      try {
        const input = file === "-" ? await readStdin() : file;
        const r = await checkPdf(input, {
          includeText: opts.showText, minChars: opts.minChars, anyColor: opts.anyColor,
          password: opts.password, maxPages: opts.maxPages,
        });
        reports.push({ file, ok: true, pages: r.pages, pagesChecked: r.pagesChecked, findings: r.findings, error: null });
      } catch (e) {
        const msg = e?.name === "PasswordException" ? (opts.password ? "wrong password" : "encrypted: pass --password") : e?.message ?? String(e);
        reports.push({ file, ok: false, error: msg, findings: [] });
      }
      const rep = reports.at(-1);
      if (!opts.json) printHuman(rep, opts);
    }
  }

  const summary = {
    files: reports.length,
    filesWithFindings: reports.filter((r) => r.findings.length).length,
    findings: reports.reduce((n, r) => n + r.findings.length, 0),
    hiddenChars: reports.reduce((n, r) => n + r.findings.reduce((m, f) => m + f.chars, 0), 0),
    errors: reports.filter((r) => !r.ok).length,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify({ tool: "pdf-redact-check", version, files: reports, summary }, null, 2) + "\n");
  } else if (reports.length > 1) {
    process.stdout.write(`\n${summary.files} files: ${summary.filesWithFindings} with hidden text, ${summary.errors} could not be checked\n`);
  }
  return summary.filesWithFindings ? 1 : summary.errors ? 2 : 0;
}

function printHuman(r, opts) {
  const name = r.file === "-" ? "<stdin>" : r.file;
  if (!r.ok) { process.stdout.write(`${name}: error: ${r.error}\n`); return; }
  if (!r.findings.length) {
    if (!opts.quiet) process.stdout.write(`${name}: ok, no hidden text found (${r.pagesChecked} of ${r.pages} pages checked)\n`);
    return;
  }
  const chars = r.findings.reduce((n, f) => n + f.chars, 0);
  process.stdout.write(`${name}: HIDDEN TEXT: ${r.findings.length} finding${r.findings.length > 1 ? "s" : ""}, ${chars} characters\n`);
  for (const f of r.findings) process.stdout.write(describe(f, opts.showText) + "\n");
}

process.exitCode = await main();
