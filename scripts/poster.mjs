/**
 * PROTOTYPE — print-ready poster from a /compare/ selection.
 *
 * Composes a chosen comparison onto a fixed trim size for print-on-demand. The load-bearing problem
 * is that the CUSTOMER picks the aspect ratio: three theropods come out near 1:1, a mixed five near
 * 2.4:1, a lone Supersaurus near 3.6:1, while a POD service prints fixed trims. So the composition is
 * scaled into the trim and the POSTER FURNITURE absorbs whatever is left over — which means two
 * layouts, not one: a wide composition gets the furniture stacked above and below, a compact one gets
 * it in a column alongside.
 *
 * All text is converted to VECTOR OUTLINES via opentype.js, the same approach as
 * generate-credit.mjs. No font is embedded, nothing depends on a font being installed, and the file
 * renders identically everywhere — which also sidesteps the SVG text-layout differences between
 * engines that bit the on-screen export.
 *
 *   node scripts/poster.mjs --ids a,b,c [--trim 24x18] [--out poster.svg] [--png preview.png]
 *
 * NOTE: currently draws the WEB silhouettes, which are Douglas-Peucker simplified for page weight —
 * at 18 inches their segments average a third of an inch and the outlines visibly facet. A print
 * build needs the tracer re-run at source resolution into a print-only dataset. Fine for laying out
 * and reviewing the design; not fine to sell.
 */
import sharp from 'sharp';
import opentype from 'opentype.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : d; };

// Print paths when they exist, web paths otherwise — and say which, loudly, because the difference
// is invisible on screen and decides whether the outlines facet on paper.
const PRINT_PATHS = 'data/print-silhouettes.json';
const usingPrint = existsSync(PRINT_PATHS);
const sil = JSON.parse(readFileSync(usingPrint ? PRINT_PATHS : 'src/data/silhouettes.json', 'utf8'));
const human = JSON.parse(readFileSync('src/data/human.json', 'utf8'));
if (!usingPrint)
  console.warn('!! using WEB silhouettes — simplified for page weight and visibly faceted in print.\n   Generate the print set first:  PRINT=1 node scripts/silhouette.mjs');

// ---- fonts, cached locally so repeat runs are offline ----
const FONTS = {
  roman: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/newsreader/Newsreader%5Bopsz,wght%5D.ttf',
  italic: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/newsreader/Newsreader-Italic%5Bopsz,wght%5D.ttf',
  mono: 'https://cdn.jsdelivr.net/gh/IBM/plex@v6.4.0/IBM-Plex-Mono/fonts/complete/ttf/IBMPlexMono-Regular.ttf',
};
const CACHE = '.fontcache';
async function loadFont(name) {
  if (!existsSync(CACHE)) mkdirSync(CACHE);
  const f = join(CACHE, name + '.ttf');
  if (!existsSync(f)) {
    const r = await fetch(FONTS[name]);
    if (!r.ok) throw new Error(`font fetch ${name}: ${r.status}`);
    writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }
  return opentype.parse(readFileSync(f).buffer.slice(readFileSync(f).byteOffset, readFileSync(f).byteOffset + readFileSync(f).byteLength));
}
const fonts = { roman: await loadFont('roman'), italic: await loadFont('italic'), mono: await loadFont('mono') };

// Serialise the path ourselves rather than calling opentype's toPathData().
//
// That method rounds with string concatenation — roughly +(Math.round(n + 'e+2') + 'e-2') — which
// returns the STRING "NaN" whenever a coordinate's default representation is already exponential.
// Once the pen position accumulates float noise (449.40000000000003 after a few advances) some glyph
// coordinate lands small enough to stringify as 1.4e-14, and the path silently gains a NaN. An SVG
// renderer stops parsing at that token, so the text simply stops mid-word — which is exactly what the
// first proof showed: "© S" and then a blob of the remaining glyphs piled at one point.
//
// scripts/credit.svg escaped this only by luck: its pen advances by exactly 65 units, so no noise
// ever appears. Any change to its size or tracking would expose the same bug in the baked-in credit.
const fmtN = (n) => (Math.abs(n) < 1e-6 ? '0' : String(+n.toFixed(2)));
const serialise = (cmds) =>
  cmds
    .map((c) => {
      if (c.type === 'M') return `M${fmtN(c.x)} ${fmtN(c.y)}`;
      if (c.type === 'L') return `L${fmtN(c.x)} ${fmtN(c.y)}`;
      if (c.type === 'C') return `C${fmtN(c.x1)} ${fmtN(c.y1)} ${fmtN(c.x2)} ${fmtN(c.y2)} ${fmtN(c.x)} ${fmtN(c.y)}`;
      if (c.type === 'Q') return `Q${fmtN(c.x1)} ${fmtN(c.y1)} ${fmtN(c.x)} ${fmtN(c.y)}`;
      return 'Z';
    })
    .join('');

