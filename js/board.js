// The portfolio as a circuit board (three.js).
//
// The hero is the page itself, over the board: U1 sits in its inspection frame. Scrolling flies the
// camera off U1 to the sections, which lie on the board as blocks, spread out across it and turned
// different ways. Each block is the section's real HTML, drawn flat on the board by CSS3DRenderer under
// the same camera as the WebGL scene, so the text stays text and the links stay links. Its cards are
// raised modules with castellated pads, wired to U1 and to each other; current pulses run on every trace.
//
// Board coordinates: x to the right (east), z toward the viewer (south), y up. S converts CSS pixels to
// board units (10 px is 1 unit, about 1 mm). Without WebGL, or if anything here fails, the flat page stays.
//
// Dev aid: index.html?board=top shows the whole board from above.

import * as THREE from '../vendor/three/three.min.js';
import { ready as contentReady, SECTIONS } from './content.js';

const {
  EffectComposer, RenderPass, UnrealBloomPass, OutputPass, RoomEnvironment, RoundedBoxGeometry,
  CSS3DRenderer, CSS3DObject, GLTFLoader, DRACOLoader, mergeGeometries,
} = THREE;

const S = 0.1;            // board units per CSS pixel
const PITCH = 58;         // camera elevation while reading a block (degrees)
const FOV = 36;
const LIFT = 0.8;
// U1 and the parts around it (memory, power stage, title block) keep this area; the sections stay outside it.
const KEEP = { x0: -100, z0: -125, x1: 105, z1: 50 };         // module thickness: the HTML rests on top of the modules
const EDGE = 3.4, CLEAR = 0.42, CELL = 0.5;
// The sections, in scroll order, and which way each one lies on the board (degrees; 0 reads north to south).
// Each turns a quarter from the one before, so the tour runs in a loop around U1: east, south, west, north.
const TOUR = [
  { find: () => document.getElementById('services'), yaw: 0, ref: 'M1' },
  { find: () => document.getElementById('work'), yaw: 270, ref: 'M2', wide: false },
  { find: () => document.getElementById('boards'), yaw: 180, ref: 'M3' },
  { find: () => document.getElementById('process'), yaw: 90, ref: 'M4' },
  { find: () => document.querySelector('.contact')?.closest('section'), yaw: 0, ref: 'M5', footer: true },
];
const PARTS = '.services .card, .work .item, .picker, .board-spec, .step, .about, .contact';   // raised modules inside the blocks
const HOLO_TILT = 22;     // the holograms lean back toward the camera by this much (degrees)
const TEXTS = 'section > h2, .sec-sub, footer .wrap, .viewer-status';     // text lying on bare solder mask

const html = document.documentElement;
const canvas = document.getElementById('board');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = matchMedia('(pointer: coarse)').matches;

// The loading screen (index.html, .boot): each step is ticked off as it really completes, with what it produced.
const bootEl = document.querySelector('.boot');
function bootStep(step, value = 'done') {
  const li = bootEl && bootEl.querySelector(`[data-step="${step}"]`);
  if (!li) return;
  li.classList.remove('now'); li.classList.add('done');
  li.querySelector('b').textContent = value;
  if (li.nextElementSibling) li.nextElementSibling.classList.add('now');
  const all = [...bootEl.querySelectorAll('[data-step]')];
  bootEl.style.setProperty('--done', all.filter(x => x.classList.contains('done')).length / all.length);
}
function bootEnd() {
  if (!html.classList.contains('booting')) return;
  html.classList.replace('booting', 'boot-out');
  setTimeout(() => html.classList.remove('boot-out'), reduceMotion ? 0 : 900);
}
const nextPaint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
{
  const e = performance.getEntriesByType('resource').find(r => r.name.endsWith('/three.min.js'));
  const bytes = e && (e.decodedBodySize || e.encodedBodySize);
  bootStep('engine', bytes ? `${Math.round(bytes / 1024)} kB` : 'done');
}
const TOP = new URLSearchParams(location.search).get('board') === 'top';
const DEG = Math.PI / 180;

/* ------------------------------------------------------------------ utilities */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ease = t => { t = clamp(t, 0, 1); return t * t * t * (t * (t * 6 - 15) + 10); };
// Hermite curve from a (leaving with tangent ma) to b (arriving with tangent mb), t in [0, 1].
function hermite(a, b, ma, mb, t) {
  const t2 = t * t, t3 = t2 * t, h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = 3 * t2 - 2 * t3, h11 = t3 - t2;
  return [0, 1].map(j => h00 * a[j] + h10 * ma[j] + h01 * b[j] + h11 * mb[j]);
}
const hermite1 = (a, b, ma, mb, t) => {
  const t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * a + (t3 - 2 * t2 + t) * ma + (3 * t2 - 2 * t3) * b + (t3 - t2) * mb;
};
// A polyline with its running lengths, and the point a given distance along it.
function withLengths(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, cum, len: cum[cum.length - 1] };
}
function along({ pts, cum, len }, d) {
  d = clamp(d, 0, len);
  let lo = 1, hi = cum.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < d) lo = m + 1; else hi = m; }
  const f = (d - cum[lo - 1]) / ((cum[lo] - cum[lo - 1]) || 1);
  return [pts[lo - 1][0] + (pts[lo][0] - pts[lo - 1][0]) * f, pts[lo - 1][1] + (pts[lo][1] - pts[lo - 1][1]) * f];
}
// Corner cutting (Chaikin), cutting at most r units off each corner; the end points and end directions stay.
function roundCorners(p, r) {
  const o = [p[0]];
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[i], b = p[i + 1], q = Math.min(0.25, r / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1));
    if (i > 0) o.push([a[0] + (b[0] - a[0]) * q, a[1] + (b[1] - a[1]) * q]);
    if (i < p.length - 2) o.push([b[0] - (b[0] - a[0]) * q, b[1] - (b[1] - a[1]) * q]);
  }
  o.push(p[p.length - 1]);
  return o;
}
// The camera's way between two sections: from point a, along a bus corridor, to point b.
// raw follows the copper exactly (the packet of current is placed on it); smooth is what the camera follows.
function ridePath(a, corridor, b) {
  const raw = withLengths(clean([a, ...corridor, b]));
  let pts = raw.pts;
  for (let k = 0; k < 3; k++) pts = roundCorners(pts, 6);
  return { raw, smooth: withLengths(pts), s0: Math.hypot(corridor[0][0] - a[0], corridor[0][1] - a[1]), len: raw.len };
}
// A critically damped spring (as in Unity's SmoothDamp): follows a moving target without jolts or overshoot.
function damp(cur, target, vel, time, dt) {
  const w = 2 / time, x = w * dt, k = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const c = cur - target, t = (vel + w * c) * dt;
  return [target + (c + t) * k, (vel - w * t) * k];
}
const nrm = (x, z) => { const l = Math.hypot(x, z) || 1; return [x / l, z / l]; };
function mulberry32(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function polyLen(pts) { let s = 0; for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return s; }
function clean(pts) {
  const out = [];
  for (const p of pts) { const q = out[out.length - 1]; if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-3) out.push(p); }
  return out;
}
function miterAt(pts, k) {
  const p = pts[k], a = pts[k - 1], b = pts[k + 1];
  const da = a && nrm(p[0] - a[0], p[1] - a[1]), db = b && nrm(b[0] - p[0], b[1] - p[1]);
  const la = da && [-da[1], da[0]], lb = db && [-db[1], db[0]];
  if (!la) return [lb[0], lb[1], 1];
  if (!lb) return [la[0], la[1], 1];
  let mx = la[0] + lb[0], mz = la[1] + lb[1];
  const ml = Math.hypot(mx, mz) || 1; mx /= ml; mz /= ml;
  return [mx, mz, 1 / Math.max(0.35, mx * la[0] + mz * la[1])];
}
const offsetLine = (pts, o) => pts.map((p, k) => { const [mx, mz, s] = miterAt(pts, k); return [p[0] + mx * s * o, p[1] + mz * s * o]; });
// Layout position relative to root (transforms do not affect offsets).
function relRect(el, root) {
  let x = 0, y = 0, e = el;
  while (e && e !== root) { x += e.offsetLeft; y += e.offsetTop; e = e.offsetParent; }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}

