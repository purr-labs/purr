// Preloading: a query fetched ahead of the component that will show it.
import {
  QueryObserver,
  type DefaultError,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

import type { QueryDef } from "./define.ts";

/**
 * Fetches `def` and holds it as a component showing it would, until the
 * returned release. A request in flight is then cancelled only when nobody
 * else, shown or preloading, is waiting for it. `onData` is told the answer
 * once, at once when it is already cached.
 */
export const holdAnswer = <TData, TKey extends QueryKey>(
  client: QueryClient,
  def: QueryDef<TData, DefaultError, TKey>,
  onData?: (data: TData) => void,
): (() => void) => {
  const observer = new QueryObserver<TData, DefaultError, TData, TData, TKey>(client, def);
  let told = false;
  const tell = ({ data }: { data: TData | undefined }): void => {
    if (told || data === undefined) return;
    told = true;
    onData?.(data);
  };
  const release = observer.subscribe(tell);
  tell(observer.getCurrentResult());
  return release;
};
