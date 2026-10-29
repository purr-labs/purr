// Monotonic account-reset epoch for fencing in-flight local git/snapshot reads
// (diff, highlight), session reads, and mutation lifetimes across an account
// reset, because local git query keys and externally seeded bulk responses do
// not carry the account revision. Tab close is fenced by query/mutation removal
// and query identity, not by this epoch.
let currentEpoch = 1;

export const getClientEpoch = (): number => currentEpoch;

export const bumpClientEpoch = (): number => {
  currentEpoch += 1;
  return currentEpoch;
};

export const getEpoch = getClientEpoch;
export const bumpEpoch = bumpClientEpoch;
