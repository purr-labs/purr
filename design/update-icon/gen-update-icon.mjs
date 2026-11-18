// Generates the update alert's icon: desktop/icons/update.svg and update.png.
//
//   node design/update-icon/gen-update-icon.mjs
//
// The app icon's tentacle (87-mono-ink: ink outline, background fill, rings
// low on the arm, dots higher up) coiled around a lever: it crosses in front of
// the stick, loops behind it, and crosses in front again, tip just past it.
// It sits on the macOS app tile (the same tile, border and padding as
// purr.icns), so the alert reads as purr's own.
//
// The arm and the stick are drawn as ribbons: an ink fill, then a background
// fill inset by the line weight. Pieces of the arm then stack in depth order
// (behind the stick, the stick, in front of it) without seams where they meet.
//
// update.png is rendered with headless Chrome, like the icon kit; the desktop
// shell embeds it (desktop/src/alert.rs).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ICONS = join(dirname(fileURLToPath(import.meta.url)), "../../desktop/icons");
const PNG_SIZE = 512;

const BG = "#0d1117";
const INK = "#f0f6fc";
const BORDER = "#3d444d";
const LW = 1.6; // outline weight, in drawing units (before MARK)

// The drawing is made in a 32-unit square and placed on the tile by MARK.
const MARK = "translate(4.8 4.8) scale(0.70)";
const LEVER = { pivot: [24.5, 29.5], knob: [20.8, 3.6], width: 3.8, knobR: 3 };
const ARM = {
  base: [7, 37], // below the tile's bottom edge
  c1: [6.5, 27],
  lead: 6, // how far below the coil the approach lines up with the stick
  wBase: 9,
  wCoil: 3.5,
  wTip: 1.9,
};
// Coil about the stick's axis: starts `s0` up the stick, rises `pitch` per
// turn, `R` from the axis.
const COIL = { s0: 7, pitch: 7.2, R: 3.6, turns: 1.42 };

const f = (v) => String(Math.round(v * 100) / 100);

function cubic(p, n) {
  return Array.from({ length: n + 1 }, (_, k) => {
    const t = k / n;
    const m = 1 - t;
    const b = (a) =>
      m ** 3 * p[0][a] + 3 * m * m * t * p[1][a] + 3 * m * t * t * p[2][a] + t ** 3 * p[3][a];
    return { x: b(0), y: b(1) };
  });
}

// Arc length and unit normals along a polyline.
function withNormals(points) {
  let arc = 0;
  return points.map((p, i) => {
    if (i) arc += Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { ...p, arc, nx: -(b.y - a.y) / l, ny: (b.x - a.x) / l };
  });
}

function outline(points, grow) {
  const side = (s) =>
    points.map((c) => [c.x + s * c.nx * (c.hw + grow), c.y + s * c.ny * (c.hw + grow)]);
  return [...side(1), ...side(-1).toReversed()]
    .map(([x, y], i) => `${i ? "L" : "M"}${f(x)} ${f(y)}`)
    .join(" ")
    .concat("Z");
}

const ribbon = (points) =>
  `<path d="${outline(points, LW / 2)}" fill="${INK}"/>` +
  `<path d="${outline(
    points.map((p) => ({ ...p, hw: Math.max(0.05, p.hw - LW / 2) })),
    0,
  )}" fill="${BG}"/>`;

const disc = (x, y, r) =>
  `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r + LW / 2)}" fill="${INK}"/>` +
  `<circle cx="${f(x)}" cy="${f(y)}" r="${f(Math.max(0.05, r - LW / 2))}" fill="${BG}"/>`;

