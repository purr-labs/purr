// A purr server in its own process, for the multi-process merge tests
// (async-merge spec §3.6). Started by `test/mergeMultiProcess.test.ts` with:
//
//   argv: <mode> <barrierDir> <clockOffsetMs>
//
// `--pause-submitted` lets the claim publish and then holds `submitted.json`
// forever, so the test can kill the process between the two. Any other mode
// publishes normally. Prints `PORT=<n>` once listening.

import { existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { startServer } from "../../src/server.ts";

const [mode = "", barrier = "", offsetArg = "0"] = process.argv.slice(2);
const offset = Number(offsetArg);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `ready()` holds, failing after 20s so a broken fixture ends the test. */
const until = async (ready: () => boolean): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`barrier timed out in ${barrier}`);
    // oxlint-disable-next-line no-await-in-loop -- polling a file barrier
    await sleep(10);
  }
};

const beforePublish = async (_tmp: string, finalPath: string): Promise<void> => {
  const name = basename(finalPath);
  if (mode === "--pause-submitted" && name === "submitted.json") {
    writeFileSync(join(barrier, `paused-${process.pid}`), "");
    await until(() => existsSync(join(barrier, "never")));
  }
};

const server = await startServer({
  initial: null,
  port: 0,
  open: false,
  now: () => Date.now() + offset,
  sleep: async () => {},
  mergeOpStoreOptions: { beforePublish },
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`PORT=${address.port}\n`);
