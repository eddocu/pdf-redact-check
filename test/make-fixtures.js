// Hand-made fixtures. Every page draws the same line, "Account: 4111 1111 1111 1111" (a well-known
// test card number), and hides the number a different way. Run `npm run fixtures` to write them to
// test/fixtures/ so they can be opened in any viewer; the tests build them in memory.
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { buildPdf, text, box } from "./pdf-writer.js";

const LABEL = text(72, 700, "Account:");
const SECRET_TEXT = "4111 1111 1111 1111"; // 16 non-space characters, x 140 to about 257 at 12 pt
const SECRET = text(140, 700, SECRET_TEXT);
const AFTER = text(72, 670, "This line stays visible.");
const BOX = [136, 695, 126, 18];
const RECT = "[136 695 262 713]";

/** A DeviceGray "scan", 200 x 40 px, placed over x 72-472, y 690-730: white with black columns [from, to). */
function scan(blackFrom, blackTo) {
  let data = "";
  for (let y = 0; y < 40; y++) for (let x = 0; x < 200; x++) data += x >= blackFrom && x < blackTo ? "\x00" : "\xff";
  return { dict: "/Type /XObject /Subtype /Image /Width 200 /Height 40 /ColorSpace /DeviceGray /BitsPerComponent 8", data };
}

/** Page x ranges of the secret's digits at 12 pt Helvetica (digits 556/1000 em wide, spaces 278). */
const DIGITS = (() => {
  const out = [];
  let x = 140;
  for (const ch of SECRET_TEXT) {
    const w = ((ch === " " ? 278 : 556) * 12) / 1000;
    if (ch !== " ") out.push([x, x + w]);
    x += w;
  }
  return out;
})();

/** A DeviceGray "scan", 800 x 80 px, placed over x 72-472, y 690-730 (half a point a pixel): `lum(x, y)` in page points, 0..1. */
function fineScan(lum) {
  let data = "";
  for (let py = 0; py < 80; py++) {
    for (let px = 0; px < 800; px++) data += String.fromCharCode(Math.round(255 * lum(72 + (px + 0.5) / 2, 730 - (py + 0.5) / 2)));
  }
  // Compressed: 64 KB of pixels each would otherwise dwarf the readable fixtures.
  return {
    dict: "/Type /XObject /Subtype /Image /Width 800 /Height 80 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode",
    data: deflateSync(Buffer.from(data, "latin1"), { level: 9 }).toString("latin1"),
  };
}
const inDigit = (x, y, inset) => y > 699.4 && y < 709 && DIGITS.some(([a, b]) => x > a + inset && x < b - inset);
let seed = 7;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

/** Pictures only the clean look-alikes use. */
const CLEAN_XOBJECTS = {
  // Bold scanned type: each digit is a solid dark block, with the white gaps between letters of real type.
  ScanBold: fineScan((x, y) => (inDigit(x, y, 0.6) ? 0 : 1)),
  // A barcode: 6 pt bars, 2 pt gaps, across the whole line.
  ScanBarcode: fineScan((x) => ((x - 72) % 8 < 6 ? 0 : 1)),
  // A dark, grainy photo.
  Photo: fineScan(() => 0.02 + 0.26 * noise()),
  // A transparency group whose own content says "fully opaque": the group as a whole is drawn at the
  // opacity of the place it is used (20% below), the way a faint court seal is.
  FmFaint: {
    dict: "/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency >> /Resources << /ExtGState << /G1 << /ca 1 /CA 1 >> >> >>",
    data: "/G1 gs 0 g 136 695 126 18 re f",
  },
  // A soft mask's shape: drawn only to decide where something else shows, never painted on the page.
  MaskShape: {
    dict: "/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency /CS /DeviceGray >> /Resources << /ExtGState << /GN << /SMask /None >> >> >>",
    data: "/GN gs 1 g 0 0 612 792 re f 0 g 136 695 126 18 re f",
  },
};

