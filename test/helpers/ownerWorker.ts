// A second process for the ownership tests: acquires one PR
// through an owner registry and reports on stdout, then holds it until
// killed or told "release" on stdin. Argv: state dir, owner/repo, number.
import { createPrOwners } from "../../src/prOwners.ts";

const [stateDir = "", repo = "", number = "1"] = process.argv.slice(2);
process.env.PURR_STATE_DIR = stateDir;
const owners = createPrOwners();
try {
  const ledger = await owners.forHost("github.com").acquire(repo, Number(number));
  console.log(JSON.stringify({ held: true, epoch: ledger.epoch }));
  process.stdin.on("data", (data) => {
    if (String(data).trim() !== "release") return;
    void owners.closeAll().then(() => console.log(JSON.stringify({ released: true })));
  });
  setInterval(() => {}, 1000);
} catch (error) {
  console.log(JSON.stringify({ held: false, error: error instanceof Error ? error.message : "" }));
  process.exit(0);
}
