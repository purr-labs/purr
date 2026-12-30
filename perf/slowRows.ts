// TEMPORARY (perf calibration): makes every split and unified row take longer to render,
// or, with `scroll <ms>`, blocks the main thread on every scroll event.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const FILE = "web/src/components/DiffPane.tsx";
if (process.argv[2] === "scroll") {
  appendFileSync(
    "web/src/main.tsx",
    `\nwindow.addEventListener("scroll", () => { const from = performance.now(); while (performance.now() - from < ${Number(process.argv[3])}); }, { capture: true });\n`,
  );
  process.exit();
}
const ms = Number(process.argv[2]);
if (!(ms > 0)) throw new Error("usage: slowRows.ts <ms>");
const source = readFileSync(FILE, "utf8");
let done = 0;
const slowed = source.replace(
  /const (?:SplitRow|UnifiedRow) = memo\([\s\S]*?\): ReactNode \{\n/g,
  (head) => {
    done++;
    return `${head}  const slowFrom = performance.now();\n  while (performance.now() - slowFrom < ${ms});\n`;
  },
);
if (done !== 2) throw new Error(`slowed ${done} components, not 2`);
writeFileSync(FILE, slowed);
