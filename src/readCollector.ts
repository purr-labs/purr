// Read collector for tracking whether answers carrying review state are complete (spec §2.3).
import { AsyncLocalStorage } from "node:async_hooks";

export interface ReadCollector {
  incomplete: boolean;
}

const currentCollector = new AsyncLocalStorage<ReadCollector>();

export const createReadCollector = (): ReadCollector => ({ incomplete: false });

export const withReadCollector = <T>(collector: ReadCollector, fn: () => Promise<T>): Promise<T> =>
  currentCollector.run(collector, fn);

export const recordReadIncomplete = (): void => {
  const store = currentCollector.getStore();
  if (store) store.incomplete = true;
};