/** Text as an SVG path. Returns {d, width} so the caller can centre or flow it. */
function textPath(str, font, size, x, y, { tracking = 0, fill = '#1B1D1F' } = {}) {
  const f = fonts[font];
  const p = new opentype.Path();
  let cx = x;
  for (const g of f.stringToGlyphs(str)) {
    p.extend(g.getPath(cx, y, size));
    cx += (g.advanceWidth / f.unitsPerEm) * size + tracking * size;
  }
  const d = serialise(p.commands);
  if (/NaN/.test(d)) throw new Error(`NaN in outline for ${JSON.stringify(str)} — a print file must never ship this`);
  return { d, width: cx - x, fill };
}
const measure = (str, font, size, tracking = 0) => {
  const f = fonts[font];
  let w = 0;
  for (const g of f.stringToGlyphs(str)) w += (g.advanceWidth / f.unitsPerEm) * size + tracking * size;
  return w;
};

// ---- selection ----
const byId = {};
for (const group of Object.values(sil)) for (const e of group) if (!byId[e.slug]) byId[e.slug] = e;
const ids = (arg('ids', '') || '').split(',').filter(Boolean);
const items = ids.map((i) => byId[i]).filter(Boolean).sort((a, b) => b.lengthM - a.lengthM);
if (!items.length) { console.error('no valid ids; e.g. --ids brachiosaurus-altithorax,tyrannosaurus-rex'); process.exit(1); }

// ---- trim ----
// --px takes Prodigi's OWN figure for the SKU, from printAreaSizes.default in
// GET /v4.0/products/{sku}. Guessing 300 dpi plus a bleed of my choosing produced a file that was
// internally perfect and still printed soft, because the number that governs the print is theirs,
// not mine. Give it the spec and the geometry follows; --dpi remains for offline drafts.
const [TW_IN, TH_IN] = (arg('trim', '24x18')).split('x').map(Number);
const BLEED_IN = Number(arg('bleed', '0.125'));
const MARGIN_IN = Number(arg('margin', '1.1'));
const pxSpec = arg('px', null);
let DPI = Number(arg('dpi', '300'));
let W, H;
if (pxSpec) {
  const [pw, ph] = pxSpec.split(/[x×]/i).map(Number);
  DPI = pw / (TW_IN + BLEED_IN * 2);
  W = pw;
  H = ph;
  const impliedH = Math.round(DPI * (TH_IN + BLEED_IN * 2));
  const off = Math.abs(impliedH - ph) / ph * 100;
  if (off > 0.5)
    console.warn(
      `!! aspect mismatch: their print area is ${pw}x${ph} (${(pw / ph).toFixed(4)}:1) but ${TW_IN}x${TH_IN}` +
      ` plus ${BLEED_IN}in bleed is ${(pw / impliedH).toFixed(4)}:1 — off by ${off.toFixed(1)}%.\n` +
      `   Whatever 'sizing' does with that, it crops or letterboxes. Fix the trim or the bleed, don't ship it.`,
    );
} else {
  W = Math.round(DPI * (TW_IN + BLEED_IN * 2));
  H = Math.round(DPI * (TH_IN + BLEED_IN * 2));
}
const PX = (i) => i * DPI;
const safe = { x: PX(BLEED_IN + MARGIN_IN), y: PX(BLEED_IN + MARGIN_IN), w: PX(TW_IN - MARGIN_IN * 2), h: PX(TH_IN - MARGIN_IN * 2) };

// ---- palette (design tokens, Graphite) ----
const INK = '#1B1D1F', SLATE = '#5C636B', MEASURE = '#69737D', HAIR = '#DDDFE1', PAPER = '#FFFFFF';
const RAMP_HUE = 34, RAMP_SAT = 58;