function drawing() {
  const [px, py] = LEVER.pivot;
  const [kx, ky] = LEVER.knob;
  const len = Math.hypot(kx - px, ky - py);
  const up = [(kx - px) / len, (ky - py) / len];
  const left = [up[1], -up[0]];

  // The coil, front while sin(θ) > 0.
  const coil = [];
  const steps = 90;
  for (let k = 0; k <= steps; k++) {
    const t = (k / steps) * COIL.turns;
    const th = 2 * Math.PI * t;
    const s = COIL.s0 + COIL.pitch * t;
    const off = COIL.R * Math.cos(th);
    coil.push({
      x: px + up[0] * s + left[0] * off,
      y: py + up[1] * s + left[1] * off,
      front: Math.sin(th) > 0,
    });
  }
  // The approach: up from below the edge to the coil's start, arriving along
  // the stick's left side.
  const c0 = coil[0];
  const approach = cubic(
    [ARM.base, ARM.c1, [c0.x - up[0] * ARM.lead, c0.y - up[1] * ARM.lead], [c0.x, c0.y]],
    60,
  ).map((p) => ({ ...p, front: true }));
  const join0 = approach.length - 1;
  const arm = withNormals([...approach, ...coil.slice(1)]);
  const coilArc = arm[join0].arc;
  const total = arm.at(-1).arc;
  for (const p of arm) {
    if (p.arc <= coilArc) {
      const u = p.arc / coilArc;
      p.hw = (ARM.wBase * (1 - u) + ARM.wCoil * u) / 2;
    } else {
      const u = (p.arc - coilArc) / (total - coilArc);
      p.hw = (ARM.wCoil * (1 - u) + ARM.wTip * u) / 2;
    }
  }

  // Front and back runs of the coil, each overlapping its neighbours by a
  // sample so the stacked ribbons meet without a gap.
  const runs = [];
  for (let i = join0; i < arm.length; i++) {
    const last = runs.at(-1);
    if (last && last.front === arm[i].front) last.to = i;
    else runs.push({ front: arm[i].front, from: Math.max(join0, i - 1), to: i });
  }
  const piece = (r) => ribbon(arm.slice(Math.max(0, r.from - 1), r.to + 2));

  // Suckers on the approach only: the coil is too thin and turns away.
  let marks = "";
  let next = 3.6;
  for (const p of arm.slice(0, join0)) {
    if (p.arc < next || p.hw <= 1.3) continue;
    marks +=
      p.hw >= 2.4
        ? `<circle cx="${f(p.x)}" cy="${f(p.y)}" r="${f(p.hw * 0.36)}" fill="none" stroke="${INK}" stroke-width="1.2"/>`
        : `<circle cx="${f(p.x)}" cy="${f(p.y)}" r="${f(p.hw * 0.24)}" fill="${INK}"/>`;
    next = p.arc + Math.max(2.6, p.hw * 1.2);
  }

  const stick = ribbon(
    withNormals([
      { x: px, y: py },
      { x: kx, y: ky },
    ]).map((p) => ({ ...p, hw: LEVER.width / 2 })),
  );
  const plate =
    `<rect x="${f(px - 5)}" y="${f(py - 0.4)}" width="10" height="4.4" rx="1.6" fill="${BG}" stroke="${INK}" stroke-width="${LW}"/>` +
    disc(px, py, 1.5);
  const tip = arm.at(-1);

  return (
    runs
      .filter((r) => !r.front)
      .map(piece)
      .join("") +
    plate +
    stick +
    disc(kx, ky, LEVER.knobR) +
    ribbon(arm.slice(0, join0 + 2)) +
    marks +
    runs
      .filter((r) => r.front)
      .map(piece)
      .join("") +
    disc(tip.x, tip.y, tip.hw)
  );
}

// The macOS tile of purr.icns: 3.125 units of padding, a 0.5-unit border.
const svg =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">` +
  `<defs><clipPath id="tile"><rect x="3.625" y="3.625" width="24.75" height="24.75" rx="5.29"/></clipPath></defs>` +
  `<rect x="3.125" y="3.125" width="25.75" height="25.75" rx="5.79" fill="${BORDER}"/>` +
  `<rect x="3.625" y="3.625" width="24.75" height="24.75" rx="5.29" fill="${BG}"/>` +
  `<g clip-path="url(#tile)"><g transform="${MARK}">${drawing()}</g></g>` +
  `</svg>\n`;

const svgPath = join(ICONS, "update.svg");
const pngPath = join(ICONS, "update.png");
writeFileSync(svgPath, svg);

const tmp = mkdtempSync(join(tmpdir(), "purr-update-icon-"));
try {
  const html = join(tmp, "render.html");
  writeFileSync(
    html,
    `<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}img{display:block;width:${PNG_SIZE}px;height:${PNG_SIZE}px}</style></head><body><img src="file://${svgPath}"></body></html>`,
  );
  execFileSync(
    "google-chrome",
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--default-background-color=00000000",
      "--force-device-scale-factor=1",
      `--user-data-dir=${join(tmp, "profile")}`,
      `--window-size=${PNG_SIZE},${PNG_SIZE}`,
      `--screenshot=${pngPath}`,
      `file://${html}`,
    ],
    { stdio: "ignore", timeout: 60_000 },
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`${svgPath}\n${pngPath}`);
