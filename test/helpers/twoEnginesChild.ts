// A purr server of both hosts in a process of its own, for `test/twoEnginesProcess.test.ts`,
// beside the one `startTwoEngines` started: the same directories (from the environment), the same
// origins, its own fake GitHubs with the same accounts. Started with:
//
//   argv: <the first one's root> <the PRs' head> <the first host's name> <the second's>
//
// Prints `PORT=<n>` once listening. Ends when its input does, with 0 only if every request it
// sent carried its own host's token.

import { startServerWith } from "../../src/server.ts";
import { checkTokensOf, engineOn, githubOn, HOSTS } from "./twoEngines.ts";

const [root = "", head = "", ...order] = process.argv.slice(2);
const engines = HOSTS.map((host) => ({ host, gh: githubOn(undefined, host, head) })).toSorted(
  (a, b) => order.indexOf(a.host) - order.indexOf(b.host),
);
const server = await startServerWith({
  port: 0,
  open: false,
  engines: engines.map(({ host, gh }) => engineOn(root, host, gh)),
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`PORT=${address.port}\n`);

process.stdin.resume();
await new Promise((resolve) => process.stdin.once("end", resolve));
await new Promise<void>((resolve) => server.close(() => resolve()));
for (const { host, gh } of engines) checkTokensOf(host, gh);
process.exit(0);