const XOBJECTS = {
  ScanBar: scan(32, 96), // black over page x 136-264: right where the number is
  ScanClean: scan(150, 190), // black over page x 372-452: nowhere near any text
  Blk: { dict: "/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8", data: "\x00".repeat(48) },
  Msk: { dict: "/Type /XObject /Subtype /Image /Width 16 /Height 4 /ImageMask true /BitsPerComponent 1", data: "\x00".repeat(8) },
  Fm1: { dict: "/Type /XObject /Subtype /Form /BBox [0 0 200 100]", data: "0 g 0 0 126 18 re f" },
  FmGroup: { dict: "/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency >>", data: "0 g 136 695 126 18 re f" },
};

const squareAnnot = (fill) => (w) => {
  const ap = w.stream("/Type /XObject /Subtype /Form /BBox [0 0 126 18]", `${fill} 0 0 126 18 re f`);
  return `<< /Type /Annot /Subtype /Square /Rect ${RECT} /C [0 0 0] /IC [0 0 0] /AP << /N ${ap} 0 R >> >>`;
};
const inkAnnot = (w) => {
  const ap = w.stream("/Type /XObject /Subtype /Form /BBox [0 0 142 20]", "0 G 16 w 0 J 8 10 m 134 10 l S");
  return `<< /Type /Annot /Subtype /Ink /Rect [128 694 270 714] /C [0 0 0] /BS << /W 16 >> /InkList [[136 704 262 704]] /AP << /N ${ap} 0 R >> >>`;
};

/** Pages that leak the number, each with the one finding the detector must report. */
export const LEAKS = [
  {
    name: "leak-box",
    about: "a black rectangle drawn over the text",
    page: { content: LABEL + SECRET + box(...BOX) + AFTER },
    expect: { kind: "box-over-text", chars: 16 },
  },
  {
    name: "leak-annotation",
    about: "a black Square annotation (a PDF viewer's rectangle tool) over the text",
    page: { content: LABEL + SECRET + AFTER, annots: [squareAnnot("0 g")] },
    expect: { kind: "annotation-over-text", chars: 16 },
  },
  {
    name: "leak-ink",
    about: "a thick black pen stroke (Ink annotation) over the text",
    page: { content: LABEL + SECRET + AFTER, annots: [inkAnnot] },
    expect: { kind: "annotation-over-text", chars: 16 },
  },
  {
    name: "leak-redact-mark",
    about: "a redaction mark that was never applied",
    page: { content: LABEL + SECRET + AFTER, annots: [`<< /Type /Annot /Subtype /Redact /Rect ${RECT} /IC [0 0 0] >>`] },
    expect: { kind: "unapplied-redaction", chars: 16 },
  },
  {
    name: "leak-same-color",
    about: "black text on a black box (a black highlight in a word processor)",
    page: { content: LABEL + box(...BOX) + SECRET + AFTER },
    expect: { kind: "text-matches-dark-background", chars: 16 },
  },
  {
    name: "leak-image",
    about: "a black picture pasted over the text",
    page: { content: LABEL + SECRET + "q 126 0 0 18 136 695 cm /Blk Do Q\n" + AFTER },
    expect: { kind: "image-over-text", chars: 16 },
  },
  {
    name: "leak-mask",
    about: "a black stencil mask painted over the text",
    page: { content: LABEL + SECRET + "q 0 g 126 0 0 18 136 695 cm /Msk Do Q\n" + AFTER },
    expect: { kind: "image-over-text", chars: 16 },
  },
  {
    name: "leak-form-xobject",
    about: "a black box inside a reusable form object",
    page: { content: LABEL + SECRET + "q 1 0 0 1 136 695 cm /Fm1 Do Q\n" + AFTER },
    expect: { kind: "box-over-text", chars: 16 },
  },
  {
    name: "leak-group",
    about: "a black box inside a transparency group drawn fully opaque",
    page: { content: LABEL + SECRET + "/FmGroup Do\n" + AFTER },
    expect: { kind: "box-over-text", chars: 16 },
  },
  {
    name: "leak-ocr-scan",
    about: "a scan blacked out in the image, with an invisible OCR text layer still holding the words",
    page: {
      content: "q 400 0 0 40 72 690 cm /ScanBar Do Q\n" + text(72, 700, "Account:", { mode: 3 }) + text(140, 700, SECRET_TEXT, { mode: 3 }),
    },
    expect: { kind: "invisible-text-on-dark", chars: 16 },
  },
];

