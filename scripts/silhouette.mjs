/**
 * Trace body silhouettes from Scott's skeletal PNGs for the scale-comparison overlay.
 *
 * The drawings are line art on white: the flesh outline is a SOLID BLACK silhouette
 * with bones knocked out in white. We trace the KNOWN-MATERIAL image (single left
 * lateral, mostly solid black body — cleaner and unambiguous even when the
 * reconstruction is a two-view plate), fill the enclosed bone voids (flood the
 * background in from the border; keep everything it can't reach), take the largest
 * component, and trace its outer boundary. The "1 m" bar + credit fall out as small
 * separate blobs.
 *
 * Pipeline per image: flatten→grayscale→downscale → threshold to black mask →
 * label components, keep the largest → Moore-neighbor boundary trace → Ramer–
 * Douglas–Peucker simplify → emit a normalized SVG path + bbox + real length.
 *
 * Output: src/data/silhouettes.json, keyed by taxon slug. Re-run after adding or
 * re-flagging `overlay` specimens:  node scripts/silhouette.mjs
 */
import sharp from 'sharp';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';

// PRINT=1 switches this to a print pass: traced near source resolution with a much tighter
// tolerance, written to data/print-silhouettes.json and NEVER shipped to the browser.
//
// The web paths are simplified because /compare/ inlines all 279 of them, and that trade is correct
// for a page. It is wrong for a poster: at 18 inches the median outline's straight segments run a
// third of an inch and a sauropod's back reads as a visible polygon. This pass puts them near
// 0.01 inch instead, at a payload nobody downloads.
const PRINT = process.env.PRINT === '1';
const TRACE_WIDTH = PRINT ? 3000 : 1000; // downscale target — plenty for a simplified outline

// Finer trace for shapes whose READ depends on small features. A T. rex hand spans ~7 px at the
// default 1000, so the fingers are already mush by the time RDP sees them and the trace comes out a
// mitten; at 2400 (the sources are ~3000 wide) the same hand gets 22 points instead of 7.
//
// Deliberately opt-in rather than the default: raising TRACE_WIDTH catalogue-wide takes /compare/ from
// ~167 KB gzipped to ~284 KB, since that page inlines all 264 silhouettes. Per file it costs ~1 KB,
// so a handful of curated entries is free. Add a pattern when a silhouette's character lives in
// detail the overlay is losing — hands, crests, frills — not as a general quality knob.
//
// Note it is RESOLUTION that buys this, not a looser tolerance: at matched point counts, tracing at
// 2400/eps 1.4 puts 22 points in the hand where 1000/eps 0.8 puts 16. A smaller eps just scatters
// points along smooth flanks; more resolution lets RDP spend them where the curvature actually is.
const DETAIL_WIDTH = PRINT ? 3000 : 2400;
const DETAIL_PATTERNS = [/^tyrannosaurus-rex/i];
const traceWidthFor = (file) =>
  DETAIL_PATTERNS.some((re) => re.test(basename(file))) ? DETAIL_WIDTH : TRACE_WIDTH;
const BLACK = 128; // luminance threshold (0–255) below which a pixel is "flesh"
const CLOSE = 6; // morphological-close radius (px) — seals mouth/rib gaps before fill
const RDP_EPS = PRINT ? 0.35 : 1.4; // simplify tolerance in downscaled px
// Floor for what counts as an intentional hole rather than a tracing speck, in traced pixels.
//
// This was a share of the canvas (0.0025, so ~1000-1500 px), which silently dropped real anatomy: the
// occluded mouths that beaked ornithischians get when the beak tips meet at the drawn mandible angle,
// and the same cavity behind Arctodus' canines. Protoceratops' mouth is 891 px and was being binned.
//
// An absolute floor models the noise better than a share of the image, because antialiasing artifacts
// scale with the traced PERIMETER while the canvas term scales with area — so a fractional floor gets
// harsher on larger images for no reason. The catalogue's distribution is starkly bimodal: of 531
// sub-threshold pockets, 496 are under 5 px and 517 are under 20 px, while the smallest real feature
// (a Euoplocephalus mouth) is 21 px. Anywhere in that gap works; 18 sits in it with room either side.
//
// Squared against the trace width so it means the same thing at DETAIL_WIDTH, where a given feature
// covers ~5.8x the pixels.
const HOLE_MIN_PX = 18;

// ----- minimal frontmatter read (flat fields + one nested image src) -----
function readSpecimen(file) {
  const txt = readFileSync(file, 'utf8');
  const fm = txt.split('---')[1] ?? '';
  const get = (re) => (fm.match(re)?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
  const overlay = /overlay:\s*true/.test(fm);
  const taxon = get(/\btaxon:\s*([^\n]+)/);
  const lengthM = parseFloat(get(/\blengthM:\s*([\d.]+)/));
  const widthM = parseFloat(get(/\bwidthM:\s*([\d.]+)/)); // NaN when absent → dropped downstream
  const nickname = get(/\bnickname:\s*([^\n]+)/);
  const catalog = get(/\bcatalog:\s*([^\n]+)/);
  const reconSrc = get(/reconstruction:\s*\n\s*src:\s*([^\n]+)/);
  const rigorousSrc = get(/rigorous:\s*\n\s*src:\s*([^\n]+)/);
  const slug = file.split(/[\\/]/).pop().replace(/\.md$/, '');
  // Known-material image is the cleaner silhouette source; fall back to reconstruction.
  const traceSrc = rigorousSrc || reconSrc;
  return { slug, taxon, overlay, lengthM, widthM, nickname, catalog, traceSrc };
}

// ----- binary morphology: `iters` passes of a 3×3 (Chebyshev) kernel -----
function morph(src, W, H, iters, grow) {
  let a = src;
  for (let it = 0; it < iters; it++) {
    const b = new Uint8Array(W * H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let v = a[i];
        if (grow ? !v : v) {
          loop: for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx,
                ny = y + dy;
              const o = nx < 0 || ny < 0 || nx >= W || ny >= H ? 0 : a[ny * W + nx];
              if (grow ? o : !o) {
                v = grow ? 1 : 0;
                break loop;
              }
            }
        }
        b[i] = v;
      }
    a = b;
  }
  return a;
}

