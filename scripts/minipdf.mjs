/**
 * A very small PDF writer — filled and stroked vector paths, and nothing else.
 *
 * Written rather than taken from a library because the poster needs exactly one thing: a page of a
 * stated physical size holding paths. All text is already converted to outlines upstream, so there
 * are no fonts to embed, no images, no transparency groups — the parts that make PDF generation
 * genuinely hard are absent, and a dependency would mostly be code this never calls.
 *
 * Why PDF at all: Prodigi resamples and centre-crops raster assets to fit a product
 * ("by default we will crop your image centrally"), but states that "PDF files are processed exactly
 * at the size they are received". A vector PDF therefore sidesteps both the softening and the crop,
 * and has no resolution to be too low for.
 *
 * Coordinates in: the caller's pixel space, y DOWN from the top left, the same space the SVG uses.
 * Coordinates out: PDF points, y UP from the bottom left. One flip matrix at the top of the content
 * stream does that conversion, so callers never think about it.
 */

const PT_PER_IN = 72;

// ---- colour ----------------------------------------------------------------------------------
const hslToRgb = (h, s, l) => {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
};
/** '#RRGGBB' or 'hsl(H S% L%)' -> [r,g,b] in 0..1. */
function parseColour(c) {
  if (!c || c === 'none') return null;
  if (c[0] === '#') {
    const n = parseInt(c.slice(1), 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  const m = c.match(/hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/i);
  if (m) return hslToRgb(+m[1], +m[2], +m[3]);
  throw new Error(`minipdf: colour not understood: ${c}`);
}
const col = (c, stroke) => { const v = parseColour(c); return v ? `${v.map((x) => x.toFixed(4)).join(' ')} ${stroke ? 'RG' : 'rg'}\n` : ''; };

// ---- path data -------------------------------------------------------------------------------
/**
 * SVG path data -> PDF path operators. Handles M/L/C/Q/Z, absolute only, which is all this project
 * emits (the tracer writes M/L/Z; the glyph outliner writes M/L/C/Q/Z).
 *
 * PDF has no quadratic operator, so Q is raised to a cubic — the standard control-point conversion,
 * exact rather than approximate.
 */
function pathToPdf(d) {
  const toks = d.match(/[MLCQZmlcqz]|-?[\d.]+(?:e-?\d+)?/g) || [];
  let out = '';
  let i = 0, cx = 0, cy = 0;
  const num = () => +toks[i++];
  while (i < toks.length) {
    const t = toks[i++];
    if (t === 'M') { cx = num(); cy = num(); out += `${cx} ${cy} m\n`; }
    else if (t === 'L') { cx = num(); cy = num(); out += `${cx} ${cy} l\n`; }
    else if (t === 'C') { const a = num(), b = num(), c = num(), e = num(), f = num(), g = num(); cx = f; cy = g; out += `${a} ${b} ${c} ${e} ${f} ${g} c\n`; }
    else if (t === 'Q') {
      const qx = num(), qy = num(), x = num(), y = num();
      const c1x = cx + (2 / 3) * (qx - cx), c1y = cy + (2 / 3) * (qy - cy);
      const c2x = x + (2 / 3) * (qx - x), c2y = y + (2 / 3) * (qy - y);
      out += `${c1x.toFixed(3)} ${c1y.toFixed(3)} ${c2x.toFixed(3)} ${c2y.toFixed(3)} ${x} ${y} c\n`;
      cx = x; cy = y;
    } else if (t === 'Z' || t === 'z') out += 'h\n';
    else if (/[mlcq]/.test(t)) throw new Error('minipdf: relative path commands are not supported');
  }
  return out;
}

/** Rounded rectangle as four corner curves; PDF has no primitive for it. */
function roundRect(x, y, w, h, r) {
  if (!r) return `${x} ${y} ${w} ${h} re\n`;
  const k = r * 0.5523;
  return (
    `${x + r} ${y} m\n` +
    `${x + w - r} ${y} l\n` +
    `${x + w - r + k} ${y} ${x + w} ${y + r - k} ${x + w} ${y + r} c\n` +
    `${x + w} ${y + h - r} l\n` +
    `${x + w} ${y + h - r + k} ${x + w - r + k} ${y + h} ${x + w - r} ${y + h} c\n` +
    `${x + r} ${y + h} l\n` +
    `${x + r - k} ${y + h} ${x} ${y + h - r + k} ${x} ${y + h - r} c\n` +
    `${x} ${y + r} l\n` +
    `${x} ${y + r - k} ${x + r - k} ${y} ${x + r} ${y} c\n` +
    'h\n'
  );
}

/**
 * ops: the display list. Each is one of
 *   {op:'rect', x,y,w,h, rx?, fill?, fillOpacity?, stroke?, strokeWidth?}
 *   {op:'line', x1,y1,x2,y2, stroke, strokeWidth}
 *   {op:'path', d, fill?, fillOpacity?, evenOdd?, stroke?, strokeWidth?, tx?, ty?, s?}
 *
 * widthPx/heightPx are the caller's canvas; dpi converts it to physical size. bleedIn > 0 makes the
 * MediaBox the bled sheet and records the trim in TrimBox, which is what a printer reads to know
 * where to cut.
 */
export function buildPdf({ ops, widthPx, heightPx, dpi, bleedIn = 0 }) {
  const k = PT_PER_IN / dpi;                 // px -> pt
  const Wpt = widthPx * k, Hpt = heightPx * k;
  const bleedPt = bleedIn * PT_PER_IN;

  // Alpha values get one ExtGState each; PDF has no inline fill-opacity.
  const alphas = [...new Set(ops.map((o) => o.fillOpacity).filter((a) => a != null && a < 1))];
  const gsName = (a) => `/GA${alphas.indexOf(a)}`;

  let s = `q\n${k} 0 0 ${-k} 0 ${Hpt.toFixed(4)} cm\n`;   // flip to top-left, y down, px units
  for (const o of ops) {
    s += 'q\n';
    if (o.fillOpacity != null && o.fillOpacity < 1) s += `${gsName(o.fillOpacity)} gs\n`;
    if (o.op === 'path' && (o.tx || o.ty || o.s != null)) {
      const sc = o.s ?? 1;
      s += `${sc} 0 0 ${sc} ${(o.tx ?? 0)} ${(o.ty ?? 0)} cm\n`;
    }
    if (o.fill) s += col(o.fill, false);
    if (o.stroke) { s += col(o.stroke, true); s += `${o.strokeWidth ?? 1} w\n`; }
    if (o.op === 'rect') s += roundRect(o.x, o.y, o.w, o.h, o.rx ?? 0);
    else if (o.op === 'line') s += `${o.x1} ${o.y1} m\n${o.x2} ${o.y2} l\n`;
    else if (o.op === 'path') s += pathToPdf(o.d);
    const hasFill = !!o.fill, hasStroke = !!o.stroke;
    s += o.op === 'line' ? 'S\n'
      : hasFill && hasStroke ? (o.evenOdd ? 'B*\n' : 'B\n')
      : hasFill ? (o.evenOdd ? 'f*\n' : 'f\n')
      : 'S\n';
    s += 'Q\n';
  }
  s += 'Q\n';

  // ---- assemble ----
  const objs = [];
  const push = (body) => { objs.push(body); return objs.length; };            // 1-based object numbers
  const catalog = push(null), pages = push(null), page = push(null);
  const gsObjs = alphas.map((a) => push(`<< /Type /ExtGState /ca ${a} /CA 1 >>`));
  const content = push(`<< /Length ${Buffer.byteLength(s, 'latin1')} >>\nstream\n${s}endstream`);

  const gsDict = alphas.length ? `/ExtGState << ${alphas.map((a, i) => `/GA${i} ${gsObjs[i]} 0 R`).join(' ')} >>` : '';
  const boxes =
    bleedPt > 0
      ? `/MediaBox [0 0 ${Wpt.toFixed(4)} ${Hpt.toFixed(4)}] /TrimBox [${bleedPt} ${bleedPt} ${(Wpt - bleedPt).toFixed(4)} ${(Hpt - bleedPt).toFixed(4)}]`
      : `/MediaBox [0 0 ${Wpt.toFixed(4)} ${Hpt.toFixed(4)}]`;
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objs[pages - 1] = `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`;
  objs[page - 1] = `<< /Type /Page /Parent ${pages} 0 R ${boxes} /Resources << ${gsDict} >> /Contents ${content} 0 R >>`;

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let pos = chunks[0].length;
  const offsets = [];
  objs.forEach((body, idx) => {
    const b = Buffer.from(`${idx + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
    offsets.push(pos);
    chunks.push(b);
    pos += b.length;
  });
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));

  return { buffer: Buffer.concat(chunks), widthIn: Wpt / PT_PER_IN, heightIn: Hpt / PT_PER_IN };
}