/* ------------------------------------------------------------------ blocks: the sections on the board */
// A block's frame: d points down its page, r to its right; local CSS pixels map to board points.
function frame(b) {
  const a = b.yaw * DEG;
  b.d = [Math.round(Math.sin(a)), Math.round(Math.cos(a))];
  b.r = [b.d[1], -b.d[0]];
  b.toW = (px, py) => {
    const u = px * S - b.w / 2, v = py * S - b.h / 2;
    return [b.c[0] + b.r[0] * u + b.d[0] * v, b.c[1] + b.r[1] * u + b.d[1] * v];
  };
  b.rect = (r, o = {}) => {
    const p = b.toW(r.x, r.y), q = b.toW(r.x + r.w, r.y + r.h);
    return { ...o, x0: Math.min(p[0], q[0]), x1: Math.max(p[0], q[0]), z0: Math.min(p[1], q[1]), z1: Math.max(p[1], q[1]) };
  };
  // the outline of a local rectangle with the plates' cut corners, as board points
  b.poly = (r, cut) => [[r.x + cut, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h - cut], [r.x + r.w - cut, r.y + r.h], [r.x, r.y + r.h], [r.x, r.y + cut]]
    .map(([x, y]) => b.toW(x, y));
}
// Each block starts a run past the end of the one before and off to the side, turned the way TOUR says. The run
// grows until the block stays clear of every block before it and of U1's parts, so the sections lie apart from
// each other, around U1, and the buses between them (which the camera rides) have a way to go.
function placeBlocks(blocks, g) {
  const placed = [];
  const box = (s, d, w, h) => {
    const r = [d[1], -d[0]], e = [s[0] + d[0] * h, s[1] + d[1] * h];
    const xs = [s[0] + r[0] * w / 2, s[0] - r[0] * w / 2, e[0] + r[0] * w / 2, e[0] - r[0] * w / 2];
    const zs = [s[1] + r[1] * w / 2, s[1] - r[1] * w / 2, e[1] + r[1] * w / 2, e[1] - r[1] * w / 2];
    return { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
  };
  const meets = (a, b, m) => a.x0 < b.x1 + m && a.x1 > b.x0 - m && a.z0 < b.z1 + m && a.z1 > b.z0 - m;
  let prev = null;
  for (const b of blocks) {
    b.w = b.wpx * S; b.h = b.hpx * S;
    const a = b.yaw * DEG, d = [Math.round(Math.sin(a)), Math.round(Math.cos(a))];
    let s;
    if (!prev) s = [KEEP.x1 + g.side + b.w / 2, KEEP.z1 - 35];
    else for (let run = g.run; run < 1200; run += 4) {
      const k = (b.yaw === prev.yaw ? 0 : b.w / 2) + run;
      s = [prev.e[0] + prev.d[0] * k + d[0] * g.side, prev.e[1] + prev.d[1] * k + d[1] * g.side];
      const r = box(s, d, b.w, b.h);
      if (!placed.some(p => meets(r, p, g.gap)) && !meets(r, KEEP, g.gap * 0.6)) break;
    }
    b.s = s; b.e = [s[0] + d[0] * b.h, s[1] + d[1] * b.h];
    b.c = [(s[0] + b.e[0]) / 2, (s[1] + b.e[1]) / 2];
    frame(b);
    Object.assign(b, b.rect({ x: 0, y: 0, w: b.wpx, h: b.hpx }));
    placed.push({ x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1 });
    prev = b;
  }
}
function measureBlock(b) {
  const el = b.el;
  b.wpx = el.offsetWidth; b.hpx = el.offsetHeight;
  const local = sel => [...el.querySelectorAll(sel)].filter(e => e.offsetWidth > 0).map(e => ({ el: e, ...relRect(e, el) }));
  b.partsL = local(PARTS).map(p => ({ ...p, cut: p.el.matches('.card, .item, .about, .contact') ? parseFloat(getComputedStyle(p.el).getPropertyValue('--cut')) || 14 : 0 }));
  b.textsL = local(TEXTS);
  const st = el.querySelector('.viewer');
  b.stageL = st && st.offsetWidth ? relRect(st, el) : null;
  b.stepsL = local('.step');
  for (const h of b.holos) { h.emL = relRect(h.em, el); h.hpx = h.holo.offsetHeight; }
}
function worldBlocks(blocks) {
  for (const b of blocks) {
    b.parts = b.partsL.map(p => b.rect(p, { el: p.el, cut: p.cut * S, poly: b.poly(p, p.cut) }));
    b.texts = b.textsL.map(t => b.rect(t));
    b.stage = b.stageL ? b.rect(b.stageL) : null;
  }
}

/* ------------------------------------------------------------------ the layout */
let B = { x0: -80, x1: 80, z0: -30, z1: 600, r: 4 };

function buildLayout(M, budget) {
  const rnd = mulberry32(0x2026a4);
  const rr = (a, b) => a + (b - a) * rnd();
  const chance = p => rnd() < p;
  const L = {
    traces: [], vias: [], pads: [], pins: [], posts: [], bodies: [], passives: [], labels: [], silk: [], rides: [],
    parts: [], shadows: [], pours: [], leds: [], lit: [], slabs: [], u1: null, mount: null,
  };

  /* occupancy grid: text, modules, parts, traces and vias reserve their footprint plus clearance.
     "hard" cells (text and modules) are never given up, not even next to a bus's end. */
  const GW = Math.ceil((B.x1 - B.x0) / CELL), GH = Math.ceil((B.z1 - B.z0) / CELL), N = GW * GH;
  const grid = new Uint8Array(N), hard = new Uint8Array(N);
  const cx = i => B.x0 + (i + 0.5) * CELL, cz = j => B.z0 + (j + 0.5) * CELL;
  const ci = x => clamp(Math.floor((x - B.x0) / CELL), 0, GW - 1), cj = z => clamp(Math.floor((z - B.z0) / CELL), 0, GH - 1);
  const snapX = x => cx(ci(x)), snapZ = z => cz(cj(z));
  function cells(x, z, r, fn) {
    const i0 = Math.max(0, Math.floor((x - r - B.x0) / CELL)), i1 = Math.min(GW - 1, Math.floor((x + r - B.x0) / CELL));
    const j0 = Math.max(0, Math.floor((z - r - B.z0) / CELL)), j1 = Math.min(GH - 1, Math.floor((z + r - B.z0) / CELL));
    const lim = (r + CELL * 0.35) ** 2;
    for (let j = j0; j <= j1; j++) {
      const zz = cz(j);
      for (let i = i0; i <= i1; i++) {
        const xx = cx(i);
        if ((xx - x) ** 2 + (zz - z) ** 2 <= lim && fn(j * GW + i) === false) return false;
      }
    }
    return true;
  }
  const inBoard = (x, z, m) => x > B.x0 + m && x < B.x1 - m && z > B.z0 + m && z < B.z1 - m;
  const isFree = (x, z, r) => inBoard(x, z, EDGE + r) && cells(x, z, r, k => grid[k] === 0);
  const anyFree = (x, z, r) => cells(x, z, r, k => grid[k] === 0);
  const mark = (x, z, r) => cells(x, z, r, k => { if (grid[k] < 255) grid[k]++; });
  function markSeg(a, b, r) {
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (CELL * 0.5)));
    for (let s = 0; s <= n; s++) mark(a[0] + (b[0] - a[0]) * s / n, a[1] + (b[1] - a[1]) * s / n, r);
  }
  function freeSeg(a, b, r, skip = 0) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len <= skip) return true;
    const n = Math.max(1, Math.ceil((len - skip) / (CELL * 0.5)));
    for (let s = 0; s <= n; s++) {
      const t = (skip + (len - skip) * s / n) / len;
      if (!isFree(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, r)) return false;
    }
    return true;
  }
  function markRect(x0, z0, x1, z1, isHard = false) {
    for (let j = cj(z0); j <= cj(z1); j++) for (let i = ci(x0); i <= ci(x1); i++) {
      const k = j * GW + i;
      if (grid[k] < 255) grid[k]++;
      if (isHard) hard[k] = 1;
    }
  }
  function freeRect(x0, z0, x1, z1) {
    if (!inBoard(x0, z0, EDGE) || !inBoard(x1, z1, EDGE)) return false;
    for (let j = cj(z0); j <= cj(z1); j++) for (let i = ci(x0); i <= ci(x1); i++) if (grid[j * GW + i]) return false;
    return true;
  }

  /* primitives */
  function trace(pts, o = {}) {
    pts = clean(pts);
    if (pts.length < 2) return null;
    const len = polyLen(pts);
    const t = {
      pts, len, w: o.w ?? 0.3, kind: o.kind ?? 0, seed: rnd(),
      speed: (o.speed ?? rr(7, 20)) * (o.dir ?? (chance(0.5) ? 1 : -1)),
      period: o.period ?? clamp(len * rr(1.4, 3.2), 14, 160), trail: o.trail ?? rr(2.5, 7),
      phase: o.phase ?? rnd() * 300, burst: o.burst ?? 1, gain: o.gain ?? 0.85, cut: o.cut ?? [-1, -1],
    };
    if (o.mark !== false) for (let i = 1; i < pts.length; i++) markSeg(pts[i - 1], pts[i], t.w / 2 + CLEAR / 2);
    L.traces.push(t);
    return t;
  }
  function via(x, z, t = null, atEnd = 1, o = {}) {
    const r = o.r ?? 0.45;
    let u = 0;
    if (t) { const d = atEnd ? t.len : 0; u = t.speed > 0 ? d : t.len - d; }
    L.vias.push({ x, z, r, t, u, hole: o.hole ?? 0.42, bright: o.bright ?? 0.3 });
    if (o.mark !== false) mark(x, z, r + CLEAR / 2);
  }
  const label = (text, x, z, cap, style = 'ref', o = {}) =>
    L.labels.push({ text, x, z, cap, style, y: o.y ?? 0.05, tone: o.tone ?? 'silk', align: o.align ?? 'center', r: o.r, d: o.d });
  function outline(x0, z0, x1, z1, cham = 0, w = 0.14) {
    const pts = cham
      ? [[x0 + cham, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0 + cham], [x0 + cham, z0]]
      : [[x0, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0]];
    L.silk.push({ pts, w });
  }
  const shadow = (x, z, sx, sz, a = 0.8) => L.shadows.push({ x, z, sx, sz, a });
  // A pad where a lane meets a module edge or a part, straddling the edge.
  const edgePad = (p, Nn) => L.pads.push({ x: p[0] + Nn[0] * 0.45, z: p[1] + Nn[1] * 0.45, sx: Nn[0] ? 0.95 : 0.7, sz: Nn[0] ? 0.7 : 0.95 });

  function ic({ x, z, w, d, h = 1.2, n = [0, 0], pitch = 0.65, pinLen = 1, ref, cham = 0.8, color = 0x121419, gull = true }) {
    L.bodies.push({ x, z, sx: w, sy: h, sz: d, color });
    shadow(x, z, w + 2.4, d + 2.4);
    const chip = { x, z, w, d, h, pin: {} };
    const SIDES = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
    for (const s in SIDES) {
      const ns = s === 'N' || s === 'S';
      const count = ns ? n[0] : n[1];
      if (!count) continue;
      const [nx, nz] = SIDES[s], half = ns ? d / 2 : w / 2;
      chip.pin[s] = [];
      for (let j = 0; j < count; j++) {
        const o = (j - (count - 1) / 2) * pitch;
        const ex = x + nx * half + (ns ? o : 0), ez = z + nz * half + (ns ? 0 : o);
        if (gull) {
          const c = pinLen / 2 - 0.1;
          L.pins.push({ x: ex + nx * c, y: 0.15, z: ez + nz * c, sx: ns ? 0.26 : pinLen + 0.2, sy: 0.16, sz: ns ? pinLen + 0.2 : 0.26 });
        }
        const padL = pinLen + 0.5, pw = Math.min(0.42, pitch * 0.62), pc = pinLen / 2 + 0.1;
        L.pads.push({ x: ex + nx * pc, z: ez + nz * pc, sx: ns ? pw : padL, sz: ns ? padL : pw });
        chip.pin[s].push({ x: ex + nx * (pinLen + 0.1), z: ez + nz * (pinLen + 0.1), nx, nz, used: false });
      }
    }
    const m = pinLen + 0.5;
    markRect(x - w / 2 - m, z - d / 2 - m, x + w / 2 + m, z + d / 2 + m);
    const k = pinLen + 0.8;
    outline(x - w / 2 - k, z - d / 2 - k, x + w / 2 + k, z + d / 2 + k, cham);
    if (ref) label(ref, x - w / 2 - k, z - d / 2 - k - 1.1, 0.75, 'ref', { align: 'left' });
    return chip;
  }
  // Short stubs from unused pins to vias, alternating long and short so the vias sit side by side.
  function escapes(chip, prob = 0.7) {
    const made = [];
    for (const s in chip.pin) chip.pin[s].forEach((p, j) => {
      if (p.used || !chance(prob)) return;
      const len = j % 2 ? rr(2.4, 3.1) : rr(1.0, 1.3);
      const a = [p.x, p.z], b = [p.x + p.nx * len, p.z + p.nz * len];
      if (!freeSeg(a, b, 0.18, 0.7) || !isFree(b[0], b[1], 0.5)) return;
      made.push([a, b]);
    });
    for (const [a, b] of made) {
      const t = trace([a, b], { w: 0.25, speed: rr(4, 9), period: rr(6, 14), trail: 1.6, gain: 0.7 });
      if (t) via(b[0], b[1], t, 1, { r: 0.42 });
    }
  }
  function passive(x, z, alongX, size = '0402', kind = 'C') {
    const [len, wid, h] = size === '0402' ? [1.0, 0.5, 0.35] : size === '0603' ? [1.6, 0.8, 0.45] : [3.2, 1.6, 0.6];
    L.passives.push({ x, z, alongX, len, wid, h, kind });
    const pl = len * 0.42, pw = wid * 1.25;
    for (const sgn of [-1, 1]) {
      const px = x + (alongX ? sgn * (len / 2 - pl / 2 + 0.12) : 0), pz = z + (alongX ? 0 : sgn * (len / 2 - pl / 2 + 0.12));
      L.pads.push({ x: px, z: pz, sx: alongX ? pl : pw, sz: alongX ? pw : pl });
    }
    mark(x, z, len / 2 + 0.35);
    shadow(x, z, (alongX ? len : wid) + 0.9, (alongX ? wid : len) + 0.9, 0.6);
  }
  // The free spot for a w × d footprint nearest to (x, z), searched out to radius rad.
  function spot(w, d, x, z, rad, step = 2.5) {
    const c = [];
    for (let dz = -rad; dz <= rad; dz += step) for (let dx = -rad; dx <= rad; dx += step) c.push([x + dx, z + dz, Math.hypot(dx, dz)]);
    c.sort((a, b) => a[2] - b[2]);
    for (const [px, pz] of c) if (freeRect(px - w / 2, pz - d / 2, px + w / 2, pz + d / 2)) return [px, pz];
    return null;
  }

  /* router: A* over the occupancy grid, 8 directions, turns of at most 90°, 45° turns preferred */
  const edgeMask = new Uint8Array(N);
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) if (!inBoard(cx(i), cz(j), EDGE)) edgeMask[j * GW + i] = 1;
  const Gs = new Float32Array(N), Par = new Int32Array(N), Dir = new Int8Array(N), seen = new Int32Array(N), done = new Int32Array(N);
  let stamp = 0;
  // Cells a corridor's centre line may not enter: occupied cells grown by r cells (separable box filter).
  function blockedMap(r) {
    const src = new Uint8Array(N);
    for (let k = 0; k < N; k++) src[k] = grid[k] || edgeMask[k] ? 1 : 0;
    if (r <= 0) return src;
    const tmp = new Uint8Array(N), out = new Uint8Array(N), acc = new Int32Array(Math.max(GW, GH) + 1);
    for (let j = 0; j < GH; j++) {
      for (let i = 0; i < GW; i++) acc[i + 1] = acc[i] + src[j * GW + i];
      for (let i = 0; i < GW; i++) tmp[j * GW + i] = acc[Math.min(GW, i + r + 1)] - acc[Math.max(0, i - r)] > 0 ? 1 : 0;
    }
    for (let i = 0; i < GW; i++) {
      for (let j = 0; j < GH; j++) acc[j + 1] = acc[j] + tmp[j * GW + i];
      for (let j = 0; j < GH; j++) out[j * GW + i] = acc[Math.min(GH, j + r + 1)] - acc[Math.max(0, j - r)] > 0 ? 1 : 0;
    }
    return out;
  }
  const DX = [1, 1, 0, -1, -1, -1, 0, 1], DZ = [0, 1, 1, 1, 0, -1, -1, -1], DC = [1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2];
  let why = '';
  function astar(bl, s, g, limit, d0, HW) {
    stamp++;
    const gi = g % GW, gj = (g / GW) | 0;
    const h = n => { const dx = Math.abs(n % GW - gi), dz = Math.abs(((n / GW) | 0) - gj); return HW * (Math.max(dx, dz) + 0.4142 * Math.min(dx, dz)); };
    const hi = [], hf = [];
    const push = (n, f) => {
      let k = hi.length; hi.push(n); hf.push(f);
      while (k > 0) { const p = (k - 1) >> 1; if (hf[p] <= f) break; hi[k] = hi[p]; hf[k] = hf[p]; k = p; }
      hi[k] = n; hf[k] = f;
    };
    const pop = () => {
      const top = hi[0], ln = hi.pop(), lf = hf.pop();
      if (hi.length) {
        let k = 0;
        for (;;) {
          const a = 2 * k + 1, b = a + 1; let m = k, mf = lf;
          if (a < hi.length && hf[a] < mf) { m = a; mf = hf[a]; }
          if (b < hi.length && hf[b] < mf) { m = b; mf = hf[b]; }
          if (m === k) break;
          hi[k] = hi[m]; hf[k] = hf[m]; k = m;
        }
        hi[k] = ln; hf[k] = lf;
      }
      return top;
    };
    seen[s] = stamp; Gs[s] = 0; Par[s] = -1; Dir[s] = d0; push(s, h(s));
    let n = 0;
    while (hi.length) {
      const c = pop();
      if (done[c] === stamp) continue;
      done[c] = stamp;
      if (c === g) {
        const path = []; for (let k = g; k >= 0; k = Par[k]) path.push(k);
        return path.reverse();
      }
      if (++n > limit) { why = 'search limit'; return null; }
      const i = c % GW, j = (c / GW) | 0, cd = Dir[c];
      for (let d = 0; d < 8; d++) {
        let tc = 0;
        if (cd >= 0) { const t = Math.min((d - cd + 8) % 8, (cd - d + 8) % 8); if (t > 2) continue; tc = t === 0 ? 0 : t === 1 ? 0.4 : 1.6; }
        const ni = i + DX[d], nj = j + DZ[d];
        if (ni < 0 || nj < 0 || ni >= GW || nj >= GH) continue;
        const k = nj * GW + ni;
        if (bl[k] || done[k] === stamp) continue;
        if (d & 1 && (bl[j * GW + ni] || bl[nj * GW + i])) continue;
        const ng = Gs[c] + DC[d] + tc;
        if (seen[k] !== stamp || ng < Gs[k]) { seen[k] = stamp; Gs[k] = ng; Par[k] = c; Dir[k] = d; push(k, ng + h(k)); }
      }
    }
    why = 'no path';
    return null;
  }
  // The centre line of a corridor of the given half width, from a to b (both on cell centres),
  // leaving a in direction Nn. Returns its corners, or null.
  function route(a, b, half, Nn) {
    const r = Math.ceil((half + CLEAR / 2) / CELL);
    const bl = blockedMap(r);
    for (const p of [a, b]) {
      const i0 = ci(p[0]), j0 = cj(p[1]), q = r + 2;
      for (let j = Math.max(0, j0 - q); j <= Math.min(GH - 1, j0 + q); j++) for (let i = Math.max(0, i0 - q); i <= Math.min(GW - 1, i0 + q); i++) {
        const k = j * GW + i;
        if (!grid[k] && !edgeMask[k]) bl[k] = 0;
      }
    }
    const s = cj(a[1]) * GW + ci(a[0]), g = cj(b[1]) * GW + ci(b[0]);
    if (bl[g] || hard[g]) { why = `goal blocked (${grid[g]}, ${hard[g]}) at ${b.map(v => v.toFixed(1))}`; return null; }
    const d0 = DX.findIndex((x, i) => x === Math.sign(Nn[0]) && DZ[i] === Math.sign(Nn[1]));
    const far = Math.hypot(a[0] - b[0], a[1] - b[1]);       // long routes search more greedily
    const path = astar(bl, s, g, budget.search, d0, far > 150 ? 1.8 : 1.3);
    if (!path) return null;
    const pts = [];
    let prev = null;
    for (let k = 0; k < path.length; k++) {
      const c = path[k], nx = path[k + 1], dir = nx === undefined ? null : nx - c;
      if (k === 0 || nx === undefined || dir !== prev) pts.push([cx(c % GW), cz((c / GW) | 0)]);
      prev = dir;
    }
    return pts;
  }

  /* ports: where a bus leaves a chip or meets a module edge. Corridor ends sit on cell centres. */
  // bias -1 / +1 takes pins toward the low / high end of the side (west or north / east or south)
  function chipPort(chip, side, n, pitch, bias = 0) {
    const all = chip.pin[side];
    if (!all) return null;
    let best = -1, bestD = 1e9;
    const want = all.length / 2 + bias * all.length * 0.3;
    for (let j0 = 0; j0 + n <= all.length; j0++) {
      if (all.slice(j0, j0 + n).some(p => p.used)) continue;
      const d = Math.abs(j0 + n / 2 - want);
      if (d < bestD) { best = j0; bestD = d; }
    }
    if (best < 0) return null;
    const ps = all.slice(best, best + n);
    const Nn = [ps[0].nx, ps[0].nz], Q = [-Nn[1], Nn[0]];        // Q: the corridor's left, seen leaving the chip
    const mx = ps.reduce((s, p) => s + p.x, 0) / n, mz = ps.reduce((s, p) => s + p.z, 0) / n;
    const lat = Q[0] ? snapX(mx) - mx : snapZ(mz) - mz;          // slides the corridor onto the grid
    const latS = lat * (Q[0] + Q[1]);
    const q = ps.map(p => ({ p, s: (p.x - mx) * Q[0] + (p.z - mz) * Q[1] })).sort((u, v) => u.s - v.s);
    const offs = q.map((_, i) => latS + (i - (n - 1) / 2) * pitch);
    const maxD = Math.max(...q.map((e, i) => Math.abs(offs[i] - e.s)));
    const a = 1;
    let c = [mx + Q[0] * latS + Nn[0] * (a + maxD + 0.3), mz + Q[1] * latS + Nn[1] * (a + maxD + 0.3)];
    c = [Nn[0] ? snapX(c[0] + Nn[0] * CELL * 0.5) : c[0], Nn[1] ? snapZ(c[1] + Nn[1] * CELL * 0.5) : c[1]];
    const heads = q.map((e, i) => {
      const dl = offs[i] - e.s, p = [e.p.x, e.p.z];
      const p1 = [p[0] + Nn[0] * a, p[1] + Nn[1] * a];
      return [p, p1, [p1[0] + Nn[0] * Math.abs(dl) + Q[0] * dl, p1[1] + Nn[1] * Math.abs(dl) + Q[1] * dl]];
    });
    return { pins: ps, e: c, c: [c[0] + Nn[0] * 2, c[1] + Nn[1] * 2], N: Nn, heads };
  }
  const SIDE_N = { L: [-1, 0], R: [1, 0], T: [0, -1], B: [0, 1] };
  function edgePort(m, side, n, pitch, along = 0.5) {
    if (!m || !side) return null;
    const Nn = SIDE_N[side];
    const vertical = side === 'L' || side === 'R';
    const a0 = vertical ? m.z0 : m.x0, a1 = vertical ? m.z1 : m.x1, span = (n - 1) * pitch;
    const lo = a0 + span / 2 + 2.2, hi = a1 - span / 2 - 2.2;
    if (hi < lo) return null;
    const t = clamp(a0 + (a1 - a0) * along, lo, hi), out = 2.2 + CELL * 0.5;
    const e = vertical ? [side === 'L' ? m.x0 : m.x1, snapZ(t)] : [snapX(t), side === 'T' ? m.z0 : m.z1];
    const c = vertical ? [snapX(e[0] + Nn[0] * out), e[1]] : [e[0], snapZ(e[1] + Nn[1] * out)];
    return { e, c, N: Nn };
  }
  // n parallel lanes from one port to another along one routed corridor.
  function bus(from, to, n, pitch, o = {}) {
    if (!from || !to) return null;
    const w = o.w ?? 0.3, half = (n - 1) / 2 * pitch + w / 2;
    const mid = route(from.c, to.c, half, from.N);
    if (!mid) { console.debug('[board] could not route', o.name || '', why); return null; }
    const corridor = clean([from.e, ...mid, to.e]);
    if (from.pins) from.pins.forEach(p => { p.used = true; });
    const made = [];
    for (let i = 0; i < n; i++) {
      let pts = offsetLine(corridor, (i - (n - 1) / 2) * pitch);
      const off = from.heads ? polyLen([...from.heads[i], pts[0]]) : 0;   // how far along the lane the corridor starts
      if (from.heads) pts = [...from.heads[i], ...pts];
      if (o.endVia && i % 2 === 0) { const e = pts[pts.length - 1]; pts.push([e[0] - to.N[0] * 1.2, e[1] - to.N[1] * 1.2]); }
      const t = trace(pts, {
        w, kind: o.kind ?? 0, dir: o.dir ?? 1, speed: (o.speed ?? 28) * (o.exact ? 1 : rr(0.9, 1.1)), period: o.period ?? rr(10, 20),
        trail: o.trail ?? 3, gain: o.gain ?? 1.05, burst: o.burst ?? 0.5,
      });
      if (!t) continue;
      if (o.ride !== undefined) { t.ride = o.ride; t.rideOff = off; }
      const end = t.pts[t.pts.length - 1];
      if (o.endVia) via(end[0], end[1], t, 1, { r: 0.42, mark: false });
      else if (o.endPad !== false) edgePad(end, to.N);
      if (!from.heads) edgePad(t.pts[0], from.N);
      made.push(t);
    }
    if (o.ride !== undefined && made.length) L.rides[o.ride] = { corridor };
    return made;
  }
  const centre = m => [(m.x0 + m.x1) / 2, (m.z0 + m.z1) / 2];
  // The side of a module that faces a point best, leaving out the given sides.
  function facing(m, p, skip = []) {
    const [mx, mz] = centre(m), dx = p[0] - mx, dz = p[1] - mz;
    return Object.keys(SIDE_N).filter(s => !skip.includes(s)).sort((a, b) => (SIDE_N[b][0] * dx + SIDE_N[b][1] * dz) - (SIDE_N[a][0] * dx + SIDE_N[a][1] * dz))[0];
  }
  // The world side of a block that is its page's top (text sits above that edge of a part).
  const topSide = b => Object.keys(SIDE_N).find(s => SIDE_N[s][0] === -b.d[0] && SIDE_N[s][1] === -b.d[1]);
  const lit = t => { if (t) L.lit.push(t); };

  /* ---------------- the blocks: text on clean solder mask, raised parts, a silkscreen frame ---------------- */
  for (const b of M.blocks) {
    for (const t of b.texts) markRect(t.x0 - 1.2, t.z0 - 0.8, t.x1 + 1.2, t.z1 + 0.8, true);
    for (const m of b.parts) {
      markRect(m.x0 - 0.35, m.z0 - 0.35, m.x1 + 0.35, m.z1 + 0.35, true);
      L.slabs.push(m);
      shadow((m.x0 + m.x1) / 2, (m.z0 + m.z1) / 2, m.x1 - m.x0 + 3, m.z1 - m.z0 + 3, 0.6);
    }
    if (b.stage) {
      const s = b.stage, w = s.x1 - s.x0, d = s.z1 - s.z0;
      markRect(s.x0 + w * 0.12, s.z0 + d * 0.1, s.x1 - w * 0.12, s.z1 - d * 0.1);
    }
    const o = 14, pts = b.poly({ x: -o, y: -o, w: b.wpx + 2 * o, h: b.hpx + 2 * o }, 30);
    pts.push(pts[0]);
    L.silk.push({ pts, w: 0.2 });
    const at = b.toW(-o, -o - 22);
    label(b.ref, at[0], at[1], 1.3, 'ref', { align: 'left', r: b.r, d: b.d });
  }

  /* ---------------- U1, the part the hero looks at ---------------- */
  const U1 = ic({ x: snapX(0), z: snapZ(0), w: 19, d: 19, h: 1.5, n: [25, 25], pitch: 0.65, pinLen: 1.1, ref: 'U1', cham: 1.8, color: 0x101217 });
  {
    const k = 19 / 17, x = U1.x, z = U1.z;
    label('logo', x, z - 2.6 * k, 4.3 * k, 'logo', { y: 1.52, tone: 'logo' });
    label('AH-M4F', x, z + 1.8 * k, 1.05 * k, 'mark', { y: 1.52, tone: 'mark' });
    label('CAIRO 2026', x, z + 3.6 * k, 0.75 * k, 'mark', { y: 1.52, tone: 'mark' });
    label('KX2612  E3', x, z + 5.1 * k, 0.75 * k, 'mark', { y: 1.52, tone: 'mark' });
    L.u1 = [x, z];
  }

  /* ---------------- clusters around U1 ---------------- */
  // Power stage: inductor, three electrolytics, two MOSFETs and the controller, on a copper pour.
  let power = null;
  {
    const p = spot(36, 44, 62, -52, 40);
    if (p) {
      const [px, pz] = p;
      L.pours.push({ x0: px - 18, z0: pz - 22, x1: px + 18, z1: pz + 22, cham: 3 });
      L.parts.push({ type: 'inductor', x: px + 2, z: pz, w: 10, d: 10, h: 5 });
      markRect(px - 4, pz - 6, px + 8, pz + 6); shadow(px + 2, pz, 12.5, 12.5, 0.9);
      label('L1', px - 3.4, pz - 6.4, 0.9, 'ref', { align: 'left' }); label('4R7', px + 2, pz, 1.6, 'mark', { y: 5.1, tone: 'mark' });
      [-12.5, 0, 12.5].forEach((dz, i) => {
        L.parts.push({ type: 'ecap', x: px - 11.5, z: pz + dz, r: 3.15, h: 5.4 });
        markRect(px - 15.2, pz + dz - 3.7, px - 7.8, pz + dz + 3.7); shadow(px - 11.5, pz + dz, 8, 8, 0.9);
        label('C' + (1 + i), px - 7.2, pz + dz - 2.2, 0.75, 'ref', { align: 'left' });
      });
      [-9, 7].forEach((dz, i) => {
        L.parts.push({ type: 'dpak', x: px + 13, z: pz + dz, w: 6.5, d: 6 });
        markRect(px + 9, pz + dz - 4.6, px + 17, pz + dz + 4.6); shadow(px + 13, pz + dz, 8, 8.5, 0.85);
        label('Q' + (1 + i), px + 8.8, pz + dz - 4.6, 0.75, 'ref', { align: 'left' });
      });
      const U2 = ic({ x: px + 2, z: pz + 14.5, w: 4, d: 4, h: 0.9, n: [5, 5], pitch: 0.65, pinLen: 0.45, ref: 'U2', gull: false });
      escapes(U2, 0.6);
      for (let x = px - 16; x <= px + 16; x += 2.6) for (let z = pz - 20; z <= pz + 20; z += 2.6) if (isFree(x, z, 0.7) && chance(0.5)) via(x, z, null, 1, { r: 0.4 });
      markRect(px - 18, pz - 22, px + 18, pz + 22);
      power = { x0: px - 18, z0: pz - 22, x1: px + 18, z1: pz + 22 };
    }
  }
  // Memory: a column of four chips north-west of U1.
  let memory = null;
  {
    const p = spot(16, 62, -52, -70, 40);
    if (p) {
      const chips = [], x = snapX(p[0]);
      [-19.5, -6.5, 6.5, 19.5].forEach((dz, i) => {
        const c = ic({ x, z: p[1] + dz, w: 7, d: 10, h: 1.1, n: [0, 8], pitch: 1.0, pinLen: 1.0, ref: 'U' + (3 + i), color: 0x14161c });
        label('AH4G16', c.x, c.z - 1.4, 0.8, 'mark', { y: 1.12, tone: 'mark' });
        label('2612', c.x, c.z + 0.4, 0.62, 'mark', { y: 1.12, tone: 'mark' });
        chips.push(c);
      });
      memory = { x0: x - 7, x1: x + 7, z0: p[1] - 30, z1: p[1] + 27, chips };
    }
  }

  /* ---------------- block furniture ---------------- */
  const blocks = M.blocks;
  // Gallery: four standoff pads under the floating board, and nothing else under it (a part there reads as the
  // model's own: a header under it looked like the board's pins).
  for (const b of blocks) if (b.stage) {
    const s = b.stage, w = s.x1 - s.x0, d = s.z1 - s.z0, [x, z] = centre(s);
    for (const [dx, dz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) L.vias.push({ x: x + dx * w * 0.36, z: z + dz * d * 0.34, r: 2.2, t: null, u: 0, hole: 0.5, bright: 1 });
    L.mount = { x, z, w, d };
  }
  // LEDs D1–D4 at the process steps, and the driver that feeds them from beyond the block.
  const ledP = 42, ledS = 15;
  let U9 = null, ledBlock = null;
  for (const b of blocks) if (b.stepsL.length) {
    ledBlock = b;
    b.stepsL.slice(0, 4).forEach((st, i) => {
      const [x, z] = b.toW(st.x + st.w + 10, st.y + st.h - 18), ax = b.d[0] !== 0;
      const lx = snapX(x), lz = snapZ(z);
      L.leds.push({ x: lx, z: lz, i, ax, d: b.d });
      const o = [b.d[0] * 0.85, b.d[1] * 0.85];
      L.pads.push({ x: lx - o[0], z: lz - o[1], sx: ax ? 0.85 : 1.1, sz: ax ? 1.1 : 0.85 }, { x: lx + o[0], z: lz + o[1], sx: ax ? 0.85 : 1.1, sz: ax ? 1.1 : 0.85 });
      markRect(lx - 1.4, lz - 1.4, lx + 1.4, lz + 1.4); shadow(lx, lz, 3, 3, 0.7);
    });
    const [ux, uz] = b.toW(b.wpx * 0.82, b.hpx + 150);
    const p = spot(9, 9, ux, uz, 30, 1.5);
    if (p) U9 = ic({ x: snapX(p[0]), z: snapZ(p[1]), w: 4.9, d: 3.9, n: [4, 0], pitch: 1.27, h: 1.5, pinLen: 1.0, ref: 'U9' });
    break;
  }
  // USB-C J2 on the board edge (north or south) nearest the last block; the contact block plugs into it.
  const lastB = blocks[blocks.length - 1];
  function usbc(ref, x, south) {
    const z = south ? B.z1 - 4.2 : B.z0 + 4.2, k = south ? -1 : 1;      // k: into the board
    L.parts.push({ type: 'usbc', x, z, flip: south });
    markRect(x - 6, south ? z - 5 : B.z0, x + 6, south ? B.z1 : z + 5, true); shadow(x, z + k * 0.6, 11, 9, 0.9);
    const jx = n => x - 2.75 + n * 0.5;
    for (let n = 0; n < 12; n++) L.pads.push({ x: jx(n), z: z + k * 4.6, sx: 0.28, sz: 1.2 });
    for (const sx of [-1, 1]) L.pads.push({ x: x + sx * 4.3, z: z + k * 4.0, sx: 1.0, sz: 1.8 }, { x: x + sx * 4.3, z: z - k * 0.8, sx: 1.0, sz: 2.0 });
    label(ref, x - 6.4, z + k * 4.4, 0.8, 'ref', { align: 'right' });
    return {
      x, z,
      port: n0 => { const e = [snapX((jx(n0) + jx(n0 + 1)) / 2), z + k * 5.0]; return { e, c: [e[0], snapZ(e[1] + k * 3.2)], N: [0, k] }; },
    };
  }
  const j2South = B.z1 - lastB.z1 < lastB.z0 - B.z0;
  const J2 = usbc('J2', snapX(lastB.x0 + (lastB.x1 - lastB.x0) * 0.8), j2South);

  /* ---------------- nets ---------------- */
  const pickSide = (chip, t) => {
    const dx = t[0] - chip.x, dz = t[1] - chip.z;
    return Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'E' : 'W') : (dz > 0 ? 'S' : 'N');
  };
  // a block's outline (its silkscreen frame); buses end on it
  const outer = b => b.rect({ x: -14, y: -14, w: b.wpx + 28, h: b.hpx + 28 });
  // a row of lanes that ends in staggered vias at a point, coming in from direction Nn
  const field = (x, z, Nn) => { const e = [snapX(x), snapZ(z)]; return { e, c: [snapX(e[0] + Nn[0] * 2.6), snapZ(e[1] + Nn[1] * 2.6)], N: Nn }; };
  // supply in: wide lanes, current flowing toward U1
  if (power) {
    const lanes = bus(chipPort(U1, 'E', 6, 1.4, -0.6), edgePort(power, facing(power, [U1.x, U1.z]), 6, 1.4, 0.5), 6, 1.4,
      { w: 0.7, kind: 1, dir: -1, speed: 13, period: 64, trail: 9, gain: 1.15, burst: 0.25, name: 'supply' });
    if (lanes && lanes[2]) { const t = lanes[2]; t.period = t.len + 40; t.burst = 0; t.gain = 1.4; lit(t); }
  }
  if (memory) {
    const m = bus(chipPort(U1, 'N', 8, 1.0, -0.5), edgePort(memory, facing(memory, [U1.x, U1.z], ['L', 'R']), 8, 1.0), 8, 1.0, { speed: 34, endVia: true, name: 'memory' });
    if (m && m[3]) { const t = m[3]; t.period = t.len + 30; t.burst = 0; t.gain = 1.3; lit(t); }
  }
  // fan-outs that dive into via fields north and west of U1
  bus(chipPort(U1, 'N', 10, 1.0, 0.5), field(U1.x + 22, U1.z - 44, [0, 1]), 10, 1.0, { speed: 30, endVia: true, name: 'north field' });
  bus(chipPort(U1, 'W', 6, 1.0, 0), field(U1.x - 46, U1.z + 6, [1, 0]), 6, 1.0, { kind: 3, speed: 26, endVia: true, name: 'west field' });
  // U1 into the first block, and each block into the next: from the middle of one block's foot to the middle of the
  // next one's head. The camera rides these buses between sections.
  const bottomSide = b => Object.keys(SIDE_N).find(k => SIDE_N[k][0] === b.d[0] && SIDE_N[k][1] === b.d[1]);
  if (blocks[0]) {
    const to = edgePort(outer(blocks[0]), topSide(blocks[0]), 6, 1.0, 0.5);
    bus(chipPort(U1, pickSide(U1, to.c), 6, 1.0, 0.4), to, 6, 1.0, { speed: 30, ride: 0, name: 'U1-' + blocks[0].ref });
  }
  // A bus leaves the middle of a block's foot, except at the block with the LEDs: there it leaves between the page's
  // left edge and the first LED. The tour turns left at every block, so the next block lies that way, and U9 feeds
  // the LEDs from the other side without crossing it.
  const footBias = a => {
    if (a !== ledBlock || !L.leds.length) return 0.5;
    const o = outer(a), st = a.stepsL[0], p = a.toW((st.x + st.w + 10) * 0.45, a.hpx), k = a.d[0] !== 0 ? 1 : 0;
    const lo = k ? o.z0 : o.x0, hi = k ? o.z1 : o.x1;
    return clamp((p[k] - lo) / (hi - lo), 0.08, 0.92);
  };
  for (let i = 0; i + 1 < blocks.length; i++) {
    const a = blocks[i], b = blocks[i + 1];
    bus(edgePort(outer(a), bottomSide(a), 6, 1.1, footBias(a)), edgePort(outer(b), topSide(b), 6, 1.1, 0.5), 6, 1.1,
      { w: 0.34, gain: 1.2, speed: 24, ride: i + 1, name: a.ref + '-' + b.ref });
  }
  {
    const o = outer(lastB);
    bus(edgePort(o, j2South ? 'B' : 'T', 2, 0.5, 0.8), J2.port(4), 2, 0.5, { w: 0.26, kind: 2, speed: 30, burst: 0.4, endPad: false, name: 'contact-J2' });
  }
  // LED lanes from U9; pulses reach D1, D2, D3, D4 in turn
  if (U9) L.leds.forEach(l => {
    const e = [l.x + l.d[0] * 1.25, l.z + l.d[1] * 1.25], to = { e, c: [snapX(e[0] + l.d[0] * 2.6), snapZ(e[1] + l.d[1] * 2.6)], N: l.d };
    const made = bus(chipPort(U9, pickSide(U9, to.c), 1, 1), to, 1, 1, { w: 0.32, kind: 1, speed: ledS, exact: true, period: ledP, trail: 5, gain: 1.15, burst: 0, endPad: false, name: 'led' });
    if (made && made[0]) { const t = made[0]; t.phase = t.len - l.i * ledP / 4; l.t = t; }
  });

  // Neighbouring parts are bridged across the gap between them.
  const ms = blocks.flatMap(b => b.parts);
  for (const A of ms) for (const Bm of ms) {
    if (A === Bm) continue;
    const gx = Bm.x0 - A.x1, oz0 = Math.max(A.z0, Bm.z0) + 3, oz1 = Math.min(A.z1, Bm.z1) - 3;
    if (gx > 0.5 && gx < 4.5 && oz1 - oz0 > 4) {
      const k = Math.min(4, Math.floor((oz1 - oz0) / 3)), z0 = (oz0 + oz1) / 2 - (k - 1) * 0.75;
      for (let i = 0; i < k; i++) {
        const z = z0 + i * 1.5;
        if (!trace([[A.x1, z], [Bm.x0, z]], { w: 0.3, speed: rr(16, 26), period: rr(8, 14), trail: 2, gain: 1, burst: 0.6 })) continue;
        edgePad([A.x1, z], [1, 0]); edgePad([Bm.x0, z], [-1, 0]);
      }
    }
    const gz = Bm.z0 - A.z1, ox0 = Math.max(A.x0, Bm.x0) + 3, ox1 = Math.min(A.x1, Bm.x1) - 3;
    if (gz > 0.5 && gz < 4.5 && ox1 - ox0 > 4) {
      const k = Math.min(6, Math.floor((ox1 - ox0) / 3)), x0 = (ox0 + ox1) / 2 - (k - 1) * 0.75;
      for (let i = 0; i < k; i++) {
        const x = x0 + i * 1.5;
        if (!trace([[x, A.z1], [x, Bm.z0]], { w: 0.3, speed: rr(16, 26), period: rr(8, 14), trail: 2, gain: 1, burst: 0.6 })) continue;
        edgePad([x, A.z1], [0, 1]); edgePad([x, Bm.z0], [0, -1]);
      }
    }
  }
  // Castellated pads along the parts' edges (not the edge facing their block's text), some with a stub to a via.
  for (const b of blocks) for (const m of b.parts) {
    const skip = topSide(b);
    for (const side of ['L', 'R', 'T', 'B']) {
      if (side === skip) continue;
      const [nx, nz] = SIDE_N[side], vertical = side === 'L' || side === 'R';
      const e = side === 'L' ? m.x0 : side === 'R' ? m.x1 : side === 'T' ? m.z0 : m.z1;
      const a = (vertical ? m.z0 : m.x0) + 2.4, bb = (vertical ? m.z1 : m.x1) - 2.4;
      for (let t = a; t <= bb; t += 1.6) {
        const x = vertical ? e : t, z = vertical ? t : e, ox = x + nx * 0.95, oz = z + nz * 0.95;
        if (!anyFree(ox, oz, 0.3)) continue;
        edgePad([x, z], [nx, nz]);
        mark(ox, oz, 0.3);
        if (chance(0.3)) {
          const len = rr(1.6, 3.2), p0 = [x + nx * 0.9, z + nz * 0.9], p1 = [p0[0] + nx * len, p0[1] + nz * len];
          if (freeSeg(p0, p1, 0.18, 0.5) && isFree(p1[0], p1[1], 0.55)) {
            const tr = trace([p0, p1], { w: 0.25, speed: rr(4, 9), period: rr(6, 12), trail: 1.5, gain: 0.7 });
            via(p1[0], p1[1], tr, 1);
          }
        }
      }
    }
  }
  escapes(U1, 0.8);
  if (memory) memory.chips.forEach(c => escapes(c, 0.8));
  if (U9) escapes(U9, 0.8);

  /* ---------------- board furniture ---------------- */
  for (const [x, z] of [[B.x0 + 6, B.z0 + 6], [B.x1 - 6, B.z0 + 6], [B.x0 + 6, B.z1 - 6], [B.x1 - 6, B.z1 - 6]]) {
    L.vias.push({ x, z, r: 3.0, t: null, u: 0, hole: 0.55, bright: 1.0 });
    markRect(x - 4.2, z - 4.2, x + 4.2, z + 4.2);
  }
  for (const [x, z] of [[B.x0 + 12, B.z0 + 9], [B.x1 - 12, B.z0 + 9], [B.x1 - 12, B.z1 - 9], [28, 14]]) {
    if (!anyFree(x, z, 2)) continue;
    L.vias.push({ x, z, r: 1.9, t: null, u: 0, hole: 0, bright: 0 }, { x, z, r: 0.6, t: null, u: 0, hole: 0, bright: 1.2 });
    markRect(x - 2, z - 2, x + 2, z + 2);
  }
  {
    const p = spot(34, 7, 52, 26, 24, 1.5);
    if (p) {
      label('AH-PORTFOLIO-01', p[0] - 16, p[1] - 1.6, 1.35, 'title', { align: 'left' });
      label('REV C  2026-12  KICAD', p[0] - 16, p[1] + 1.1, 0.7, 'ref', { align: 'left' });
      label('PCB // FIRMWARE // IoT', p[0] - 16, p[1] + 3.0, 0.7, 'ref', { align: 'left' });
      markRect(p[0] - 17, p[1] - 3.5, p[0] + 17, p[1] + 3.5);
    }
  }
  L.pours.push({ frame: true });
  for (let x = B.x0 + 6; x <= B.x1 - 6; x += 2.8) for (const z of [B.z1 - 1.7, B.z0 + 1.7]) if (anyFree(x, z, 0.4)) via(x, z, null, 1, { r: 0.38 });
  for (let z = B.z0 + 6; z <= B.z1 - 6; z += 2.8) for (const x of [B.x0 + 1.7, B.x1 - 1.7]) if (anyFree(x, z, 0.4)) via(x, z, null, 1, { r: 0.38 });

  /* ---------------- everything else: small parts and filler routing ---------------- */
  const SMALL = [
    { w: 4.9, d: 3.9, n: [4, 0], pitch: 1.27, h: 1.5, pinLen: 1.0 },
    { w: 2.9, d: 1.6, n: [3, 0], pitch: 0.95, h: 1.1, pinLen: 0.6 },
    { w: 4, d: 4, n: [4, 4], pitch: 0.65, h: 0.9, pinLen: 0.45, gull: false },
    { w: 5, d: 4.4, n: [7, 0], pitch: 0.65, h: 1.1, pinLen: 0.9 },
    { w: 7, d: 7, n: [8, 8], pitch: 0.65, h: 1.2, pinLen: 0.9 },
  ];
  const chips = [U1];
  for (let a = 0, made = 0; a < budget.ics * 12 && made < budget.ics; a++) {
    const s = { ...SMALL[Math.floor(rnd() * SMALL.length)] };
    if (chance(0.5)) { [s.w, s.d] = [s.d, s.w]; s.n = [s.n[1], s.n[0]]; }
    const x = rr(B.x0 + 10, B.x1 - 10), z = rr(B.z0 + 10, B.z1 - 10), m = s.pinLen + 3.2;
    if (!freeRect(x - s.w / 2 - m, z - s.d / 2 - m, x + s.w / 2 + m, z + s.d / 2 + m)) continue;
    const c = ic({ x, z, ...s, ref: 'U' + (12 + made) });
    escapes(c, 0.75); chips.push(c); made++;
  }
  let cref = 10, rref = 10;
  for (let a = 0; a < budget.passives * 4 && L.passives.length < budget.passives; a++) {
    let x, z;
    if (chance(0.6) && chips.length) {
      const c = chips[Math.floor(rnd() * chips.length)], side = Math.floor(rnd() * 4), off = rr(2.6, 7);
      x = c.x + (side === 0 ? c.w / 2 + off : side === 1 ? -c.w / 2 - off : rr(-c.w / 2, c.w / 2));
      z = c.z + (side === 2 ? c.d / 2 + off : side === 3 ? -c.d / 2 - off : rr(-c.d / 2, c.d / 2));
    } else { x = rr(B.x0 + 6, B.x1 - 6); z = rr(B.z0 + 6, B.z1 - 6); }
    const size = chance(0.55) ? '0402' : chance(0.85) ? '0603' : '0805', alongX = chance(0.5);
    const half = size === '0402' ? 0.5 : size === '0603' ? 0.8 : 1.6;
    if (!isFree(x, z, half + 0.9)) continue;
    const kind = chance(0.6) ? 'C' : 'R';
    passive(x, z, alongX, size, kind);
    for (const sgn of [-1, 1]) {
      if (!chance(0.55)) continue;
      const ax = alongX ? sgn : 0, az = alongX ? 0 : sgn, sl = rr(1.2, 2.4);
      const a0 = [x + ax * (half + 0.05), z + az * (half + 0.05)], b0 = [a0[0] + ax * sl, a0[1] + az * sl];
      if (!freeSeg(a0, b0, 0.2, 0.5) || !isFree(b0[0], b0[1], 0.55)) continue;
      const t = trace([a0, b0], { w: 0.25, speed: rr(3, 8), period: rr(6, 12), trail: 1.5, gain: 0.6 });
      via(b0[0], b0[1], t, 1);
    }
    if (chance(0.5)) {
      const lx = x + (alongX ? 0 : 1.6), lz = z + (alongX ? -1.3 : 0);
      if (isFree(lx, lz, 0.7)) { label(kind + (kind === 'C' ? cref++ : rref++), lx, lz, 0.55, 'ref'); mark(lx, lz, 0.9); }
    }
  }
  for (let i = 0, a = 0; a < 400 && i < budget.tps; a++) {
    const x = rr(B.x0 + 8, B.x1 - 8), z = rr(B.z0 + 8, B.z1 - 8);
    if (!isFree(x, z, 2.2)) continue;
    L.vias.push({ x, z, r: 0.9, t: null, u: 0, hole: 0, bright: 0.9 }); mark(x, z, 1.3);
    label('TP' + (++i), x, z - 1.7, 0.55, 'ref'); mark(x, z - 1.7, 0.8);
  }
  // Monotone walks with 45° turns never cross themselves; each ends in a via.
  const DIRS8 = [[1, 0], [Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [-Math.SQRT1_2, -Math.SQRT1_2], [-1, 0], [-Math.SQRT1_2, Math.SQRT1_2], [0, 1], [Math.SQRT1_2, Math.SQRT1_2]];
  for (let a = 0; a < budget.filler; a++) {
    const w = chance(0.62) ? 0.25 : chance(0.75) ? 0.36 : 0.6, r = w / 2 + CLEAR / 2;
    const x = rr(B.x0 + EDGE + 1, B.x1 - EDGE - 1), z = rr(B.z0 + EDGE + 1, B.z1 - EDGE - 1);
    if (!isFree(x, z, 0.85)) continue;
    let di = chance(0.45) ? (chance(0.5) ? 2 : 6) : chance(0.45) ? (chance(0.5) ? 0 : 4) : 1 + 2 * Math.floor(rnd() * 4);
    const lo = chance(0.5) ? -2 : -1, hi = lo + 3;
    let turn = 0, px = x, pz = z, total = 0;
    const pts = [[x, z]], segs = 1 + Math.floor(rnd() * 5);
    for (let s = 0; s < segs; s++) {
      const [dx, dz] = DIRS8[(di + 8) % 8], want = rr(2.5, 18);
      let l = 0;
      while (l + 0.5 <= want && isFree(px + dx * (l + 0.5), pz + dz * (l + 0.5), r)) l += 0.5;
      if (l < 1.5) break;
      px += dx * l; pz += dz * l; pts.push([px, pz]); total += l;
      if (l < want - 0.01) break;
      const opts = [-1, 1].filter(q => turn + q >= lo && turn + q <= hi);
      if (!opts.length) break;
      const q = opts[Math.floor(rnd() * opts.length)]; turn += q; di += q;
    }
    if (pts.length < 2) continue;
    let e = pts[pts.length - 1];
    const p = pts[pts.length - 2], seg = Math.hypot(e[0] - p[0], e[1] - p[1]), ux = (e[0] - p[0]) / seg, uz = (e[1] - p[1]) / seg;
    let back = 0;
    while (!isFree(e[0], e[1], 0.78) && back < seg - 1) { back += 0.5; e = [e[0] - ux * 0.5, e[1] - uz * 0.5]; }
    if (!isFree(e[0], e[1], 0.78)) continue;
    pts[pts.length - 1] = e; total -= back;
    if (total < 4) continue;
    const kind = chance(0.78) ? 0 : chance(0.55) ? 2 : chance(0.5) ? 1 : 3;
    const t = trace(pts, { w, kind, gain: chance(0.3) ? 0 : 0.85, speed: rr(8, 24) });
    via(pts[0][0], pts[0][1], t, 0); via(e[0], e[1], t, 1);
  }
  return L;
}