// ----- connected components (4-neighbour) → largest component mask -----
function largestComponent(mask, W, H) {
  const label = new Int32Array(W * H).fill(0);
  const stack = [];
  let best = 0,
    bestSize = 0,
    cur = 0;
  for (let s = 0; s < W * H; s++) {
    if (!mask[s] || label[s]) continue;
    cur++;
    let size = 0;
    stack.push(s);
    label[s] = cur;
    while (stack.length) {
      const p = stack.pop();
      size++;
      const x = p % W,
        y = (p / W) | 0;
      const nb = [];
      if (x > 0) nb.push(p - 1);
      if (x < W - 1) nb.push(p + 1);
      if (y > 0) nb.push(p - W);
      if (y < H - 1) nb.push(p + W);
      for (const q of nb) if (mask[q] && !label[q]) {
        label[q] = cur;
        stack.push(q);
      }
    }
    if (size > bestSize) {
      bestSize = size;
      best = cur;
    }
  }
  const out = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) out[i] = label[i] === best ? 1 : 0;
  return out;
}

// ----- connected components (4-neighbour) → list with bbox + size, plus the label map -----
function labelComponents(mask, W, H) {
  const label = new Int32Array(W * H);
  const comps = [];
  const stack = [];
  let cur = 0;
  for (let s = 0; s < W * H; s++) {
    if (!mask[s] || label[s]) continue;
    cur++;
    let size = 0,
      minX = W,
      minY = H,
      maxX = 0,
      maxY = 0;
    stack.push(s);
    label[s] = cur;
    while (stack.length) {
      const p = stack.pop();
      size++;
      const x = p % W,
        y = (p / W) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const nb = [];
      if (x > 0) nb.push(p - 1);
      if (x < W - 1) nb.push(p + 1);
      if (y > 0) nb.push(p - W);
      if (y < H - 1) nb.push(p + W);
      for (const q of nb) if (mask[q] && !label[q]) {
        label[q] = cur;
        stack.push(q);
      }
    }
    comps.push({ id: cur, size, minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY });
  }
  return { label, comps };
}

// ----- Moore-neighbour boundary tracing (clockwise) -----
function traceBoundary(mask, W, H) {
  const get = (x, y) => (x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x] ? 1 : 0);
  let s = null;
  outer: for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (get(x, y)) {
        s = [x, y];
        break outer;
      }
  if (!s) return [];
  // 8 neighbours, clockwise: W, NW, N, NE, E, SE, S, SW
  const d = [
    [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1],
  ];
  const contour = [s];
  let p = s;
  let b = [s[0] - 1, s[1]]; // backtrack (background) pixel
  const max = W * H * 8;
  for (let count = 0; count < max; count++) {
    let bi = 0;
    for (let k = 0; k < 8; k++)
      if (p[0] + d[k][0] === b[0] && p[1] + d[k][1] === b[1]) {
        bi = k;
        break;
      }
    let found = null,
      fk = -1;
    for (let j = 1; j <= 8; j++) {
      const k = (bi + j) % 8;
      const nx = p[0] + d[k][0],
        ny = p[1] + d[k][1];
      if (get(nx, ny)) {
        found = [nx, ny];
        fk = k;
        break;
      }
    }
    if (!found) break;
    b = [p[0] + d[(fk + 7) % 8][0], p[1] + d[(fk + 7) % 8][1]];
    p = found;
    if (p[0] === s[0] && p[1] === s[1]) break;
    contour.push(p);
  }
  return contour;
}

