#!/usr/bin/env bun
// `bun run demo:validate [scenarioId...]`: checks the demo's scenarios (`demo/`, or
// `PURR_DEMO_DIR`). All of them, or those named, by their directory name (`typescript`,
// `python`, …). Each is loaded (schema, paths, history, every place it names) and validated
// (built twice to the same commits, threads on the change's diff, the fix where the push lands it).
// Then the review workflows each scenario exists to show are run against it, end to end
// (`test/demoWorkflows.test.ts`, narrowed by `PURR_DEMO_SCENARIO`). Exits 1 on any problem.

import { spawn } from "node:child_process";
import {
  demoScenariosDir,
  discoverDemoScenarios,
  type DemoScenario,
} from "../src/providers/demo/scenarios.ts";
import { validateDemoScenario } from "../src/providers/demo/validate.ts";

const wanted = process.argv.slice(2).filter((arg) => arg !== "");
const root = demoScenariosDir();
const { scenarios, problems } = await discoverDemoScenarios(root);

// A named scenario's own problems, or any scenario's when none is named.
const named = (problem: string): boolean =>
  wanted.length === 0 || wanted.some((id) => problem.startsWith(`${id}:`));
const found: string[] = problems.filter(named);
const chosen: DemoScenario[] =
  wanted.length === 0 ? [...scenarios] : scenarios.filter((s) => wanted.includes(s.id));
for (const id of wanted) {
  if (
    !chosen.some((scenario) => scenario.id === id) &&
    !found.some((p) => p.startsWith(`${id}:`))
  ) {
    found.push(
      `${id}: no such scenario in ${root} (found: ${scenarios.map((s) => s.id).join(", ") || "none"})`,
    );
  }
}
if (chosen.length === 0 && found.length === 0) found.push(`${root}: no scenarios`);
for (const scenario of chosen) found.push(...(await validateDemoScenario(scenario)));

for (const scenario of chosen) {
  const own = found.filter((problem) => problem.startsWith(`${scenario.id}:`));
  console.log(`${own.length === 0 ? "ok  " : "FAIL"} ${scenario.id} (${scenario.language})`);
}
if (found.length > 0) {
  console.error(found.map((problem) => `  ${problem}`).join("\n"));
  process.exit(1);
}

// The workflows, for exactly the scenarios checked above.
const code = await new Promise<number>((done) => {
  const child = spawn(process.execPath, ["run", "test", "--", "test/demoWorkflows.test.ts"], {
    stdio: "inherit",
    env: {
      ...process.env,
      PURR_DEMO_DIR: root,
      PURR_DEMO_SCENARIO: chosen.map((s) => s.id).join(","),
    },
  });
  child.on("close", (exit) => done(exit ?? 1));
});
process.exit(code);
