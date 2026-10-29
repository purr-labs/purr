import { AccountChangedError, type Account } from "../account/account.ts";
import {
  captureCurrency,
  DisposedError,
  type CurrencyCheck,
  type CurrencyController,
} from "../cache.ts";

export interface Flight<T> {
  promise: Promise<T>;
  cancel: (err: Error) => void;
  startedAt: number;
}

export interface FlightDeps {
  pollerController: CurrencyController;
  account?: Pick<Account, "generation"> | null;
  now: () => number;
}

export function startFlight<T>(
  map: Map<string, Flight<T>>,
  key: string,
  run: (currency: CurrencyCheck, isCurrentFlight: () => boolean) => Promise<T>,
  deps: FlightDeps,
): Promise<T> {
  if (deps.pollerController.isDisposed?.()) {
    return Promise.reject(new DisposedError("poller disposed"));
  }
  const currency = captureCurrency(deps.pollerController, deps.account);
  const current = deps.now();
  const { promise: cancelPromise, reject: cancelReject } = Promise.withResolvers<T>();
  cancelPromise.catch(() => {});

  let flight!: Flight<T>;
  const isCurrentFlight = (): boolean => currency.check() && map.get(key) === flight;

  const runPromise = (async () => {
    try {
      const result = await run(currency, isCurrentFlight);
      if (!currency.check()) {
        const err = deps.pollerController.isDisposed?.()
          ? new DisposedError("poller disposed")
          : new AccountChangedError("account changed");
        throw err;
      }
      return result;
    } finally {
      if (map.get(key) === flight) {
        map.delete(key);
      }
    }
  })();
  runPromise.catch(() => {});

  const publicPromise = Promise.race([runPromise, cancelPromise]).finally(() => {
    if (map.get(key) === flight) {
      map.delete(key);
    }
  });
  publicPromise.catch(() => {});

  flight = {
    promise: publicPromise,
    cancel: (err: Error) => cancelReject(err),
    startedAt: current,
  };
  map.set(key, flight);

  return publicPromise;
}