/* ------------------------------------------------------------------ text atlas */
const LOGO = {
  w: 560, h: 263,
  white: ['M68 0 L275 0 L275 263 L206 263 L206 183 L86 263 L0 263 L0 58 Z M106 62 L206 62 L206 110 L68 198 L68 90 Z',
    'M292 0 L360 0 L360 263 L292 263 Z', 'M493 0 L560 0 L560 263 L493 263 Z'],
  acid: 'M360 100 L443 100 Q480 108 480 163 L360 163 Z',
};
const FONTS = {
  ref: { font: '500 40px "IBM Plex Mono", ui-monospace, monospace', px: 40 },
  mark: { font: '500 40px "IBM Plex Mono", ui-monospace, monospace', px: 40 },
  title: { font: '600 64px "Chakra Petch", "IBM Plex Sans", sans-serif', px: 64 },
};
function buildAtlas(labels) {
  const c = document.createElement('canvas'), ctx = c.getContext('2d');
  const W = 2048, pad = 6, items = new Map();
  let x = 0, y = 0, rowH = 0;
  for (const l of labels) {
    const key = l.style + '|' + l.text;
    if (items.has(key)) continue;
    let w, h;
    if (l.style === 'logo') { h = 180; w = Math.round((h - pad * 2) * LOGO.w / LOGO.h) + pad * 2; }
    else { ctx.font = FONTS[l.style].font; w = Math.ceil(ctx.measureText(l.text).width) + pad * 2; h = Math.ceil(FONTS[l.style].px * 1.15) + pad * 2; }
    if (x + w > W) { x = 0; y += rowH; rowH = 0; }
    items.set(key, { x, y, w, h, style: l.style, text: l.text });
    x += w + 2; rowH = Math.max(rowH, h + 2);
  }
  const H = Math.max(4, y + rowH);
  c.width = W; c.height = H;
  ctx.textBaseline = 'middle';
  for (const it of items.values()) {
    if (it.style === 'logo') {
      ctx.save(); ctx.translate(it.x + pad, it.y + pad); const s = (it.h - pad * 2) / LOGO.h; ctx.scale(s, s);
      ctx.fillStyle = '#7d859e'; for (const d of LOGO.white) ctx.fill(new Path2D(d), 'evenodd');
      ctx.fillStyle = '#3BFFA8'; ctx.fill(new Path2D(LOGO.acid));
      ctx.restore();
    } else {
      ctx.fillStyle = '#fff'; ctx.font = FONTS[it.style].font;
      ctx.fillText(it.text, it.x + pad, it.y + it.h / 2 + 2);
    }
    Object.assign(it, { u0: it.x / W, u1: (it.x + it.w) / W, v0: 1 - (it.y + it.h) / H, v1: 1 - it.y / H, aspect: it.w / it.h });
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  return { tex, items };
}

// Flat ribbons along polylines (traces and silkscreen), built into one geometry.
function ribbons(list, y, perVertex) {
  const P = [], idx = [], extra = perVertex ? perVertex.attrs.map(() => []) : [];
  let v = 0;
  for (const item of list) {
    const pts = item.pts, half = item.half ?? item.w / 2;
    let dist = 0;
    for (let k = 0; k < pts.length; k++) {
      if (k) dist += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
      const [mx, mz, s] = miterAt(pts, k), ox = mx * s * half, oz = mz * s * half;
      P.push(pts[k][0] + ox, y, pts[k][1] + oz, pts[k][0] - ox, y, pts[k][1] - oz);
      if (perVertex) perVertex.fill(item, dist, extra);
      if (k) idx.push(v - 2, v - 1, v, v - 1, v + 1, v);
      v += 2;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  if (perVertex) perVertex.attrs.forEach(([name, size], i) => g.setAttribute(name, new THREE.Float32BufferAttribute(extra[i], size)));
  g.setIndex(idx);
  return g;
}

/* ------------------------------------------------------------------ shaders */
const COMMON = /* glsl */`
uniform float uTime;
uniform vec3 uColors[4];
uniform vec3 uFocus; uniform float uFocusR;
uniform vec3 uPointer; uniform float uPointerOn;
uniform vec4 uWave; uniform float uBoot; uniform vec3 uBootAt;
uniform vec3 uFogColor; uniform float uFogDensity;
uniform vec4 uLights[6]; uniform vec3 uLightCol[6];
vec3 kindColor(float k) { return k < 0.5 ? uColors[0] : k < 1.5 ? uColors[1] : k < 2.5 ? uColors[2] : uColors[3]; }
float activity(float seed, float burst) {
  float s = sin(uTime * (0.22 + 0.55 * fract(seed * 13.7)) + seed * 41.0);
  return mix(1.0, smoothstep(0.15, 0.85, s), burst);
}
float fogF(float depth) { return 1.0 - exp(-uFogDensity * uFogDensity * depth * depth); }
float bootMask(vec3 w) { float r = uBoot * 110.0; return smoothstep(r, r - 16.0, distance(w.xz, uBootAt.xz)); }
float bootRing(vec3 w) { float r = uBoot * 110.0, d = distance(w.xz, uBootAt.xz); return exp(-pow((d - r) / 4.0, 2.0)) * (1.0 - smoothstep(3.0, 5.0, uBoot)); }
float waveRing(vec3 w) {
  float age = uTime - uWave.w;
  if (age < 0.0 || age > 7.0) return 0.0;
  float d = distance(w.xz, uWave.xz);
  return exp(-pow((d - age * 42.0) / 2.2, 2.0)) * exp(-age * 0.6);
}
vec3 lightAt(vec3 w) {
  vec3 s = vec3(0.0);
  for (int i = 0; i < 6; i++) { vec3 d = uLights[i].xyz - w; s += uLightCol[i] * uLights[i].w / (1.0 + dot(d, d) * 0.15); }
  return s;
}
`;
const TRACE_VS = /* glsl */`
attribute float aDist; attribute float aSide; attribute vec4 aI1; attribute vec4 aI2; attribute vec4 aI3; attribute vec2 aRide;
varying float vDist; varying float vSide; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
varying vec2 vRide;
void main() {
  vDist = aDist; vSide = aSide; vI1 = aI1; vI2 = aI2; vI3 = aI3; vRide = aRide;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  vec4 mv = viewMatrix * w; vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const TRACE_FS = /* glsl */`
${COMMON}
uniform vec3 uCopper; uniform vec3 uGap;
uniform float uRide[6];
varying float vDist; varying float vSide; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
varying vec2 vRide;
void main() {
  if (vDist > vI2.z && vDist < vI2.w) discard;
  float a = abs(vSide), aa = fwidth(vSide) * 1.5 + 1e-4;
  float alpha = 1.0 - smoothstep(1.0 - aa, 1.0, a);
  float cu = 1.0 - smoothstep(vI3.x - aa, vI3.x, a);
  vec3 base = mix(uGap, uCopper * (0.62 + 0.38 * (1.0 - a / vI3.x)), cu);
  base += lightAt(vW) * 0.06 * cu;
  float len = vI1.x, speed = vI1.y;
  float u = speed > 0.0 ? vDist : len - vDist;
  float x = mod(uTime * abs(speed) + vI3.y - u, vI2.x);
  float trail = exp(-x / vI2.y), head = exp(-x * 2.4);
  float dp = distance(vW.xz, uPointer.xz), near = exp(-dp * dp / 45.0) * uPointerOn;
  float df = distance(vW.xz, uFocus.xz), focus = exp(-df * df / (uFocusR * uFocusR));
  float act = max(activity(vI1.z, vI3.z), max(focus * 0.85, near));
  vec3 c = kindColor(vI1.w);
  vec3 glow = c * (trail * 0.85 + head * 4.0) * vI3.w * act * (0.7 + 0.6 * focus + 1.3 * near);
  glow += c * waveRing(vW) * 3.2;
  // the packet of current the camera rides with between sections (vRide: which bus, where its corridor starts)
  if (vRide.x > -0.5) {
    float r = -1e4;
    for (int i = 0; i < 6; i++) if (abs(float(i) - vRide.x) < 0.5) r = uRide[i];
    float d = r - (vDist - vRide.y);
    glow += c * (d >= 0.0 ? exp(-d / 24.0) * 1.7 + exp(-d * 1.2) * 4.0 : exp(d * 1.2) * 4.0);   // the packet and its tail
  }
  float reveal = bootMask(vW);
  vec3 col = base * reveal + (glow * reveal + c * bootRing(vW) * 3.0) * cu;
  gl_FragColor = vec4(mix(col, uFogColor, fogF(vDepth)), alpha);
}`;
const VIA_VS = /* glsl */`
attribute vec2 aUv; attribute vec4 aI1; attribute vec4 aI2; attribute vec4 aI3;
varying vec2 vUv; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
void main() {
  vUv = aUv; vI1 = aI1; vI2 = aI2; vI3 = aI3;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  vec4 mv = viewMatrix * w; vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const VIA_FS = /* glsl */`
${COMMON}
uniform vec3 uGold; uniform vec3 uHole;
varying vec2 vUv; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
void main() {
  float r = length(vUv), aa = fwidth(r) * 1.5 + 1e-4;
  if (r > 1.0) discard;
  float alpha = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  float ring = smoothstep(vI3.x - aa, vI3.x + aa, r);
  vec3 col = mix(uHole, uGold * vI3.w, ring);
  col += lightAt(vW) * 0.08 * ring * (0.3 + vI3.w);
  float x = mod(uTime * abs(vI1.y) + vI3.y - vI2.z, vI2.x);
  float flash = exp(-x / max(0.8, vI2.y * 0.7)) * vI2.w * activity(vI1.z, vI3.z);
  vec3 c = kindColor(vI1.w);
  col += c * (flash * 3.2 + waveRing(vW) * 1.5 * step(0.01, vI3.w)) * (0.35 + 0.65 * ring);
  col *= mix(0.25, 1.0, bootMask(vW));
  gl_FragColor = vec4(mix(col, uFogColor, fogF(vDepth)), alpha);
}`;

/* ------------------------------------------------------------------ scene */
function buildScene(L, uniforms, envTex) {
  const scene = new THREE.Scene();
  const voidCol = new THREE.Color('#07080D');
  scene.background = voidCol;
  scene.fog = new THREE.FogExp2(voidCol, uniforms.uFogDensity.value);
  scene.environment = envTex;
  scene.environmentIntensity = 0.24;
  scene.add(new THREE.HemisphereLight(0x7088c0, 0x040508, 0.5));
  // low and from the south-east: flat metal does not mirror it into the views
  const sun = new THREE.DirectionalLight(0xcad8ff, 0.8); sun.position.set(60, 50, 110); scene.add(sun);

  /* the board: solder mask on top, FR-4 at the edges */
  const shape = new THREE.Shape();
  const { x0, x1, z0, z1, r } = B;
  shape.moveTo(x0 + r, z0); shape.lineTo(x1 - r, z0); shape.quadraticCurveTo(x1, z0, x1, z0 + r);
  shape.lineTo(x1, z1 - r); shape.quadraticCurveTo(x1, z1, x1 - r, z1); shape.lineTo(x0 + r, z1);
  shape.quadraticCurveTo(x0, z1, x0, z1 - r); shape.lineTo(x0, z0 + r); shape.quadraticCurveTo(x0, z0, x0 + r, z0);
  const slab = new THREE.ExtrudeGeometry(shape, { depth: 1.6, bevelEnabled: false, curveSegments: 6 });
  slab.rotateX(Math.PI / 2);
  scene.add(new THREE.Mesh(slab, [
    new THREE.MeshStandardMaterial({ color: 0x0b0e16, roughness: 0.42, metalness: 0 }),
    new THREE.MeshStandardMaterial({ color: 0x343b26, roughness: 0.85 }),
  ]));

  /* copper pours */
  const pourMat = new THREE.MeshStandardMaterial({ color: 0x121826, roughness: 0.36, metalness: 0.1 });
  for (const p of L.pours) {
    let s;
    if (p.frame) {
      s = new THREE.Shape(); const o = 0.5, i = 3.0;
      s.moveTo(x0 + o, -(z0 + o)); s.lineTo(x1 - o, -(z0 + o)); s.lineTo(x1 - o, -(z1 - o)); s.lineTo(x0 + o, -(z1 - o)); s.closePath();
      const hole = new THREE.Path(); hole.moveTo(x0 + i, -(z0 + i)); hole.lineTo(x0 + i, -(z1 - i)); hole.lineTo(x1 - i, -(z1 - i)); hole.lineTo(x1 - i, -(z0 + i)); hole.closePath();
      s.holes.push(hole);
    } else {
      const c = p.cham; s = new THREE.Shape();
      s.moveTo(p.x0 + c, -p.z0); s.lineTo(p.x1 - c, -p.z0); s.lineTo(p.x1, -p.z0 - c); s.lineTo(p.x1, -p.z1 + c);
      s.lineTo(p.x1 - c, -p.z1); s.lineTo(p.x0 + c, -p.z1); s.lineTo(p.x0, -p.z1 + c); s.lineTo(p.x0, -p.z0 - c); s.closePath();
    }
    const g = new THREE.ShapeGeometry(s); g.rotateX(-Math.PI / 2); g.translate(0, 0.006, 0);
    scene.add(new THREE.Mesh(g, pourMat));
  }

  /* module substrates: each raised part of a block rests on one (same cut corners as the plate) */
  if (L.slabs.length) {
    const geos = L.slabs.map(m => {
      const s = new THREE.Shape(m.poly.map(([x, z]) => new THREE.Vector2(x, -z)));
      const g = new THREE.ExtrudeGeometry(s, { depth: LIFT - 0.02, bevelEnabled: false });
      g.rotateX(-Math.PI / 2);
      return g;
    });
    const merged = mergeGeometries(geos, false);
    geos.forEach(g => g.dispose());
    scene.add(new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ color: 0x23291d, roughness: 0.7 })));
  }

  /* traces */
  const traceGeo = ribbons(L.traces.map(t => ({ pts: t.pts, half: t.w / 2 + 0.13, t })), 0.02, {
    attrs: [['aDist', 1], ['aSide', 1], ['aI1', 4], ['aI2', 4], ['aI3', 4], ['aRide', 2]],
    fill(item, dist, [D, Sd, I1, I2, I3, R]) {
      const t = item.t, ratio = (t.w / 2) / (t.w / 2 + 0.13);
      D.push(dist, dist); Sd.push(1, -1);
      R.push(t.ride ?? -1, t.rideOff ?? 0, t.ride ?? -1, t.rideOff ?? 0);
      for (let n = 0; n < 2; n++) {
        I1.push(t.len, t.speed, t.seed, t.kind); I2.push(t.period, t.trail, t.cut[0], t.cut[1]); I3.push(ratio, t.phase, t.burst, t.gain);
      }
    },
  });
  const traces = new THREE.Mesh(traceGeo, new THREE.ShaderMaterial({
    uniforms: { ...uniforms, uCopper: { value: new THREE.Color(0x1a2a36) }, uGap: { value: new THREE.Color(0x07090f) } },
    vertexShader: TRACE_VS, fragmentShader: TRACE_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
  }));
  traces.renderOrder = 1; scene.add(traces);

  /* vias, test points, fiducials, mounting holes */
  {
    const P = [], UV = [], I1 = [], I2 = [], I3 = [], idx = [];
    L.vias.forEach((v, n) => {
      const t = v.t;
      for (const [ux, uz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        P.push(v.x + ux * v.r, 0.03, v.z + uz * v.r); UV.push(ux, uz);
        I1.push(t ? t.len : 1, t ? t.speed : 0, t ? t.seed : 0, t ? t.kind : 0);
        I2.push(t ? t.period : 1, t ? t.trail : 1, v.u, t ? t.gain : 0);
        I3.push(v.hole, t ? t.phase : 0, t ? t.burst : 0, v.bright);
      }
      const b = n * 4; idx.push(b, b + 2, b + 1, b, b + 3, b + 2);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('aUv', new THREE.Float32BufferAttribute(UV, 2));
    g.setAttribute('aI1', new THREE.Float32BufferAttribute(I1, 4));
    g.setAttribute('aI2', new THREE.Float32BufferAttribute(I2, 4));
    g.setAttribute('aI3', new THREE.Float32BufferAttribute(I3, 4));
    g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uGold: { value: new THREE.Color(0xc9a24a) }, uHole: { value: new THREE.Color(0x020203) } },
      vertexShader: VIA_VS, fragmentShader: VIA_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }));
    m.renderOrder = 2; scene.add(m);
  }

  /* silkscreen */
  if (L.silk.length) {
    const m = new THREE.Mesh(ribbons(L.silk, 0.045), new THREE.MeshBasicMaterial({ color: 0x8d95ad, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
    m.renderOrder = 3; scene.add(m);
  }
  if (L.labels.length) {
    const { tex, items } = buildAtlas(L.labels);
    const tones = { silk: new THREE.Color(0x9aa2ba), mark: new THREE.Color(0x3a3f4d), logo: new THREE.Color(1.6, 1.6, 1.6) };
    const P = [], UV = [], C = [], idx = [];
    L.labels.forEach((l, n) => {
      const it = items.get(l.style + '|' + l.text);
      const h = l.style === 'logo' ? l.cap : l.cap * it.h / (FONTS[l.style].px * 0.7), w = h * it.aspect;
      // r: the text's right, d: its down; by default it reads with its top toward north
      const r = l.r || [1, 0], d = l.d || [0, 1];
      const off = l.align === 'left' ? w / 2 : l.align === 'right' ? -w / 2 : 0, x = l.x + r[0] * off, z = l.z + r[1] * off;
      const tone = tones[l.tone];
      for (const [sx, sy, u, v] of [[-1, 1, it.u0, it.v0], [1, 1, it.u1, it.v0], [1, -1, it.u1, it.v1], [-1, -1, it.u0, it.v1]]) {
        P.push(x + r[0] * sx * w / 2 + d[0] * sy * h / 2, l.y, z + r[1] * sx * w / 2 + d[1] * sy * h / 2);
        UV.push(u, v); C.push(tone.r, tone.g, tone.b);
      }
      const b = n * 4; idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
    g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
    m.renderOrder = 4; scene.add(m);
  }

  /* parts */
  const M4 = new THREE.Matrix4(), Cc = new THREE.Color();
  const metal = (color, roughness, env) => new THREE.MeshStandardMaterial({ color, roughness, metalness: 1, envMap: envTex, envMapIntensity: env });
  const mat = {
    epoxy: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0 }),
    tin: metal(0xc8ccd6, 0.42, 0.28),
    gold: metal(0xc9a456, 0.38, 0.2),
    steel: metal(0x9aa1ae, 0.36, 0.22),
    plastic: new THREE.MeshStandardMaterial({ color: 0x15161c, roughness: 0.72 }),
    ferrite: new THREE.MeshStandardMaterial({ color: 0x24262d, roughness: 0.88 }),
    hole: new THREE.MeshBasicMaterial({ color: 0x020203 }),
  };
  function instanced(list, geo, material, set) {
    if (!list.length) return null;
    const m = new THREE.InstancedMesh(geo, material, list.length);
    list.forEach((b, i) => set(b, i, m));
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    scene.add(m);
    return m;
  }
  const unitBox = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const flat = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  instanced(L.pads, flat, mat.gold, (b, i, m) => m.setMatrixAt(i, M4.makeScale(b.sx, 1, b.sz).setPosition(b.x, 0.035, b.z)));
  instanced(L.pins, unitBox, mat.tin, (b, i, m) => m.setMatrixAt(i, M4.makeScale(b.sx, b.sy, b.sz).setPosition(b.x, b.y - b.sy / 2, b.z)));
  instanced(L.bodies, new RoundedBoxGeometry(1, 1, 1, 2, 0.06).translate(0, 0.5, 0), mat.epoxy, (b, i, m) => {
    m.setMatrixAt(i, M4.makeScale(b.sx, b.sy, b.sz).setPosition(b.x, 0, b.z)); m.setColorAt(i, Cc.set(b.color));
  });
  instanced(L.passives, unitBox, mat.epoxy, (p, i, m) => {
    const sx = p.alongX ? p.len * 0.62 : p.wid, sz = p.alongX ? p.wid : p.len * 0.62;
    m.setMatrixAt(i, M4.makeScale(sx, p.h, sz).setPosition(p.x, 0.04, p.z)); m.setColorAt(i, Cc.set(p.kind === 'C' ? 0x8a7050 : 0x15171d));
  });
  const caps = L.passives.flatMap(p => [-1, 1].map(s => ({ ...p, s })));
  instanced(caps, unitBox, mat.tin, (p, i, m) => {
    const e = p.len * 0.19, o = p.len / 2 - e / 2;
    m.setMatrixAt(i, M4.makeScale(p.alongX ? e : p.wid * 1.02, p.h * 1.02, p.alongX ? p.wid * 1.02 : e).setPosition(p.x + (p.alongX ? p.s * o : 0), 0.04, p.z + (p.alongX ? 0 : p.s * o)));
  });
  instanced(L.posts, unitBox, mat.gold, (p, i, m) => m.setMatrixAt(i, M4.makeScale(0.64, 8.6, 0.64).setPosition(p.x, 0, p.z)));
  {
    const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, 64, 64); x.shadowColor = '#fff'; x.shadowBlur = 12; x.fillStyle = '#fff'; x.fillRect(19, 19, 26, 26);
    const sm = new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: new THREE.CanvasTexture(c), transparent: true, opacity: 0.85, depthWrite: false });
    const m = instanced(L.shadows, flat, sm, (s, i, mm) => mm.setMatrixAt(i, M4.makeScale(s.sx * 1.35, 1, s.sz * 1.35).setPosition(s.x, 0.042, s.z)));
    if (m) m.renderOrder = 5;
  }
  for (const p of L.parts) {
    const g = new THREE.Group(); g.position.set(p.x, 0, p.z); g.rotation.y = p.rot ?? (p.flip ? Math.PI : 0); scene.add(g);
    const add = (geo, m, x, y, z) => { const mesh = new THREE.Mesh(geo, m); mesh.position.set(x, y, z); g.add(mesh); return mesh; };
    if (p.type === 'inductor') add(new RoundedBoxGeometry(p.w, p.h, p.d, 3, 0.9), mat.ferrite, 0, p.h / 2 + 0.04, 0);
    if (p.type === 'ecap') {
      add(new THREE.BoxGeometry(p.r * 2 + 0.5, 0.5, p.r * 2 + 0.5), mat.plastic, 0, 0.29, 0);
      add(new THREE.CylinderGeometry(p.r, p.r, p.h, 48), mat.steel, 0, p.h / 2 + 0.5, 0);
      const mk = add(new THREE.CircleGeometry(p.r * 0.97, 40, Math.PI * 0.62, Math.PI * 0.76), new THREE.MeshStandardMaterial({ color: 0x14182a, roughness: 0.5 }), 0, p.h + 0.51, 0);
      mk.rotation.x = -Math.PI / 2;
      for (const a of [0, Math.PI / 2]) { const k = add(new THREE.BoxGeometry(p.r * 1.3, 0.04, 0.09), mat.hole, 0, p.h + 0.52, 0); k.rotation.y = a + Math.PI / 4; }
    }
    if (p.type === 'dpak') {
      const body = add(new RoundedBoxGeometry(p.w, 2.3, p.d * 0.72, 2, 0.12), mat.epoxy.clone(), 0, 1.19, -0.6);
      body.material.color.set(0x121419);
      add(new THREE.BoxGeometry(p.w * 0.82, 0.5, p.d * 0.42), mat.tin, 0, 0.29, p.d * 0.36);
      for (const dx of [-2.28, 2.28]) add(new THREE.BoxGeometry(0.75, 0.4, 2.0), mat.tin, dx, 0.24, -p.d * 0.5 - 0.2);
      const pad = add(flat, mat.gold, 0, 0.034, p.d * 0.3); pad.scale.set(p.w * 0.9, 1, p.d * 0.55);
    }
    if (p.type === 'header') add(new THREE.BoxGeometry(p.n * p.pitch, 2.5, 5.08), mat.plastic, 0, 1.29, 0);
    if (p.type === 'usbc') {
      add(new RoundedBoxGeometry(8.94, 3.26, 7.35, 3, 1.1), mat.steel, 0, 1.67, 0);
      add(new RoundedBoxGeometry(7.0, 1.9, 0.3, 2, 0.5), mat.hole, 0, 1.67, -3.62);
    }
  }
  const leds = [];
  for (const l of L.leds) {
    const m = new THREE.MeshStandardMaterial({ color: 0x1a2a22, emissive: 0x3bffa8, emissiveIntensity: 0.2, roughness: 0.35 });
    const body = new THREE.Mesh(new RoundedBoxGeometry(l.ax ? 1.5 : 1.25, 0.8, l.ax ? 1.25 : 1.5, 2, 0.12), m); body.position.set(l.x, 0.44, l.z); scene.add(body);
    for (const s of [-1, 1]) {
      const c = new THREE.Mesh(unitBox, mat.tin);
      c.scale.set(l.ax ? 0.3 : 1.27, 0.82, l.ax ? 1.27 : 0.3); c.position.set(l.x + l.d[0] * s * 0.85, 0.04, l.z + l.d[1] * s * 0.85); scene.add(c);
    }
    leds.push({ ...l, m });
  }
  return { scene, leds };
}