// ---- composition geometry (mirrors the on-screen tool: scale by widthM, tails right, feet grounded) ----
const HUMAN_W_M = (human.w / human.h) * 1.8;
const showHuman = arg('human', '1') !== '0';
const widestM = Math.max(...items.map((i) => i.widthM ?? i.lengthM));
const compM = widestM + (showHuman ? HUMAN_W_M * 1.25 : 0);   // metres across, incl. the human and its gap
const tallestM = Math.max(...items.map((i) => (i.h / i.w) * (i.widthM ?? i.lengthM)), showHuman ? 1.8 : 0);
const compAspect = compM / tallestM;

// Two layouts, chosen by how the composition's shape compares with the space it has to live in.
// Above the cutoff the animals are a wide band and the furniture stacks above and below them; below
// it they are a blocky mass and the furniture takes a column alongside, which is the only way a
// three-theropod selection doesn't sit marooned in half a metre of white paper.
const CUTOFF = 2.4;
const mode = compAspect >= CUTOFF ? 'stacked' : 'column';

// A display list rather than SVG strings, so the same composition can be written as either an SVG
// (to look at) or a PDF (to print). Prodigi resamples and centre-crops raster assets to fit the
// product, but takes a PDF "exactly at the size they are received" — so the PDF is the one that
// actually prints what was designed, and being vector it has no resolution to fall short.
const out = [];
const path = (d, fill) => out.push({ op: 'path', d, fill });
const drawText = (t) => path(t.d, t.fill);

// ---- furniture sizes ----
// Scaled with the sheet, but not proportionally. Fixed inches read the same everywhere and are right
// for the credit, yet a 0.42in title on a 39in panorama looks like a caption that wandered onto a
// poster. Titles want to grow nearly with the sheet; small type wants to grow much less, because it
// is sized for a reader's eye rather than for the composition. Hence different exponents against a
// 24in reference, and a floor on the credit so it never drops below legible however small the trim.
const k = TW_IN / 24;
const EYEBROW = PX(0.14 * k ** 0.35), TITLE = PX(0.6 * k ** 0.8), LEG = PX(0.3 * k ** 0.45);
const CREDIT = PX(Math.max(0.12, 0.14 * k ** 0.3)), TICK = PX(0.1 * k ** 0.4);
const LEAD = 1.3;

const ratio = items.length > 1 ? items[0].lengthM / items[items.length - 1].lengthM : 1;
const titleStr = items.length > 1
  ? `${items[0].label} is ${(+ratio.toFixed(1))}× the length of ${items[items.length - 1].label}`
  : `${items[0].label}`;
// PROTOTYPE simplification: the whole name is set in italic. The real build should reuse the compare
// page's splitName, which keeps nicknames and catalog numbers roman inside a label.
const EYEBROW_STR = 'SKELETAL DRAWING · SIZE COMPARISON';

// Wrap the title BEFORE sizing the plate — the head block's height depends on how many lines it
// takes, and computing the plate first left a two-line title running underneath the artwork.
const wrapTo = (str, boxW) => {
  const outL = [];
  let cur = '';
  for (const w of str.split(' ')) {
    const test = cur ? cur + ' ' + w : w;
    if (measure(test, 'italic', TITLE) > boxW && cur) { outL.push(cur); cur = w; } else cur = test;
  }
  if (cur) outL.push(cur);
  return outL;
};
const headW = mode === 'stacked' ? safe.w : safe.w * 0.34;
const titleLines = wrapTo(titleStr, headW);

// ---- work out the plate box ----
let plate, titleTop, legendTop, colX;
if (mode === 'stacked') {
  const head = EYEBROW + PX(0.26) + TITLE * LEAD * titleLines.length;
  const foot = LEG * LEAD * Math.ceil(items.length / 3) + PX(0.5) + CREDIT * 2;
  titleTop = safe.y + EYEBROW + PX(0.3);
  const availH = safe.h - head - foot - PX(0.7);
  let pw = safe.w, ph = pw / compAspect;
  if (ph > availH) { ph = availH; pw = ph * compAspect; }
  plate = { x: safe.x + (safe.w - pw) / 2, y: safe.y + head + PX(0.45), w: pw, h: ph };
  legendTop = plate.y + plate.h + PX(0.75);
  // Centre the whole block. A wide composition is width-limited, so it can only fill a band across
  // the sheet; top-aligning it leaves all the slack pooled at the bottom and reads as a mistake,
  // where the same slack split evenly reads as margin.
  const legendH = LEG * 1.9 * Math.ceil(items.length / 3);
  const blockH = (legendTop + legendH) - safe.y;
  const shift = Math.max(0, (safe.h - PX(0.6) - blockH) / 2);
  titleTop += shift; plate.y += shift; legendTop += shift;
} else {
  const colW = safe.w * 0.34;
  colX = safe.x + safe.w - colW;
  const pw0 = safe.w - colW - PX(0.6);
  let pw = pw0, ph = pw / compAspect;
  if (ph > safe.h - PX(0.6)) { ph = safe.h - PX(0.6); pw = ph * compAspect; }
  plate = { x: safe.x, y: safe.y + (safe.h - ph) / 2, w: pw, h: ph };
  titleTop = safe.y + EYEBROW + PX(0.3);
  legendTop = titleTop + TITLE * LEAD * 2.2;
}