// ----- Ramer–Douglas–Peucker simplification -----
function rdp(pts, eps) {
  if (pts.length < 3) return pts;
  const sqd = (p, a, b) => {
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy || 1;
    let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    const cx = a[0] + t * dx,
      cy = a[1] + t * dy;
    return (p[0] - cx) ** 2 + (p[1] - cy) ** 2;
  };
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const e2 = eps * eps;
  while (stack.length) {
    const [a, b] = stack.pop();
    let idx = -1,
      dmax = e2;
    for (let i = a + 1; i < b; i++) {
      const d = sqd(pts[i], pts[a], pts[b]);
      if (d > dmax) {
        dmax = d;
        idx = i;
      }
    }
    if (idx !== -1) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

async function traceImage(file, { alpha = false } = {}) {
  let W, H;
  let mask;
  if (alpha) {
    // Owner-supplied transparent silhouette: the alpha channel IS the body, already solid.
    // No threshold/close/fill — and crucially no erode, which would sever a thin whip-tail.
    const { data, info } = await sharp(file)
      .ensureAlpha()
      .resize({ width: traceWidthFor(file) })
      .raw()
      .toBuffer({ resolveWithObject: true });
    W = info.width;
    H = info.height;
    mask = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) mask[i] = data[i * info.channels + 3] > 16 ? 1 : 0;
  } else {
    // Skeletal raster: solid-black flesh with bones knocked out in white.
    const tw = traceWidthFor(file);
    const { data, info } = await sharp(file)
      .flatten({ background: '#ffffff' })
      .resize({ width: tw })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    W = info.width;
    H = info.height;
    const mask0 = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) mask0[i] = data[i * info.channels] < BLACK ? 1 : 0;

    // Morphological CLOSE with fill: dilate to seal the thin white channels where a bone
    // void opens to the exterior (mouth gap, rib gaps), fill the now-enclosed voids, erode back.
    // CLOSE is a pixel radius tuned at TRACE_WIDTH, so it must scale with the trace: a finer trace
    // renders those white channels proportionally wider, and a fixed radius would stop sealing them —
    // the fill would escape through a rib gap and eat the body.
    const close = Math.max(1, Math.round((CLOSE * tw) / TRACE_WIDTH));
    const dil = morph(mask0, W, H, close, true);
    const outside = new Uint8Array(W * H);
    const q = [];
    const seed = (x, y) => {
      const i = y * W + x;
      if (!dil[i] && !outside[i]) {
        outside[i] = 1;
        q.push(i);
      }
    };
    for (let x = 0; x < W; x++) {
      seed(x, 0);
      seed(x, H - 1);
    }
    for (let y = 0; y < H; y++) {
      seed(0, y);
      seed(W - 1, y);
    }
    while (q.length) {
      const p = q.pop();
      const x = p % W,
        y = (p / W) | 0;
      if (x > 0) seed(x - 1, y);
      if (x < W - 1) seed(x + 1, y);
      if (y > 0) seed(x, y - 1);
      if (y < H - 1) seed(x, y + 1);
    }
    const filled = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) filled[i] = outside[i] ? 0 : 1;
    mask = morph(filled, W, H, close, false); // erode back: undo the dilation, by the same radius
  }

  const big = largestComponent(mask, W, H);
  const outer = rdp(traceBoundary(big, W, H), RDP_EPS);

  // Interior holes — owner (alpha) silhouettes only. An enclosed transparent pocket is intentional
  // negative space (e.g. the gap framed by overlapping limbs) that the outer-only trace would fill.
  // We flood the background inward from the border; whatever's neither body nor reachable is a hole,
  // traced as an extra subpath. Rendered with fill-rule:evenodd, those subpaths cut back out. A size
  // floor drops tracing specks. The raster path is left alone — there, enclosed voids are bones it
  // deliberately fills shut.
  const holes = [];
  if (alpha) {
    const outside = new Uint8Array(W * H);
    const stack = [];
    const mark = (x, y) => { const i = y * W + x; if (!big[i] && !outside[i]) { outside[i] = 1; stack.push(i); } };
    for (let x = 0; x < W; x++) { mark(x, 0); mark(x, H - 1); }
    for (let y = 0; y < H; y++) { mark(0, y); mark(W - 1, y); }
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      if (x > 0) mark(x - 1, y); if (x < W - 1) mark(x + 1, y); if (y > 0) mark(x, y - 1); if (y < H - 1) mark(x, y + 1);
    }
    const holeMask = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) holeMask[i] = !big[i] && !outside[i] ? 1 : 0;
    const { label, comps } = labelComponents(holeMask, W, H);
    const minArea = HOLE_MIN_PX * (W / TRACE_WIDTH) ** 2;
    for (const c of comps) {
      if (c.size < minArea) continue;
      const m = new Uint8Array(W * H);
      for (let i = 0; i < W * H; i++) if (label[i] === c.id) m[i] = 1;
      const hc = rdp(traceBoundary(m, W, H), RDP_EPS);
      if (hc.length >= 3) holes.push(hc);
    }
  }

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const [x, y] of outer) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const w = +(maxX - minX).toFixed(1),
    h = +(maxY - minY).toFixed(1);
  const sub = (c) =>
    c.map(([x, y], i) => `${i ? 'L' : 'M'}${+(x - minX).toFixed(1)} ${+(y - minY).toFixed(1)}`).join('') + 'Z';
  const path = [outer, ...holes].map(sub).join('');
  return { w, h, path, points: outer.length, holes: holes.length };
}

// Trace the human scale reference from the owner's transparent adult+child PNG. The file
// also carries a 1 m bar and a "1m" label as separate blobs; we keep only the components
// taller than 40% of the tallest (the two people), drop the bar/text, and emit one path of
// two subpaths in a shared coordinate space (relative size + stance preserved as drawn).
// The taller figure (the ~1.8 m adult) sets the overall height; the child scales with it.
async function traceHuman(file) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .resize({ width: TRACE_WIDTH })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width,
    H = info.height;
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = data[i * info.channels + 3] > 16 ? 1 : 0;

  const { label, comps } = labelComponents(mask, W, H);
  const maxH = Math.max(...comps.map((c) => c.h));
  const figures = comps.filter((c) => c.h >= 0.4 * maxH); // people only — drops the bar + "1m"

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const c of figures) {
    minX = Math.min(minX, c.minX);
    minY = Math.min(minY, c.minY);
    maxX = Math.max(maxX, c.maxX);
    maxY = Math.max(maxY, c.maxY);
  }
  const subs = [];
  for (const c of figures.sort((a, b) => a.minX - b.minX)) {
    const m = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) if (label[i] === c.id) m[i] = 1;
    const contour = rdp(traceBoundary(m, W, H), RDP_EPS);
    subs.push(
      contour
        .map(([x, y], i) => `${i ? 'L' : 'M'}${+(x - minX).toFixed(1)} ${+(y - minY).toFixed(1)}`)
        .join('') + 'Z',
    );
  }
  return { w: +(maxX - minX).toFixed(1), h: +(maxY - minY).toFixed(1), path: subs.join(''), figures: subs.length };
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const binomial = (slug) => {
  const [g, s] = slug.split('-');
  return s ? `${cap(g)} ${s}` : cap(g);
};

