// A local change another was published in place of (`publishLocalChange`) is retired, and that
// published record is the only evidence of it: a provider not serving a change now (unavailable,
// say) never retires it. A retired change keeps only what a lookup of its operations reads: its
// provider state's receipts and what it replaced (`pruneLocalChangeState`), and its review
// state's receipts. Its caches and repository, review and provider data, and what was asked about it,
// go once nothing owns it.
// Its directory, receipts and all, goes only once it was retired longer ago than a lookup is
// answered (`RELEASED_OPERATIONS_MAX_AGE_MS`) and newer retired changes of its name number
// `RETIRED_KEPT` at least.

import { existsSync, rmSync } from "node:fs";
import { RELEASED_OPERATIONS_MAX_AGE_MS } from "../../operations.ts";
import { tryLock } from "../../prLock.ts";
import { loadFile, saveFile } from "../../state.ts";
import type { LocalChangeAddress, LocalProviderRegistration } from "../dispatch.ts";
import { localLocator } from "../localLocator.ts";
import { localChangeCachesDir, localChangeFiles } from "./namespace.ts";
import { localReplacements, pruneLocalChangeState, removeStaleStaging } from "./state.ts";

/** How many retired changes of a name keep their directory past the lookup window. */
export const RETIRED_KEPT = 32;

/** How old a staging directory is before it is taken for one a stopped process left. */
const STALE_STAGING_MS = 10 * 60_000;

/**
 * Prunes every retired change of `provider`'s offered names, newest first, skipping one this
 * process owns (`owned`) or another process holds the lock of. `forget` removes what purr keeps of
 * a change elsewhere, by its locator and under its lock. `now` is the time retirements are aged by.
 * Failures are reported and left for the next run.
 */
export const pruneRetiredLocalChanges = async (
  provider: string,
  registration: LocalProviderRegistration,
  owned: (change: LocalChangeAddress) => boolean,
  forget: (locator: string) => void,
  now: () => number = Date.now,
): Promise<void> => {
  const names = new Set(((await registration.offers?.()) ?? []).map((offer) => offer.name));
  for (const name of names) {
    removeStaleStaging(provider, name, STALE_STAGING_MS);
    const retired = [...localReplacements(provider, name)].toSorted(([a], [b]) => b - a);
    for (const [index, [number, { at }]] of retired.entries()) {
      const locator = localLocator({ provider, name, number });
      if (locator === undefined) continue;
      if (owned({ kind: "local", provider, locator, name, number })) continue;
      const answered = at === undefined || now() - at < RELEASED_OPERATIONS_MAX_AGE_MS;
      try {
        const whole = index >= RETIRED_KEPT && !answered;
        await pruneRetired(provider, name, number, whole, () => forget(locator));
      } catch (error) {
        console.error(`purr: ${locator} could not be pruned`, error);
      }
    }
  }
};

/**
 * Retired change `number`, under its lock (none taken: another process holds it, and it stays):
 * its caches and repository removed (this state directory's own: `localChangeDir`), its review
 * and provider state reduced to their receipts, or with `whole` its state directory removed.
 */
const pruneRetired = async (
  provider: string,
  name: string,
  number: number,
  whole: boolean,
  forget: () => void,
): Promise<void> => {
  const files = localChangeFiles(provider, name, number);
  // Never opened here (replaced before anything acquired it): nothing of it to prune.
  if (!existsSync(files.dir)) return;
  const lock = await tryLock(files.lock);
  if (lock === null) return;
  try {
    forget();
    rmSync(localChangeCachesDir(provider, name, number), {
      recursive: true,
      force: true,
    });
    if (whole) {
      rmSync(files.dir, { recursive: true, force: true });
      return;
    }
    if (existsSync(files.state)) {
      const { recentOps } = loadFile(files.state);
      saveFile(files.state, {
        collapsed: [],
        notes: [],
        marks: [],
        acks: [],
        ...(recentOps === undefined ? {} : { recentOps }),
      });
    }
    pruneLocalChangeState(provider, name, number);
  } finally {
    lock.close();
  }
};
