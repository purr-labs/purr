import { AccountChangedError, SignedOutError } from "../account/account.ts";
import { DisposedError, type CurrencyCheck } from "../cache.ts";
import type { PrRef } from "../sessions.ts";

export interface HookController {
  running: boolean;
  pending: { diff: boolean; currency: CurrencyCheck } | null;
}

export interface HookSchedulerDeps {
  onDiff?: (ref: PrRef, stillCurrent: () => boolean) => void | Promise<void>;
  onHotTick?: (ref: PrRef, stillCurrent: () => boolean) => void | Promise<void>;
  log: (message: string) => void;
  /** The PR of `key` as a log line names it. */
  prName: (key: string) => string;
}

export interface HookScheduler {
  schedule: (ref: PrRef, key: string, hadDiff: boolean, currency: CurrencyCheck) => void;
  /** Drops the hook controllers of the PRs `owns` selects (by ref key); absent, of every PR. */
  clear: (owns?: (key: string) => boolean) => void;
}

export const createHookScheduler = (deps: HookSchedulerDeps): HookScheduler => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: bounded coalesced hook controllers per PR
  const hookControllers = new Map<string, HookController>();

  const runHookLoop = async (ref: PrRef, key: string, ctrl: HookController): Promise<void> => {
    try {
      while (ctrl.pending !== null) {
        const job = ctrl.pending;
        ctrl.pending = null;
        const stillCurrent = (): boolean => job.currency.check();
        if (!stillCurrent()) break;
        try {
          if (job.diff && deps.onDiff) {
            if (!stillCurrent()) break;
            await deps.onDiff(ref, stillCurrent);
          }
          if (!stillCurrent()) break;
          if (deps.onHotTick) {
            await deps.onHotTick(ref, stillCurrent);
          }
        } catch (error: unknown) {
          if (
            error instanceof DisposedError ||
            error instanceof AccountChangedError ||
            error instanceof SignedOutError
          ) {
            break;
          }
          deps.log(
            `purr: hook sequence failed for ${deps.prName(key)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      ctrl.running = false;
      if (hookControllers.get(key) === ctrl) {
        if (ctrl.pending === null) {
          hookControllers.delete(key);
        } else {
          ctrl.running = true;
          void runHookLoop(ref, key, ctrl);
        }
      }
    }
  };

  return {
    schedule: (ref, key, hadDiff, currency) => {
      let controller = hookControllers.get(key);
      if (!controller) {
        controller = { running: false, pending: null };
        hookControllers.set(key, controller);
      }
      if (controller.pending) {
        controller.pending.diff = controller.pending.diff || hadDiff;
        controller.pending.currency = currency;
      } else {
        controller.pending = { diff: hadDiff, currency };
      }
      if (!controller.running) {
        controller.running = true;
        void runHookLoop(ref, key, controller);
      }
    },
    clear: (owns = () => true) => {
      for (const key of hookControllers.keys()) if (owns(key)) hookControllers.delete(key);
    },
  };
};
