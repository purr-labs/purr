// Generates the kraken loader sprite: web/src/assets/kraken-loader.svg.
//
//   node design/loader/gen-kraken-loader.mjs
//
// The loader is the app icon's tentacle (the 87-mono-ink mark) on a 3.8s loop:
// a few bubbles rise and pop, the arm rides its own S up out of the bottom edge
// while the last one fades, breathes and sways once, then slides back down.
//
// The output is a horizontal strip of FRAMES 32×32 cells, drawn in black on
// transparent. KrakenLoader.tsx uses it as a CSS mask over `currentColor` and
// steps a `transform` through the cells, so playback is compositor-only and
// keeps moving while the main thread is busy. The constants it needs are
// printed at the end; keep KRAKEN_FRAMES / KRAKEN_LOOP_MS / KRAKEN_REST_FRAME / KRAKEN_RISE_MS
// in KrakenLoader.tsx in sync with them (KrakenLoader.test.tsx checks FRAMES
// against the sprite's viewBox).
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../../web/src/assets/kraken-loader.svg");

// ---------------------------------------------------------------- the mark
// Centerline of the 87-mono-ink tentacle as cubic segments with their widths
// (32-unit space), base below the bottom edge, tip curling right at the top.
const KRAKEN = [
  ["M13 35 C 12 30.5, 10 27.5, 12.5 24", 8.6],
  ["M12.5 24 C 15 20.5, 20.5 20, 20 16", 6.6],
  ["M20 16 C 19.5 12.5, 13 12.8, 13 9.5", 4.8],
  ["M13 9.5 C 13 5.6, 16.2 3.4, 20.2 4.4", 3.1],
  ["M20.2 4.4 C 22.6 5, 23.8 6.8, 23.4 8.8", 1.9],
];
const LW = 1.8; // outline weight
const RING_LW = 1.3; // sucker rings
const BUBBLE_LW = 1.1;

// Sample the centerline into points carrying half-width `hw` and arc length.
function sample(segs, { tip = 0.5, N = 36 } = {}) {
  const pts = segs.map(([d, w]) => {
    const n = d.match(/-?[\d.]+/g).map(Number);
    return { p: [0, 2, 4, 6].map((i) => [n[i], n[i + 1]]), w };
  });
  const out = [];
  let arc = 0;
  let prev = null;
  pts.forEach(({ p, w }, i) => {
    const w2 = pts[i + 1] ? pts[i + 1].w : tip * 2;
    for (let k = i === 0 ? 0 : 1; k <= N; k++) {
      const t = k / N;
      const mt = 1 - t;
      const b = (a) =>
        mt ** 3 * p[0][a] + 3 * mt * mt * t * p[1][a] + 3 * mt * t * t * p[2][a] + t ** 3 * p[3][a];
      const x = b(0);
      const y = b(1);
      if (prev) arc += Math.hypot(x - prev[0], y - prev[1]);
      prev = [x, y];
      out.push({ x, y, hw: (w + (w2 - w) * t) / 2, arc });
    }
  });
  return out;
}

const REST = sample(KRAKEN);
const LEN = REST.at(-1).arc;