/* ------------------------------------------------------------------ the gallery's boards */
const draco = new DRACOLoader().setDecoderPath(new URL('../vendor/three/draco/', import.meta.url).href);
const gltfLoader = new GLTFLoader().setDRACOLoader(draco);
const modelCache = new Map();
// The exports colour their parts from a small palette texture, with a second one for roughness (G) and metalness (B).
// Black plastic comes out pure black or dark grey, glossy or fully metallic: either way it takes no light here, so the
// parts read as holes. Every dark entry becomes a matte, non-metallic charcoal, which shows the parts' shapes.
function liftBlacks(m) {
  const read = tex => {
    const im = tex && tex.image;
    if (!im || !im.width) return null;
    const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im, 0, 0);
    return { c, x, d: x.getImageData(0, 0, c.width, c.height) };
  };
  const base = read(m.map);
  if (!base) return;
  const mr = m.metalnessMap === m.roughnessMap ? read(m.metalnessMap) : null;
  const same = mr && mr.c.width === base.c.width && mr.c.height === base.c.height;
  const b = base.d.data;
  let n = 0;
  for (let i = 0; i < b.length; i += 4) {
    if (Math.max(b[i], b[i + 1], b[i + 2]) > 60) continue;
    b[i] = 64; b[i + 1] = 67; b[i + 2] = 76; n++;                                   // slate charcoal, about 5% reflectance
    if (same) { const r = mr.d.data; r[i + 1] = Math.max(r[i + 1], 150); r[i + 2] = 0; }   // roughness about 0.6, no metal
  }
  if (!n) return;
  for (const [t, v] of [[m.map, base], ...(same ? [[m.metalnessMap, mr]] : [])]) {
    v.x.putImageData(v.d, 0, 0);
    t.image = v.c; t.needsUpdate = true;
  }
}
function loadModel(src, envTex) {
  if (!modelCache.has(src)) {
    const p = gltfLoader.loadAsync(src).then(gltf => {
      const root = gltf.scene;
      const seen = new Set();
      root.traverse(o => {
        if (!o.isMesh) return;
        // the exports are fully metallic and lit mostly by the room environment: keep them under the bloom threshold
        for (const m of [].concat(o.material)) {
          m.envMap = envTex; m.envMapIntensity = 0.42; if (m.color) m.color.multiplyScalar(0.82);
          if (!seen.has(m)) { seen.add(m); liftBlacks(m); }
        }
      });
      const box = new THREE.Box3().setFromObject(root), c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
      root.position.sub(c);
      const holder = new THREE.Group(); holder.add(root);
      return { holder, size };
    });
    p.catch(() => modelCache.delete(src));
    modelCache.set(src, p);
  }
  return modelCache.get(src);
}

