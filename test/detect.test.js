import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPdf } from "../src/index.js";
import { buildPdf, text, box } from "./pdf-writer.js";
import { LEAKS, CLEAN, leakPdf, allLeaksPdf, cleanPdf, SECRET_TEXT } from "./make-fixtures.js";

for (const f of LEAKS) {
  test(`finds ${f.name}: ${f.about}`, async () => {
    const r = await checkPdf(leakPdf(f));
    assert.equal(r.findings.length, 1, JSON.stringify(r.findings));
    const [finding] = r.findings;
    assert.equal(finding.kind, f.expect.kind);
    assert.equal(finding.chars, f.expect.chars);
    assert.equal(finding.page, 1);
    assert.equal(finding.text, undefined, "hidden text must not be included unless asked");
  });
}

test("includeText returns the hidden text, and only the hidden part of the line", async () => {
  for (const f of LEAKS) {
    const r = await checkPdf(leakPdf(f), { includeText: true });
    assert.equal(r.findings[0].text, SECRET_TEXT, f.name);
  }
});

test("a document with every leak reports one finding per page", async () => {
  const r = await checkPdf(allLeaksPdf());
  assert.deepEqual(r.findings.map((f) => f.page).sort((a, b) => a - b), LEAKS.map((_, i) => i + 1));
});

test("clean look-alikes produce no findings", async () => {
  const r = await checkPdf(cleanPdf());
  assert.equal(r.pages, CLEAN.length);
  assert.deepEqual(r.findings, []);
});

test("the clean document still counts its one real redaction box", async () => {
  const r = await checkPdf(cleanPdf());
  assert.equal(r.stats.redactionLikeBoxes, 1); // page 1's box; the header bar has text on top, the clipped box paints nothing
  assert.equal(r.stats.pagesWithRedactionLikeBoxes, 1);
});

// Controls: each clean page is clean for the reason we think, not by accident.
test("control: the same box on a layer that is switched on is found", async () => {
  const content = text(140, 700, SECRET_TEXT) + "/OC /On BDC\n" + box(136, 695, 126, 18) + "EMC\n";
  const r = await checkPdf(buildPdf([{ content }]));
  assert.equal(r.findings.length, 1);
});

test("control: an opaque box at the same place as the transparent one is found", async () => {
  const content = text(140, 700, SECRET_TEXT) + "q /GS1 gs 0 g 136 695 126 18 re f Q\n";
  const r = await checkPdf(buildPdf([{ content, resources: "/ExtGState << /GS1 << /ca 1 >> >>" }]));
  assert.equal(r.findings.length, 1);
});

test("control: a box clipped to the text region is found", async () => {
  const content = text(140, 700, SECRET_TEXT) + "q 130 690 140 30 re W n 0 g 0 0 612 792 re f Q\n";
  const r = await checkPdf(buildPdf([{ content }]));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].chars, 16);
});

test("control: a filled (non-frame) dark rectangle with even-odd fill is found", async () => {
  const content = text(140, 700, SECRET_TEXT) + "q 0 g 130 690 140 28 re f* Q\n";
  const r = await checkPdf(buildPdf([{ content }]));
  assert.equal(r.findings.length, 1);
});

test("a box covering only part of a line reports only the covered characters", async () => {
  // Courier is monospaced: 7.2 pt per character at 12 pt. Cover characters 5-8 of "4111 1111 1111 1111".
  const content = text(100, 700, SECRET_TEXT, { font: "F2" }) + box(100 + 5 * 7.2 - 0.5, 695, 4 * 7.2 + 1, 18);
  const r = await checkPdf(buildPdf([{ content }]), { includeText: true });
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].text, "1111");
});

test("rotated text under a rotated box is found", async () => {
  const content =
    "BT 0 g /F1 12 Tf 0 1 -1 0 300 200 Tm (Rotated secret) Tj ET\n" +
    "q 0 1 -1 0 300 200 cm 0 g -2 -4 90 16 re f Q\n";
  const r = await checkPdf(buildPdf([{ content }]), { includeText: true });
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].text, "Rotated secret");
});

test("minChars drops short findings", async () => {
  const r = await checkPdf(leakPdf(LEAKS[0]), { minChars: 17 });
  assert.deepEqual(r.findings, []);
});

test("by default a finding needs 4 characters; minChars 1 shows shorter ones", async () => {
  const pdf = (s) => buildPdf([{ content: text(140, 700, s) + box(136, 695, 40, 18) }]);
  assert.deepEqual((await checkPdf(pdf("123"))).findings, []);
  assert.equal((await checkPdf(pdf("1234"))).findings[0]?.chars, 4);
  assert.equal((await checkPdf(pdf("123"), { minChars: 1 })).findings[0]?.chars, 3);
});

test("anyColor also reports text under light boxes", async () => {
  const r = await checkPdf(cleanPdf(), { anyColor: true });
  const kinds = r.findings.map((f) => `${f.page}:${f.kind}`).sort();
  assert.deepEqual(kinds, ["2:light-box-over-text", "8:light-box-over-text"]);
});

test("maxPages limits the pages checked", async () => {
  const r = await checkPdf(allLeaksPdf(), { maxPages: 2 });
  assert.equal(r.pagesChecked, 2);
  assert.equal(r.findings.length, 2);
});