/** Pages that look like redactions or dark boxes but hide nothing. */
export const CLEAN = [
  { about: "a real redaction: the number is gone, only the box remains; white text on a black header bar", content: LABEL + box(...BOX) + AFTER + box(72, 740, 300, 20) + text(80, 745, "CONFIDENTIAL EXHIBIT", { color: "1 g" }) },
  { about: "a yellow highlight, an underline and a strike-through line", content: LABEL + SECRET + box(...BOX, "1 1 0 rg") + box(140, 697, 117, 0.8) + box(140, 703.5, 117, 1) },
  { about: "a black frame around the text (outer minus inner rectangle)", content: LABEL + SECRET + "q 0 g 130 690 140 28 re 134 694 132 20 re f* Q\n" },
  { about: "a 30% transparent black box", content: LABEL + SECRET + "q /GS1 gs 0 g 136 695 126 18 re f Q\n", resources: "/ExtGState << /GS1 << /ca 0.3 >> >>" },
  { about: "a scan with an invisible OCR layer; the black area has no text over it", content: "q 400 0 0 40 72 690 cm /ScanClean Do Q\n" + text(72, 700, "Account:", { mode: 3 }) + text(140, 700, SECRET_TEXT, { mode: 3 }) },
  { about: "a black box on an optional-content layer that is switched off", content: LABEL + SECRET + "/OC /Off BDC\n" + box(...BOX) + "EMC\n" },
  { about: "a black box clipped away from the text", content: LABEL + SECRET + "q 300 600 100 50 re W n 0 g 136 695 126 18 re f Q\n" },
  { about: "a yellow rectangle annotation over the text", content: LABEL + SECRET, annots: [squareAnnot("1 1 0 rg")] },
  { about: "a scan of bold type with its invisible OCR layer over the letters", content: "q 400 0 0 40 72 690 cm /ScanBold Do Q\n" + text(72, 700, "Account:", { mode: 3 }) + text(140, 700, SECRET_TEXT, { mode: 3 }) },
  { about: "a scanned barcode with its invisible OCR layer over the bars", content: "q 400 0 0 40 72 690 cm /ScanBarcode Do Q\n" + text(140, 700, SECRET_TEXT, { mode: 3 }) },
  { about: "a dark photo laid over a line of text", content: LABEL + SECRET + "q 400 0 0 40 72 690 cm /Photo Do Q\n" },
  { about: "a black box inside a group drawn at 20% opacity, whose own content says fully opaque", content: LABEL + SECRET + "q /GS1 gs /FmFaint Do Q\n", resources: "/ExtGState << /GS1 << /ca 0.2 /CA 0.2 >> >>" },
  {
    about: "a soft mask whose shape is a black box over the text; the mask is never painted itself",
    content: LABEL + SECRET + "q /SM gs 0.85 g 72 600 300 40 re f Q\n",
    resources: "/ExtGState << /SM << /SMask << /Type /Mask /S /Luminosity /G @MaskShape >> >> >>",
  },
];

export const leakPdf = (fixture) => buildPdf([fixture.page], { xobjects: XOBJECTS });
export const allLeaksPdf = () => buildPdf(LEAKS.map((f) => f.page), { xobjects: XOBJECTS });
export const cleanPdf = () => buildPdf(CLEAN, { xobjects: { ...XOBJECTS, ...CLEAN_XOBJECTS }, hiddenLayer: true });
export { SECRET_TEXT };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = new URL("./fixtures/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const f of LEAKS) writeFileSync(new URL(`${f.name}.pdf`, dir), leakPdf(f));
  writeFileSync(new URL("leak.pdf", dir), allLeaksPdf());
  writeFileSync(new URL("clean.pdf", dir), cleanPdf());
  console.log(`wrote ${LEAKS.length + 2} fixtures to ${fileURLToPath(dir)}`);
}
