// The sessionless state — the PR DASHBOARD (design §3, feedback #18). The
// dashboard IS the landing now: no wordmark, no "No pull request open" line,
// no finder embedded inline above the table — those predate the dashboard,
// from when this page was a single search box with nothing behind it.
//
// The finder itself is never rendered here. It opens as the same `dialog`
// variant used inside a PR — via ⌘K, the tab strip's "+", or the search icon
// in `PrBrowser`'s own toolbar — mounted by `App.tsx` right alongside the
// landing, exactly like it is alongside a PR. `PrBrowser.tsx` is the whole
// body: its toolbar row carries the one shared scope chip (`landingScope.ts`)
// and the involvement filter group; its own local text box (a plain filter
// over rows already fetched) is not a second finder.

import type { ReactNode } from "react";

import { PrBrowser } from "./PrBrowser.tsx";

export const Landing = (): ReactNode => (
  <main className="landing landing-browse">
    <PrBrowser />
  </main>
);
