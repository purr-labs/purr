// The secret purr opens its page with (`PAGE_SECRET_PARAM`), by which the server knows the page is
// one of its own. Kept in localStorage, which belongs to this address: a reload and another tab
// have it, and the next purr, on another port or with another secret, brings its own. Not UI
// state: the server gives that to whoever asks, which this is there to tell apart.
import { PAGE_SECRET_PARAM } from "@purr/api-types";

const STORED = "purr.page";

const CARRIED = new RegExp(`(?:^|&)${PAGE_SECRET_PARAM}=([^&]*)`);

/** As the server makes them (`createPageSecret`): anything else would only be refused. */
const isSecret = (text: string): boolean => /^[\w-]{43}$/.test(text);

/** Moves the secret out of the page's address, if it is there, and leaves the rest as it was. */
export const takePageSecret = (): void => {
  const hash = location.hash.slice(1);
  const [carried, secret = ""] = CARRIED.exec(hash) ?? [];
  if (carried === undefined) return;
  try {
    // oxlint-disable-next-line purr/shortcut-discipline -- the server must not hold it for anyone to read
    if (isSecret(secret)) localStorage.setItem(STORED, secret);
  } catch {
    // Storage is blocked: the page works as one purr did not open.
  }
  const rest = hash.replace(carried, "").replace(/^&/, "");
  history.replaceState(
    history.state,
    "",
    `${location.pathname}${location.search}${rest === "" ? "" : `#${rest}`}`,
  );
};

/** The secret this page was opened with; null when purr did not open it. */
export const pageSecret = (): string | null => {
  try {
    // oxlint-disable-next-line purr/shortcut-discipline -- the server must not hold it for anyone to read
    const stored = localStorage.getItem(STORED);
    return stored !== null && isSecret(stored) ? stored : null;
  } catch {
    return null;
  }
};
