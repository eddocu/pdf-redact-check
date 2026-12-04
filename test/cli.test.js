import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEAKS, leakPdf, cleanPdf } from "./make-fixtures.js";

const BIN = fileURLToPath(new URL("../bin/pdf-redact-check.js", import.meta.url));
const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input });

const dir = mkdtempSync(path.join(tmpdir(), "pdf-redact-check-"));
const leak = path.join(dir, "leak.pdf");
const clean = path.join(dir, "clean.pdf");
const broken = path.join(dir, "broken.pdf");
writeFileSync(leak, leakPdf(LEAKS[0]));
writeFileSync(clean, cleanPdf());
writeFileSync(broken, "this is not a pdf");
mkdirSync(path.join(dir, "nested", "deeper"), { recursive: true });
writeFileSync(path.join(dir, "nested", "deeper", "x.PDF"), leakPdf(LEAKS[1]));

test("exit 0 for a clean file", () => {
  const r = run([clean]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no hidden text found/);
});

test("exit 1 for a leaking file; text is not printed by default", () => {
  const r = run([leak]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /HIDDEN TEXT/);
  assert.doesNotMatch(r.stdout, /4111/);
});

test("--show-text prints the hidden text", () => {
  const r = run(["--show-text", leak]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /4111 1111 1111 1111/);
});

test("exit 2 when a file cannot be read and nothing leaks", () => {
  assert.equal(run([broken]).status, 2);
  const missing = run([path.join(dir, "missing.pdf")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /missing\.pdf: error: no such file or directory/);
  assert.equal(run([clean, broken]).status, 2);
});

test("leaks win over errors: exit 1", () => {
  assert.equal(run([leak, broken]).status, 1);
});

test("bad usage exits 2", () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(["--min-chars", "zero", leak]).status, 2);
  assert.equal(run(["--nope", leak]).status, 2);
});

test("--json gives one machine-readable report", () => {
  const r = run(["--json", leak, clean, broken]);
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.tool, "pdf-redact-check");
  assert.deepEqual(report.summary, { files: 3, filesWithFindings: 1, findings: 1, hiddenChars: 16, errors: 1 });
  const [l, c, b] = report.files;
  assert.equal(l.findings[0].kind, "box-over-text");
  assert.equal(l.findings[0].text, undefined);
  assert.equal(c.findings.length, 0);
  assert.equal(b.ok, false);
});

test("directories are searched recursively, and stdin works", () => {
  const r = run(["--json", path.join(dir, "nested")]);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).files.length, 1);
  const s = run(["-"], leakPdf(LEAKS[0]));
  assert.equal(s.status, 1);
});

test("encrypted files: exit 2 without or with a wrong password, checked with the right one", () => {
  // test/real/leak-encrypted.pdf: leak-div-over-text.pdf saved by macOS PDFKit with user password "open-sesame".
  const file = fileURLToPath(new URL("real/leak-encrypted.pdf", import.meta.url));
  const none = run([file]);
  assert.equal(none.status, 2);
  assert.match(none.stdout, /encrypted: pass --password/);
  const wrong = run(["--password", "wrong", file]);
  assert.equal(wrong.status, 2);
  assert.match(wrong.stdout, /wrong password/);
  assert.equal(run(["--password", "open-sesame", file]).status, 1);
});
