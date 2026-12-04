// PDFs made by real software (Chrome's print to PDF, see test/real/print.sh), not by our own writer: a fake
// redaction made the ways people make them, a real one, and a page full of dark design that hides nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkPdf } from "../src/index.js";

const EXPECTED = {
  "leak-div-over-text.pdf": "box-over-text", // a black box laid over an account number
  "leak-svg-rect-over-text.pdf": "box-over-text", // a drawn rectangle over a salary
  "leak-image-over-text.pdf": "box-over-text", // a black vector picture over a diagnosis (printed as a shape)
  "leak-png-over-text.pdf": "image-over-text", // a black PNG over a passport number
  "leak-black-highlight.pdf": "text-matches-dark-background", // black highlight on black text
  "leak-black-text-on-black-block.pdf": "text-matches-dark-background", // black text inside a black block
  "clean-real-redaction.pdf": null, // the words are gone, only the black box is left
  "clean-dark-design.pdf": null, // header bar, table header, button, rule, dark picture, text on a black band
};

for (const [file, kind] of Object.entries(EXPECTED)) {
  test(`${file}: ${kind ?? "clean"}`, async () => {
    const r = await checkPdf(new Uint8Array(readFileSync(new URL(`real/${file}`, import.meta.url))));
    const kinds = [...new Set(r.findings.map((f) => f.kind))];
    if (kind) {
      assert.deepEqual(kinds, [kind]);
      assert.ok(r.findings.every((f) => f.text === undefined), "text stays out unless asked for");
    } else {
      assert.deepEqual(kinds, []);
    }
  });
}
