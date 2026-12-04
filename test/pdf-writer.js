// A tiny PDF writer for hand-made test fixtures. No dependencies, no compression of its own: page content
// stays readable in a text editor, so a reviewer can see exactly what each fixture draws. (A caller may pass
// an image already compressed, with its /Filter in the dict.)

export class PdfWriter {
  constructor() {
    this.objects = [];
  }

  /** Reserve an object number; fill it later with set(). */
  reserve() {
    this.objects.push(null);
    return this.objects.length;
  }

  set(num, body) {
    this.objects[num - 1] = body;
    return num;
  }

  add(body) {
    return this.set(this.reserve(), body);
  }

  /** A stream object. `data` is a latin1 string (bytes 0-255). */
  stream(dict, data) {
    return this.add(`<< ${dict} /Length ${Buffer.byteLength(data, "latin1")} >>\nstream\n${data}\nendstream`);
  }

  toBuffer(rootNum, trailerExtra = "") {
    let out = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
    const offsets = [];
    this.objects.forEach((body, i) => {
      if (body === null) throw new Error(`object ${i + 1} reserved but never set`);
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xrefAt = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${this.objects.length + 1} /Root ${rootNum} 0 R ${trailerExtra}>>\nstartxref\n${xrefAt}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}

/**
 * Build a document from page specs:
 *   { content: string, resources?: string, annots?: string[] (dict bodies), rotate?: number, size?: [w, h] }
 * Fonts F1 (Helvetica) and F2 (Courier) are always available; `xobjects` adds named XObjects:
 *   { name: { dict, data } }. In `resources`, `@Name` stands for a reference to XObject Name (e.g. a soft mask's /G).
 */
export function buildPdf(pages, { xobjects = {}, hiddenLayer = false } = {}) {
  const w = new PdfWriter();
  const catalog = w.reserve();
  const pagesNum = w.reserve();
  const f1 = w.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const f2 = w.add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  // An optional-content layer that is switched off: content marked /OC /Off must not count.
  const ocg = hiddenLayer ? w.add("<< /Type /OCG /Name (Hidden layer) >>") : null;
  const nums = Object.fromEntries(Object.entries(xobjects).map(([name, { dict, data }]) => [name, w.stream(dict, data)]));
  const xo = Object.entries(nums).map(([name, num]) => `/${name} ${num} 0 R`);
  const resources = (extra = "") =>
    `<< /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> ${xo.length ? `/XObject << ${xo.join(" ")} >>` : ""} ` +
    `${ocg ? `/Properties << /Off ${ocg} 0 R >>` : ""} ${extra.replace(/@(\w+)/g, (_, n) => `${nums[n]} 0 R`)} >>`;
  const kids = pages.map((p) => {
    const [pw, ph] = p.size ?? [612, 792];
    const content = w.stream("", p.content);
    const annots = (p.annots ?? []).map((a) => `${w.add(typeof a === "function" ? a(w) : a)} 0 R`);
    return w.add(
      `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${pw} ${ph}] /Contents ${content} 0 R ` +
        `/Resources ${resources(p.resources)}` +
        (annots.length ? ` /Annots [${annots.join(" ")}]` : "") +
        (p.rotate ? ` /Rotate ${p.rotate}` : "") +
        " >>",
    );
  });
  w.set(pagesNum, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  const oc = ocg ? ` /OCProperties << /OCGs [${ocg} 0 R] /D << /OFF [${ocg} 0 R] /Order [${ocg} 0 R] >> >>` : "";
  w.set(catalog, `<< /Type /Catalog /Pages ${pagesNum} 0 R${oc} >>`);
  return w.toBuffer(catalog);
}

/** Escape a string for a PDF literal string. */
export const lit = (s) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;

/** One line of text at (x, y) in font F1 at `size`. */
export const text = (x, y, s, { size = 12, font = "F1", mode = 0, color = "0 g" } = {}) =>
  `BT ${color} /${font} ${size} Tf ${mode ? `${mode} Tr ` : ""}${x} ${y} Td ${lit(s)} Tj ET\n`;

/** A filled rectangle. */
export const box = (x, y, w, h, color = "0 g") => `q ${color} ${x} ${y} ${w} ${h} re f Q\n`;
