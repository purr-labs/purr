// TEMPORARY (perf calibration): makes every split and unified row take longer to render.
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "web/src/components/DiffPane.tsx";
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