// ---- the comparison itself ----
const PXM = plate.w / compM;
const maxSW = PXM * widestM;
const guideX = plate.x + maxSW;
const groundY = plate.y + plate.h;
const scaled = items.map((it, idx) => {
  const wm = it.widthM ?? it.lengthM;
  const s = (PXM * wm) / it.w;
  return { it, idx, s, sw: it.w * s, sh: it.h * s };
});
// Same gold ramp and coverage-driven opacity as the site, so a printed sheet matches the screen.
const OP_BLEND = 0.75, OP_SOLID = 1, COVER_LO = 0.72, COVER_HI = 0.9;
let smallestBehind = Infinity;
const painted = scaled.map((d) => {
  const t = scaled.length > 1 ? d.idx / (scaled.length - 1) : 0.4;
  const L = Math.round(68 - t * 38);
  const area = d.sw * d.sh;
  const coverage = smallestBehind === Infinity ? 0 : Math.min(area / smallestBehind, 1);
  smallestBehind = Math.min(smallestBehind, area);
  const k = Math.min(Math.max((coverage - COVER_LO) / (COVER_HI - COVER_LO), 0), 1);
  return { ...d, opacity: +(OP_SOLID + (OP_BLEND - OP_SOLID) * k).toFixed(3), fill: `hsl(${RAMP_HUE} ${RAMP_SAT}% ${L}%)`, stroke: `hsl(${RAMP_HUE} ${RAMP_SAT + 8}% ${Math.max(L - 18, 16)}%)` };
});

// ground line + metre ruler (CLAUDE.md §3: the scale travels with the artwork)
// Label interval picked for ~6 numbers rather than fixed at every 5 m, which left an 8 m ceratosaur
// sheet with a solitary "5" and a 30 m sauropod with a crowded row.
const unitPx = PXM, marks = Math.floor(maxSW / unitPx);
const rawStep = Math.max(1, marks / 6);
const pow10 = 10 ** Math.floor(Math.log10(rawStep));
const majorEvery = (rawStep / pow10 < 1.5 ? 1 : rawStep / pow10 < 3 ? 2 : rawStep / pow10 < 7 ? 5 : 10) * pow10;
const humanW = showHuman ? 1.8 * PXM * (human.w / human.h) : 0;
const humanX = guideX + PXM * 0.6;
out.push({ op: 'line', x1: plate.x, y1: groundY, x2: showHuman ? humanX + humanW : guideX, y2: groundY, stroke: INK, strokeWidth: PX(0.012) });
for (let i = 0; i <= marks; i++) {
  const x = guideX - i * unitPx, major = i % majorEvery === 0;
  out.push({ op: 'line', x1: x, y1: groundY, x2: x, y2: groundY + (major ? TICK : TICK * 0.5), stroke: major ? INK : SLATE, strokeWidth: PX(0.008) });
  if (major && i) { const t = textPath(String(i), 'mono', CREDIT, 0, 0, { fill: MEASURE }); drawText(textPath(String(i), 'mono', CREDIT, x - t.width / 2, groundY + TICK + CREDIT * 1.1, { fill: MEASURE })); }
}
drawText(textPath('METERS', 'mono', CREDIT, guideX - marks * unitPx, groundY + TICK + CREDIT * 2.6, { tracking: 0.12, fill: MEASURE }));

