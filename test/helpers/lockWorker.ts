// A second process for the lock tests (Node or Deno): takes the lock through
// src/prLock.ts and reports on stdout. Modes: "once" (take, report, exit),
// "hold" (take, report, wait for "release" on stdin).
import { tryLock } from "../../src/prLock.ts";

const [path = "", mode = "once"] = process.argv.slice(2);
const lock = await tryLock(path);
console.log(JSON.stringify({ held: lock !== null, pid: process.pid }));
if (lock && mode === "hold") {
  process.stdin.on("data", (data) => {
    if (String(data).trim() === "release") {
      lock.close();
      console.log(JSON.stringify({ released: true }));
    }
  });
  setInterval(() => {}, 1000);
} else {
  lock?.close();
  process.exit(0);
}
