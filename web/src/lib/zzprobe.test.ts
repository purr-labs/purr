import { it } from "vitest";
import { parseDiff } from "../../../src/git.ts";
import { detectMoves } from "../../../src/movedCode.ts";
import { splitPairs } from "./diff.ts";

const fnA = [
  "function parseConfig(text: string): Config {",
  "  const raw = JSON.parse(text);",
  "  validateConfig(raw);",
  "  return normalizeConfig(raw);",
  "}",
];
const fnB = [
  "function formatReport(rows: Row[]): string {",
  "  const header = renderHeader(rows);",
  '  const body = rows.map(renderRow).join("\\n");',
  "  return `${header}\\n${body}`;",
  "}",
];
it("probe", () => {
  const old = ["// config", ...fnA, "", ...fnB, "// end"];
  const now = ["// config", ...fnB, "", ...fnA, "// end"];
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,${old.length} +1,${now.length} @@
 // config
${fnA.map((l) => "-" + l).join("\n")}
-
${fnB.map((l) => "-" + l).join("\n")}
+${fnB.join("\n+")}
+
+${fnA.join("\n+")}
 // end
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);
  process.stderr.write(
    "\n" +
      JSON.stringify(result.moves.map((m) => [m.id, m.kind, m.source, m.target, m.groupId])) +
      "\n",
  );
  const pairs = splitPairs(files[0]!.hunks[0]!.lines);
  process.stderr.write(
    "\n" +
      pairs
        .map(
          (p, i) =>
            `${i}: ${p.left?.type}${p.left?.oldNumber ?? ""} | ${p.right?.type}${p.right?.newNumber ?? ""}`,
        )
        .join("\n") +
      "\n",
  );
});