/* ------------------------------------------------------------------ main */
async function fontsReady() {
  if (!document.fonts) return;
  const want = ['500 40px "IBM Plex Mono"', '600 64px "Chakra Petch"', '700 30px "Chakra Petch"', '400 16px "IBM Plex Sans"'];
  await Promise.race([Promise.all(want.map(f => document.fonts.load(f))).catch(() => {}), new Promise(r => setTimeout(r, 2500))]);
}

async function start() {
  const files = await contentReady;                     // the sections are rendered from assets/data first
  bootStep('content', `${files} files`);
  if (files < SECTIONS.length) return false;            // a section without its data stays flat
  const nav = document.querySelector('nav'), main = document.querySelector('main'), footer = document.querySelector('body > footer');
  const win = document.querySelector('.board-window'), hint = win && win.querySelector('.hint');
  const stageEl = document.getElementById('viewer'), statusEl = stageEl && stageEl.querySelector('.viewer-status');
  const buttons = [...document.querySelectorAll('.picker button')];
  const tour = TOUR.map(t => ({ ...t, sec: t.find() }));
  if (!nav || !main || !footer || !win || tour.some(t => !t.sec)) return false;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  } catch (e) {
    return false;
  }
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  await fontsReady();
  bootStep('fonts');

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  const palette = [new THREE.Color('#19E6F0'), new THREE.Color('#3BFFA8'), new THREE.Color('#FF2E88').multiplyScalar(1.7), new THREE.Color('#BFD3FF')];
  const uniforms = {
    uTime: { value: 0 }, uColors: { value: palette },
    uFocus: { value: new THREE.Vector3() }, uFocusR: { value: 50 },
    uPointer: { value: new THREE.Vector3(0, 0, 1e4) }, uPointerOn: { value: 0 },
    uWave: { value: new THREE.Vector4(0, 0, 0, -100) },
    uBoot: { value: reduceMotion ? 100 : 0 }, uBootAt: { value: new THREE.Vector3() },
    uFogColor: { value: new THREE.Color('#07080D') }, uFogDensity: { value: 0.002 },
    uLights: { value: Array.from({ length: 6 }, () => new THREE.Vector4()) },
    uLightCol: { value: Array.from({ length: 6 }, () => new THREE.Color()) },
    uRide: { value: new Array(6).fill(-1e4) },
  };

  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 4000);
  const top = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 3000);
  top.up.set(0, 0, -1);
  const view = TOP ? top : camera;
  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, samples: 4 }));
  const renderPass = new RenderPass(new THREE.Scene(), view);
  composer.addPass(renderPass);
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(256, 256), 0.9, 0.55, 0.72));
  composer.addPass(new OutputPass());

  const cssRenderer = new CSS3DRenderer();
  cssRenderer.domElement.className = 'css3d';
  cssRenderer.domElement.style.overflow = 'clip';       // focus must not scroll it
  const cssScene = new THREE.Scene();

  let W = 0, H = 0, PW = 0, Dread = 100, dpr = Math.min(devicePixelRatio || 1, 1.6);
  let world = null, blocks = [], spacer = null, tl = null;

  function sizeRenderer() {
    const w = canvas.clientWidth || innerWidth, h = canvas.clientHeight || innerHeight;
    const d = Math.max(0.5, Math.min(dpr, Math.sqrt(2.6e6 / (w * h))));
    W = w; H = h;
    renderer.setPixelRatio(d); renderer.setSize(w, h, false);
    composer.setPixelRatio(d); composer.setSize(w, h);
    cssRenderer.setSize(w, h);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    // reading distance: 1 CSS px is 1 screen px at the centre of the screen
    Dread = S * H / (2 * Math.tan(FOV / 2 * DEG)) * (PW < 700 ? 1.1 : 1);
  }

  /* one build: lay the blocks out, then the board around them */
  function build() {
    const t0 = performance.now();
    placeBlocks(blocks, PW < 700 ? { run: 44, side: 50, gap: 44 } : { run: 70, side: 80, gap: 70 });
    worldBlocks(blocks);
    for (const b of blocks) { b.group.position.set(b.c[0], LIFT, b.c[1]); b.group.rotation.y = b.yaw * DEG; placeHolos(b); }
    const x0 = Math.min(KEEP.x0, ...blocks.map(b => b.x0)), x1 = Math.max(KEEP.x1, ...blocks.map(b => b.x1));
    const z0 = Math.min(KEEP.z0, ...blocks.map(b => b.z0)), z1 = Math.max(KEEP.z1, ...blocks.map(b => b.z1));
    B = { x0: x0 - 46, x1: x1 + 46, z0: z0 - 46, z1: z1 + 46, r: 4 };
    const area = (B.x1 - B.x0) * (B.z1 - B.z0);
    const small = PW < 700 || coarse;
    const L = buildLayout({ blocks }, {
      ics: Math.round(area / (small ? 2200 : 1700)), passives: Math.round(area / (small ? 260 : 190)), tps: 18,
      filler: Math.round(area * (small ? 0.028 : 0.038)), search: small ? 200000 : 500000,
    });
    const { scene, leds } = buildScene(L, uniforms, envTex);
    const travellers = L.lit.map(t => {
      const light = new THREE.PointLight(palette[t.kind].clone().multiplyScalar(t.kind === 2 ? 1 / 1.7 : 1), 0, 0, 2);
      scene.add(light);
      const cum = [0]; for (let i = 1; i < t.pts.length; i++) cum.push(cum[i - 1] + Math.hypot(t.pts[i][0] - t.pts[i - 1][0], t.pts[i][1] - t.pts[i - 1][1]));
      return { t, light, cum };
    });
    const probe = new THREE.PointLight(palette[0], 0, 0, 2); scene.add(probe);
    const rider = new THREE.PointLight(palette[0], 0, 0, 2); scene.add(rider);
    let mount = null;
    if (L.mount) { mount = new THREE.Group(); mount.position.set(L.mount.x, LIFT + 9, L.mount.z); scene.add(mount); }
    const parts = new Map(blocks.flatMap(b => b.parts.map(p => [p.el, p])));
    console.debug(`[board] ${Math.round(B.x1 - B.x0)} × ${Math.round(B.z1 - B.z0)}, ${L.traces.length} traces, ${L.vias.length} vias, ${L.passives.length} passives, ${L.lit.length} lit, in ${Math.round(performance.now() - t0)} ms`);
    return { scene, leds, travellers, probe, rider, mount, L, parts };
  }
  function dispose(w) {
    if (!w) return;
    w.scene.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      for (const m of [].concat(o.material || [])) { if (m.map) m.map.dispose(); if (m.alphaMap) m.alphaMap.dispose(); m.dispose(); }
    });
  }

  /* the camera's path: shots (a target, a heading, an elevation, a distance) tied to scroll positions */
  const heroShot = () => {
    const r = win.getBoundingClientRect(), fit = Math.max(120, Math.min(r.width, r.height));
    return { T: [world.L.u1[0], world.L.u1[1] - 1], yaw: 13 * DEG, pitch: 38 * DEG, dist: 23.5 * H / (2 * Math.tan(FOV / 2 * DEG) * 0.88 * fit) };
  };
  function readShot(b, u) {
    const y = b.yTop + (b.yBot - b.yTop) * clamp(u, 0, 1), T = b.toW(b.wpx / 2, y);
    return { T, yaw: b.yaw * DEG, pitch: PITCH * DEG, dist: Dread * (b.isWide ? Math.max(1, (b.wpx + 140) / W) : 1) };
  }
  // Between two shots the camera rises a little and turns, then comes down on the next block. The point it looks
  // at leaves with tangent ma and arrives with tangent mb (the reading motion on either side), so there is no jolt.
  function fly(A, Bs, e, ma = [0, 0], mb = [0, 0]) {
    e = clamp(e, 0, 1);
    const k = ease(e), arc = Math.sin(Math.PI * k), span = Math.hypot(Bs.T[0] - A.T[0], Bs.T[1] - A.T[1]);
    let dy = Bs.yaw - A.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    return {
      T: hermite(A.T, Bs.T, ma, mb, e),
      yaw: A.yaw + dy * k + arc * 0.05 * Math.sign(dy || 1),
      pitch: A.pitch + (Bs.pitch - A.pitch) * k + arc * 3 * DEG,
      dist: (A.dist + (Bs.dist - A.dist) * k) * (1 + arc * (0.08 + 0.17 * Math.min(1, span / 160))),
    };
  }
  const RIDE = 2.4;       // between sections the camera rides at up to this many times the reading pace
  function timeline() {
    const navH = nav.offsetHeight;
    const heroLen = Math.max(H * 0.5, spacer.offsetTop - navH);
    blocks.forEach((b, i) => {
      b.yTop = Math.min(0.26 * H, b.hpx / 2);         // the block's top starts a quarter down the screen: room for holograms
      b.yBot = Math.max(b.hpx - 0.4 * H, b.hpx / 2);
      const span = 0.45 * H;                         // a block that fits on screen still gets time: the camera drifts down it
      if (i < blocks.length - 1 && b.yBot - b.yTop < span) { const m = (b.yTop + b.yBot) / 2; b.yTop = m - span / 2; b.yBot = m + span / 2; }
      b.hold = 0;
    });
    const rides = world.L.rides, heroA = heroLen * 0.35;
    const hero = { a: heroA, L: heroLen - heroA, ride: rides[0] ? ridePath(heroShot().T, rides[0].corridor, readShot(blocks[0], 0).T) : null };
    let y = heroLen;
    blocks.forEach((b, i) => {
      b.at = y;
      y += b.yBot - b.yTop;
      b.end = y;
      const n = blocks[i + 1];
      if (!n) return;
      b.ride = rides[i + 1] ? ridePath(readShot(b, 1).T, rides[i + 1].corridor, readShot(n, 0).T) : null;
      b.flightL = b.ride ? clamp(b.ride.len / (S * RIDE), 0.6 * H, 2.4 * H) : 0.5 * H;
      y += b.flightL;
    });
    spacer.style.height = Math.max(0, y + innerHeight - spacer.offsetTop) + 'px';
    // the scroll range in pieces: the hero, then each block's stay and the ride after it
    const segs = [[0, heroLen]];
    blocks.forEach((b, i) => { segs.push([b.at, b.end]); if (i < blocks.length - 1) segs.push([b.end, blocks[i + 1].at]); });
    return { heroLen, hero, total: y, segs };
  }
  // A scroll position as (piece, fraction), so a new layout can put the camera back where it was.
  const where = y => {
    let i = tl.segs.findIndex(([, b]) => y < b);
    if (i < 0) i = tl.segs.length - 1;
    const [a, b] = tl.segs[i];
    return [i, clamp((y - a) / Math.max(1, b - a), 0, 1)];
  };
  const there = ([i, f]) => { const [a, b] = tl.segs[Math.min(i, tl.segs.length - 1)]; return a + (b - a) * f; };
  // reading moves the camera's target S board units per pixel along the block's page; over a flight of L pixels
  const pace = (b, L) => [b.d[0] * S * L, b.d[1] * S * L];
  // Riding a bus: the camera's target moves along the copper with the packet of current, leaving and arriving at
  // reading pace (m0, m1: units per unit of e), while the heading turns from one section's to the next.
  function rideShot(A, Bs, R, e, m0, m1, id) {
    e = clamp(e, 0, 1);
    const d = clamp(hermite1(0, R.len, m0, m1, e), 0, R.len), k = ease(e), arc = Math.sin(Math.PI * k);
    let dy = Bs.yaw - A.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    return {
      T: along(R.smooth, d / R.len * R.smooth.len),
      yaw: A.yaw + dy * k,
      pitch: A.pitch + (Bs.pitch - A.pitch) * k + arc * 6 * DEG,
      dist: (A.dist + (Bs.dist - A.dist) * k) * (1 + arc * 0.2),
      ride: [id, d - R.s0], rideOn: clamp(Math.min(e, 1 - e) * 10, 0, 1),
    };
  }
  function shotAt(y) {
    const b0 = blocks[0], h = tl.hero;
    if (y < tl.heroLen) {
      const e = clamp((y - h.a) / h.L, 0, 1), A = heroShot(), Bs = readShot(b0, 0);
      const shot = h.ride ? rideShot(A, Bs, h.ride, e, 0, S * h.L, 0) : fly(A, Bs, e, [0, 0], pace(b0, h.L));
      return { ...shot, hero: 1 - smooth(0, 0.55, e) };
    }
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i], n = blocks[i + 1];
      if (y <= b.end || !n) return readShot(b, (y - b.at - b.hold) / Math.max(1, b.yBot - b.yTop));
      if (y < n.at) {
        const e = (y - b.end) / b.flightL, A = readShot(b, 1), Bs = readShot(n, 0);
        return b.ride ? rideShot(A, Bs, b.ride, e, S * b.flightL, S * b.flightL, i + 1) : fly(A, Bs, e, pace(b, b.flightL), pace(n, b.flightL));
      }
    }
    return readShot(blocks[blocks.length - 1], 1);
  }
  const yOfEl = el => {
    const b = blocks.find(b => b.el.contains(el));
    if (!b) return el === main || main.contains(el) ? 0 : null;
    const y = relRect(el, b.el).y + Math.min(el.offsetHeight, H * 0.5) / 2;
    return b.at + b.hold + clamp(y - b.yTop, 0, b.yBot - b.yTop);
  };

  /* Nothing pictorial is printed on the board. Each card that had a figure or an image gets a projector instead,
     and the picture becomes a hologram that stands up over the card while the card (or the hologram) is under the
     pointer or has keyboard focus. On touch screens the first tap projects; on a link the second tap follows it. */
  const HOLO_FROM = [
    { sel: '.services .card', label: true, take: c => { const f = c.querySelector('.fig'); return f && !f.hidden ? [f, c.querySelector('.fig-read')] : []; } },
    { sel: '.work .item', label: false, take: c => [c.querySelector(':scope > img')] },
  ];
  const holos = [];
  function makeHolos() {
    for (const src of HOLO_FROM) for (const card of document.querySelectorAll(src.sel)) {
      const nodes = src.take(card).filter(Boolean);
      if (!nodes.length) continue;
      const home = nodes.map(n => [n, n.parentNode, n.nextSibling]);     // to put them back if the board is left
      const em = document.createElement('div');
      em.className = 'emitter'; em.setAttribute('aria-hidden', 'true');
      if (src.label) em.textContent = coarse ? 'Tap to project' : 'Hover to project';
      card.insertBefore(em, nodes[0]);
      const holo = document.createElement('div'), body = document.createElement('div'), beam = document.createElement('div');
      holo.className = 'holo'; body.className = 'holo-body'; beam.className = 'holo-beam';
      if (card.href) {                                  // a link's hologram is the same link
        const a = document.createElement('a');
        a.href = card.href; a.tabIndex = -1; a.setAttribute('aria-hidden', 'true'); a.className = 'holo-link';
        a.append(...nodes); body.append(a);
      } else body.append(...nodes);
      holo.append(body, beam);
      holo._card = card;
      const obj = new CSS3DObject(holo);
      obj.scale.setScalar(S);
      const pivot = new THREE.Group(); pivot.add(obj);
      holos.push({ card, em, holo, obj, pivot, home, imgs: nodes.filter(n => n.tagName === 'IMG') });
    }
    let timer = 0;
    const show = (h, on) => {
      clearTimeout(timer);
      if (on) for (const x of holos) { const me = x === h; x.holo.classList.toggle('on', me); x.card.classList.toggle('projecting', me); }
      else timer = setTimeout(() => { h.holo.classList.remove('on'); h.card.classList.remove('projecting'); }, 180);
    };
    for (const h of holos) {
      for (const el of [h.card, h.holo]) {
        el.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') show(h, true); });
        el.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(h, false); });
      }
      h.card.addEventListener('focusin', () => show(h, true));
      h.card.addEventListener('focusout', () => show(h, false));
      let touch = false;
      h.card.addEventListener('pointerdown', e => { touch = e.pointerType !== 'mouse'; });
      h.card.addEventListener('click', e => {
        if (!touch) return;
        const on = h.holo.classList.contains('on');
        if (h.card.href) { if (!on) { e.preventDefault(); show(h, true); } }
        else show(h, !on);
      });
    }
  }
  function loadHoloImages() {
    for (const h of holos) for (const img of h.imgs) img.loading = 'eager';
  }
  function placeHolos(b) {
    for (const h of b.holos) {
      const u = (h.emL.x + h.emL.w / 2) * S - b.w / 2, v = (h.emL.y + 17) * S - b.h / 2;   // the lens: 17 px down the projector
      h.pivot.position.set(u, 0.03, v);
      h.pivot.rotation.x = -HOLO_TILT * DEG;
      h.obj.position.y = h.hpx * S / 2;               // the beam's foot sits on the projector
    }
  }
  function dropHolos() {
    for (const h of holos) {
      h.em.remove();
      for (const [n, parent, next] of h.home.slice().reverse()) parent.insertBefore(n, next);
      h.pivot.removeFromParent(); h.holo.remove();
    }
    holos.length = 0;
  }

  /* entering the board: the sections move onto it as blocks */
  function enter() {
    html.classList.add('board-3d');
    if (hint && coarse) hint.textContent = 'Tap the board to send a pulse';
    spacer = document.createElement('div');
    spacer.className = 'scroll-space';
    spacer.style.height = '300vh';                     // keeps the scrollbar while the blocks are measured
    main.after(spacer);
    makeHolos();
    blocks = tour.map((t, i) => {
      const el = document.createElement('div');
      el.className = 'block';
      el.style.counterReset = 'sec ' + i;             // keeps the sections' "0N //" numbering
      el.append(t.sec);
      if (t.footer) el.append(footer);
      const obj = new CSS3DObject(el);
      el.style.userSelect = '';
      obj.rotation.x = -Math.PI / 2;
      obj.scale.setScalar(S);
      const group = new THREE.Group(); group.add(obj); cssScene.add(group);
      const mine = holos.filter(h => el.contains(h.card));
      for (const h of mine) group.add(h.pivot);
      return { ...t, el, group, holos: mine };
    });
    document.body.append(cssRenderer.domElement);
    layout();
  }
  function layout() {
    PW = html.clientWidth;
    sizeRenderer();
    const bw = Math.min(1120, PW);
    for (const b of blocks) {
      const wide = b.isWide = b.wide && PW >= 1400;       // four across only where the row still reads at full size
      b.el.classList.toggle('wide', wide);
      b.el.style.width = (wide ? 1480 : bw) + 'px';
    }
    cssRenderer.render(cssScene, view);                 // attaches the blocks, so they can be measured
    blocks.forEach(measureBlock);
    world = build();
    tl = timeline();
    renderPass.scene = world.scene;
  }
  function leave() {
    dropHolos();
    for (const b of blocks) { main.append(b.sec); }
    main.after(footer);
    if (spacer) spacer.remove();
    cssRenderer.domElement.remove();
    html.classList.remove('board-3d', 'board-on');
  }
  await nextPaint();                                   // shows "Routing the board" before the build holds the thread
  try { enter(); } catch (err) { console.warn('[board]', err); leave(); return false; }
  bootStep('route', `${world.L.traces.length.toLocaleString('en')} traces, ${world.L.vias.length.toLocaleString('en')} vias`);

  /* gallery: the chosen board floats over the header in the "Boards in 3D" frame */
  let current = null, token = 0, spin = 0.6, tiltX = 0.15, drag = null, autoSpin = !reduceMotion;
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), qc = new THREE.Quaternion();
  const AXIS_X = new THREE.Vector3(1, 0, 0), AXIS_Y = new THREE.Vector3(0, 1, 0);
  const galleryYaw = ((stageEl && blocks.find(b => b.el.contains(stageEl))) || { yaw: 0 }).yaw * DEG;   // the section the gallery lies in
  let loadSoon = () => {};
  const chosen = () => buttons.find(b => b.getAttribute('aria-pressed') === 'true') || buttons[0];
  async function show(src) {
    if (!world || !world.mount) return;
    const mine = ++token;
    if (statusEl) statusEl.textContent = 'Loading the 3D model…';
    try {
      const { holder, size } = await loadModel(src, envTex);
      if (mine !== token || !world.mount) return;
      if (current) current.removeFromParent();
      const m = world.L.mount, big = Math.max(size.x, size.y, size.z);
      holder.scale.setScalar(Math.min(m.w * 0.56, m.d * 0.7) / big);
      world.mount.add(holder); current = holder;
      if (statusEl) statusEl.textContent = '';
    } catch (e) {
      if (mine === token && statusEl) statusEl.textContent = 'This model did not load. Check the connection, then choose the board again.';
    }
  }
  buttons.forEach(b => b.addEventListener('click', () => {
    buttons.forEach(x => x.setAttribute('aria-pressed', x === b));
    show(b.dataset.src);
  }));
  let galleryAt = Infinity;
  if (stageEl) {
    stageEl.style.touchAction = 'pan-y';
    stageEl.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, id: e.pointerId }; autoSpin = false; stageEl.setPointerCapture(e.pointerId); });
    stageEl.addEventListener('pointermove', e => {
      if (!drag || drag.id !== e.pointerId) return;
      spin += (e.clientX - drag.x) * 0.01; tiltX = clamp(tiltX + (e.clientY - drag.y) * 0.006, -0.2, 0.6);
      drag.x = e.clientX; drag.y = e.clientY;
    });
    const end = () => { drag = null; };
    stageEl.addEventListener('pointerup', end); stageEl.addEventListener('pointercancel', end);
    galleryAt = yOfEl(stageEl) ?? Infinity;
    // The model loads once the board is up and the browser is idle (on the hero, where a short stall goes unseen),
    // or sooner if the tour gets near the gallery first. Loading it mid-ride stalls the ride.
    let asked = false;
    const load = () => { if (asked) return; asked = true; removeEventListener('scroll', check); show(chosen().dataset.src); };
    const check = () => { if (scrollY > galleryAt - innerHeight * 3) load(); };
    addEventListener('scroll', check, { passive: true }); check();
    const idle = window.requestIdleCallback || (f => setTimeout(f, 300));
    loadSoon = () => setTimeout(() => idle(load, { timeout: 2000 }), 1200);
  }

  // A resize changes the layout, so the board is laid out again (on width changes).
  function rebuild() {
    const pos = where(scrollY);
    const old = world;
    if (current) { current.removeFromParent(); current = null; }
    layout();
    dispose(old);
    if (modelCache.size) show(chosen().dataset.src);
    scrollTo({ top: there(pos), behavior: 'instant' });
    ys = scrollY; yv = 0;
  }
  let resizeTimer = 0, lastW = PW;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      try {
        if (html.clientWidth !== lastW) { lastW = html.clientWidth; rebuild(); }
        else { const pos = where(scrollY); sizeRenderer(); tl = timeline(); scrollTo({ top: there(pos), behavior: 'instant' }); ys = scrollY; yv = 0; }
      } catch (err) { console.warn('[board]', err); }
    }, 250);
  });

  /* links, keyboard focus and the address hash move along the tour */
  const goTo = (y, how) => scrollTo({ top: clamp(y, 0, tl.total), behavior: reduceMotion ? 'instant' : how });
  const targetOf = id => {
    const el = id && document.getElementById(id);
    const b = el && blocks.find(b => b.el.contains(el));
    return b ? b.at + b.hold * 0.5 : el ? yOfEl(el) : 0;
  };
  document.addEventListener('click', e => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const id = a.getAttribute('href').slice(1);
    e.preventDefault();
    goTo(targetOf(id) ?? 0, 'smooth');
    history.replaceState(null, '', id ? '#' + id : location.pathname + location.search);
  });
  for (const b of blocks) b.el.addEventListener('focusin', e => {
    const y = yOfEl(e.target);
    if (y !== null && Math.abs(y - scrollY) > H * 0.25) goTo(y, 'instant');
  });
  if (location.hash) goTo(targetOf(location.hash.slice(1)) ?? 0, 'instant');
  // the work images load once the camera gets near them
  {
    const workAt = targetOf('work') ?? 0;
    const near = () => { if (scrollY > workAt - innerHeight * 2.5) { removeEventListener('scroll', near); loadHoloImages(); } };
    addEventListener('scroll', near, { passive: true }); near();
  }

  /* pointer: a probe light follows it, current surges into the part under it, a click sends a pulse ring */
  const ndc = new THREE.Vector2(), ray = new THREE.Raycaster(), ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3();
  let pointerIn = false, hovered = null;
  addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') return;
    pointerIn = true;
    ndc.set(e.clientX / W * 2 - 1, -(e.clientY / H) * 2 + 1);
  }, { passive: true });
  html.addEventListener('mouseleave', () => { pointerIn = false; });
  cssRenderer.domElement.addEventListener('pointerover', e => {
    if (!e.target.closest) return;
    const h = e.target.closest('.holo');
    hovered = h ? h._card : e.target.closest(PARTS);
  });
  cssRenderer.domElement.addEventListener('pointerleave', () => { hovered = null; });
  addEventListener('click', e => {
    if (e.target.closest('a, button, input, select, textarea, label, summary, [contenteditable], .viewer, .picker, .holo, nav')) return;
    const sel = getSelection(); if (sel && !sel.isCollapsed) return;
    ray.setFromCamera(new THREE.Vector2(e.clientX / W * 2 - 1, -(e.clientY / H) * 2 + 1), view);
    if (ray.ray.intersectPlane(ground, hit)) uniforms.uWave.value.set(hit.x, 0, hit.z, uniforms.uTime.value);
  });

  /* loop */
  const timeScale = reduceMotion ? 0.3 : 1;
  let last = performance.now(), slow = 0, frames = 0, raf = 0, ys = scrollY, yv = 0;
  // The browser jumps to the address's #section once more when the page finishes loading; put the camera back.
  if (location.hash && document.readyState !== 'complete') addEventListener('load', () => requestAnimationFrame(() => {
    goTo(targetOf(location.hash.slice(1)) ?? 0, 'instant'); ys = scrollY; yv = 0;
  }), { once: true });
  {
    const s = shotAt(ys);
    uniforms.uBootAt.value.set(s.hero ? world.L.u1[0] : s.T[0], 0, s.hero ? world.L.u1[1] : s.T[1]);
  }
  const tmp = new THREE.Vector3(), focus = new THREE.Vector3();
  const lightsU = uniforms.uLights.value, lightsC = uniforms.uLightCol.value;
  const at = (tr, d, out) => {
    const { pts } = tr.t, { cum } = tr;
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const f = clamp((d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), 0, 1);
    out.set(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, 2.6, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f);
  };

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const t = (uniforms.uTime.value += dt * timeScale);
    if (!reduceMotion) uniforms.uBoot.value += dt;
    const w = world;

    // camera: follows the scroll position along the tour, eased
    if (reduceMotion) { ys = scrollY; yv = 0; } else [ys, yv] = damp(ys, scrollY, yv, 0.3, dt);
    const s = shotAt(ys);
    const cp = Math.cos(s.pitch);
    camera.position.set(s.T[0] + Math.sin(s.yaw) * cp * s.dist, LIFT + Math.sin(s.pitch) * s.dist, s.T[1] + Math.cos(s.yaw) * cp * s.dist);
    camera.lookAt(s.T[0], LIFT, s.T[1]);
    if (s.hero > 0.001) {
      // in the hero, U1 sits in the page's inspection frame
      const r = win.getBoundingClientRect();
      camera.setViewOffset(W, H, -(r.left + r.width / 2 - W / 2) * s.hero, -(r.top + r.height / 2 - H / 2) * s.hero, W, H);
    } else if (camera.view && camera.view.enabled) camera.clearViewOffset();
    // the packet of current under the camera, and the light that rides with it
    const rv = uniforms.uRide.value, rOn = s.ride ? s.rideOn : 0;
    rv.fill(-1e4);
    if (s.ride) rv[s.ride[0]] = s.ride[1];
    w.rider.position.set(s.T[0], 2.4, s.T[1]); w.rider.intensity = 40 * rOn;
    lightsU[5].set(s.T[0], 2.4, s.T[1], 3 * rOn); lightsC[5].copy(palette[0]);
    uniforms.uFogDensity.value = TOP ? 0.0001 : 0.3 / s.dist;
    w.scene.fog.density = uniforms.uFogDensity.value;
    if (TOP) {
      const a = W / H, half = Math.max(((B.z1 - B.z0) / 2 + 8) * a, (B.x1 - B.x0) / 2 + 8);
      Object.assign(top, { left: -half, right: half, top: half / a, bottom: -half / a });
      top.position.set((B.x0 + B.x1) / 2, 1500, (B.z0 + B.z1) / 2); top.lookAt((B.x0 + B.x1) / 2, 0, (B.z0 + B.z1) / 2); top.updateProjectionMatrix();
    }

    // current surges into the part under the pointer, or else around what the camera looks at
    const hp = hovered && w.parts.get(hovered);
    if (hp) {
      focus.set((hp.x0 + hp.x1) / 2, 0, (hp.z0 + hp.z1) / 2);
      uniforms.uFocusR.value += (Math.max(hp.x1 - hp.x0, hp.z1 - hp.z0) * 0.75 - uniforms.uFocusR.value) * (1 - Math.exp(-dt * 6));
    } else {
      focus.set(s.T[0], 0, s.T[1]);
      uniforms.uFocusR.value += (H * S * 0.6 - uniforms.uFocusR.value) * (1 - Math.exp(-dt * 3));
    }
    uniforms.uFocus.value.lerp(focus, 1 - Math.exp(-dt * 6));

    // pointer probe
    let pOn = 0;
    if (pointerIn && !coarse) {
      ray.setFromCamera(ndc, view);
      if (ray.ray.intersectPlane(ground, hit)) { uniforms.uPointer.value.copy(hit); w.probe.position.set(hit.x, 3.2, hit.z); pOn = 1; }
    }
    uniforms.uPointerOn.value += (pOn - uniforms.uPointerOn.value) * (1 - Math.exp(-dt * 6));
    w.probe.intensity = 26 * uniforms.uPointerOn.value;
    lightsU[0].set(w.probe.position.x, w.probe.position.y, w.probe.position.z, 4 * uniforms.uPointerOn.value);
    lightsC[0].copy(palette[0]);

    // lights that ride the big pulses
    for (let i = 0; i < 4; i++) lightsU[i + 1].w = 0;
    w.travellers.forEach((tr, i) => {
      const tt = tr.t, h = t * Math.abs(tt.speed) + tt.phase, u = ((h % tt.period) + tt.period) % tt.period;
      let I = 0;
      if (u <= tt.len) { at(tr, tt.speed > 0 ? u : tt.len - u, tmp); tr.light.position.copy(tmp); I = smooth(0, 4, u) * smooth(tt.len, tt.len - 6, u); }
      I *= Math.min(1, uniforms.uBoot.value / 2);
      tr.light.intensity = 16 * I;
      if (i < 4) { lightsU[i + 1].set(tmp.x, tmp.y, tmp.z, 2.2 * I); lightsC[i + 1].copy(tr.light.color); }
    });

    // LEDs flash as the pulses on their lanes arrive: D1, D2, D3, D4
    for (const l of w.leds) {
      if (!l.t) continue;
      const tt = l.t, h = t * Math.abs(tt.speed) + tt.phase, x = (((h - tt.len) % tt.period) + tt.period) % tt.period;
      l.m.emissiveIntensity = 0.25 + 7 * Math.exp(-x / 9);
    }

    // the gallery board turns slowly until someone drags it
    if (w.mount) {
      if (autoSpin) spin += dt * 0.35;
      // spin about the board's own axis, then tilt toward the camera, whichever way the section lies
      qa.setFromAxisAngle(AXIS_Y, galleryYaw); qb.setFromAxisAngle(AXIS_X, tiltX); qc.setFromAxisAngle(AXIS_Y, spin);
      w.mount.quaternion.copy(qa).multiply(qb).multiply(qc);
      w.mount.position.y = LIFT + 9 + Math.sin(t * 0.8) * 0.5;
    }

    composer.render();
    cssRenderer.render(cssScene, view);

    if (++frames > 120) {
      slow = dt > 1 / 40 ? slow + 1 : Math.max(0, slow - 1);
      if (slow > 90 && dpr > 0.6) { dpr = Math.max(0.6, renderer.getPixelRatio() * 0.8); slow = 0; sizeRenderer(); }
    }
    if (frames === 2) { html.classList.add('board-on'); bootEnd(); loadSoon(); }
  }
  await nextPaint();
  try { await renderer.compileAsync(world.scene, view); } catch (e) { /* they compile on the first frame instead */ }
  bootStep('shaders');
  raf = requestAnimationFrame(frame);

  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); cancelAnimationFrame(raf); location.reload(); });
  return true;
}

// Without WebGL the flat page stays, with its own small viewer for the gallery.
async function fallbackGallery() {
  await contentReady;
  const stage = document.getElementById('viewer');
  if (!stage) return;
  const { mountViewer } = await import('./viewer.js');
  const v = mountViewer(stage, stage.querySelector('.viewer-status'));
  if (!v) return;
  const buttons = [...document.querySelectorAll('.picker button')];
  const chosen = () => buttons.find(b => b.getAttribute('aria-pressed') === 'true') || buttons[0];
  buttons.forEach(b => b.addEventListener('click', () => { buttons.forEach(x => x.setAttribute('aria-pressed', x === b)); v.load(b.dataset.src); }));
  const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { io.disconnect(); v.load(chosen().dataset.src); } }, { rootMargin: '600px 0px' });
  io.observe(stage);
}

start().then(ok => { if (!ok) { bootEnd(); fallbackGallery(); } }).catch(err => { console.warn('[board]', err); bootEnd(); fallbackGallery(); });
