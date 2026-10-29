import type { GitHub } from "./github.ts";
import {
  AccountChangedError,
  isSamePrincipal,
  type Account,
  type Lease,
  type Principal,
} from "./account/account.ts";

/**
 * Acquires a fresh writable lease from `account`, verifies that its principal matches
 * `intentOwner` (if one was supplied), and runs `fn` with a client pinned to that lease.
 *
 * When `intentOwner` is `null`, no intent-owner comparison is performed: the operation
 * runs under the freshly acquired writable lease's principal (used for outbox replay and
 * legacy draft migration).
 *
 * If the account is unverified, it waits for `whenWritable()`.
 * If the lease is not writable, has no principal, or its principal does not match `intentOwner`,
 * the operation is safely skipped (returns `undefined`).
 * If an `AccountChangedError` occurs during execution, it is caught and returns `undefined`.
 */
export const withWriteLease = async <T>(
  account: Account,
  rootGithub: GitHub,
  intentOwner: Principal | null,
  fn: (gh: GitHub, lease: Lease) => Promise<T>,
): Promise<T | undefined> => {
  if (account.state().kind === "unverified") {
    try {
      await account.whenWritable();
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
  if (intentOwner !== null && !isSamePrincipal(lease.principal, intentOwner)) {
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
