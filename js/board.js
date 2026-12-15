// The page as a circuit board (three.js).
//
// A procedurally routed PCB fills the viewport behind the content. Each section of the page is a
// block on the board (marked with [data-board] in index.html); scrolling flies the camera from block
// to block, and current pulses run along every trace. Pointer: a probe light follows it; a click on
// the board sends a pulse ring out across the copper.
//
// Board coordinates: x to the right, z toward the viewer, y up. One unit is roughly one millimetre.
// The page scrolls "south" (-z): U1 → power stage → memory → slot → LEDs → USB-C.
//
// Dev aid: index.html?board=top shows the whole board from above.

import * as THREE from '../vendor/three/three.min.js';

const { EffectComposer, RenderPass, UnrealBloomPass, OutputPass, RoomEnvironment, RoundedBoxGeometry } = THREE;

const canvas = document.getElementById('board');
const html = document.documentElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = matchMedia('(pointer: coarse)').matches;
const TOP = new URLSearchParams(location.search).get('board') === 'top';

/* ------------------------------------------------------------------ utilities */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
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
  for (const p of pts) { const q = out[out.length - 1]; if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-4) out.push(p); }
  return out;
}
// Unit miter direction at vertex k of a polyline, and the factor that keeps the offset width constant.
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
// Vertical, 45°, vertical: the way a router joins two points that are further apart in z than in x.
function octi(a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], sz = Math.sign(dz) || 1;
  const v = Math.max(0, (Math.abs(dz) - Math.abs(dx)) / 2);
  return [[a[0], a[1] + sz * v], [b[0], b[1] - sz * v], b];
}

/* ------------------------------------------------------------------ the layout */
const B = { x0: -76, x1: 76, z0: -298, z1: 46, r: 4 };
const EDGE = 3.4, CLEAR = 0.42, CELL = 0.5;
const DIR = { E: [1, 0], W: [-1, 0], N: [0, 1], S: [0, -1], NE: [1, 1], NW: [-1, 1], SE: [1, -1], SW: [-1, -1] };

// Where each section of the page lives on the board, and where the camera sits for it.
const STOPS = {
  hero:     { f: [0, 0, -1],     c: [13, 44, 54] },
  services: { f: [-40, 0, -64],  c: [28, 34, 36] },
  work:     { f: [25, 0, -120],  c: [-22, 46, 40] },
  boards:   { f: [-16, 0, -195], c: [18, 30, 34] },
  process:  { f: [36, 0, -258],  c: [-16, 22, 30] },
  contact:  { f: [-10, 0, -302], c: [12, 15, 34] },   // past the edge: J1 low right, void behind the text
};
const BLOCKS = [
  { x0: -64, z0: -91, x1: -20, z1: -40, text: '01 SERVICES' },
  { x0: 1, z0: -146, x1: 49, z1: -90, text: '02 WORK' },
  { x0: -48, z0: -213, x1: 16, z1: -181, text: '03 BOARDS' },
  { x0: 20, z0: -272, x1: 62, z1: -250, text: '04 PROCESS' },
  { x0: -16, z0: -296, x1: 16, z1: -277, text: '05 CONTACT' },
];