// Curated genus-level comparisons, drawn from owner-supplied transparent silhouettes in
// silhouettes/. Lengths come from the content entries (single source of truth); labels are
// explicit for legend clarity. Output is keyed by the genus slug (what the genus hub passes).
const GENUS_GROUPS = {
  diplodocus: [
    { file: 'diplodocus-carnegii-silhouette.png', taxon: 'diplodocus-carnegii', label: 'D. carnegii' },
    { file: 'diplodocus-hallorum-nmmnh-3690-silhouette.png', taxon: 'diplodocus-hallorum', specimen: 'nmmnh-3690', label: 'D. hallorum · NMMNH 3690' },
    { file: 'diplodocus-hallorum-amnh-223-silhouette.png', taxon: 'diplodocus-hallorum', specimen: 'amnh-223', label: 'D. hallorum · AMNH 223' },
  ],
  // A. jimmadseni is specimen-rich, so it's shown per specimen (Big Al + Little Al), matching the hub.
  allosaurus: [
    { file: 'allosaurus-fragilis-skeletal.png', taxon: 'allosaurus-fragilis', label: 'A. fragilis' },
    { file: 'allosaurus-jimmadseni-big-al-mor-693-skeletal.png', taxon: 'allosaurus-jimmadseni', specimen: 'big-al', label: 'A. jimmadseni · Big Al' },
    { file: 'allosaurus-jimmadseni-little-al-juvenile-skeletal.png', taxon: 'allosaurus-jimmadseni', specimen: 'little-al', label: 'A. jimmadseni · Little Al (juv.)' },
  ],
  torvosaurus: [
    { file: 'torvosaurus-gurneyi-known-elements.png', taxon: 'torvosaurus-gurneyi', label: 'T. gurneyi' },
    { file: 'torvosaurus-tanneri-skeletal.png', taxon: 'torvosaurus-tanneri', label: 'T. tanneri' },
  ],
  apatosaurus: [
    { file: 'apatosaurus-louisae-silhouette.png', taxon: 'apatosaurus-louisae', label: 'A. louisae' },
    { file: 'apatosaurus-ajax-silhouette.png', taxon: 'apatosaurus-ajax', label: 'A. ajax' },
  ],
  // Ornithischian genus hubs — juveniles/subadults labelled so the legend reads honestly.
  edmontosaurus: [
    { file: 'edmontosaurus-regalis-skeletal.png', taxon: 'edmontosaurus-regalis', label: 'E. regalis' },
    { file: 'edmontosaurus-annectens-skeletal.png', taxon: 'edmontosaurus-annectens', label: 'E. annectens' },
  ],
  parasaurolophus: [
    { file: 'parasaurolophus-walkeri-type-specimen-rom-768-skeletal.png', taxon: 'parasaurolophus-walkeri', label: 'P. walkeri' },
    { file: 'parasaurolophus-cyrtocristatus-fmnh-p27393-skeletal.png', taxon: 'parasaurolophus-cyrtocristatus', label: 'P. cyrtocristatus' },
    { file: 'parasaurolophus-sp-juvenile-ram-14000-skeletal.png', taxon: 'parasaurolophus-sp', label: 'P. sp. · juvenile' },
  ],
  triceratops: [
    { file: 'triceratops-horridus-skeletal.png', taxon: 'triceratops-horridus', label: 'T. horridus' },
    { file: 'triceratops-sp-yoshi-skeletal.png', taxon: 'triceratops-sp', label: 'T. sp. · MOR 3027' },
    { file: 'triceratops-prorsus-skeletal-subadult.png', taxon: 'triceratops-prorsus', label: 'T. prorsus · subadult' },
  ],
};

// Ontogenetic (growth-series) comparisons: several growth stages of ONE taxon, drawn to a common
// scale on that taxon's own page (flagged by `growthSeries` in the .md; keyed <taxon-slug>-growth).
//
// The stages USED to be hardcoded here. They now live in each taxon's `growthStages` front matter —
// see readGrowthStages() below — so the owner can edit them in the CMS, the stage label exists in
// exactly one place, and the same numbers feed the overlay, the figure labels and the measurements
// table. This file only resolves each stage to its traced silhouette.
//
// The silhouette filename does not always match the display plate: Hypacrosaurus's juvenile plate is
// `-juvenile-skeletal.png` while its (hand-corrected) silhouette is `-juvenile-silhouette.png`,
// because the auto-trace bridged the overlapping fore/hind limbs. Hence the candidate list.
const growthSilFile = (src) => {
  const base = src.split('/').pop().replace(/\.png$/i, '');
  const candidates = [
    `${base}.png`,
    `${base.replace(/-skeletal$/, '-silhouette')}.png`,
    `${base}-silhouette.png`,
  ];
  return candidates.find((c) => existsSync(join('silhouettes', c)));
};

