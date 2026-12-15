// A second process for the ui-state import race: says "ready", spins until the start file
// exists (so both processes leave the barrier together), loads the store with its own import
// clock, and prints what it loaded.
import { existsSync } from "node:fs";

import { load } from "../../src/uiState.ts";

const [startFile = "", instance = "", now = "0"] = process.argv.slice(2);
console.log("ready");
const deadline = Date.now() + 20_000;
// A busy wait, not a timer: both processes must leave within microseconds of each other.
while (!existsSync(startFile)) {
  if (Date.now() > deadline) process.exit(2);
}
const state = load(instance, { now: () => Number(now) });
console.log(JSON.stringify(state));
