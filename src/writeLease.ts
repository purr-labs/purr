import type { GitHub } from "./github.ts";
import { AccountUnconfirmedError } from "./githubTransport.ts";
import {
  AccountChangedError,
  isSamePrincipal,
  type Account,
  type Lease,
  type Principal,
} from "./account/account.ts";

const UNCONFIRMED_COPY =
  "purr hasn't been told to post as this GitHub CLI account yet. Confirm it in purr's Settings (web or desktop app), then try again.";

/**
 * Acquires a fresh writable lease from `account`, verifies that its principal matches
 * `intentOwner` (if one was supplied), and runs `fn` with a client pinned to that lease.
 *
 * When `intentOwner` is `null`, no intent-owner comparison is performed: the operation
 * runs under the freshly acquired writable lease's principal (used for outbox replay and
 * legacy draft migration).
 *
 * Background writes wait rather than fail (spec §13): while the account is unverified, for
 * `whenWritable()`; while the signed-in identity is unconfirmed, for `whenConfirmed()`. Both
 * are re-checked after every wait, in either order. A confirmation wait pins the owner to the
 * identity that was waiting, so another identity confirmed later never inherits the write.
 * A write for another identity than the signed-in one is skipped without waiting.
 * With `confirmation: "refuse"` (an explicit command with no way to confirm, such as
 * `purr sync`), an unconfirmed identity throws `AccountUnconfirmedError` instead of waiting.
 * A rejected wait (sign-out, identity change) returns `undefined`.
 * If the lease is not writable, has no principal, or its principal does not match the owner,
 * the operation is safely skipped (returns `undefined`).
 * If an `AccountChangedError` occurs during execution, it is caught and returns `undefined`.
 */
export const withWriteLease = async <T>(
  account: Account,
  rootGithub: GitHub,
  intentOwner: Principal | null,
  fn: (gh: GitHub, lease: Lease) => Promise<T>,
  opts?: { confirmation?: "wait" | "refuse" },
): Promise<T | undefined> => {
  let owner = intentOwner;
  for (;;) {
    const state = account.state();
    if (state.kind === "signed-in" && !account.confirmed()) {
      if (owner !== null && !isSamePrincipal(owner, state.principal)) return undefined;
      if (opts?.confirmation === "refuse") throw new AccountUnconfirmedError(UNCONFIRMED_COPY);
      owner = state.principal;
    }
    try {
      if (state.kind === "unverified") {
        await account.whenWritable();
      } else if (state.kind === "signed-in" && !account.confirmed()) {
        await account.whenConfirmed();
      } else {
        break;
      }
    } catch {
      return undefined;
    }
  }
  let lease: Lease;
  try {
    lease = await account.lease();
  } catch {
    return undefined;
  }
  if (!lease.writable || !lease.principal) return undefined;
  if (owner !== null && !isSamePrincipal(lease.principal, owner)) {
    return undefined;
  }
  const client = rootGithub.withLease(lease);
  try {
    return await fn(client, lease);
  } catch (err) {
    if (err instanceof AccountChangedError) {
      return undefined;
    }
    throw err;
  }
};