// Parse the `growthStages:` block out of a taxon .md. Deliberately a narrow reader rather than a YAML
// dependency: the block is machine-written and this script already parses front matter by regex.
function readGrowthStages(txt) {
  const block = txt.match(/^growthStages:\n((?:\s+-[\s\S]*?)?)(?=^\S|^---)/m);
  if (!block || !block[1].trim()) return [];
  return block[1]
    .split(/^\s+- /m)
    .slice(1)
    .map((chunk) => {
      const f = (k) => (chunk.match(new RegExp(`\\b${k}:\\s*(.+)`)) || [])[1]?.trim().replace(/^['"]|['"]$/g, '');
      const n = (k) => { const v = f(k); return v == null ? undefined : parseFloat(v); };
      return { label: f('label'), src: f('src'), lengthM: n('lengthM'), widthM: n('widthM') };
    })
    .filter((s) => s.label && s.src && Number.isFinite(s.lengthM));
}

// widthM → a spreadable {widthM} only when it's a real number, so absent values stay out of the JSON.
const wm = (v) => (Number.isFinite(v) ? { widthM: v } : {});
const numField = (txt, key) => {
  const m = txt.match(new RegExp(`\\b${key}:\\s*([\\d.]+)`));
  return m ? parseFloat(m[1]) : undefined;
};
const entryDims = (g) => {
  const file = g.specimen ? `src/content/specimens/${g.specimen}.md` : `src/content/taxa/${g.taxon}.md`;
  const txt = readFileSync(file, 'utf8');
  return { lengthM: numField(txt, 'lengthM') ?? null, widthM: numField(txt, 'widthM') };
};

// specimen slug → owner silhouette file, so the specimen pass prefers it over raster tracing.
const silBySpecimen = {};
for (const group of Object.values(GENUS_GROUPS))
  for (const g of group) if (g.specimen) silBySpecimen[g.specimen] = g.file;
// Overlay specimens with an owner body silhouette outside the genus groups — the Archaeopteryx pair,
// so the Archaeopteryx hub's scale comparison shows both specimens (Thermopolis + Chicago).
Object.assign(silBySpecimen, {
  'archaeopteryx-thermopolis': 'archaeopteryx-lithographica-thermopolis-specimen-silhouette.png',
  'archaeopteryx-chicago': 'archaeopteryx-chicago-specimen-silhouette.png',
  // The four overlay T. rex. Owner silhouettes for these have been sitting in silhouettes/ unused,
  // because silBySpecimen was only ever populated from GENUS_GROUPS and there is no Tyrannosaurus
  // group — so the specimens fell through to raster-tracing the known-material diagram instead.
  // The alpha path matters here beyond just being the better source: it skips the morphological
  // close/erode, which at any trace width rounds off features near its radius. That is what was
  // eating the fingers. Raster + finer trace only got the hand from 7 points to 12; the owner
  // silhouette at DETAIL_WIDTH gets it to 22.
  scotty: 'Tyrannosaurus-rex-scotty-rsm-p2523-8-skeletal.png',
  stan: 'Tyrannosaurus-rex-stan-nhmad-2020-00001-skeletal.png',
  'usnm-555000': 'Tyrannosaurus-rex-usnm-555000-skeletal.png',
  sue: 'Tyrannosaurus-rex-sue-fmnh-pr-2081-muscle-reconstsruction.png',
});

const out = {};

// ----- fault tolerance -----
// This script runs in the Cloudflare build (see package.json), so a single unreadable or malformed
// PNG must never take the deploy down. Each trace is wrapped: on failure we log it loudly, reuse the
// geometry already committed in silhouettes.json when we have it, and otherwise skip that one entry.
// Failures are summarised at the end so they're visible in the build log.
const PREV_PATH = PRINT ? 'data/print-silhouettes.json' : 'src/data/silhouettes.json';
const prev = existsSync(PREV_PATH) ? JSON.parse(readFileSync(PREV_PATH, 'utf8')) : {};
const failures = [];

function prevEntry(slug) {
  if (!slug) return null;
  for (const arr of Object.values(prev)) {
    if (!Array.isArray(arr)) continue;
    const hit = arr.find((e) => e.slug === slug);
    if (hit) return hit;
  }
  return null;
}

/** traceImage that never throws: returns null when it fails and has no previous geometry to reuse. */
async function safeTrace(file, opts, slug) {
  try {
    return await traceImage(file, opts);
  } catch (err) {
    const reuse = prevEntry(slug);
    failures.push(`${file}: ${err.message}${reuse ? ' (kept previous geometry)' : ' (skipped)'}`);
    console.log(`  !! trace FAILED ${file}: ${err.message}${reuse ? ' — keeping previous geometry' : ' — skipping'}`);
    return reuse ? { w: reuse.w, h: reuse.h, path: reuse.path, points: 0, holes: 0 } : null;
  }
}

// ----- pass 1: every overlay specimen (owner silhouette if present, else raster trace) -----
const dir = 'src/content/specimens';
const specs = readdirSync(dir)
  .filter((f) => f.endsWith('.md'))
  .map((f) => readSpecimen(join(dir, f)))
  .filter((s) => s.overlay && s.traceSrc);

for (const s of specs.sort((a, b) => b.lengthM - a.lengthM)) {
  const ownerSil = silBySpecimen[s.slug];
  const useSil = ownerSil && existsSync(join('silhouettes', ownerSil));
  const traced = useSil
    ? await safeTrace(join('silhouettes', ownerSil), { alpha: true }, s.slug)
    : await safeTrace(join('public', s.traceSrc.replace(/^\//, '')), { alpha: false }, s.slug);
  if (!traced) continue;
  const { w, h, path, points, holes } = traced;
  (out[s.taxon] ??= []).push({ slug: s.slug, label: s.nickname || s.catalog, lengthM: s.lengthM, ...wm(s.widthM), w, h, path });
  console.log(`${s.taxon}/${s.slug}: ${s.lengthM} m${Number.isFinite(s.widthM) ? ` (w ${s.widthM} m)` : ''}  bbox ${w}x${h}  ${points} pts${holes ? `  (${holes} hole${holes > 1 ? 's' : ''} cut)` : ''}${useSil ? '  (silhouette)' : ''}`);
}

// ----- pass 2: curated genus comparisons from owner silhouettes -----
for (const [key, group] of Object.entries(GENUS_GROUPS)) {
  const items = [];
  for (const g of group) {
    const file = join('silhouettes', g.file);
    if (!existsSync(file)) {
      console.log(`(skip ${key}: missing ${g.file})`);
      continue;
    }
    const { lengthM, widthM } = entryDims(g);
    const traced = await safeTrace(file, { alpha: true }, g.specimen || g.taxon);
    if (!traced) continue;
    const { w, h, path, points, holes } = traced;
    items.push({ slug: g.specimen || g.taxon, label: g.label, lengthM, ...wm(widthM), w, h, path });
    console.log(`${key}/${g.label}: ${lengthM} m${Number.isFinite(widthM) ? ` (w ${widthM} m)` : ''}  bbox ${w}x${h}  ${points} pts${holes ? `  (${holes} hole${holes > 1 ? 's' : ''} cut)` : ''}`);
  }
  if (items.length) out[key] = items.sort((a, b) => b.lengthM - a.lengthM);
}

// ----- pass 2b: ontogenetic growth series, read from each taxon's `growthStages` front matter -----
const taxaDir = 'src/content/taxa';
for (const f of readdirSync(taxaDir).filter((f) => f.endsWith('.md'))) {
  const txt = readFileSync(join(taxaDir, f), 'utf8');
  if (!/^growthSeries:\s*true\s*$/m.test(txt)) continue;
  const slug = f.replace(/\.md$/, '');
  const stages = readGrowthStages(txt);
  if (!stages.length) { console.log(`(skip ${slug}-growth: growthSeries is set but growthStages is empty)`); continue; }
  const key = `${slug}-growth`;
  const items = [];
  for (const g of stages) {
    const file = growthSilFile(g.src);
    if (!file) { console.log(`(skip ${key}/${g.label}: no silhouette for ${g.src.split('/').pop()})`); continue; }
    const traced = await safeTrace(join('silhouettes', file), { alpha: true }, file.replace(/\.png$/, ''));
    if (!traced) continue;
    const { w, h, path, points, holes } = traced;
    items.push({ slug: file.replace(/\.png$/, ''), label: g.label, lengthM: g.lengthM, widthM: g.widthM ?? g.lengthM, w, h, path });
    console.log(`${key}/${g.label}: ${g.lengthM} m  bbox ${w}x${h}  ${points} pts${holes ? `  (${holes} hole${holes > 1 ? 's' : ''} cut)` : ''}`);
  }
  if (items.length) out[key] = items.sort((a, b) => b.lengthM - a.lengthM);
}

// ----- pass 3: taxon-level silhouettes for the compare-tool catalog -----
// Every full-body owner silhouette whose taxon already exists gets a taxon-keyed entry, so the
// /compare/ catalog grows on its own. Partial (known-material/elements) silhouettes are skipped —
// they don't span the full body, so length-scaling them would be wrong. Genus-grouped taxa
// (pass 2) and overlay specimens (pass 1) are left to those passes.
const SIL_DIR = 'silhouettes';
const NON_TAXON = new Set(['psittacosaurus-glyph.png', 'Humans.png']);
// Every one of these is a full-body body-envelope silhouette — including the "known-material/
// elements" ones (the owner sometimes traces the silhouette off the known-material drawing; the
// silhouette is still the whole animal regardless of how complete the real fossil is). So a known-*
// file is only DEMOTED, never dropped: it's used as the fallback when a taxon has no plain -skeletal
// silhouette (e.g. Puertasaurus), and skipped only as a duplicate when a plain skeletal exists.
const isKnown = (f) => /known-(material|elements|remains)/i.test(f);
// A silhouette source carries one of these tokens (README convention) — keeping the keyword
// requirement means a stray non-silhouette PNG dropped in the folder won't get traced by accident.
const isSilFile = (f) => /silhouette|skeletal|known-(material|elements|remains)/i.test(f);
const taxonSlugOf = (f) => {
  const t = f.replace(/\.png$/i, '').toLowerCase().split('-');
  return `${t[0]}-${t[1]}`;
};

// Source files that aren't clean body-only silhouettes yet (scale humans / ground line baked in).
// Drop until a body-only version is supplied; then remove from this set and it auto-ingests.
const SKIP_SLUGS = new Set();

// Owner silhouettes that shouldn't drive a taxon's compare entry yet: a second specimen shown only as
// a page figure (Barosaurus ROM 3670), and a juvenile whose ontogeny-comparison structure isn't settled
// (Sinornithosaurus "Dave", NGMC 91). They stay in the folder — just not ingested as the taxon's silhouette.
const SKIP_FILES = new Set([
  'barosaurus-lentus-rom-3670-silhouette.png',
  'sinornithosaurus-millenii-ngmc-91-dave-skeletal.png',
  // Maiasaura growth stages — labelled figures on the taxon page, not the taxon's overlay silhouette
  // (the adult is). They stay for a future growth-series comparison.
  'maiasaura-peeblesorum-hatchling-skeletal.png',
  'maiasaura-peeblesorum-yearling-skeletal.png',
  'maiasaura-peeblesorum-subadult-two-years-skeletal.png',
  // Kentrosaurus alternate hip-based spine placement — a hypothesis figure, not the body silhouette.
  'kentrosaurus-aethiopicus-skeletal-with-alternaive-hip-based-spine-placement.png',
  // Hypacrosaurus stebingeri: the ADULT -skeletal is the taxon's overlay/gallery silhouette; the combined
  // plate and the juvenile silhouette are the growth-series figures/stages, not the taxon silhouette.
  'hypacrosaurus-stebingeri-adult-and-juvenile-skeletals.png',
  'hypacrosaurus-stebingeri-juvenile-silhouette.png',
  // Balaenoptera feeding-behavior pose (ballooned throat pleats) — a page figure, not the body
  // envelope; the plain -skeletal.png is the silhouette the overlay/compare catalog should scale.
  'balaenoptera-musculus-skeletal-feeding-behavior.png',
  // Platypus credited copy — duplicate of -skeletal-male.png; use the plain one for tracing.
  'ornithorhynchus-anatinus-skeletal-male-credited.png',
]);
const filesByTaxon = {};
for (const f of readdirSync(SIL_DIR))
  if (/\.png$/i.test(f) && !NON_TAXON.has(f) && !SKIP_FILES.has(f) && isSilFile(f)) (filesByTaxon[taxonSlugOf(f)] ??= []).push(f);

// An entry may NAME its silhouette in front matter (`silhouette:`, written by the CMS upload field).
// That beats everything below it. The convention — first two hyphen tokens of the filename are the
// slug, plus a keyword guard — is a guess about intent, and SKIP_FILES exists because it guesses
// wrong often enough to need a manual denylist. A named file is a statement, so it skips the
// keyword guard and the denylist entirely, and its filename can be anything.
const declared = {};
for (const f of readdirSync(taxaDir)) {
  if (!f.endsWith('.md')) continue;
  const m = readFileSync(join(taxaDir, f), 'utf8').match(/^silhouette:\s*(.+)$/m);
  const base = m?.[1].trim().replace(/^['"]|['"]$/g, '').split('/').pop();
  if (base) declared[f.replace(/\.md$/, '')] = base;
}

const catalogAdds = [];
// Union, not just the folder scan: a declared silhouette whose filename doesn't happen to start
// with its slug would otherwise never be reached.
for (const slug of [...new Set([...Object.keys(filesByTaxon), ...Object.keys(declared)])].sort()) {
  const cands = filesByTaxon[slug] ?? [];
  if (SKIP_SLUGS.has(slug)) {
    console.log(`(skip ${slug}: silhouette has embedded scale figures — needs a body-only version)`);
    continue;
  }
  if (GENUS_GROUPS[slug.split('-')[0]]) continue; // curated genus group owns these
  if (out[slug]) continue; // already produced by the overlay-specimen pass
  const taxPath = `src/content/taxa/${slug}.md`;
  if (!existsSync(taxPath)) continue; // taxon page not built yet — wait for its .md
  const taxTxt = readFileSync(taxPath, 'utf8');
  const lm = taxTxt.match(/\blengthM:\s*([\d.]+)/);
  if (!lm) continue; // no numeric length → can't scale it
  const lengthM = parseFloat(lm[1]);
  const widthM = numField(taxTxt, 'widthM'); // optional horizontal-extent override for the overlay
  // A named file wins outright. Warn rather than skip silently if it's missing: the owner uploaded
  // it from the CMS and would have no way to tell the trace never happened.
  if (declared[slug] && !existsSync(join(SIL_DIR, declared[slug]))) {
    console.log(`  !! ${slug}: front matter names ${declared[slug]}, which is not in ${SIL_DIR}/`);
    failures.push(`${slug}: declared silhouette ${declared[slug]} not found`);
  }
  // Otherwise prefer a plain skeletal silhouette; fall back to a known-* one only when that's all
  // there is. Written as an ordered rule list rather than a ?? chain of find()s so the losers in the
  // WINNING tier stay visible — see the ambiguity warning below.
  const RULES = [
    (f) => /-silhouette\.png$/i.test(f) && !isKnown(f),
    // "without-armor" and "no-armor" are the same intent spelled two ways; the pattern only knew one,
    // so Araripesuchus and Stagonolepis were landing on the unarmoured outline by array order rather
    // than by this rule. Same outcome, now on purpose.
    (f) => /(without|no)-armor/i.test(f),
    (f) => /-skeletal/i.test(f) && !/with-armor/i.test(f) && !isKnown(f),
    (f) => !isKnown(f),
    () => true, // only a known-material silhouette exists (e.g. Puertasaurus) — still full-body
  ];
  const named = declared[slug] && existsSync(join(SIL_DIR, declared[slug])) ? declared[slug] : null;
  let tier = [];
  if (!named) for (const rule of RULES) { tier = cands.filter(rule); if (tier.length) break; }
  // Tie-break on the individual the entry says it depicts. Applied INSIDE the winning tier rather
  // than as another rule above, so it never overrides a deliberate preference — a hand-corrected
  // `-silhouette.png` still beats a raw `-skeletal.png` of the named specimen.
  //
  // This is the difference between guessing and reading: Compsognathus says BSP AS I 563 and owns a
  // file with that number in it, while the outline being drawn was the larger ex-Corallestris
  // individual. The entry knew all along; nothing had asked it.
  if (!named && tier.length > 1) {
    const sid = (taxTxt.match(/^specimenId:\s*(.+)$/m)?.[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
    const key = sid.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const bySpec = key ? tier.filter((f) => f.toLowerCase().includes(key)) : [];
    if (bySpec.length === 1) tier = bySpec;
  }
  const pick = named ?? tier[0];
  if (!pick) continue; // declared file missing and nothing in the folder matches the convention
  // Several files were EQUALLY good and array order broke the tie — which is to say, nothing chose.
  // This is not cosmetic: Ceratosaurus has a juvenile, the type and a larger adult all filed as plain
  // `-skeletal.png`, so the catalogue spent months drawing the juvenile's outline stretched to the
  // type's 5.7 m. The taxon page, the overlay and the size tool all looked fine while showing the
  // wrong animal, because nothing in the pipeline knows one theropod outline from another.
  //
  // The cascade above resolves the differences it can name — armour, feathers, known material. A tie
  // inside one tier means the difference is one only the author can see, so say so and let the entry
  // settle it. Naming the file in front matter silences this permanently.
  if (!named && tier.length > 1)
    console.log(
      `  !! ${slug}: ${tier.length} silhouettes match equally well — using ${pick}. ` +
        `Set the entry's Silhouette field to choose. Also matched: ${tier.slice(1).join(', ')}`,
    );
  const traced = await safeTrace(join(SIL_DIR, pick), { alpha: true }, slug);
  if (!traced) continue;
  const { w, h, path, points, holes } = traced;
  out[slug] = [{ slug, label: binomial(slug), lengthM, ...wm(widthM), w, h, path }];
  catalogAdds.push(slug);
  console.log(`taxon ${slug}: ${lengthM} m  bbox ${w}x${h} (ar ${(w / h).toFixed(2)})  ${points} pts${holes ? `  (${holes} hole${holes > 1 ? 's' : ''} cut)` : ''}  <- ${pick}`);
}
console.log(`\npass 3 added ${catalogAdds.length} taxon silhouettes to the catalog`);

// ----- pass 4: genus comparisons for the SYNTHETIC genus hubs -----
// The hub at /<gallery>/<genus>/ builds itself from content — any gallery+genus with >= 2 taxa, see
// getStaticPaths in src/pages/[gallery]/[taxon].astro. Its <ScaleComparison> then asks for a group
// keyed by the bare genus slug, and until now ONLY the hand-curated GENUS_GROUPS produced one. So a
// hub could appear with a working specimen list, a working table, and a silently missing comparison,
// with nothing anywhere to say why. That is exactly what Nanotyrannus did the hour a second species
// was added: two good silhouettes, both traced, neither reachable.
//
// Derived on the same rule the hub uses (genus = first word of the binomial, lowercased) so the two
// cannot drift apart, and assembled from geometry pass 3 already traced — nothing is re-read or
// re-traced. Curated groups are left alone: they carry specimen-level members and hand-written
// labels that a derivation can't reproduce.
const abbrev = (name) => {
  const [g, ...rest] = name.split(' ');
  return rest.length ? `${g[0]}. ${rest.join(' ')}` : g;
};
const genusGroups = new Map();
for (const f of readdirSync(taxaDir)) {
  if (!f.endsWith('.md')) continue;
  const slug = f.replace(/\.md$/, '');
  const txt = readFileSync(join(taxaDir, f), 'utf8');
  const name = (txt.match(/^taxon:\s*['"]?(.+?)['"]?\s*$/m) || [])[1];
  const gallery = (txt.match(/^gallery:\s*['"]?([a-z0-9-]+)/m) || [])[1];
  if (!name || !gallery) continue;
  const genusSlug = name.split(' ')[0].toLowerCase();
  const key = `${gallery}::${genusSlug}`;
  if (!genusGroups.has(key)) genusGroups.set(key, { genusSlug, members: [] });
  genusGroups.get(key).members.push({ slug, name });
}
let genusAdds = 0;
for (const { genusSlug, members } of genusGroups.values()) {
  if (members.length < 2) continue;
  if (out[genusSlug]) continue; // a curated group, or a taxon that IS the genus slug — leave it
  // Only members pass 3 actually traced. One silhouette is not a comparison, so require two.
  const items = members
    .filter((m) => out[m.slug]?.length === 1)
    .map((m) => ({ ...out[m.slug][0], label: abbrev(m.name) }))
    .sort((a, b) => b.lengthM - a.lengthM);
  if (items.length < 2) continue;
  out[genusSlug] = items;
  genusAdds++;
  console.log(`genus ${genusSlug}: ${items.map((i) => `${i.label} ${i.lengthM}m`).join(' · ')}`);
}
console.log(`pass 4 derived ${genusAdds} genus comparison${genusAdds === 1 ? '' : 's'}`);

// Orphan check for src/content/genera/. It lives here, in a silhouette script, only because pass 4
// has just computed the authoritative "which genus hubs exist" set and nothing else in the build
// does. An entry whose genus has no hub is harmless — it renders nowhere — but it is almost always a
// misspelled filename, and the CMS gives no feedback either way. Warn, never fail: a genus can also
// legitimately be waiting for its second species.
const GENERA_DIR = 'src/content/genera';
if (existsSync(GENERA_DIR)) {
  const hubSlugs = new Set(
    [...genusGroups.values()].filter((g) => g.members.length >= 2).map((g) => g.genusSlug),
  );
  for (const f of readdirSync(GENERA_DIR)) {
    if (!f.endsWith('.md') || f === 'README.md') continue;
    const slug = f.replace(/\.md$/, '');
    if (!hubSlugs.has(slug))
      console.log(`  !! genera/${f}: no genus hub for "${slug}" — check the filename is the lowercase genus, or wait for its second species`);
  }
}

// ----- pass 5: catalogue-only silhouettes (src/content/silhouettes) -----
// Things worth drawing in the compare tool that shouldn't earn a page of their own: extant animals,
// extra human figures, one-off specimens, ontogenetic stages with nowhere else to live. A flag on
// `taxa` would have been cheaper and wrong — an elephant in `taxa` inflates the skeletal counts,
// appears in galleries, and quietly makes "252 reconstructions" untrue.
//
// Only GEOMETRY is emitted here. Taxon, facets and credit are read from the content entry by the
// compare page, the same way it already reads taxa and specimens — so this file stays about tracing,
// and an editorial fix doesn't mean re-running it.
const SILONLY_DIR = 'src/content/silhouettes';
let silOnlyAdds = 0;
if (existsSync(SILONLY_DIR)) {
  for (const f of readdirSync(SILONLY_DIR).filter((x) => x.endsWith('.md') && x !== 'README.md')) {
    const slug = f.replace(/\.md$/, '');
    const txt = readFileSync(join(SILONLY_DIR, f), 'utf8');
    if (/^draft:\s*true\s*$/m.test(txt)) continue;
    // The catalog is one flat namespace shared with taxa, specimens and derived genus groups. A
    // silent overwrite here would swap a real skeletal for an elephant, so refuse and say why.
    if (out[slug]) {
      console.log(`  !! silhouettes/${f}: "${slug}" is already a taxon, specimen or genus group — rename the entry`);
      failures.push(`silhouettes/${f}: catalog key "${slug}" collides`);
      continue;
    }
    const file = (txt.match(/^silhouette:\s*(.+)$/m)?.[1] ?? '')
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .replace(/^\/?silhouettes\//, '');
    const lengthM = numField(txt, 'lengthM');
    if (!file || !Number.isFinite(lengthM)) {
      console.log(`  !! silhouettes/${f}: needs both a silhouette filename and a numeric lengthM`);
      failures.push(`silhouettes/${f}: missing silhouette or lengthM`);
      continue;
    }
    if (!existsSync(join(SIL_DIR, file))) {
      console.log(`  !! silhouettes/${f}: "${file}" is not in ${SIL_DIR}/`);
      failures.push(`silhouettes/${f}: ${file} not found in ${SIL_DIR}/`);
      continue;
    }
    // Hand-made silhouette PNGs with real transparency: trace the alpha channel, which also skips
    // the morphological close that rounds off small features on rastered line art.
    const traced = await safeTrace(join(SIL_DIR, file), { alpha: true }, slug);
    if (!traced) continue;
    const { w, h, path, points, holes } = traced;
    const label = (txt.match(/^label:\s*(.+)$/m)?.[1] ?? slug).trim().replace(/^['"]|['"]$/g, '');
    out[slug] = [{ slug, label, lengthM, ...wm(numField(txt, 'widthM')), w, h, path }];
    silOnlyAdds++;
    console.log(`silhouette-only ${slug}: ${lengthM} m  bbox ${w}x${h}  ${points} pts${holes ? `  (${holes} hole${holes > 1 ? 's' : ''} cut)` : ''}  <- ${file}`);
  }
}
console.log(`pass 5 added ${silOnlyAdds} catalog-only silhouette${silOnlyAdds === 1 ? '' : 's'}`);

// ----- human scale reference (owner's adult + child silhouette) -----
const humanFile = join(SIL_DIR, 'Humans.png');
if (existsSync(humanFile)) {
  try {
    const human = await traceHuman(humanFile);
    if (!PRINT) writeFileSync('src/data/human.json', JSON.stringify(human, null, 2));
    console.log(`human: bbox ${human.w}x${human.h} (ar ${(human.w / human.h).toFixed(2)}), ${human.figures} figures`);
  } catch (err) {
    // Keep the committed human.json rather than failing the build.
    failures.push(`${humanFile}: ${err.message} (kept previous human.json)`);
    console.log(`  !! human trace FAILED: ${err.message} — keeping previous human.json`);
  }
}

if (PRINT && !existsSync('data')) mkdirSync('data');
writeFileSync(PREV_PATH, JSON.stringify(out, null, 2));
console.log(`\nWrote src/data/silhouettes.json (${Object.values(out).flat().length} silhouettes across ${Object.keys(out).length} groups)`);

// Loud, but non-fatal: the build continues so one bad PNG can't block a deploy.
if (failures.length) {
  console.log(`\n!! ${failures.length} silhouette${failures.length > 1 ? 's' : ''} failed to trace:`);
  for (const f of failures) console.log(`   - ${f}`);
  console.log('   (build continues; fix the source PNG and the next build will pick it up)');
}