painted.forEach((d) => {
  out.push({ op: 'path', d: d.it.path, tx: guideX - d.sw, ty: groundY - d.sh, s: d.s, fill: d.fill, fillOpacity: d.opacity, evenOdd: true, stroke: d.stroke, strokeWidth: PX(0.006) / d.s });
});
if (showHuman) {
  const hs = (1.8 * PXM) / human.h;
  out.push({ op: 'path', d: human.path, tx: humanX, ty: groundY - 1.8 * PXM, s: hs, fill: SLATE });
}

// ---- furniture ----
const centreIn = (t, boxX, boxW, y) => drawText({ ...textPath(t.str, t.font, t.size, boxX + (boxW - measure(t.str, t.font, t.size, t.tracking || 0)) / 2, y, { tracking: t.tracking, fill: t.fill }) });
const headBox = mode === 'stacked' ? { x: safe.x, w: safe.w } : { x: colX, w: safe.w * 0.34 };

// The eyebrow rides with the title rather than pinning to the top of the sheet — left up there it
// read as a stray header floating above an unrelated block once the content was centred.
if (mode === 'stacked') {
  centreIn({ str: EYEBROW_STR, font: 'mono', size: EYEBROW, tracking: 0.22, fill: MEASURE }, headBox.x, headBox.w, titleTop - PX(0.16));
} else {
  drawText(textPath(EYEBROW_STR, 'mono', EYEBROW, headBox.x, titleTop - PX(0.16), { tracking: 0.14, fill: MEASURE }));
}
titleLines.forEach((ln, i) => {
  const y = titleTop + TITLE + i * TITLE * LEAD;
  if (mode === 'stacked') centreIn({ str: ln, font: 'italic', size: TITLE, fill: INK }, headBox.x, headBox.w, y);
  else drawText(textPath(ln, 'italic', TITLE, headBox.x, y, { fill: INK }));
});

// Legend: swatch, name, length. Entries are measured and packed, then each row is centred — dividing
// the sheet into equal columns instead scattered four short names across 31 inches with holes between
// them, which looked like a layout failure rather than a key.
const GAPL = LEG * 1.8;
const entries = painted.map((d) => {
  const nameW = measure(d.it.label, 'italic', LEG);
  const lenS = `${d.it.lengthM} m`;
  const lenW = measure(lenS, 'mono', LEG * 0.82);
  return { d, lenS, nameW, lenW, w: LEG * 2 + nameW + LEG * 0.6 + lenW };
});
const legBoxW = mode === 'stacked' ? safe.w : headBox.w;
const legRowsOut = [[]];
for (const e of entries) {
  const row = legRowsOut[legRowsOut.length - 1];
  const used = row.reduce((n, r) => n + r.w, 0) + GAPL * row.length;
  if (row.length && used + e.w > legBoxW) legRowsOut.push([e]);
  else row.push(e);
}
legRowsOut.forEach((row, ri) => {
  const rowW = row.reduce((n, e) => n + e.w, 0) + GAPL * (row.length - 1);
  let x = (mode === 'stacked' ? safe.x + (safe.w - rowW) / 2 : headBox.x);
  const y = (mode === 'stacked' ? legendTop : legendTop + PX(0.2)) + ri * LEG * 1.9;
  for (const e of row) {
    out.push({ op: 'rect', x, y: y - LEG * 0.72, w: LEG * 1.5, h: LEG * 0.78, rx: PX(0.02), fill: e.d.fill, fillOpacity: e.d.opacity, stroke: e.d.stroke, strokeWidth: PX(0.005) });
    const nx = x + LEG * 2;
    drawText(textPath(e.d.it.label, 'italic', LEG, nx, y, { fill: INK }));
    drawText(textPath(e.lenS, 'mono', LEG * 0.82, nx + e.nameW + LEG * 0.6, y, { fill: SLATE }));
    x += e.w + GAPL;
  }
});

// Credit — CLAUDE.md §3, on the artwork because a printed sheet leaves the site for good.
const credY = safe.y + safe.h;
out.push({ op: 'line', x1: safe.x, y1: credY - CREDIT * 2.4, x2: safe.x + safe.w, y2: credY - CREDIT * 2.4, stroke: HAIR, strokeWidth: PX(0.006) });
drawText(textPath('© SCOTT HARTMAN · SKELETALDRAWING.COM', 'mono', CREDIT, safe.x, credY, { tracking: 0.1, fill: MEASURE }));
const scaleNote = 'DRAWN TO A COMMON SCALE · HUMAN FIGURE 1.8 M';
drawText(textPath(scaleNote, 'mono', CREDIT, safe.x + safe.w - measure(scaleNote, 'mono', CREDIT, 0.1), credY, { tracking: 0.1, fill: MEASURE }));

