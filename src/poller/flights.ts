import { AccountChangedError } from "../account/account.ts";
import { DisposedError, type CurrencyCheck } from "../cache.ts";

export interface Flight<T> {
  promise: Promise<T>;
  cancel: (err: Error) => void;
  startedAt: number;
}

export interface FlightDeps {
  /** The flight's currency, captured at its start: a PR's own, or an account-level one (a batch). */
  capture: () => CurrencyCheck;
  isDisposed: () => boolean;
  now: () => number;
}

export function startFlight<T>(
  map: Map<string, Flight<T>>,
  key: string,
  run: (currency: CurrencyCheck, isCurrentFlight: () => boolean) => Promise<T>,
  deps: FlightDeps,
): Promise<T> {
  if (deps.isDisposed()) {
    return Promise.reject(new DisposedError("poller disposed"));
  }
  const currency = deps.capture();
  const current = deps.now();
  const { promise: cancelPromise, reject: cancelReject } = Promise.withResolvers<T>();
  cancelPromise.catch(() => {});

  let flight!: Flight<T>;
  const isCurrentFlight = (): boolean => currency.check() && map.get(key) === flight;

  const runPromise = (async () => {
    try {
      const result = await run(currency, isCurrentFlight);
      if (!currency.check()) {
        const err = deps.isDisposed()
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
