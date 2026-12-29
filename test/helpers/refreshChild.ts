// A purr account in a process of its own, for `test/tokenRotation.test.ts`: the settings, the
// credentials (a plaintext file) and the locks are the ones under `root`, shared with the test's
// process. Started with one JSON argument, `RefreshChildOptions`.
//
// With a clock past the stored credential's expiry it refreshes as it loads. The fake token
// endpoint creates `posted`, then answers only once `release` exists: until then the process
// is stopped in the middle of its refresh's network call. Prints one JSON line,
// `RefreshChildReport`, and exits.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GITHUB_ACCESS_TOKEN_URL } from "@purr/constants";
import { createAccount } from "../../src/account/account.ts";
import { createSecretStore } from "../../src/account/secrets.ts";
import { fileSettingsStore } from "../../src/account/settings.ts";
import { createInMemoryFingerprintStore } from "./accountFakes.ts";

export interface RefreshChildOptions {
  root: string;
  /** This process's clock, fixed. */
  now: number;
  /** What the token endpoint answers, as JSON. */
  answer: Record<string, unknown>;
  /** The user it switches to once it has loaded. */
  activate?: string;
}

export interface RefreshChildReport {
  /** The token a request would carry after the refresh, or null when signed out. */
  served: string | null;
  state: string;
  /** How many refreshes were sent. */
  posts: number;
}

/** The files and stores of a purr whose state directory is `root`. */
export const refreshRoot = (root: string) => ({
  settings: fileSettingsStore(join(root, "settings.json")),
  secrets: createSecretStore({
    secrets: null,
    fallbackPath: join(root, "credentials.json"),
    keychainLockPath: join(root, "credentials.lock"),
    isServiceUnavailable: () => true,
  }),
  posted: join(root, "posted"),
  release: join(root, "release"),
});

if (import.meta.main) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test that starts it writes it
  const { root, now, answer, activate } = JSON.parse(
    process.argv[2] ?? "{}",
  ) as RefreshChildOptions;
  const { settings, secrets, posted, release } = refreshRoot(root);
  let posts = 0;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      const token = lease.authorize("https://api.github.com/graphql") ?? "";
      const user = /^tok_u(\d)/.exec(token)?.[1] ?? "1";
      return { id: `U_${user}`, login: `user${user}` };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => now,
    settings,
    secrets,
    clientId: "client_purr",
    fetch: async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== GITHUB_ACCESS_TOKEN_URL) throw new Error("unexpected URL");
      posts++;
      writeFileSync(posted, "");
      while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify(answer));
    },
  });
  await account.ready;
  if (activate !== undefined) await account.activateIdentity(activate);
  const served = await account.lease().then(
    (lease) => lease.authorize("https://api.github.com/graphql"),
    () => null,
  );
  const report: RefreshChildReport = { served, state: account.state().kind, posts };
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exit(0);
}