// The paper itself, first in the list so both backends paint it the same way.
out.unshift({ op: 'rect', x: 0, y: 0, w: W, h: H, fill: PAPER });

const n1 = (v) => (Math.round(v * 10) / 10);
const toSvg = (ops) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
  ops
    .map((o) => {
      const paint =
        (o.fill ? ` fill="${o.fill}"` : ' fill="none"') +
        (o.fillOpacity != null ? ` fill-opacity="${o.fillOpacity}"` : '') +
        (o.evenOdd ? ' fill-rule="evenodd"' : '') +
        (o.stroke ? ` stroke="${o.stroke}" stroke-width="${n1(o.strokeWidth ?? 1)}"` : '');
      if (o.op === 'rect')
        return `<rect x="${n1(o.x)}" y="${n1(o.y)}" width="${n1(o.w)}" height="${n1(o.h)}"${o.rx ? ` rx="${n1(o.rx)}"` : ''}${paint}/>`;
      if (o.op === 'line')
        return `<line x1="${n1(o.x1)}" y1="${n1(o.y1)}" x2="${n1(o.x2)}" y2="${n1(o.y2)}" stroke="${o.stroke}" stroke-width="${n1(o.strokeWidth)}"/>`;
      const tf = o.tx || o.ty || o.s != null ? ` transform="translate(${n1(o.tx ?? 0)} ${n1(o.ty ?? 0)}) scale(${(o.s ?? 1).toFixed(5)})"` : '';
      return `<path d="${o.d}"${tf}${paint}/>`;
    })
    .join('') +
  '</svg>';
const svg = toSvg(out);

const outSvg = arg('out', 'poster.svg');
writeFileSync(outSvg, svg);
console.log(`selection: ${items.length} animals, widest ${widestM} m, composition ${compAspect.toFixed(2)}:1 -> ${mode} layout`);
console.log(`trim ${TW_IN}x${TH_IN} in + ${BLEED_IN}in bleed -> ${W}x${H}px @ ${DPI.toFixed(1)} dpi${pxSpec ? " (from their spec)" : " (assumed)"}  ->  ${outSvg}`);

console.log(`silhouettes: ${usingPrint ? 'PRINT fidelity' : 'web (simplified)'}`);

const png = arg('png', null);
if (png) {
  await sharp(Buffer.from(svg), { limitInputPixels: false }).resize({ width: 1600 }).png().toFile(png);
  console.log(`preview -> ${png}`);
}

// The file to actually print. Prodigi resamples and centre-crops raster assets to fit the product —
// "by default we will crop your image centrally" — but states that "PDF files are processed exactly
// at the size they are received". So the PDF goes through untouched at a stated physical size, and
// as vector art it has no resolution to come up short. The first sample was a 300 dpi PNG and came
// back soft with a line of type trimmed off; both are symptoms of that resize-and-crop path.
const pdfOut = arg('pdf', null);
if (pdfOut) {
  const { buildPdf } = await import('./minipdf.mjs');
  const { buffer, widthIn, heightIn } = buildPdf({ ops: out, widthPx: W, heightPx: H, dpi: DPI, bleedIn: BLEED_IN });
  writeFileSync(pdfOut, buffer);
  console.log(`PDF ${widthIn.toFixed(3)} x ${heightIn.toFixed(3)} in (vector, ${out.length} objects) -> ${pdfOut}  ${(buffer.length / 1e6).toFixed(2)} MB`);
}

// Raster alternative, kept for services that will not take a PDF.
const printOut = arg('printpng', null);
if (printOut) {
  await sharp(Buffer.from(svg), { limitInputPixels: false })
    // Flattened onto white: the sheet is opaque anyway, and an alpha channel in a file headed for a
    // print RIP is a needless question for it to answer.
    .flatten({ background: PAPER })
    .png({ compressionLevel: 9 })
    .withMetadata({ density: DPI })
    .toFile(printOut);
  const { size } = await sharp(printOut).metadata().then(async () => ({ size: (await import('node:fs')).statSync(printOut).size }));
  console.log(`PRINT ${W}x${H}px @ ${DPI}dpi (${TW_IN}x${TH_IN} in, bleed ${BLEED_IN} in) -> ${printOut}  ${(size / 1e6).toFixed(1)} MB`);
}
