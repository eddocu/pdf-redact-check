// pdf-redact-check detector. Self-contained: no imports, no Node APIs, so the same file runs in
// Node and in a browser. It reads a pdf.js page proxy (pdf.js v4 to v6) and replays the page's
// drawing operators in order, keeping two lists: every glyph that carries extractable text, and every
// opaque thing painted on the page (filled and stroked paths, images, image masks, annotation
// appearances). A glyph is "hidden" when the thing painted on top of it at its sample points is dark,
// when it is drawn in the same dark colour as what is under it, or when it is invisible text (an OCR
// layer) lying on a dark area. Hidden glyphs are grouped by what hides them and reported as findings.

/** pdf.js operator codes (stable across v2 to v6). */
const OPS = {
  setLineWidth: 2, setGState: 9, save: 10, restore: 11, transform: 12,
  moveTo: 13, lineTo: 14, curveTo: 15, curveTo2: 16, curveTo3: 17, closePath: 18, rectangle: 19,
  stroke: 20, closeStroke: 21, fill: 22, eoFill: 23, fillStroke: 24, eoFillStroke: 25,
  closeFillStroke: 26, closeEOFillStroke: 27, endPath: 28, clip: 29, eoClip: 30,
  beginText: 31, endText: 32, setCharSpacing: 33, setWordSpacing: 34, setHScale: 35, setLeading: 36,
  setFont: 37, setTextRenderingMode: 38, setTextRise: 39, moveText: 40, setLeadingMoveText: 41,
  setTextMatrix: 42, nextLine: 43, showText: 44, showSpacedText: 45, nextLineShowText: 46,
  nextLineSetSpacingShowText: 47,
  setStrokeColorN: 53, setFillColorN: 55, setStrokeGray: 56, setFillGray: 57,
  setStrokeRGBColor: 58, setFillRGBColor: 59, setStrokeCMYKColor: 60, setFillCMYKColor: 61,
  shadingFill: 62,
  beginMarkedContent: 69, beginMarkedContentProps: 70, endMarkedContent: 71,
  paintFormXObjectBegin: 74, paintFormXObjectEnd: 75, beginGroup: 76, endGroup: 77,
  beginAnnotation: 80, endAnnotation: 81,
  paintImageMaskXObject: 83, paintImageMaskXObjectGroup: 84, paintImageXObject: 85,
  paintInlineImageXObject: 86, paintInlineImageXObjectGroup: 87, paintImageXObjectRepeat: 88,
  paintImageMaskXObjectRepeat: 89, paintSolidColorImageMask: 90, constructPath: 91,
  setStrokeTransparent: 92, setFillTransparent: 93,
};
const DRAW = { moveTo: 0, lineTo: 1, curveTo: 2, quadraticCurveTo: 3, closePath: 4 };
const ANNOTATION_MODE_ENABLE = 1;

export const KINDS = Object.freeze({
  BOX: "box-over-text",
  IMAGE: "image-over-text",
  ANNOTATION: "annotation-over-text",
  REDACT: "unapplied-redaction",
  SAME_COLOR: "text-matches-dark-background",
  INVISIBLE: "invisible-text-on-dark",
  LIGHT_BOX: "light-box-over-text",
});

export const KIND_DESCRIPTIONS = Object.freeze({
  [KINDS.BOX]: "text drawn under a dark box",
  [KINDS.IMAGE]: "text drawn under a dark image",
  [KINDS.ANNOTATION]: "text under a dark annotation (rectangle, ink, highlight)",
  [KINDS.REDACT]: "text under a redaction mark that was never applied",
  [KINDS.SAME_COLOR]: "text drawn in the same dark colour as the box under it",
  [KINDS.INVISIBLE]: "invisible text (OCR layer) on a blacked-out area",
  [KINDS.LIGHT_BOX]: "text drawn under a light (e.g. white) box",
});

export const DEFAULT_OPTIONS = Object.freeze({
  /**
   * Report a finding only if it hides at least this many non-space characters. Below 4, real filings mostly
   * show a stray dot or letter at a scan's dark edge, and redacted words, names and numbers are longer.
   */
  minChars: 4,
  /** Share of a glyph's sample points that must be hidden. */
  coverage: 0.9,
  /** Luma (0..1) at or below which a colour counts as dark. */
  darkLuma: 0.3,
  /** Also report text under light (e.g. white) boxes. */
  anyColor: false,
  /** Include the hidden text itself in findings. Off by default: findings often end up in CI logs. */
  includeText: false,
  /** Stop after this many pages (per document). */
  maxPages: Infinity,
  /** analyzePage only: list each redaction-like box's rectangle in stats.redactionLikeBoxRects. */
  listBoxes: false,
});

// ---------------------------------------------------------------- geometry

const IDENTITY = [1, 0, 0, 1, 0, 0];
const mul = (a, b) => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];
const invert = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
const scaleOf = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

function bboxOf(pts, out = [Infinity, Infinity, -Infinity, -Infinity]) {
  for (let i = 0; i < pts.length; i += 2) {
    const x = pts[i], y = pts[i + 1];
    if (x < out[0]) out[0] = x;
    if (y < out[1]) out[1] = y;
    if (x > out[2]) out[2] = x;
    if (y > out[3]) out[3] = y;
  }
  return out;
}
const inBox = (b, x, y) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];

/** Unit square [0,1]^2 under m, as a polygon. */
function unitSquare(m) {
  const p = [];
  for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]]) p.push(u * m[0] + v * m[2] + m[4], u * m[1] + v * m[3] + m[5]);
  return p;
}

/** Point in a set of closed polygons, non-zero or even-odd rule. */
function inPolys(polys, evenOdd, x, y) {
  let winding = 0, crossings = 0;
  for (const p of polys) {
    const n = p.length;
    if (n < 6) continue;
    for (let i = 0; i < n; i += 2) {
      const x1 = p[i], y1 = p[i + 1];
      const j = i + 2 < n ? i + 2 : 0;
      const x2 = p[j], y2 = p[j + 1];
      if (y1 <= y) {
        if (y2 > y && (x2 - x1) * (y - y1) - (x - x1) * (y2 - y1) > 0) { winding++; crossings++; }
      } else if (y2 <= y && (x2 - x1) * (y - y1) - (x - x1) * (y2 - y1) < 0) { winding--; crossings++; }
    }
  }
  return evenOdd ? crossings % 2 === 1 : winding !== 0;
}