function buildLayout(budget) {
  const rnd = mulberry32(0x2026a4);
  const rr = (a, b) => a + (b - a) * rnd();
  const chance = p => rnd() < p;

  const L = { traces: [], vias: [], pads: [], pins: [], posts: [], bodies: [], passives: [], labels: [], silk: [],
    parts: [], shadows: [], pours: [], leds: [], lit: [] };

  /* occupancy grid: every trace, part and via reserves its footprint plus clearance */
  const GW = Math.ceil((B.x1 - B.x0) / CELL), GH = Math.ceil((B.z1 - B.z0) / CELL);
  const grid = new Uint8Array(GW * GH);
  function cells(x, z, r, fn) {
    const i0 = Math.max(0, Math.floor((x - r - B.x0) / CELL)), i1 = Math.min(GW - 1, Math.floor((x + r - B.x0) / CELL));
    const j0 = Math.max(0, Math.floor((z - r - B.z0) / CELL)), j1 = Math.min(GH - 1, Math.floor((z + r - B.z0) / CELL));
    const lim = (r + CELL * 0.35) ** 2;
    for (let j = j0; j <= j1; j++) {
      const cz = B.z0 + (j + 0.5) * CELL;
      for (let i = i0; i <= i1; i++) {
        const cx = B.x0 + (i + 0.5) * CELL;
        if ((cx - x) ** 2 + (cz - z) ** 2 <= lim && fn(j * GW + i) === false) return false;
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
  const range = (x0, z0, x1, z1) => [
    clamp(Math.floor((x0 - B.x0) / CELL), 0, GW - 1), clamp(Math.floor((x1 - B.x0) / CELL), 0, GW - 1),
    clamp(Math.floor((z0 - B.z0) / CELL), 0, GH - 1), clamp(Math.floor((z1 - B.z0) / CELL), 0, GH - 1)];
  function markRect(x0, z0, x1, z1) {
    const [i0, i1, j0, j1] = range(x0, z0, x1, z1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * GW + i; if (grid[k] < 255) grid[k]++; }
  }
  function freeRect(x0, z0, x1, z1) {
    if (!inBoard(x0, z0, EDGE) || !inBoard(x1, z1, EDGE)) return false;
    const [i0, i1, j0, j1] = range(x0, z0, x1, z1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (grid[j * GW + i]) return false;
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
  // A via, optionally tied to the end of a trace so it flashes when a pulse arrives.
  function via(x, z, t = null, atEnd = 1, o = {}) {
    const r = o.r ?? 0.45;
    let u = 0;
    if (t) { const d = atEnd ? t.len : 0; u = t.speed > 0 ? d : t.len - d; }
    L.vias.push({ x, z, r, t, u, hole: o.hole ?? 0.42, bright: o.bright ?? 0.3 });
    if (o.mark !== false) mark(x, z, r + CLEAR / 2);
  }
  const label = (text, x, z, cap, style = 'ref', o = {}) =>
    L.labels.push({ text, x, z, cap, style, y: o.y ?? 0.05, tone: o.tone ?? 'silk', align: o.align ?? 'center' });
  // Silkscreen outline; the pin-1 corner (top left as seen from the camera) is chamfered.
  function outline(x0, z0, x1, z1, cham = 0, w = 0.14) {
    const pts = cham
      ? [[x0 + cham, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0 + cham], [x0 + cham, z0]]
      : [[x0, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0]];
    L.silk.push({ pts, w });
  }
  function brackets(b, len = 4, w = 0.3) {
    const { x0, z0, x1, z1 } = b;
    L.silk.push({ pts: [[x0, z0 + len], [x0, z0], [x0 + len, z0]], w }, { pts: [[x1 - len, z0], [x1, z0], [x1, z0 + len]], w },
      { pts: [[x1, z1 - len], [x1, z1], [x1 - len, z1]], w }, { pts: [[x0 + len, z1], [x0, z1], [x0, z1 - len]], w });
  }
  const shadow = (x, z, sx, sz, a = 0.8) => L.shadows.push({ x, z, sx, sz, a });

  function ic({ x, z, w, d, h = 1.2, n = [0, 0], pitch = 0.65, pinLen = 1, ref, cham = 0.8, color = 0x121419, gull = true }) {
    L.bodies.push({ x, y: h / 2, z, sx: w, sy: h, sz: d, color });
    shadow(x, z, w + 2.4, d + 2.4);
    const chip = { x, z, w, d, h, pin: {} };
    const SIDES = { N: [0, 1], S: [0, -1], E: [1, 0], W: [-1, 0] };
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

  // Short stubs from unused pins to vias, alternating long and short so the vias can sit side by side.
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

  function walk(start, moves) {
    const pts = [start.slice()];
    let [x, z] = start;
    for (const [d, v] of moves) {
      const [dx, dz] = DIR[d];
      const len = typeof v === 'number' ? v : v.x !== undefined ? Math.abs(v.x - x) : Math.abs(v.z - z);
      x += dx * len; z += dz * len; pts.push([x, z]);
    }
    return pts;
  }
  // A bus: n neighbouring pins fan out at 45° to a wider pitch, then follow one corridor in parallel.
  function bus(chip, side, j0, n, o) {
    const ps = chip.pin[side].slice(j0, j0 + n);
    ps.forEach(p => { p.used = true; });
    const N = [ps[0].nx, ps[0].nz], Q = [-N[1], N[0]];
    const cx = ps.reduce((s, p) => s + p.x, 0) / n, cz = ps.reduce((s, p) => s + p.z, 0) / n;
    const pitch = o.pitch ?? 1.1, a = o.a ?? 1, shift = o.shift ?? 0;
    const q = ps.map(p => ({ p, s: (p.x - cx) * Q[0] + (p.z - cz) * Q[1] })).sort((u, v) => u.s - v.s);
    const offs = q.map((_, i) => shift + (i - (n - 1) / 2) * pitch);
    const maxD = Math.max(...q.map((e, i) => Math.abs(offs[i] - e.s)));
    const corridor = walk([cx + N[0] * (a + maxD), cz + N[1] * (a + maxD)], o.moves);
    return q.map((e, i) => {
      const dl = offs[i] - e.s, p = [e.p.x, e.p.z];
      const p1 = [p[0] + N[0] * a, p[1] + N[1] * a];
      const p2 = [p1[0] + N[0] * Math.abs(dl) + Q[0] * dl, p1[1] + N[1] * Math.abs(dl) + Q[1] * dl];
      const pts = [p, p1, p2, ...offsetLine(corridor, offs[i])];
      return o.extend ? o.extend(pts, i) : pts;
    });
  }
  // Distance along a polyline to the first point where z reaches zc (on a north–south run).
  function distAtZ(pts, zc) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if ((a[1] - zc) * (b[1] - zc) <= 0 && Math.abs(b[1] - a[1]) > 1e-6) return s + l * (a[1] - zc) / (a[1] - b[1]);
      s += l;
    }
    return -1;
  }
  function passive(x, z, alongX, size = '0402', kind = chance(0.6) ? 'C' : 'R', o = {}) {
    const [len, wid, h] = size === '0402' ? [1.0, 0.5, 0.35] : size === '0603' ? [1.6, 0.8, 0.45] : [3.2, 1.6, 0.6];
    L.passives.push({ x, z, alongX, len, wid, h, kind });
    const pl = len * 0.42, pw = wid * 1.25;
    for (const sgn of [-1, 1]) {
      const px = x + (alongX ? sgn * (len / 2 - pl / 2 + 0.12) : 0), pz = z + (alongX ? 0 : sgn * (len / 2 - pl / 2 + 0.12));
      L.pads.push({ x: px, z: pz, sx: alongX ? pl : pw, sz: alongX ? pw : pl });
    }
    if (o.mark !== false) mark(x, z, len / 2 + 0.35);
    shadow(x, z, (alongX ? len : wid) + 0.9, (alongX ? wid : len) + 0.9, 0.6);
  }

  /* ---------------- U1: the processor in the hero ---------------- */
  const U1 = ic({ x: 0, z: 0, w: 17, d: 17, h: 1.5, n: [24, 24], pitch: 0.65, pinLen: 1.1, ref: 'U1', cham: 1.8, color: 0x101217 });
  label('logo', 0, -2.6, 4.3, 'logo', { y: 1.51, tone: 'logo' });
  label('AH-M4F', 0, 1.8, 1.05, 'mark', { y: 1.51, tone: 'mark' });
  label('CAIRO 2026', 0, 3.6, 0.75, 'mark', { y: 1.51, tone: 'mark' });
  label('KX2612  E3', 0, 5.1, 0.75, 'mark', { y: 1.51, tone: 'mark' });
  L.lit.length = 0;

  // Power in: six wide lanes from the power stage into U1's west side. Current flows toward U1.
  bus(U1, 'W', 16, 6, { pitch: 1.4, moves: [['W', { x: -28 }], ['SW', { x: -38 }], ['S', { z: -44 }]] }).forEach((pts, i) => {
    const t = trace(pts, { w: 0.7, kind: 1, dir: -1, speed: 13, period: i === 2 ? 0 : 64, trail: 9, gain: 1.15, burst: 0.25, phase: i * 11 });
    if (i === 2) { t.period = t.len + 40; t.burst = 0; t.gain = 1.4; L.lit.push(t); }
    via(pts.at(-1)[0], pts.at(-1)[1], t, 1, { r: 0.62 });
  });

  // Slot bus: eight lanes from U1's west side straight down the board to the edge connector.
  const slotX = -16, slotZ = -189.4, slotPitch = 1.1;
  bus(U1, 'W', 0, 8, { pitch: slotPitch, moves: [['W', 1], ['SW', { x: slotX }], ['S', { z: -186.4 }]] }).forEach(pts => {
    trace(pts, { w: 0.3, kind: 0, dir: 1, speed: rr(24, 30), period: rr(14, 26), trail: 3.5, gain: 1.05, burst: 0.5 });
  });

  // Memory bus: sixteen lanes, a row of series resistors, then vias in a staggered row.
  const memBus = bus(U1, 'S', 4, 16, { pitch: 1.0, moves: [['S', 6], ['SE', { x: 25 }], ['S', { z: -150 }]] });
  memBus.forEach((pts, i) => {
    if (i % 2) pts.push([pts.at(-1)[0], pts.at(-1)[1] - 2]);
    const d = distAtZ(pts, -66);
    const t = trace(pts, { w: 0.3, kind: 0, dir: chance(0.5) ? 1 : -1, speed: rr(30, 38), period: rr(9, 17), trail: 2.6, gain: 1.05, burst: 0.5, cut: [d - 0.62, d + 0.62] });
    const e = pts.at(-1);
    via(e[0], e[1], t, 1);
    passive(e[0], -66, false, '0402', 'R', { mark: false });
  });
  label('RN1', 13.4, -66.7, 0.75, 'ref', { align: 'left' });

  // LED bus: four lanes east, down the side of the memory, and into D1–D4. Pulses arrive in order.
  const ledX = [26, 32, 38, 44], ledZ = -262, ledP = 42, ledS = 15;
  bus(U1, 'E', 8, 4, {
    pitch: 1.1, moves: [['E', { x: 50 }], ['S', { z: -226 }], ['SW', { x: 36 }], ['S', { z: -246 }]],
    extend: (pts, i) => pts.concat(octi(pts.at(-1), [ledX[i], ledZ + 1.05])),
  }).forEach((pts, i) => {
    const len = polyLen(clean(pts));
    const t = trace(pts, { w: 0.32, kind: 1, dir: 1, speed: ledS, period: ledP, trail: 5, gain: 1.15, burst: 0,
      phase: len - i * ledP / 4, cut: [len - 3.6, len - 2.4] });
    passive(ledX[i], ledZ + 4.05, false, '0402', 'R', { mark: false });
    label('R' + (61 + i), ledX[i] + 1.1, ledZ + 4.3, 0.6, 'ref', { align: 'left' });
    L.leds.push({ x: ledX[i], z: ledZ, t });
  });

  // USB 2.0 differential pair: from U1's north side, round the west edge, down to the USB-C receptacle.
  bus(U1, 'N', 6, 2, { pitch: 0.5, moves: [['N', 4], ['NW', 4], ['W', { x: -68 }], ['S', { z: -206 }], ['SE', { x: -0.5 }], ['S', { z: -289.4 }]] })
    .forEach((pts, i) => {
      const t = trace(pts, { w: 0.26, kind: 2, dir: -1, speed: 46, period: 0, trail: 4, gain: 1.35, burst: 0, phase: 0 });
      t.period = t.len + 60;
      if (i === 0) L.lit.push(t);
    });

  /* ---------------- 01 services: the power stage ---------------- */
  L.pours.push({ x0: -62, z0: -88, x1: -24, z1: -42, cham: 3 });
  L.parts.push({ type: 'inductor', x: -42, z: -64, w: 10, d: 10, h: 5 });
  markRect(-48, -70, -36, -58); shadow(-42, -64, 12.5, 12.5, 0.9);
  label('L1', -47, -70.6, 0.9, 'ref', { align: 'left' }); label('4R7', -42, -64, 1.6, 'mark', { y: 5.1, tone: 'mark' });
  [-50.5, -62.8, -75.1].forEach((z, i) => {
    L.parts.push({ type: 'ecap', x: -55.5, z, r: 3.15, h: 5.4 });
    markRect(-59.2, z - 3.7, -51.8, z + 3.7); shadow(-55.5, z, 8, 8, 0.9);
    label('C' + (1 + i), -50.4, z - 2.2, 0.75, 'ref', { align: 'left' });
  });
  [-54, -70].forEach((z, i) => {
    L.parts.push({ type: 'dpak', x: -29, z, w: 6.5, d: 6 });
    markRect(-33, z - 4.6, -25, z + 4.6); shadow(-29, z, 8, 8.5, 0.85);
    label('Q' + (1 + i), -33.2, z - 4.6, 0.75, 'ref', { align: 'left' });
  });
  const U2 = ic({ x: -31, z: -81.5, w: 4, d: 4, h: 0.9, n: [5, 5], pitch: 0.65, pinLen: 0.45, ref: 'U2', gull: false });
  escapes(U2, 0.6);
  for (let x = -58; x <= -27; x += 2.6) for (let z = -85; z <= -45; z += 2.6) if (isFree(x, z, 0.7) && chance(0.55)) via(x, z, null, 1, { r: 0.4 });
  for (let i = 0; i < 6; i++) { const x = -45 + i * 2.6; if (isFree(x, -79.5, 1.4)) { passive(x, -79.5, false, '0805', 'C'); } }
  markRect(-62, -88, -24, -42);

  // 12 V rail to the slot.
  {
    const t = trace([[-48, -87], [-48, -184]], { w: 2.2, kind: 1, dir: 1, speed: 12, period: 0, trail: 12, gain: 1.45, burst: 0, phase: 20 });
    t.period = t.len + 30; L.lit.push(t);
    for (const [dx, dz] of [[-1.2, 0], [1.2, 0], [0, -1.6]]) via(-48 + dx, -186 + dz, t, 1, { r: 0.55, bright: 0.5 });
  }

  /* ---------------- 02 work: eight memory chips beside the bus ---------------- */
  let uref = 3;
  for (const x of [9, 41]) for (const z of [-98, -111, -124, -137]) {
    const c = ic({ x, z, w: 7, d: 10, h: 1.1, n: [0, 8], pitch: 1.0, pinLen: 1.0, ref: 'U' + uref++, color: 0x14161c });
    label('AH4G16', x, z - 1.4, 0.8, 'mark', { y: 1.11, tone: 'mark' });
    label('2612', x, z + 0.4, 0.62, 'mark', { y: 1.11, tone: 'mark' });
    escapes(c, 0.8);
  }

  /* ---------------- 03 boards: edge connector and a header ---------------- */
  {
    const pins = { N: [], S: [] };
    for (let k = 0; k < 48; k++) {
      const x = slotX + (k - 23.5) * slotPitch;
      for (const [s, zc, nz] of [['N', slotZ + 2.8, 1], ['S', slotZ - 2.8, -1]]) {
        L.pads.push({ x, z: zc, sx: 0.62, sz: 1.7 });
        pins[s].push({ x, z: zc + nz * 0.85, nx: 0, nz, used: s === 'N' && k >= 20 && k < 28 });
      }
    }
    L.parts.push({ type: 'slot', x: slotX, z: slotZ, w: 56, d: 3.4, h: 5.5 });
    markRect(slotX - 29, slotZ - 4, slotX + 29, slotZ + 4); shadow(slotX, slotZ, 59, 7, 0.95);
    label('J2', slotX - 29, slotZ + 5.4, 0.9, 'ref', { align: 'left' });
    escapes({ pin: pins }, 0.55);
    L.parts.push({ type: 'header', x: slotX, z: -206, n: 12, pitch: 2.54 });
    markRect(slotX - 16, -209.5, slotX + 16, -202.5); shadow(slotX, -206, 32.5, 7, 0.9);
    label('J3', slotX - 16.6, -210.8, 0.8, 'ref', { align: 'left' });
    for (let k = 0; k < 12; k++) for (const dz of [-1.27, 1.27]) {
      const x = slotX + (k - 5.5) * 2.54;
      L.posts.push({ x, z: -206 + dz });
      L.vias.push({ x, z: -206 + dz, r: 0.85, t: null, u: 0, hole: 0, bright: 0.9 });
    }
  }

  /* ---------------- 04 process: LEDs and the crystal ---------------- */
  L.leds.forEach(({ x, z }) => {
    L.pads.push({ x, z: z + 0.85, sx: 1.1, sz: 0.85 }, { x, z: z - 0.85, sx: 1.1, sz: 0.85 });
    markRect(x - 1, z - 1.3, x + 1, z + 1.3); shadow(x, z, 2.6, 3.2, 0.7);
    const t = trace([[x, z - 0.9], [x, z - 3.6]], { w: 0.4, kind: 1, speed: 5, gain: 0 });
    via(x, z - 3.6, t, 1, { r: 0.5 });
  });
  L.leds.forEach(({ x, z }, i) => label('D' + (1 + i), x - 1.6, z, 0.7, 'ref', { align: 'right' }));
  L.parts.push({ type: 'xtal', x: 52, z: -268 });
  markRect(46, -271, 58, -265); shadow(52, -268, 12.5, 6, 0.9);
  L.pads.push({ x: 47.4, z: -268, sx: 2.2, sz: 1.6 }, { x: 56.6, z: -268, sx: 2.2, sz: 1.6 });
  label('Y1', 46, -272.3, 0.8, 'ref', { align: 'left' }); label('16.000', 52, -268, 0.9, 'mark', { y: 3.58, tone: 'mark' });

  /* ---------------- 05 contact: USB-C ---------------- */
  const J1z = -294.6;
  L.parts.push({ type: 'usbc', x: 0, z: J1z });
  markRect(-6, -298, 6, -288.2); shadow(0, J1z + 0.6, 11, 9, 0.9);
  for (let k = 0; k < 12; k++) L.pads.push({ x: -2.75 + k * 0.5, z: -289.7, sx: 0.28, sz: 1.2 });
  for (const sx of [-1, 1]) L.pads.push({ x: sx * 4.3, z: -290.4, sx: 1.0, sz: 1.8 }, { x: sx * 4.3, z: -295.2, sx: 1.0, sz: 2.0 });
  label('J1', -6.2, -288.4, 0.8, 'ref', { align: 'right' });
  const U10 = ic({ x: -8, z: -283, w: 2.9, d: 1.6, h: 1.0, n: [3, 0], pitch: 0.95, pinLen: 0.6, ref: 'U10' });
  escapes(U10, 0.8);
  // VBUS: from the receptacle, along the south edge and up the east side to the regulator.
  {
    const t = trace([[4.3, -290.4], [4.3, -284], [9.3, -279], [62, -279], [62, -140.1]], { w: 1.6, kind: 1, dir: 1, speed: 15, period: 0, trail: 8, gain: 1.2, burst: 0, phase: 140 });
    t.period = t.len + 50; L.lit.push(t);
  }
  const U11 = ic({ x: 62, z: -137, w: 6.5, d: 3.5, h: 1.6, n: [3, 0], pitch: 2.3, pinLen: 1.4, ref: 'U11' });
  U11.pin.S[1].used = true; U11.pin.N.forEach(p => { p.used = true; });
  L.pours.push({ x0: 55, z0: -147, x1: 69, z1: -128, cham: 1.5 });
  markRect(55, -147, 69, -128);

  /* ---------------- board furniture ---------------- */
  for (const [x, z] of [[-70, 40], [70, 40], [-70, -292], [70, -292]]) {
    L.vias.push({ x, z, r: 3.0, t: null, u: 0, hole: 0.55, bright: 1.0 });
    markRect(x - 4.2, z - 4.2, x + 4.2, z + 4.2);
  }
  for (const [x, z] of [[-64, 33], [64, 33], [64, -284]]) {
    L.vias.push({ x, z, r: 1.9, t: null, u: 0, hole: 0, bright: 0 }, { x, z, r: 0.6, t: null, u: 0, hole: 0, bright: 1.2 });
    markRect(x - 2, z - 2, x + 2, z + 2);
  }
  label('AH-PORTFOLIO-01', 21, 15.5, 1.35, 'title', { align: 'left' });
  label('REV C  2026-12  KICAD', 21, 18.2, 0.7, 'ref', { align: 'left' });
  label('PCB // FIRMWARE // IoT', 21, 20.2, 0.7, 'ref', { align: 'left' });
  for (const b of BLOCKS) { brackets(b); label(b.text, b.x0, b.z0 - 1.9, 1.5, 'block', { align: 'left' }); }
  // Ground frame along the board edge, stitched with vias.
  L.pours.push({ frame: true });
  for (let x = B.x0 + 6; x <= B.x1 - 6; x += 2.8) for (const z of [B.z1 - 1.7, B.z0 + 1.7]) if (anyFree(x, z, 0.4)) via(x, z, null, 1, { r: 0.38 });
  for (let z = B.z0 + 6; z <= B.z1 - 6; z += 2.8) for (const x of [B.x0 + 1.7, B.x1 - 1.7]) if (anyFree(x, z, 0.4)) via(x, z, null, 1, { r: 0.38 });

  /* ---------------- the rest of the board: small parts and their routing ---------------- */
  const SMALL = [
    { w: 4.9, d: 3.9, n: [4, 0], pitch: 1.27, h: 1.5, pinLen: 1.0 },   // SOIC-8
    { w: 2.9, d: 1.6, n: [3, 0], pitch: 0.95, h: 1.1, pinLen: 0.6 },   // SOT-23-6
    { w: 4, d: 4, n: [4, 4], pitch: 0.65, h: 0.9, pinLen: 0.45, gull: false }, // QFN-16
    { w: 5, d: 4.4, n: [7, 0], pitch: 0.65, h: 1.1, pinLen: 0.9 },     // TSSOP-14
    { w: 7, d: 7, n: [8, 8], pitch: 0.65, h: 1.2, pinLen: 0.9 },       // LQFP-32
  ];
  const chips = [U1];
  for (let a = 0, made = 0; a < 400 && made < budget.ics; a++) {
    const s = { ...SMALL[Math.floor(rnd() * SMALL.length)] };
    if (chance(0.5)) { [s.w, s.d] = [s.d, s.w]; s.n = [s.n[1], s.n[0]]; }
    const x = rr(B.x0 + 10, B.x1 - 10), z = rr(B.z0 + 10, B.z1 - 10), m = s.pinLen + 3.2;
    if (!freeRect(x - s.w / 2 - m, z - s.d / 2 - m, x + s.w / 2 + m, z + s.d / 2 + m)) continue;
    const c = ic({ x, z, ...s, ref: 'U' + (12 + made) });
    escapes(c, 0.75); chips.push(c); made++;
  }
  let cref = 10, rref = 10;
  for (let a = 0; a < budget.passives * 3 && L.passives.length < budget.passives; a++) {
    let x, z;
    if (chance(0.65)) {
      const c = chips[Math.floor(rnd() * chips.length)], side = Math.floor(rnd() * 4), off = rr(2.6, 7);
      x = c.x + (side === 0 ? c.w / 2 + off : side === 1 ? -c.w / 2 - off : rr(-c.w / 2, c.w / 2));
      z = c.z + (side === 2 ? c.d / 2 + off : side === 3 ? -c.d / 2 - off : rr(-c.d / 2, c.d / 2));
    } else { x = rr(B.x0 + 6, B.x1 - 6); z = rr(B.z0 + 6, B.z1 - 6); }
    const size = chance(0.55) ? '0402' : chance(0.85) ? '0603' : '0805', alongX = chance(0.5);
    const half = size === '0402' ? 0.5 : size === '0603' ? 0.8 : 1.6;
    if (!isFree(x, z, half + 0.9)) continue;
    const kind = chance(0.6) ? 'C' : 'R';
    passive(x, z, alongX, size, kind);
    // Stubs to vias from either end, and a reference designator when there is room for one.
    for (const sgn of [-1, 1]) {
      if (!chance(0.55)) continue;
      const ax = alongX ? sgn : 0, az = alongX ? 0 : sgn, sl = rr(1.2, 2.4);
      const a = [x + ax * (half + 0.05), z + az * (half + 0.05)], b = [a[0] + ax * sl, a[1] + az * sl];
      if (!freeSeg(a, b, 0.2, 0.5) || !isFree(b[0], b[1], 0.55)) continue;
      const t = trace([a, b], { w: 0.25, speed: rr(3, 8), period: rr(6, 12), trail: 1.5, gain: 0.6 });
      via(b[0], b[1], t, 1);
    }
    if (chance(0.5)) {
      const lx = x + (alongX ? 0 : 1.6), lz = z + (alongX ? -1.3 : 0);
      if (isFree(lx, lz, 0.7)) { label((kind === 'C' ? 'C' : 'R') + (kind === 'C' ? cref++ : rref++), lx, lz, 0.55, 'ref'); mark(lx, lz, 0.9); }
    }
  }
  for (let i = 0, a = 0; a < 200 && i < 12; a++) {
    const x = rr(B.x0 + 8, B.x1 - 8), z = rr(B.z0 + 8, B.z1 - 8);
    if (!isFree(x, z, 2.2)) continue;
    L.vias.push({ x, z, r: 0.9, t: null, u: 0, hole: 0, bright: 0.9 }); mark(x, z, 1.3);
    label('TP' + (++i), x, z - 1.7, 0.55, 'ref'); mark(x, z - 1.7, 0.8);
  }

  // Filler routing: monotone walks with 45° turns, so a trace never crosses itself; vias at both ends.
  const DIRS8 = [[1, 0], [Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [-Math.SQRT1_2, -Math.SQRT1_2], [-1, 0], [-Math.SQRT1_2, Math.SQRT1_2], [0, 1], [Math.SQRT1_2, Math.SQRT1_2]];
  for (let a = 0; a < budget.filler; a++) {
    const w = chance(0.62) ? 0.25 : chance(0.75) ? 0.36 : 0.6, r = w / 2 + CLEAR / 2;
    const x = rr(B.x0 + EDGE + 1, B.x1 - EDGE - 1), z = rr(B.z0 + EDGE + 1, B.z1 - EDGE - 1);
    if (!isFree(x, z, 0.85)) continue;
    let di = chance(0.45) ? (chance(0.5) ? 2 : 6) : chance(0.45) ? (chance(0.5) ? 0 : 4) : 1 + 2 * Math.floor(rnd() * 4);
    const lo = chance(0.5) ? -2 : -1, hi = lo + 3;
    let turn = 0, cx = x, cz = z, total = 0;
    const pts = [[x, z]], segs = 1 + Math.floor(rnd() * 5);
    for (let s = 0; s < segs; s++) {
      const [dx, dz] = DIRS8[(di + 8) % 8], want = rr(2.5, 18);
      let l = 0;
      while (l + 0.5 <= want && isFree(cx + dx * (l + 0.5), cz + dz * (l + 0.5), r)) l += 0.5;
      if (l < 1.5) break;
      cx += dx * l; cz += dz * l; pts.push([cx, cz]); total += l;
      if (l < want - 0.01) break;
      const opts = [-1, 1].filter(q => turn + q >= lo && turn + q <= hi);
      if (!opts.length) break;
      const q = opts[Math.floor(rnd() * opts.length)]; turn += q; di += q;
    }
    if (pts.length < 2) continue;
    // Pull the end back until a via fits.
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

/* ------------------------------------------------------------------ geometry */
const LOGO = {
  w: 560, h: 263,
  white: ['M68 0 L275 0 L275 263 L206 263 L206 183 L86 263 L0 263 L0 58 Z M106 62 L206 62 L206 110 L68 198 L68 90 Z',
    'M292 0 L360 0 L360 263 L292 263 Z', 'M493 0 L560 0 L560 263 L493 263 Z'],
  acid: 'M360 100 L443 100 Q480 108 480 163 L360 163 Z',
};
const FONTS = {
  ref: { font: '500 40px "IBM Plex Mono", ui-monospace, monospace', px: 40 },
  mark: { font: '500 40px "IBM Plex Mono", ui-monospace, monospace', px: 40 },
  block: { font: '700 72px "Chakra Petch", "IBM Plex Sans", sans-serif', px: 72 },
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
  const H = y + rowH;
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
uniform vec4 uLights[5]; uniform vec3 uLightCol[5];
vec3 kindColor(float k) { return k < 0.5 ? uColors[0] : k < 1.5 ? uColors[1] : k < 2.5 ? uColors[2] : uColors[3]; }
float activity(float seed, float burst) {
  float s = sin(uTime * (0.22 + 0.55 * fract(seed * 13.7)) + seed * 41.0);
  return mix(1.0, smoothstep(0.15, 0.85, s), burst);
}
float fogF(float depth) { return 1.0 - exp(-uFogDensity * uFogDensity * depth * depth); }
float bootMask(vec3 w) { float r = uBoot * 80.0; return smoothstep(r, r - 14.0, distance(w.xz, uBootAt.xz)); }
float bootRing(vec3 w) { float r = uBoot * 80.0, d = distance(w.xz, uBootAt.xz); return exp(-pow((d - r) / 3.5, 2.0)) * (1.0 - smoothstep(3.0, 5.0, uBoot)); }
float waveRing(vec3 w) {
  float age = uTime - uWave.w;
  if (age < 0.0 || age > 7.0) return 0.0;
  float d = distance(w.xz, uWave.xz);
  return exp(-pow((d - age * 36.0) / 2.0, 2.0)) * exp(-age * 0.6);
}
vec3 lightAt(vec3 w) {
  vec3 s = vec3(0.0);
  for (int i = 0; i < 5; i++) { vec3 d = uLights[i].xyz - w; s += uLightCol[i] * uLights[i].w / (1.0 + dot(d, d) * 0.15); }
  return s;
}
`;
const TRACE_VS = /* glsl */`
attribute float aDist; attribute float aSide; attribute vec4 aI1; attribute vec4 aI2; attribute vec4 aI3;
varying float vDist; varying float vSide; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
void main() {
  vDist = aDist; vSide = aSide; vI1 = aI1; vI2 = aI2; vI3 = aI3;
  vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
  vec4 mv = viewMatrix * w; vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const TRACE_FS = /* glsl */`
${COMMON}
uniform vec3 uCopper; uniform vec3 uGap;
varying float vDist; varying float vSide; varying vec4 vI1; varying vec4 vI2; varying vec4 vI3; varying vec3 vW; varying float vDepth;
void main() {
  if (vDist > vI2.z && vDist < vI2.w) discard;               // a series resistor sits here
  float a = abs(vSide), aa = fwidth(vSide) * 1.5 + 1e-4;
  float alpha = 1.0 - smoothstep(1.0 - aa, 1.0, a);
  float cu = 1.0 - smoothstep(vI3.x - aa, vI3.x, a);          // copper inside, a clearance ring outside
  vec3 base = mix(uGap, uCopper * (0.62 + 0.38 * (1.0 - a / vI3.x)), cu);
  base += lightAt(vW) * 0.06 * cu;
  float len = vI1.x, speed = vI1.y;
  float u = speed > 0.0 ? vDist : len - vDist;
  float x = mod(uTime * abs(speed) + vI3.y - u, vI2.x);       // distance behind the pulse head
  float trail = exp(-x / vI2.y), head = exp(-x * 2.4);
  float dp = distance(vW.xz, uPointer.xz), near = exp(-dp * dp / 45.0) * uPointerOn;
  float df = distance(vW.xz, uFocus.xz), focus = exp(-df * df / (uFocusR * uFocusR));
  float act = max(activity(vI1.z, vI3.z), max(focus * 0.85, near));
  vec3 c = kindColor(vI1.w);
  vec3 glow = c * (trail * 0.85 + head * 4.0) * vI3.w * act * (0.7 + 0.45 * focus + 1.3 * near);
  glow += c * waveRing(vW) * 3.2;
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
function buildScene(L, renderer, uniforms) {
  const scene = new THREE.Scene();
  const voidCol = new THREE.Color('#07080D');
  scene.background = voidCol;
  scene.fog = new THREE.FogExp2(voidCol, uniforms.uFogDensity.value);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.24;
  pmrem.dispose();
  scene.add(new THREE.HemisphereLight(0x7088c0, 0x040508, 0.5));
  const sun = new THREE.DirectionalLight(0xcad8ff, 0.9); sun.position.set(-40, 90, 70); scene.add(sun);

  /* the board itself: solder mask on top, FR-4 at the edges */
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

  /* copper pours under the mask */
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

  /* traces */
  const traceGeo = ribbons(L.traces.map(t => ({ pts: t.pts, half: t.w / 2 + 0.13, t })), 0.02, {
    attrs: [['aDist', 1], ['aSide', 1], ['aI1', 4], ['aI2', 4], ['aI3', 4]],
    fill(item, dist, [D, S, I1, I2, I3]) {
      const t = item.t, ratio = (t.w / 2) / (t.w / 2 + 0.13);
      D.push(dist, dist); S.push(1, -1);
      for (let n = 0; n < 2; n++) {
        I1.push(t.len, t.speed, t.seed, t.kind); I2.push(t.period, t.trail, t.cut[0], t.cut[1]); I3.push(ratio, t.phase, t.burst, t.gain);
      }
    },
  });
  const traceMat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, uCopper: { value: new THREE.Color(0x1a2a36) }, uGap: { value: new THREE.Color(0x07090f) } },
    vertexShader: TRACE_VS, fragmentShader: TRACE_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const traces = new THREE.Mesh(traceGeo, traceMat); traces.renderOrder = 1; scene.add(traces);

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

  /* silkscreen: outlines and text */
  const silkTone = new THREE.Color(0x8d95ad);
  {
    const m = new THREE.Mesh(ribbons(L.silk, 0.045), new THREE.MeshBasicMaterial({ color: silkTone, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
    m.renderOrder = 3; scene.add(m);
  }
  {
    const { tex, items } = buildAtlas(L.labels);
    const tones = { silk: new THREE.Color(0x9aa2ba), mark: new THREE.Color(0x3a3f4d), logo: new THREE.Color(1.6, 1.6, 1.6) };
    const P = [], UV = [], C = [], idx = [];
    L.labels.forEach((l, n) => {
      const it = items.get(l.style + '|' + l.text);
      const h = l.style === 'logo' ? l.cap : l.cap * it.h / (FONTS[l.style].px * 0.7), w = h * it.aspect;
      const cx = l.align === 'left' ? l.x + w / 2 : l.align === 'right' ? l.x - w / 2 : l.x;
      // text reads from the camera: its top points away from the viewer (-z)
      const corners = [[cx - w / 2, l.z + h / 2, it.u0, it.v0], [cx + w / 2, l.z + h / 2, it.u1, it.v0], [cx + w / 2, l.z - h / 2, it.u1, it.v1], [cx - w / 2, l.z - h / 2, it.u0, it.v1]];
      const tone = tones[l.tone];
      for (const [x, z, u, v] of corners) { P.push(x, l.y, z); UV.push(u, v); C.push(tone.r, tone.g, tone.b); }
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
  const M = new THREE.Matrix4(), Cc = new THREE.Color();
  const mat = {
    epoxy: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0 }),
    tin: new THREE.MeshStandardMaterial({ color: 0xc8ccd6, roughness: 0.3, metalness: 1 }),
    gold: new THREE.MeshStandardMaterial({ color: 0xc9a456, roughness: 0.38, metalness: 1, envMapIntensity: 0.6 }),
    steel: new THREE.MeshStandardMaterial({ color: 0x9aa1ae, roughness: 0.36, metalness: 1, envMapIntensity: 0.55 }),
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
  instanced(L.pads, flat, mat.gold, (b, i, m) => m.setMatrixAt(i, M.makeScale(b.sx, 1, b.sz).setPosition(b.x, 0.035, b.z)));
  instanced(L.pins, unitBox, mat.tin, (b, i, m) => m.setMatrixAt(i, M.makeScale(b.sx, b.sy, b.sz).setPosition(b.x, b.y - b.sy / 2, b.z)));
  instanced(L.bodies, new RoundedBoxGeometry(1, 1, 1, 2, 0.06).translate(0, 0.5, 0), mat.epoxy, (b, i, m) => {
    m.setMatrixAt(i, M.makeScale(b.sx, b.sy, b.sz).setPosition(b.x, 0, b.z)); m.setColorAt(i, Cc.set(b.color));
  });
  // passives: a body and two tinned end caps
  instanced(L.passives, unitBox, mat.epoxy, (p, i, m) => {
    const sx = p.alongX ? p.len * 0.62 : p.wid, sz = p.alongX ? p.wid : p.len * 0.62;
    m.setMatrixAt(i, M.makeScale(sx, p.h, sz).setPosition(p.x, 0.04, p.z)); m.setColorAt(i, Cc.set(p.kind === 'C' ? 0x8a7050 : 0x15171d));
  });
  const caps = L.passives.flatMap(p => [-1, 1].map(s => ({ ...p, s })));
  instanced(caps, unitBox, mat.tin, (p, i, m) => {
    const e = p.len * 0.19, o = p.len / 2 - e / 2;
    m.setMatrixAt(i, M.makeScale(p.alongX ? e : p.wid * 1.02, p.h * 1.02, p.alongX ? p.wid * 1.02 : e).setPosition(p.x + (p.alongX ? p.s * o : 0), 0.04, p.z + (p.alongX ? 0 : p.s * o)));
  });
  instanced(L.posts, unitBox, mat.gold, (p, i, m) => m.setMatrixAt(i, M.makeScale(0.64, 8.6, 0.64).setPosition(p.x, 0, p.z)));
  // soft contact shadows under everything that stands on the board
  {
    const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, 64, 64); x.shadowColor = '#fff'; x.shadowBlur = 12; x.fillStyle = '#fff'; x.fillRect(19, 19, 26, 26);
    const tex = new THREE.CanvasTexture(c);
    const sm = new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: tex, transparent: true, opacity: 0.85, depthWrite: false });
    const m = instanced(L.shadows, flat, sm, (s, i, mm) => mm.setMatrixAt(i, M.makeScale(s.sx * 1.35, 1, s.sz * 1.35).setPosition(s.x, 0.042, s.z)));
    if (m) m.renderOrder = 5;
  }

  const leds = [];
  for (const p of L.parts) {
    const g = new THREE.Group(); g.position.set(p.x, 0, p.z); scene.add(g);
    const add = (geo, m, x, y, z) => { const mesh = new THREE.Mesh(geo, m); mesh.position.set(x, y, z); g.add(mesh); return mesh; };
    if (p.type === 'inductor') add(new RoundedBoxGeometry(p.w, p.h, p.d, 3, 0.9), mat.ferrite, 0, p.h / 2 + 0.04, 0);
    if (p.type === 'ecap') {
      add(new THREE.BoxGeometry(p.r * 2 + 0.5, 0.5, p.r * 2 + 0.5), mat.plastic, 0, 0.29, 0);
      add(new THREE.CylinderGeometry(p.r, p.r, p.h, 48), mat.steel, 0, p.h / 2 + 0.5, 0);
      const mark = add(new THREE.CircleGeometry(p.r * 0.97, 40, Math.PI * 0.62, Math.PI * 0.76), new THREE.MeshStandardMaterial({ color: 0x14182a, roughness: 0.5 }), 0, p.h + 0.51, 0);
      mark.rotation.x = -Math.PI / 2;
      for (const a of [0, Math.PI / 2]) { const k = add(new THREE.BoxGeometry(p.r * 1.3, 0.04, 0.09), mat.hole, 0, p.h + 0.52, 0); k.rotation.y = a + Math.PI / 4; }
    }
    if (p.type === 'dpak') {
      add(new RoundedBoxGeometry(p.w, 2.3, p.d * 0.72, 2, 0.12), mat.epoxy.clone(), 0, 1.19, 0.6).material.color.set(0x121419);
      add(new THREE.BoxGeometry(p.w * 0.82, 0.5, p.d * 0.42), mat.tin, 0, 0.29, -p.d * 0.36);
      for (const dx of [-2.28, 2.28]) add(new THREE.BoxGeometry(0.75, 0.4, 2.0), mat.tin, dx, 0.24, p.d * 0.5 + 0.2);
    }
    if (p.type === 'slot') {
      add(new THREE.BoxGeometry(p.w, p.h, p.d), mat.plastic, 0, p.h / 2 + 0.04, 0);
      add(new THREE.BoxGeometry(p.w - 4, 0.06, 1.0), mat.hole, 0, p.h + 0.08, 0);
      for (const dx of [-1, 1]) add(new THREE.BoxGeometry(2.2, p.h + 1.2, p.d + 0.8), mat.plastic, dx * (p.w / 2 + 0.6), (p.h + 1.2) / 2 + 0.04, 0);
    }
    if (p.type === 'header') add(new THREE.BoxGeometry(p.n * p.pitch, 2.5, 5.08), mat.plastic, 0, 1.29, 0);
    if (p.type === 'usbc') {
      add(new RoundedBoxGeometry(8.94, 3.26, 7.35, 3, 1.1), mat.steel, 0, 1.67, 0);
      add(new RoundedBoxGeometry(7.0, 1.9, 0.3, 2, 0.5), mat.hole, 0, 1.67, -3.62);
    }
    if (p.type === 'xtal') {
      add(new THREE.BoxGeometry(11.4, 0.6, 4.8), mat.plastic, 0, 0.34, 0);
      add(new RoundedBoxGeometry(10.4, 2.9, 4.0, 3, 1.4), mat.steel, 0, 2.08, 0);
    }
  }
  // the gold under the power transistors and the regulator tab
  for (const p of L.parts.filter(q => q.type === 'dpak')) {
    const pad = new THREE.Mesh(flat, mat.gold); pad.scale.set(p.w * 0.9, 1, p.d * 0.55); pad.position.set(p.x, 0.034, p.z - p.d * 0.3); scene.add(pad);
  }
  for (const l of L.leds) {
    const m = new THREE.MeshStandardMaterial({ color: 0x1a2a22, emissive: 0x3bffa8, emissiveIntensity: 0.2, roughness: 0.35 });
    const body = new THREE.Mesh(new RoundedBoxGeometry(1.25, 0.8, 1.5, 2, 0.12), m); body.position.set(l.x, 0.44, l.z); scene.add(body);
    for (const s of [-1, 1]) { const c = new THREE.Mesh(unitBox, mat.tin); c.scale.set(1.27, 0.82, 0.3); c.position.set(l.x, 0.04, l.z + s * 0.85); scene.add(c); }
    leds.push({ ...l, m });
  }
  return { scene, leds };
}

/* ------------------------------------------------------------------ main */
async function fontsReady() {
  if (!document.fonts) return;
  const want = ['500 40px "IBM Plex Mono"', '700 72px "Chakra Petch"', '600 64px "Chakra Petch"'];
  await Promise.race([Promise.all(want.map(f => document.fonts.load(f))).catch(() => {}), new Promise(r => setTimeout(r, 2500))]);
}

async function start() {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  } catch (e) {
    return;   // no WebGL: the CSS background stays
  }
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  const hint = document.querySelector('.board-window .hint');
  if (hint && coarse) hint.textContent = 'Tap the board to send a pulse';

  await fontsReady();
  const small = Math.min(innerWidth, innerHeight) < 700 || coarse;
  const L = buildLayout(small ? { ics: 26, passives: 260, filler: 2200 } : { ics: 40, passives: 420, filler: 4200 });

  const palette = [new THREE.Color('#19E6F0'), new THREE.Color('#3BFFA8'), new THREE.Color('#FF2E88').multiplyScalar(1.7), new THREE.Color('#BFD3FF')];
  const uniforms = {
    uTime: { value: 0 }, uColors: { value: palette },
    uFocus: { value: new THREE.Vector3() }, uFocusR: { value: 36 },
    uPointer: { value: new THREE.Vector3(0, 0, 1e4) }, uPointerOn: { value: 0 },
    uWave: { value: new THREE.Vector4(0, 0, 0, -100) },
    uBoot: { value: reduceMotion ? 100 : 0 }, uBootAt: { value: new THREE.Vector3() },
    uFogColor: { value: new THREE.Color('#07080D') }, uFogDensity: { value: TOP ? 0.0001 : 0.0085 },
    uLights: { value: Array.from({ length: 5 }, () => new THREE.Vector4()) },
    uLightCol: { value: Array.from({ length: 5 }, () => new THREE.Color()) },
  };
  const { scene, leds } = buildScene(L, renderer, uniforms);

  /* lights that travel with the big pulses, and one that follows the pointer */
  const travellers = L.lit.map(t => {
    const light = new THREE.PointLight(palette[t.kind].clone().multiplyScalar(t.kind === 2 ? 1 / 1.7 : 1), 0, 0, 2);
    scene.add(light);
    const cum = [0]; for (let i = 1; i < t.pts.length; i++) cum.push(cum[i - 1] + Math.hypot(t.pts[i][0] - t.pts[i - 1][0], t.pts[i][1] - t.pts[i - 1][1]));
    return { t, light, cum };
  });
  const probe = new THREE.PointLight(palette[0], 0, 0, 2); scene.add(probe);
  const at = (tr, d, out) => {
    const { pts } = tr.t, { cum } = tr;
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const f = clamp((d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), 0, 1);
    out.set(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, 2.6, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f);
  };

  /* camera */
  const camera = new THREE.PerspectiveCamera(36, 1, 0.5, 900);
  const top = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 1000);
  top.position.set(0, 500, (B.z0 + B.z1) / 2); top.up.set(0, 0, -1); top.lookAt(0, 0, (B.z0 + B.z1) / 2);

  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, samples: 4 }));
  const renderPass = new RenderPass(scene, TOP ? top : camera);
  const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.9, 0.55, 0.72);
  composer.addPass(renderPass); composer.addPass(bloom); composer.addPass(new OutputPass());

  const stopsEls = [...document.querySelectorAll('[data-board]')].filter(el => STOPS[el.dataset.board]);
  const heroWin = document.querySelector('.board-window');
  let posCurve, tgtCurve, anchors = [0], W = 1, H = 1, dprCap = Math.min(devicePixelRatio || 1, small ? 1.3 : 1.6), dpr = dprCap;

  function measure() {
    const vh = innerHeight, max = document.documentElement.scrollHeight - vh;
    // Sections near the end may never reach the reading line, so give each one its own stretch before the end.
    const n = stopsEls.length, gap = Math.min(vh * 0.3, max / (n + 1));
    anchors = stopsEls.map((el, i) => i === 0 ? 0 : clamp(el.getBoundingClientRect().top + scrollY - vh * 0.38, 0, max - (n - 1 - i) * gap));
    for (let i = 1; i < n; i++) anchors[i] = Math.max(anchors[i], anchors[i - 1] + 1);
  }
  function curves() {
    const aspect = W / H, far = aspect < 1 ? 1 + (1 - aspect) * 1.1 : 1;
    const pos = [], tgt = [];
    for (const el of stopsEls) {
      const s = STOPS[el.dataset.board];
      tgt.push(new THREE.Vector3(...s.f));
      pos.push(new THREE.Vector3(s.f[0] + s.c[0] * far, s.f[1] + s.c[1] * far, s.f[2] + s.c[2] * far));
    }
    if (pos.length < 2) { pos.push(pos[0].clone()); tgt.push(tgt[0].clone()); }
    posCurve = new THREE.CatmullRomCurve3(pos, false, 'centripetal');
    tgtCurve = new THREE.CatmullRomCurve3(tgt, false, 'centripetal');
  }
  function size() {
    const w = canvas.clientWidth || innerWidth, h = canvas.clientHeight || innerHeight;
    const cap = Math.sqrt(2.6e6 / (w * h));    // keep the drawing buffer near 2.6 million pixels
    const d = Math.max(0.5, Math.min(dpr, cap));
    if (w === W && h === H && d === renderer.getPixelRatio()) return;
    W = w; H = h;
    renderer.setPixelRatio(d); renderer.setSize(w, h, false);
    composer.setPixelRatio(d); composer.setSize(w, h);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    const span = (B.z1 - B.z0) / 2 + 8, a = w / h;
    Object.assign(top, a > (B.x1 - B.x0 + 16) / (2 * span) ? { top: span, bottom: -span, left: -span * a, right: span * a } : { left: -(B.x1 - B.x0) / 2 - 8, right: (B.x1 - B.x0) / 2 + 8, top: ((B.x1 - B.x0) / 2 + 8) / a, bottom: -((B.x1 - B.x0) / 2 + 8) / a });
    top.updateProjectionMatrix();
    curves(); measure();
  }
  size();
  addEventListener('resize', size);
  new ResizeObserver(measure).observe(document.body);

  function progress() {
    const y = scrollY;
    for (let i = 0; i < anchors.length - 1; i++) {
      if (y < anchors[i + 1]) return i + smooth(0.3, 1, (y - anchors[i]) / (anchors[i + 1] - anchors[i]));
    }
    return anchors.length - 1;
  }

  /* pointer */
  const ndc = new THREE.Vector2(), ray = new THREE.Raycaster(), plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3();
  let pointerIn = false;
  const parallax = { x: 0, y: 0, tx: 0, ty: 0 };
  addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') return;
    pointerIn = true;
    ndc.set(e.clientX / W * 2 - 1, -(e.clientY / H) * 2 + 1);
    parallax.tx = ndc.x; parallax.ty = ndc.y;
  }, { passive: true });
  document.documentElement.addEventListener('mouseleave', () => { pointerIn = false; });
  const boardPoint = (cx, cy) => {
    ray.setFromCamera(new THREE.Vector2(cx / W * 2 - 1, -(cy / H) * 2 + 1), TOP ? top : camera);
    return ray.ray.intersectPlane(plane, hit);
  };
  addEventListener('click', e => {
    if (e.target.closest('a, button, input, select, textarea, label, summary, [contenteditable], .viewer, .picker')) return;
    const sel = getSelection(); if (sel && !sel.isCollapsed) return;
    const p = boardPoint(e.clientX, e.clientY);
    if (p) uniforms.uWave.value.set(p.x, 0, p.z, uniforms.uTime.value);
  });

  /* loop */
  const timeScale = reduceMotion ? 0.3 : 1;
  let last = performance.now(), k = progress(), slow = 0, frames = 0, raf = 0, started = false, lastScrim = -1;
  const P = new THREE.Vector3(), T = new THREE.Vector3(), tmp = new THREE.Vector3();
  posCurve.getPoint(k / Math.max(1, stopsEls.length - 1), P); tgtCurve.getPoint(k / Math.max(1, stopsEls.length - 1), T);
  uniforms.uBootAt.value.copy(T);
  const lightsU = uniforms.uLights.value, lightsC = uniforms.uLightCol.value;

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const t = (uniforms.uTime.value += dt * timeScale);
    if (!reduceMotion) uniforms.uBoot.value += dt;

    // camera: scroll picks the block, damping makes the flight
    const kt = progress();
    k += (kt - k) * (1 - Math.exp(-dt * 2.6));
    const ku = reduceMotion ? Math.round(kt) : k, n = Math.max(1, stopsEls.length - 1);
    posCurve.getPoint(ku / n, P); tgtCurve.getPoint(ku / n, T);
    if (!reduceMotion) {
      parallax.x += (parallax.tx - parallax.x) * (1 - Math.exp(-dt * 2.5));
      parallax.y += (parallax.ty - parallax.y) * (1 - Math.exp(-dt * 2.5));
      P.x += parallax.x * 2.2 + Math.sin(t * 0.17) * 0.9;
      P.y += parallax.y * 1.4 + Math.sin(t * 0.23) * 0.6;
    }
    camera.position.copy(P); camera.lookAt(T);
    uniforms.uFocus.value.copy(T);

    // while the hero is on screen, put U1 in the middle of its window
    const scrim = Math.round(clamp(ku, 0, 1) * 50) / 50;
    if (scrim !== lastScrim) { html.style.setProperty('--scrim', scrim); lastScrim = scrim; }
    const wgt = clamp(1 - ku, 0, 1);
    if (heroWin && wgt > 0.001 && heroWin.offsetParent) {
      const r = heroWin.getBoundingClientRect();
      const ox = (r.left + r.width / 2 - W / 2) * wgt, oy = (r.top + r.height / 2 - H / 2) * wgt;
      camera.setViewOffset(W, H, -ox, -oy, W, H);
    } else if (camera.view && camera.view.enabled) camera.clearViewOffset();

    // pointer probe
    let pOn = 0;
    if (pointerIn && !coarse) {
      ray.setFromCamera(ndc, TOP ? top : camera);
      if (ray.ray.intersectPlane(plane, hit)) { uniforms.uPointer.value.copy(hit); probe.position.set(hit.x, 3.2, hit.z); pOn = 1; }
    }
    uniforms.uPointerOn.value += (pOn - uniforms.uPointerOn.value) * (1 - Math.exp(-dt * 6));
    probe.intensity = 28 * uniforms.uPointerOn.value;
    lightsU[0].set(probe.position.x, probe.position.y, probe.position.z, 4 * uniforms.uPointerOn.value);
    lightsC[0].copy(palette[0]);

    // travelling lights ride the head of each big pulse
    travellers.forEach((tr, i) => {
      const { t: tt } = tr, h = t * Math.abs(tt.speed) + tt.phase, u = ((h % tt.period) + tt.period) % tt.period;
      let I = 0;
      if (u <= tt.len) { at(tr, tt.speed > 0 ? u : tt.len - u, tmp); tr.light.position.copy(tmp); I = smooth(0, 4, u) * smooth(tt.len, tt.len - 6, u); }
      I *= Math.min(1, uniforms.uBoot.value / 2);
      tr.light.intensity = 16 * I;
      if (i < 4) { lightsU[i + 1].set(tmp.x, tmp.y, tmp.z, 2.2 * I); lightsC[i + 1].copy(tr.light.color); }
    });

    // LEDs flash as the pulses on their lanes arrive
    for (const l of leds) {
      const tt = l.t, h = t * Math.abs(tt.speed) + tt.phase, x = (((h - tt.len) % tt.period) + tt.period) % tt.period;
      l.m.emissiveIntensity = 0.25 + 7 * Math.exp(-x / 9);
    }

    composer.render();

    // quality: if frames stay slow, render fewer pixels
    if (++frames > 120) {
      slow = dt > 1 / 40 ? slow + 1 : Math.max(0, slow - 1);
      if (slow > 90 && dpr > 0.6) { dpr = Math.max(0.6, renderer.getPixelRatio() * 0.8); slow = 0; size(); }
    }
    if (!started) { started = true; requestAnimationFrame(() => html.classList.add('board-on')); }
  }
  raf = requestAnimationFrame(frame);

  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); cancelAnimationFrame(raf); html.classList.remove('board-on'); });
}

if (canvas) start().catch(err => { console.warn('[board]', err); html.classList.remove('board-on'); });