function withNormals(P) {
  return P.map((p, i) => {
    const a = P[Math.max(0, i - 1)];
    const b = P[Math.min(P.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l = Math.hypot(dx, dy) || 1;
    return { ...p, nx: -dy / l, ny: dx / l };
  });
}

// Suckers: rings where the arm is wide, dots further up. Placed once on the
// rest pose by index, so they ride along with the arm as it moves.
const MARKS = (() => {
  const rings = [];
  const dots = [];
  let next = 4.2;
  REST.forEach((c, i) => {
    if (c.arc >= next && c.hw > 1.5) {
      (c.hw >= 2.7 ? rings : dots).push({ i, k: c.hw >= 2.7 ? 0.36 : 0.24 });
      next = c.arc + Math.max(2.8, c.hw * 1.2);
    }
  });
  return { rings, dots };
})();

// ---------------------------------------------------------------- track
// The arm rides a fixed track: a straight run hidden below the frame, then the
// icon's own centerline. The body is a window of arc length LEN sliding along
// it, so whatever is visible always follows the icon's S.
const STEP = 0.25;
const TRACK = [];
{
  const h = Math.atan2(REST[1].y - REST[0].y, REST[1].x - REST[0].x);
  for (let u = LEN + 8; u > 0; u -= STEP)
    TRACK.push({ x: REST[0].x - Math.cos(h) * u, y: REST[0].y - Math.sin(h) * u });
}
const JUNCTION = TRACK.length;
TRACK.push(...REST.map(({ x, y }) => ({ x, y })));
const TARC = [0];
for (let i = 1; i < TRACK.length; i++)
  TARC.push(TARC[i - 1] + Math.hypot(TRACK[i].x - TRACK[i - 1].x, TRACK[i].y - TRACK[i - 1].y));
const D_REST = TARC[JUNCTION]; // offset at which the arm sits exactly in the icon pose
const D_HIDDEN = D_REST - LEN - 1.5; // tip just under the bottom edge

function at(u) {
  u = Math.min(Math.max(u, 0), TARC.at(-1));
  let lo = 0;
  let hi = TARC.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (TARC[mid] <= u) lo = mid;
    else hi = mid;
  }
  const t = (u - TARC[lo]) / (TARC[hi] - TARC[lo] || 1);
  return {
    x: TRACK[lo].x + (TRACK[hi].x - TRACK[lo].x) * t,
    y: TRACK[lo].y + (TRACK[hi].y - TRACK[lo].y) * t,
  };
}

const arm = (d) => withNormals(REST.map((c) => ({ ...at(d + c.arc), hw: c.hw, arc: c.arc })));

// Add off(s) (s = 0 base → 1 tip) to every segment's heading and re-integrate
// from the base: arc length is preserved, so the thin tip bends but never kinks.
function bend(C, off) {
  const P = [{ x: C[0].x, y: C[0].y, hw: C[0].hw, arc: C[0].arc }];
  let { x, y } = P[0];
  for (let i = 1; i < C.length; i++) {
    const a = Math.atan2(C[i].y - C[i - 1].y, C[i].x - C[i - 1].x) + off(C[i].arc / LEN);
    const l = Math.hypot(C[i].x - C[i - 1].x, C[i].y - C[i - 1].y);
    x += Math.cos(a) * l;
    y += Math.sin(a) * l;
    P.push({ x, y, hw: C[i].hw, arc: C[i].arc });
  }
  return withNormals(P);
}

// ---------------------------------------------------------------- timeline
const DUR = 3.8; // s
const FPS = 30;
const FRAMES = Math.round(DUR * FPS);
const ENTRY_X = at(D_REST + 3).x; // where the arm crosses the bottom edge

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const seg = (t, a, b) => clamp01((t - a) / (b - a));
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeOut = (x) => 1 - (1 - x) ** 3;
const easeIn = (x) => x ** 3;

// Seconds. Two bubbles as the arm goes under, one more before it rises; the
// rise starts while that last one is fading, so the tip surfaces as it pops.
const BUBBLES = [
  { at: 3.35, dx: 0.4, r: 1.35, life: 0.9, rise: 14 },
  { at: 3.7, dx: 3.2, r: 1.0, life: 0.8, rise: 12 },
  { at: 0.1, dx: -3.4, r: 1.6, life: 0.78, rise: 15 },
];
const RISE = [0.68, 1.48];
const REST_GESTURE = [1.13, 2.95]; // starts before the arm lands: no still beat
const SINK = [2.95, 3.55];

const offset = (s) =>
  D_HIDDEN + (D_REST - D_HIDDEN) * (easeOut(seg(s, ...RISE)) - easeIn(seg(s, ...SINK)));

function bubbles(s) {
  return BUBBLES.flatMap(({ at: born, dx, r, life, rise }, n) => {
    const p = ((((s - born) % DUR) + DUR) % DUR) / life;
    if (p >= 1) return [];
    const y = 32 + r + 0.5 - rise * (0.55 * p + 0.45 * p * p);
    const x = ENTRY_X + dx + 0.55 * Math.sin(p * 3 * Math.PI + n * 1.7);
    const pop = Math.max(0, (p - 0.82) / 0.18); // swell and fade out at the end
    return [{ x, y, r: r * (1 + 0.5 * pop), opacity: 1 - pop }];
  });
}

function frame(k) {
  const s = (k / FRAMES) * DUR;
  const q = seg(s, ...REST_GESTURE);
  const breath = (1 - Math.cos(2 * Math.PI * q)) / 2; // one slow inhale/exhale
  const lean = Math.sin(2 * Math.PI * q) * Math.sin(Math.PI * q) ** 0.5; // one side-to-side
  const C = arm(offset(s) + 0.6 * breath).map((c) => ({ ...c, hw: c.hw * (1 + 0.07 * breath) }));
  const body = bend(C, (u) => 0.07 * breath * smooth(0.5, 1, u) + 0.11 * lean * u ** 1.2);
  // How far this frame is from the plain icon pose (for picking the still).
  const drift = Math.abs(offset(s) - D_REST) + breath + Math.abs(lean);
  return { body, bubbles: bubbles(s), drift };
}

// ---------------------------------------------------------------- output
// Compact SVG: one decimal (0.1 unit = 0.2px at a 64px loader), relative
// path commands, every other centerline sample.
const n1 = (v) => {
  const s = (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, "");
  return s.replace(/^(-?)0\./, "$1.");
};
const join1 = (nums) =>
  nums.reduce((acc, v) => acc + (v.startsWith("-") || !acc ? v : ` ${v}`), "");

function relPath(points) {
  let d = "";
  let px = 0;
  let py = 0;
  points.forEach(([x, y], i) => {
    const rx = Math.round(x * 10) / 10;
    const ry = Math.round(y * 10) / 10;
    d += i === 0 ? `M${join1([n1(rx), n1(ry)])}` : `l${join1([n1(rx - px), n1(ry - py)])}`;
    px = rx;
    py = ry;
  });
  return `${d}Z`;
}

function outline(C) {
  const thin = C.filter((_, i) => i % 2 === 0 || i === C.length - 1);
  const left = thin.map((c) => [c.x + c.nx * c.hw, c.y + c.ny * c.hw]);
  const right = thin.map((c) => [c.x - c.nx * c.hw, c.y - c.ny * c.hw]);
  return relPath([...left, ...right.toReversed()]);
}

const circle = (x, y, r, extra = "") =>
  `<circle cx="${n1(x)}" cy="${n1(y)}" r="${n1(r)}"${extra}/>`;

const frames = Array.from({ length: FRAMES }, (_, k) => frame(k));
const cells = frames.map(({ body, bubbles: bs }, k) => {
  // Fully below the edge: skip the arm entirely, only bubbles are visible.
  const visible = body.some((c) => c.y - c.hw < 32);
  const armSvg = visible
    ? `<path d="${outline(body)}"/>` +
      MARKS.rings.map(({ i, k: f }) => circle(body[i].x, body[i].y, body[i].hw * f)).join("") +
      MARKS.dots
        .map(({ i, k: f }) =>
          circle(body[i].x, body[i].y, body[i].hw * f, ` fill="#000" stroke="none"`),
        )
        .join("")
    : "";
  const bubbleSvg = bs
    .map((b) => circle(b.x, b.y, b.r, b.opacity < 1 ? ` opacity="${b.opacity.toFixed(2)}"` : ""))
    .join("");
  return `<g transform="translate(${32 * k})"><g clip-path="url(#c)">${armSvg}${bubbleSvg ? `<g stroke-width="${BUBBLE_LW}">${bubbleSvg}</g>` : ""}</g></g>`;
});

// The rings are drawn at RING_LW via a group-wide default below; the outline
// path overrides it with its own weight.
const svg =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${32 * FRAMES} 32" fill="none" stroke="#000" stroke-width="${RING_LW}" stroke-linejoin="round" stroke-linecap="round">` +
  `<style>path{stroke-width:${LW}px}</style>` +
  `<clipPath id="c"><rect width="32" height="32"/></clipPath>` +
  cells.join("") +
  `</svg>\n`;

writeFileSync(OUT, svg);

// A frame where the arm sits exactly in the icon pose: the reduced-motion still.
const restFrame = frames.reduce((best, f, k) => (f.drift < frames[best].drift ? k : best), 0);
console.log(
  `${OUT}\n  ${(svg.length / 1024).toFixed(1)} KiB\n  KRAKEN_FRAMES = ${FRAMES}\n  KRAKEN_LOOP_MS = ${DUR * 1000}\n  KRAKEN_REST_FRAME = ${restFrame}\n  KRAKEN_RISE_MS = ${Math.round(RISE[0] * 1000) - 60} (a beat before the tip surfaces)`,
);