/** Distance test against polyline segments (stroked paths). */
function nearSegments(segs, hw, x, y) {
  const hw2 = hw * hw;
  for (const p of segs) {
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], ay = p[i + 1], bx = p[i + 2], by = p[i + 3];
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + t * dx - x, ey = ay + t * dy - y;
      if (ex * ex + ey * ey <= hw2) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- colour

function parseColor(args) {
  const a = args?.[0];
  if (typeof a === "string" && a[0] === "#" && a.length === 7) {
    return [parseInt(a.slice(1, 3), 16) / 255, parseInt(a.slice(3, 5), 16) / 255, parseInt(a.slice(5, 7), 16) / 255];
  }
  if (args?.length === 3 && args.every((v) => typeof v === "number")) {
    const k = args.some((v) => v > 1) ? 255 : 1;
    return args.map((v) => v / k);
  }
  return null;
}
const luma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const closeColors = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) <= 0.12;
const hex = (c) => (c ? "#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("") : null);
const WHITE = [1, 1, 1];
// Solid-area test: a grid over the glyph's cell, the share of it that must be dark, and how far the
// darkest and lightest of those points may differ in luma.
const SOLID_ROWS = 7, SOLID_COLS = 9, SOLID_SHARE = 0.95, SOLID_SPREAD = 0.15;

// ---------------------------------------------------------------- images

const ImageKind = { GRAYSCALE_1BPP: 1, RGB_24BPP: 2, RGBA_32BPP: 3 };

/** Turn a pdf.js image object into something we can sample: { width, height, kind, data } or null. */
function sampleable(img) {
  if (!img) return null;
  if (img.data && img.width && img.height) return img;
  if (img.bitmap && typeof OffscreenCanvas !== "undefined") {
    const { width, height } = img.bitmap;
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    ctx.drawImage(img.bitmap, 0, 0);
    return { width, height, kind: ImageKind.RGBA_32BPP, data: ctx.getImageData(0, 0, width, height).data };
  }
  return null;
}

/** [r, g, b] at unit-square coordinates (u, v), or null if transparent or unknown. */
function imageColor(img, u, v) {
  const { width, height, kind, data } = img;
  const px = Math.min(width - 1, Math.floor(u * width));
  const py = Math.min(height - 1, Math.floor((1 - v) * height));
  if (kind === ImageKind.GRAYSCALE_1BPP) {
    const rowBytes = (width + 7) >> 3;
    const bit = (data[py * rowBytes + (px >> 3)] >> (7 - (px & 7))) & 1;
    return bit ? WHITE : [0, 0, 0];
  }
  if (kind === ImageKind.RGB_24BPP) {
    const i = (py * width + px) * 3;
    return [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
  }
  if (kind === ImageKind.RGBA_32BPP) {
    const i = (py * width + px) * 4;
    if (data[i + 3] < 230) return null;
    return [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
  }
  return null;
}

/** Whether an image mask paints at (u, v). Mask data is packed 1 bit per pixel; 0 paints unless inverted. */
function maskPaints(mask, u, v) {
  const { width, height, data } = mask;
  const px = Math.min(width - 1, Math.floor(u * width));
  const py = Math.min(height - 1, Math.floor((1 - v) * height));
  const rowBytes = (width + 7) >> 3;
  const bit = (data[py * rowBytes + (px >> 3)] >> (7 - (px & 7))) & 1;
  return mask.inverseDecode ? bit === 1 : bit === 0;
}

// ---------------------------------------------------------------- paths

/** Parse a pdf.js v5+ path buffer into subpaths of points (already in page space). */
function subpathsFromBuffer(buf, m) {
  const out = [];
  let cur = null, cx = 0, cy = 0, sx = 0, sy = 0;
  const T = (x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
  for (let k = 0; k < buf.length;) {
    switch (buf[k++]) {
      case DRAW.moveTo: {
        cx = sx = buf[k++]; cy = sy = buf[k++];
        cur = { pts: [...T(cx, cy)], closed: false };
        out.push(cur);
        break;
      }
      case DRAW.lineTo: {
        cx = buf[k++]; cy = buf[k++];
        if (!cur) { cur = { pts: [], closed: false }; out.push(cur); }
        cur.pts.push(...T(cx, cy));
        break;
      }
      case DRAW.curveTo: {
        const [x1, y1, x2, y2, x3, y3] = [buf[k++], buf[k++], buf[k++], buf[k++], buf[k++], buf[k++]];
        if (!cur) { cur = { pts: [...T(cx, cy)], closed: false }; out.push(cur); }
        for (let i = 1; i <= 8; i++) {
          const t = i / 8, s = 1 - t;
          const x = s * s * s * cx + 3 * s * s * t * x1 + 3 * s * t * t * x2 + t * t * t * x3;
          const y = s * s * s * cy + 3 * s * s * t * y1 + 3 * s * t * t * y2 + t * t * t * y3;
          cur.pts.push(...T(x, y));
        }
        cx = x3; cy = y3;
        break;
      }
      case DRAW.quadraticCurveTo: {
        const [x1, y1, x2, y2] = [buf[k++], buf[k++], buf[k++], buf[k++]];
        if (!cur) { cur = { pts: [...T(cx, cy)], closed: false }; out.push(cur); }
        for (let i = 1; i <= 6; i++) {
          const t = i / 6, s = 1 - t;
          cur.pts.push(...T(s * s * cx + 2 * s * t * x1 + t * t * x2, s * s * cy + 2 * s * t * y1 + t * t * y2));
        }
        cx = x2; cy = y2;
        break;
      }
      case DRAW.closePath:
        if (cur) cur.closed = true;
        cx = sx; cy = sy;
        cur = null;
        break;
      default:
        return out; // unknown opcode: stop rather than misread the rest
    }
  }
  return out;
}

/** Append pdf.js v4 path operators (separate ops + flat args) to a subpath list. */
function appendLegacyPath(list, ops, args, m) {
  const T = (x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
  let j = 0;
  let cur = list.at(-1) && !list.at(-1).closed ? list.at(-1) : null;
  let cx = list.cx ?? 0, cy = list.cy ?? 0;
  const ensure = () => { if (!cur) { cur = { pts: [...T(cx, cy)], closed: false, raw: [cx, cy] }; list.push(cur); } };
  for (const op of ops) {
    switch (op) {
      case OPS.rectangle: {
        const [x, y, w, h] = args.slice(j, j += 4);
        list.push({ pts: [...T(x, y), ...T(x + w, y), ...T(x + w, y + h), ...T(x, y + h)], closed: true });
        cur = null; cx = x; cy = y;
        break;
      }
      case OPS.moveTo:
        cx = args[j++]; cy = args[j++];
        cur = { pts: [...T(cx, cy)], closed: false, raw: [cx, cy] };
        list.push(cur);
        break;
      case OPS.lineTo:
        ensure();
        cx = args[j++]; cy = args[j++];
        cur.pts.push(...T(cx, cy));
        break;
      case OPS.curveTo: case OPS.curveTo2: case OPS.curveTo3: {
        ensure();
        let x1, y1, x2, y2, x3, y3;
        if (op === OPS.curveTo) [x1, y1, x2, y2, x3, y3] = args.slice(j, j += 6);
        else if (op === OPS.curveTo2) { [x2, y2, x3, y3] = args.slice(j, j += 4); x1 = cx; y1 = cy; }
        else { [x1, y1, x3, y3] = args.slice(j, j += 4); x2 = x3; y2 = y3; }
        for (let i = 1; i <= 8; i++) {
          const t = i / 8, s = 1 - t;
          cur.pts.push(...T(s * s * s * cx + 3 * s * s * t * x1 + 3 * s * t * t * x2 + t * t * t * x3,
            s * s * s * cy + 3 * s * s * t * y1 + 3 * s * t * t * y2 + t * t * t * y3));
        }
        cx = x3; cy = y3;
        break;
      }
      case OPS.closePath:
        if (cur) { cur.closed = true; if (cur.raw) [cx, cy] = cur.raw; }
        cur = null;
        break;
    }
  }
  list.cx = cx; list.cy = cy;
}

const FILL_OPS = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const STROKE_OPS = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const EO_OPS = new Set([OPS.eoFill, OPS.eoFillStroke, OPS.closeEOFillStroke]);
const CLOSE_OPS = new Set([OPS.closeStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);

/** True when a fill region is one rectangle (any rotation): used for the "redaction-like box" count. */
function isRectangle(subpaths) {
  if (subpaths.length !== 1) return false;
  let p = subpaths[0].pts;
  if (p.length === 10 && Math.abs(p[0] - p[8]) < 0.01 && Math.abs(p[1] - p[9]) < 0.01) p = p.slice(0, 8);
  if (p.length !== 8) return false;
  const eps = 0.5;
  return Math.abs(p[0] + p[4] - p[2] - p[6]) < eps && Math.abs(p[1] + p[5] - p[3] - p[7]) < eps;
}

// ---------------------------------------------------------------- state

function freshState(ctm = IDENTITY) {
  return {
    ctm, fill: [0, 0, 0], stroke: [0, 0, 0], fillAlpha: 1, strokeAlpha: 1, blendOk: true, smask: false,
    // What enclosing transparency groups do to everything drawn inside them: their opacity, and whether they
    // reach the page as drawn (normal blend, no soft mask, not a soft mask's own shape). Content inside a
    // group starts again at full opacity, so its own `ca` cannot undo the group's.
    groupAlpha: 1, groupOk: true,
    lineWidth: 1, clip: [], clipUnknown: false, annot: null,
    font: null, fontSize: 0, fontDirection: 1, charSpacing: 0, wordSpacing: 0, hScale: 1, leading: 0, rise: 0,
    mode: 0, textMatrix: null, x: 0, y: 0, lineX: 0, lineY: 0, textClip: false,
  };
}

const OK_BLEND = new Set(["source-over", "normal", "Normal", "multiply", "Multiply", "darken", "Darken"]);

// ---------------------------------------------------------------- page analysis

/**
 * Analyse one pdf.js page proxy.
 * @returns {Promise<{findings: object[], stats: object}>}
 */
/** How long to wait for one font or picture the worker has not sent yet; a missing one is then treated as unknown. */
const OBJECT_WAIT_MS = 2000;
const OBJECT_OPS = new Set([OPS.setFont, OPS.paintImageXObject, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectRepeat]);

/**
 * Waits until the fonts and pictures the operator list names have arrived. pdf.js v6 sends them before the
 * operator list resolves; v4 may not (its operator list can resolve first), and reading a picture that has
 * not arrived would make a black picture over text look unknown instead of dark.
 */
async function objectsArrived(page, fnArray, argsArray) {
  const ids = new Set();
  for (let i = 0; i < fnArray.length; i++) {
    if (!OBJECT_OPS.has(fnArray[i])) continue;
    const ref = argsArray[i]?.[0];
    const id = typeof ref === "string" ? ref : typeof ref?.data === "string" ? ref.data : null;
    if (id) ids.add(id);
  }
  await Promise.all([...ids].map((id) => new Promise((resolve) => {
    const timer = setTimeout(resolve, OBJECT_WAIT_MS);
    const done = () => { clearTimeout(timer); resolve(); };
    try {
      (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, done);
    } catch {
      done();
    }
  })));
}

export async function analyzePage(page, options = {}) {
  const opt = { ...DEFAULT_OPTIONS, ...options };
  const pageNumber = page.pageNumber ?? page._pageIndex + 1;

  const [opList, annotations] = await Promise.all([
    page.getOperatorList({ intent: "display", annotationMode: ANNOTATION_MODE_ENABLE }),
    page.getAnnotations({ intent: "display" }).catch(() => []),
  ]);
  const ocConfig = options.optionalContentConfig ?? null;
  const annotType = new Map(annotations.map((a) => [a.id, a.subtype]));

  const items = []; // opaque paint, in drawing order
  const glyphs = []; // glyphs with extractable text, in drawing order
  let seq = 0;
  const stats = { glyphs: 0, items: 0, images: 0, redactionLikeBoxes: 0, redactAnnotations: 0, darkAnnotations: 0 };

  const getObj = (id) => {
    if (typeof id !== "string") return id;
    try {
      return id.startsWith("g_") ? page.commonObjs.get(id) : page.objs.get(id);
    } catch {
      return null;
    }
  };

  // Images arrive as an object id (XObjects), an object whose `data` is an id (masks), or inline data.
  const resolveImage = (ref) => (typeof ref === "string" ? getObj(ref) : typeof ref?.data === "string" ? getObj(ref.data) : ref);

  let st = freshState();
  const stack = [];
  const ocStack = [true];
  let legacyPath = []; // pdf.js v4 accumulates the path across constructPath ops
  let pendingClip = null;

  const visible = () => ocStack[ocStack.length - 1];
  const canRecord = () => visible() && !st.clipUnknown && !st.smask && st.blendOk && st.groupOk;
  const fillOpacity = () => st.fillAlpha * st.groupAlpha;
  const strokeOpacity = () => st.strokeAlpha * st.groupAlpha;

  const addItem = (item) => {
    item.seq = ++seq;
    item.id = items.length;
    item.clip = st.clip;
    item.annot = st.annot;
    items.push(item);
  };

  const paintPath = (fn, subpaths) => {
    if (CLOSE_OPS.has(fn) && subpaths.length) subpaths[subpaths.length - 1].closed = true;
    if (subpaths.length && canRecord()) {
      if (FILL_OPS.has(fn) && st.fill && fillOpacity() >= 0.95) {
        const polys = subpaths.map((s) => s.pts).filter((p) => p.length >= 6);
        if (polys.length) {
          const bbox = [Infinity, Infinity, -Infinity, -Infinity];
          for (const p of polys) bboxOf(p, bbox);
          if (bbox[2] - bbox[0] >= 0.5 && bbox[3] - bbox[1] >= 0.5) {
            addItem({ type: "fill", polys, evenOdd: EO_OPS.has(fn), bbox, color: st.fill, rect: isRectangle(subpaths) });
          }
        }
      }
      if (STROKE_OPS.has(fn) && st.stroke && strokeOpacity() >= 0.95) {
        const hw = (st.lineWidth * scaleOf(st.ctm)) / 2;
        if (hw >= 0.75) {
          const segs = subpaths.map((s) => (s.closed ? [...s.pts, s.pts[0], s.pts[1]] : s.pts)).filter((p) => p.length >= 4);
          if (segs.length) {
            const bbox = [Infinity, Infinity, -Infinity, -Infinity];
            for (const p of segs) bboxOf(p, bbox);
            bbox[0] -= hw; bbox[1] -= hw; bbox[2] += hw; bbox[3] += hw;
            addItem({ type: "stroke", segs, hw, bbox, color: st.stroke });
          }
        }
      }
    }
    if (pendingClip) {
      const polys = subpaths.map((s) => s.pts).filter((p) => p.length >= 6);
      if (polys.length) {
        const bbox = [Infinity, Infinity, -Infinity, -Infinity];
        for (const p of polys) bboxOf(p, bbox);
        st.clip = [...st.clip, { polys, evenOdd: pendingClip === "eo", bbox }];
      } else {
        st.clip = [...st.clip, { polys: [], evenOdd: false, bbox: [0, 0, -1, -1] }]; // empty clip: nothing paints
      }
      pendingClip = null;
    }
  };

  const addImage = (m, img, isMask) => {
    if (!canRecord() || fillOpacity() < 0.95) return;
    const inv = invert(m);
    if (!inv) return;
    const poly = unitSquare(m);
    if (isMask && !st.fill) return;
    stats.images++;
    addItem({ type: isMask ? "mask" : "image", inv, bbox: bboxOf(poly), img, color: isMask ? st.fill : null, decoded: undefined });
  };

  const showText = (glyphList) => {
    const font = st.font;
    if (!font || !st.fontSize) return;
    const fm = font.fontMatrix || [0.001, 0, 0, 0.001, 0, 0];
    const fontSize = st.fontSize;
    const dir = st.fontDirection;
    const was = fontSize * fm[0];
    const hScale = st.hScale * dir;
    const vertical = !!font.vertical;
    const spacingDir = vertical ? 1 : -1;
    const m = st.textMatrix ? mul(st.ctm, st.textMatrix) : st.ctm;
    const em = fontSize * Math.hypot(m[2], m[3]); // glyph height in page units
    const modeFill = st.mode & 3;
    const invisible = modeFill === 3 || (modeFill === 1 ? strokeOpacity() : fillOpacity()) < 0.1;
    const color = invisible ? null : modeFill === 1 ? st.stroke : st.fill;
    if (st.mode >= 4) st.textClip = true;
    let x = 0;
    let spaceBefore = false;
    for (const g of glyphList) {
      if (typeof g === "number") {
        x += (spacingDir * g * fontSize) / 1000;
        if (g < -200) spaceBefore = true;
        continue;
      }
      if (!g) continue;
      const spacing = (g.isSpace ? st.wordSpacing : 0) + st.charSpacing;
      let width = g.width ?? 0;
      if (vertical && g.vmetric) width = -g.vmetric[0];
      const adv = width * was;
      const xBefore = x;
      x += vertical ? adv - spacing * dir : adv + spacing * dir;
      const ch = g.unicode ?? "";
      if (g.isSpace || !ch.trim()) { spaceBefore = true; continue; }
      if (!visible()) continue;
      // Sample points in text space, then to page space.
      const pts = [];
      const corners = [];
      if (!vertical) {
        const x0 = st.x + xBefore * hScale;
        const w = (adv || fontSize * 0.5) * hScale;
        const y0 = st.y + st.rise;
        for (const v of [0.15, 0.35, 0.55]) {
          for (const u of [0.2, 0.4, 0.6, 0.8]) {
            const tx = x0 + u * w, ty = y0 + v * fontSize * dir;
            pts.push(tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]);
          }
        }
        for (const [u, v] of [[0, -0.2], [1, -0.2], [1, 0.8], [0, 0.8]]) {
          const tx = x0 + u * w, ty = y0 + v * fontSize * dir;
          corners.push(tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]);
        }
      } else {
        const cx = st.x, yTop = st.y - xBefore, h = adv || fontSize;
        for (const v of [0.2, 0.4, 0.6, 0.8]) {
          for (const u of [-0.3, 0, 0.3]) {
            const tx = cx + u * fontSize, ty = yTop - v * h;
            pts.push(tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]);
          }
        }
        for (const [u, v] of [[-0.5, 0], [0.5, 0], [0.5, 1], [-0.5, 1]]) {
          const tx = cx + u * fontSize, ty = yTop - v * h;
          corners.push(tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]);
        }
      }
      // Baseline start and end in page space, for joining hidden text back into words and lines.
      const [sx, sy, ex, ey] = vertical
        ? [st.x, st.y - xBefore, st.x, st.y - xBefore - (adv || fontSize)]
        : [st.x + xBefore * hScale, st.y + st.rise, st.x + (xBefore + (adv || fontSize * 0.5)) * hScale, st.y + st.rise];
      // The glyph's cell as an origin and two edge vectors in page space, for the solid-area test.
      const frame = vertical
        ? (() => {
            const ax = st.x - fontSize * 0.5, ay = st.y - xBefore, h = adv || fontSize;
            return [ax * m[0] + ay * m[2] + m[4], ax * m[1] + ay * m[3] + m[5], -h * m[2], -h * m[3], fontSize * m[0], fontSize * m[1]];
          })()
        : (() => {
            const w = (adv || fontSize * 0.5) * hScale, up = 0.7 * fontSize * dir;
            return [sx * m[0] + sy * m[2] + m[4], sx * m[1] + sy * m[3] + m[5], w * m[0], w * m[1], up * m[2], up * m[3]];
          })();
      glyphs.push({
        seq: ++seq, ch, pts, bbox: bboxOf(corners), frame, color, invisible, annot: st.annot, em, spaceBefore,
        ox: sx * m[0] + sy * m[2] + m[4], oy: sx * m[1] + sy * m[3] + m[5],
        ex: ex * m[0] + ey * m[2] + m[4], ey: ex * m[1] + ey * m[3] + m[5],
      });
      spaceBefore = false;
    }
    if (vertical) st.y -= x;
    else st.x += x * hScale;
  };

  const { fnArray, argsArray } = opList;
  await objectsArrived(page, fnArray, argsArray);
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    switch (fn) {
      case OPS.save: stack.push(st); st = { ...st }; break;
      case OPS.restore: if (stack.length) st = stack.pop(); break;
      case OPS.transform: st.ctm = mul(st.ctm, args); break;
      case OPS.setLineWidth: st.lineWidth = args[0]; break;
      case OPS.setGState:
        for (const [key, value] of args[0] ?? []) {
          if (key === "ca") st.fillAlpha = value;
          else if (key === "CA") st.strokeAlpha = value;
          else if (key === "LW") st.lineWidth = value;
          else if (key === "BM") st.blendOk = OK_BLEND.has(value);
          else if (key === "SMask") st.smask = !!value;
          else if (key === "Font") {
            st.font = getObj(value[0]);
            st.fontSize = Math.abs(value[1]);
            st.fontDirection = value[1] < 0 ? -1 : 1;
          }
        }
        break;
      case OPS.setFillRGBColor: case OPS.setFillGray: case OPS.setFillCMYKColor: st.fill = parseColor(args); break;
      case OPS.setStrokeRGBColor: case OPS.setStrokeGray: case OPS.setStrokeCMYKColor: st.stroke = parseColor(args); break;
      case OPS.setFillColorN: st.fill = parseColor(args); break; // patterns and shadings: unknown colour
      case OPS.setStrokeColorN: st.stroke = parseColor(args); break;
      case OPS.setFillTransparent: st.fill = null; break;
      case OPS.setStrokeTransparent: st.stroke = null; break;

      case OPS.constructPath: {
        if (typeof args[0] === "number") {
          const buf = args[1]?.[0];
          paintPath(args[0], buf ? subpathsFromBuffer(buf, st.ctm) : []);
        } else {
          appendLegacyPath(legacyPath, args[0], args[1], st.ctm);
        }
        break;
      }
      case OPS.rectangle: case OPS.moveTo: case OPS.lineTo: case OPS.curveTo: case OPS.curveTo2: case OPS.curveTo3: case OPS.closePath:
        appendLegacyPath(legacyPath, [fn], args ?? [], st.ctm);
        break;
      case OPS.fill: case OPS.eoFill: case OPS.stroke: case OPS.closeStroke: case OPS.fillStroke: case OPS.eoFillStroke:
      case OPS.closeFillStroke: case OPS.closeEOFillStroke: case OPS.endPath:
        paintPath(fn, legacyPath);
        legacyPath = [];
        break;
      case OPS.clip: pendingClip = "nz"; break;
      case OPS.eoClip: pendingClip = "eo"; break;
      case OPS.shadingFill: break; // gradients: colour varies, never treated as a box

      case OPS.beginText: st.textMatrix = null; st.x = st.lineX = 0; st.y = st.lineY = 0; st.textClip = false; break;
      case OPS.endText: if (st.textClip) { st.clipUnknown = true; st.textClip = false; } break;
      case OPS.setFont:
        st.font = getObj(args[0]);
        st.fontSize = Math.abs(args[1]);
        st.fontDirection = args[1] < 0 ? -1 : 1;
        break;
      case OPS.setTextMatrix: {
        const m = args.length === 1 ? args[0] : args;
        st.textMatrix = Array.from(m);
        st.x = st.lineX = 0; st.y = st.lineY = 0;
        break;
      }
      case OPS.moveText: st.x = st.lineX += args[0]; st.y = st.lineY += args[1]; break;
      case OPS.setLeadingMoveText: st.leading = args[1]; st.x = st.lineX += args[0]; st.y = st.lineY += args[1]; break;
      case OPS.setLeading: st.leading = -args[0]; break;
      case OPS.nextLine: st.x = st.lineX += 0; st.y = st.lineY += st.leading; break;
      case OPS.setCharSpacing: st.charSpacing = args[0]; break;
      case OPS.setWordSpacing: st.wordSpacing = args[0]; break;
      case OPS.setHScale: st.hScale = args[0] / 100; break;
      case OPS.setTextRise: st.rise = args[0]; break;
      case OPS.setTextRenderingMode: st.mode = args[0]; break;
      case OPS.showText: showText(args[0]); break;
      case OPS.showSpacedText: showText(args[0]); break;
      case OPS.nextLineShowText: st.x = st.lineX; st.y = st.lineY += st.leading; showText(args[0]); break;

      case OPS.paintFormXObjectBegin: {
        stack.push(st); st = { ...st };
        if (args[0]) st.ctm = mul(st.ctm, args[0]);
        const b = args[1];
        if (b) {
          const poly = [];
          for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]) {
            poly.push(x * st.ctm[0] + y * st.ctm[2] + st.ctm[4], x * st.ctm[1] + y * st.ctm[3] + st.ctm[5]);
          }
          st.clip = [...st.clip, { polys: [poly], evenOdd: false, bbox: bboxOf(poly) }];
        }
        break;
      }
      case OPS.paintFormXObjectEnd: if (stack.length) st = stack.pop(); break;
      case OPS.beginGroup: {
        // The group is drawn as one picture with the current opacity, blend mode and soft mask; inside it
        // those start fresh. A group that is a soft mask's shape (`smask`) is never painted at all.
        const g = args[0] ?? {};
        stack.push(st);
        st = {
          ...st,
          groupAlpha: st.groupAlpha * st.fillAlpha,
          groupOk: st.groupOk && st.blendOk && !st.smask && !g.smask && !g.hasSoftMask,
          fillAlpha: 1, strokeAlpha: 1, blendOk: true, smask: false,
        };
        break;
      }
      case OPS.endGroup: if (stack.length) st = stack.pop(); break;

      case OPS.beginAnnotation: {
        const [id, rect, transform, matrix] = args;
        stack.push(st);
        st = freshState(mul(transform ?? IDENTITY, matrix ?? IDENTITY));
        st.annot = id;
        if (rect) {
          const poly = [rect[0], rect[1], rect[2], rect[1], rect[2], rect[3], rect[0], rect[3]];
          st.clip = [{ polys: [poly], evenOdd: false, bbox: bboxOf(poly) }];
        }
        break;
      }
      case OPS.endAnnotation: if (stack.length) st = stack.pop(); break;

      case OPS.beginMarkedContent: ocStack.push(visible()); break;
      case OPS.beginMarkedContentProps: {
        let vis = visible();
        if (vis && args[0] === "OC" && ocConfig) {
          try { vis = ocConfig.isVisible(args[1]); } catch { /* keep visible */ }
        }
        ocStack.push(vis);
        break;
      }
      case OPS.endMarkedContent: if (ocStack.length > 1) ocStack.pop(); break;

      case OPS.paintImageXObject: addImage(st.ctm, args[0], false); break;
      case OPS.paintInlineImageXObject: addImage(st.ctm, args[0], false); break;
      case OPS.paintImageXObjectRepeat: {
        const [objId, sx, sy, positions] = args;
        for (let k = 0; k + 1 < positions.length; k += 2) addImage(mul(st.ctm, [sx, 0, 0, sy, positions[k], positions[k + 1]]), objId, false);
        break;
      }
      case OPS.paintImageMaskXObject: addImage(st.ctm, args[0], true); break;
      case OPS.paintImageMaskXObjectGroup:
        for (const im of args[0] ?? []) addImage(mul(st.ctm, im.transform ?? IDENTITY), im, true);
        break;
      case OPS.paintImageMaskXObjectRepeat: {
        const [img, sx, kx = 0, ky = 0, sy, positions] = args;
        for (let k = 0; k + 1 < positions.length; k += 2) addImage(mul(st.ctm, [sx, kx, ky, sy, positions[k], positions[k + 1]]), img, true);
        break;
      }
      case OPS.paintSolidColorImageMask: {
        if (canRecord() && st.fill && fillOpacity() >= 0.95) {
          const poly = unitSquare(st.ctm);
          const bbox = bboxOf(poly);
          if (bbox[2] - bbox[0] >= 0.5 && bbox[3] - bbox[1] >= 0.5) {
            addItem({ type: "fill", polys: [poly], evenOdd: false, bbox, color: st.fill, rect: true });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // Redaction marks that were never applied: whatever lies under them is still in the file.
  for (const a of annotations) {
    if (a.subtype !== "Redact") continue;
    stats.redactAnnotations++;
    const polys = [];
    const q = a.quadPoints;
    if (q && q.length >= 8) {
      for (let k = 0; k + 7 < q.length; k += 8) polys.push([q[k], q[k + 1], q[k + 2], q[k + 3], q[k + 6], q[k + 7], q[k + 4], q[k + 5]]);
    } else if (a.rect) {
      const r = a.rect;
      polys.push([r[0], r[1], r[2], r[1], r[2], r[3], r[0], r[3]]);
    }
    if (!polys.length) continue;
    const bbox = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of polys) bboxOf(p, bbox);
    items.push({ type: "redact", polys, evenOdd: false, bbox, color: null, seq: Infinity, id: items.length, clip: [], annot: a.id });
  }

  stats.glyphs = glyphs.length;
  stats.items = items.length;

  // --- spatial index: a grid over the page; each cell lists item ids in drawing order.
  const world = [Infinity, Infinity, -Infinity, -Infinity];
  for (const g of glyphs) { world[0] = Math.min(world[0], g.bbox[0]); world[1] = Math.min(world[1], g.bbox[1]); world[2] = Math.max(world[2], g.bbox[2]); world[3] = Math.max(world[3], g.bbox[3]); }
  const findings = [];
  if (!glyphs.length) {
    countRedactionLikeBoxes(items, stats, opt, page);
    return { findings, stats };
  }
  const N = 32;
  const cw = Math.max(1e-6, (world[2] - world[0]) / N), chh = Math.max(1e-6, (world[3] - world[1]) / N);
  const cells = Array.from({ length: N * N }, () => []);
  const cellIndex = (x, y) => {
    const cx = Math.floor((x - world[0]) / cw), cy = Math.floor((y - world[1]) / chh);
    if (cx < 0 || cy < 0 || cx >= N || cy >= N) return -1;
    return cy * N + cx;
  };
  for (const it of items) {
    const x0 = Math.max(0, Math.floor((it.bbox[0] - world[0]) / cw)), x1 = Math.min(N - 1, Math.floor((it.bbox[2] - world[0]) / cw));
    const y0 = Math.max(0, Math.floor((it.bbox[1] - world[1]) / chh)), y1 = Math.min(N - 1, Math.floor((it.bbox[3] - world[1]) / chh));
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) cells[cy * N + cx].push(it.id);
  }

  /** Colour an item paints at (x, y), or null when it does not paint there. */
  const probe = (it, x, y) => {
    if (!inBox(it.bbox, x, y)) return null;
    for (const c of it.clip) if (!inBox(c.bbox, x, y) || !inPolys(c.polys, c.evenOdd, x, y)) return null;
    switch (it.type) {
      case "fill": return inPolys(it.polys, it.evenOdd, x, y) ? it.color : null;
      case "stroke": return nearSegments(it.segs, it.hw, x, y) ? it.color : null;
      case "image": case "mask": {
        const m = it.inv;
        const u = x * m[0] + y * m[2] + m[4], v = x * m[1] + y * m[3] + m[5];
        if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
        if (it.decoded === undefined) it.decoded = sampleable(resolveImage(it.img));
        if (!it.decoded) return null;
        if (it.type === "mask") return maskPaints(it.decoded, u, v) ? it.color : null;
        return imageColor(it.decoded, u, v);
      }
      case "redact": return inPolys(it.polys, false, x, y) ? WHITE : null;
      default: return null;
    }
  };

  const isDark = (c) => c && luma(c) <= opt.darkLuma;
  /**
   * Whether an item is solid and evenly dark over the glyph's whole cell. Pictures are dark at a few points
   * for many reasons (scanned type, barcodes, rules, photos); a blacked-out area is dark everywhere.
   */
  const solidDark = (it, g) => {
    const [px, py, ax, ay, bx, by] = g.frame;
    let dark = 0, lo = 1, hi = 0;
    for (let i = 0; i < SOLID_ROWS; i++) {
      for (let j = 0; j < SOLID_COLS; j++) {
        const a = 0.05 + (0.9 * j) / (SOLID_COLS - 1), b = 0.05 + (0.9 * i) / (SOLID_ROWS - 1);
        const c = probe(it, px + a * ax + b * bx, py + a * ay + b * by);
        if (!isDark(c)) continue;
        dark++;
        const l = luma(c);
        if (l < lo) lo = l;
        if (l > hi) hi = l;
      }
    }
    return dark >= SOLID_SHARE * SOLID_ROWS * SOLID_COLS && hi - lo <= SOLID_SPREAD;
  };
  const hiddenGlyphs = [];
  for (const g of glyphs) {
    const n = g.pts.length / 2;
    const tally = new Map(); // "class|itemId" -> count
    let hidden = 0;
    for (let s = 0; s < n; s++) {
      const x = g.pts[2 * s], y = g.pts[2 * s + 1];
      const ci = cellIndex(x, y);
      const list = ci >= 0 ? cells[ci] : [];
      let cls = null, by = null;
      // 1. Unapplied redaction marks.
      for (let k = list.length - 1; k >= 0; k--) {
        const it = items[list[k]];
        if (it.type !== "redact") break;
        if (it.annot !== g.annot && probe(it, x, y)) { cls = "redact"; by = it; break; }
      }
      // 2. Topmost opaque paint drawn after the glyph.
      if (!cls) {
        for (let k = list.length - 1; k >= 0; k--) {
          const it = items[list[k]];
          if (it.seq <= g.seq) break;
          if (it.type === "redact" || (g.annot !== null && it.annot === g.annot)) continue;
          const c = probe(it, x, y);
          if (!c) continue;
          if (isDark(c)) { cls = "dark-cover"; by = it; }
          else if (opt.anyColor) { cls = "light-cover"; by = it; }
          else { cls = "covered-light"; by = it; }
          break;
        }
      }
      // 3. Glyph is on top: what is under it?
      if (!cls && (g.invisible || g.color)) {
        let back = null, backColor = WHITE;
        let lo = 0, hi = list.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (items[list[mid]].seq < g.seq) lo = mid + 1; else hi = mid; }
        for (let k = lo - 1; k >= 0; k--) {
          const it = items[list[k]];
          const c = probe(it, x, y);
          if (c) { back = it; backColor = c; break; }
        }
        if (back && isDark(backColor)) {
          if (g.invisible) { cls = "dark-invisible"; by = back; }
          else if (closeColors(g.color, backColor)) { cls = "dark-same"; by = back; }
          else back.textOnTop = true;
        }
      }
      if (cls && cls !== "covered-light") {
        hidden++;
        const key = `${cls}|${by.id}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
      }
    }
    if (hidden / n >= opt.coverage) {
      let best = null, bestN = 0;
      for (const [k, v] of tally) if (v > bestN) { best = k; bestN = v; }
      const [cls, idStr] = best.split("|");
      const it = items[+idStr];
      // Pictures, and anything behind invisible or same-coloured text, must be a solid dark area.
      const picture = it.type === "image" || it.type === "mask";
      if ((picture || cls === "dark-invisible" || cls === "dark-same") && cls !== "redact" && cls !== "light-cover" && !solidDark(it, g)) continue;
      let kind;
      if (cls === "redact") kind = KINDS.REDACT;
      else if (cls === "light-cover") kind = KINDS.LIGHT_BOX;
      else if (cls === "dark-invisible") kind = KINDS.INVISIBLE;
      else if (cls === "dark-same") kind = KINDS.SAME_COLOR;
      else if (it.annot !== null) kind = KINDS.ANNOTATION;
      else if (it.type === "image" || it.type === "mask") kind = KINDS.IMAGE;
      else kind = KINDS.BOX;
      hiddenGlyphs.push({ g, kind, it });
    }
  }

  // --- group hidden glyphs by what hides them.
  const groups = new Map();
  for (const h of hiddenGlyphs) {
    const key = `${h.kind}|${h.it.id}`;
    let f = groups.get(key);
    if (!f) {
      f = { kind: h.kind, it: h.it, glyphs: [] };
      groups.set(key, f);
    }
    f.glyphs.push(h.g);
  }
  for (const f of groups.values()) {
    const chars = f.glyphs.reduce((n, g) => n + [...g.ch].filter((c) => c.trim()).length, 0);
    if (chars < opt.minChars) continue;
    const bbox = [Infinity, Infinity, -Infinity, -Infinity];
    for (const g of f.glyphs) {
      bbox[0] = Math.min(bbox[0], g.bbox[0]); bbox[1] = Math.min(bbox[1], g.bbox[1]);
      bbox[2] = Math.max(bbox[2], g.bbox[2]); bbox[3] = Math.max(bbox[3], g.bbox[3]);
    }
    const finding = {
      page: pageNumber,
      kind: f.kind,
      chars,
      bbox: bbox.map((v) => Math.round(v * 10) / 10),
      cover: {
        type: f.it.type,
        color: f.it.type === "image" || f.it.type === "redact" ? null : hex(f.it.color),
        annotation: f.it.annot !== null ? annotType.get(f.it.annot) ?? "unknown" : null,
      },
    };
    if (opt.includeText) finding.text = joinText(f.glyphs);
    findings.push(finding);
  }
  findings.sort((a, b) => b.bbox[3] - a.bbox[3] || a.bbox[0] - b.bbox[0]);
  countRedactionLikeBoxes(items, stats, opt, page);
  stats.hiddenChars = findings.reduce((n, f) => n + f.chars, 0);
  return { findings, stats };
}

/** Count dark, opaque, text-line-sized rectangles with no visible text on top: what redaction tools leave. */
/** Share of a grid over the item's box that its clipping paths leave visible. */
function paintedShare(it) {
  let inside = 0;
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) {
      const x = it.bbox[0] + ((j + 0.5) / 6) * (it.bbox[2] - it.bbox[0]);
      const y = it.bbox[1] + ((i + 0.5) / 6) * (it.bbox[3] - it.bbox[1]);
      if (it.clip.every((c) => inBox(c.bbox, x, y) && inPolys(c.polys, c.evenOdd, x, y))) inside++;
    }
  }
  return inside / 36;
}

function touchesDesign(box, items, opt) {
  const [x0, y0, x1, y1] = box.bbox;
  const h = y1 - y0;
  for (const d of items) {
    if (d === box || d.annot !== null || (d.type !== "fill" && d.type !== "stroke")) continue;
    if (!d.color || luma(d.color) > opt.darkLuma) continue;
    const b = d.bbox;
    if (b[0] > x1 + 1 || b[2] < x0 - 1 || b[1] > y1 + 1 || b[3] < y0 - 1) continue;
    const sameLine = d.type === "fill" && Math.abs(b[1] - y0) <= 1 && Math.abs(b[3] - b[1] - h) <= 1;
    if (!sameLine) return true;
  }
  return false;
}

function countRedactionLikeBoxes(items, stats, opt, page) {
  const view = page.view ?? [0, 0, 612, 792];
  const pageArea = Math.abs((view[2] - view[0]) * (view[3] - view[1])) || 612 * 792;
  for (const it of items) {
    if (it.type === "fill" && it.annot !== null && it.color && luma(it.color) <= opt.darkLuma) stats.darkAnnotations++;
    if (it.type !== "fill" || !it.rect || it.annot !== null || it.textOnTop) continue;
    if (!it.color || luma(it.color) > opt.darkLuma) continue;
    const w = it.bbox[2] - it.bbox[0], h = it.bbox[3] - it.bbox[1];
    const thin = Math.min(w, h), long = Math.max(w, h);
    // Shaped like a blacked-out word or line: not a filled checkbox (square), not a page-sized panel.
    if (!(thin >= 5 && thin <= 80 && long >= 10 && long >= 1.5 * thin && (w * h) / pageArea < 0.5)) continue;
    // Actually painted: a rectangle clipped to a signature, seal or scanned drawing is not a box.
    if (it.clip.length && paintedShare(it) < 0.9) continue;
    // Free-standing: a form's heading tab or frame touches its rules and bars. Another box of the same
    // height on the same line is fine (two blacked-out words side by side).
    if (touchesDesign(it, items, opt)) continue;
    {
      stats.redactionLikeBoxes++;
      if (opt.listBoxes) (stats.redactionLikeBoxRects ??= []).push(it.bbox.map((v) => Math.round(v * 10) / 10));
    }
  }
}

/** Rebuild readable text from hidden glyphs: spaces at gaps, newlines at line changes. */
function joinText(gs) {
  let out = "";
  let prev = null;
  for (const g of gs) {
    if (prev) {
      // Measure the gap in the previous glyph's own writing direction, so rotated text joins too.
      const em = Math.max(prev.em, 1);
      const len = Math.hypot(prev.ex - prev.ox, prev.ey - prev.oy) || 1;
      const ux = (prev.ex - prev.ox) / len, uy = (prev.ey - prev.oy) / len;
      const rx = g.ox - prev.ex, ry = g.oy - prev.ey;
      const along = rx * ux + ry * uy, across = Math.abs(ry * ux - rx * uy);
      if (across > 0.6 * em || along < -2 * em) out += "\n";
      else if (g.spaceBefore || along > 0.25 * em) out += " ";
    }
    out += g.ch;
    prev = g;
  }
  return out;
}

/**
 * Analyse a whole pdf.js document proxy.
 * @returns {Promise<{pages: number, pagesChecked: number, findings: object[], stats: object}>}
 */
export async function analyzeDocument(doc, options = {}) {
  const opt = { ...DEFAULT_OPTIONS, ...options };
  let optionalContentConfig = null;
  try {
    optionalContentConfig = await doc.getOptionalContentConfig();
  } catch { /* no optional content */ }
  const pages = doc.numPages;
  const last = Math.min(pages, opt.maxPages);
  const findings = [];
  const stats = { glyphs: 0, images: 0, redactionLikeBoxes: 0, redactAnnotations: 0, darkAnnotations: 0, hiddenChars: 0, pagesWithRedactionLikeBoxes: 0 };
  for (let n = 1; n <= last; n++) {
    const page = await doc.getPage(n);
    try {
      const r = await analyzePage(page, { ...opt, optionalContentConfig });
      findings.push(...r.findings);
      for (const k of ["glyphs", "images", "redactionLikeBoxes", "redactAnnotations", "darkAnnotations"]) stats[k] += r.stats[k] ?? 0;
      stats.hiddenChars += r.stats.hiddenChars ?? 0;
      if (r.stats.redactionLikeBoxes) stats.pagesWithRedactionLikeBoxes++;
    } finally {
      page.cleanup?.();
    }
    opt.onPage?.(n, last);
  }
  return { pages, pagesChecked: last, findings, stats };
}
