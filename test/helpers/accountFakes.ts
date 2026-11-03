import type { Principal } from "../../src/account/account.ts";
import type { FingerprintStore } from "../../src/account/fingerprints.ts";
import type { SecretStore } from "../../src/account/secrets.ts";

export function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

export function createInMemorySecretStore(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();
  return {
    kind: "keychain",
    data,
    allowAgain(): void {},
    async get(name: string): Promise<string | null> {
      return data.get(name) ?? null;
    },
    async set(name: string, value: string): Promise<void> {
      data.set(name, value);
    },
    async delete(name: string): Promise<void> {
      data.delete(name);
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = queue.then(fn, fn);
      queue = next.then(
        () => {},
        () => {},
      );
      return next;
    },
  };
}

export interface FakeTimerController {
  now: () => number;
  advance: (ms: number) => Promise<void>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createFakeTimerController(initialTime = 1_000_000): FakeTimerController {
  let currentTime = initialTime;
  const waiters: {
    until: number;
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
  }[] = [];

  const now = (): number => currentTime;

  const advance = async (ms: number): Promise<void> => {
    currentTime += ms;
    const ready = waiters.filter((w) => w.until <= currentTime);
    for (const w of ready) {
      const idx = waiters.indexOf(w);
      if (idx !== -1) waiters.splice(idx, 1);
      w.resolve();
    }
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };

  const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((resolve, reject) => {
      const entry = { until: currentTime + ms, resolve, reject, signal };
      waiters.push(entry);
      signal?.addEventListener(
        "abort",
        () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  };

  return { now, advance, sleep };
}
