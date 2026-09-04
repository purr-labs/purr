// The sessionless state — now the PR DASHBOARD (design §3, feedback #18).
// The inline `PrSelector` stays the quick-open box above the table ("the
// finder is the dashboard with the table collapsed"); `PrBrowser` is
// everything below it — filter buttons, refinements, sort, the table
// itself. ⌘K (`variant="dialog"`, mounted elsewhere) remains the compact
// quick-open unaffected by any of this.

import type { ReactNode } from "react";

import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { PrBrowser } from "./PrBrowser.tsx";
import { PrSelector } from "./PrSelector.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";

export const Landing = (): ReactNode => (
  <main className="landing landing-browse">
    <div className="landing-head">
      <h1>purr</h1>
      {/* The dashboard's table and search box are the surfaces most likely to be
          showing stale offline results, and had nothing that said so. */}
      <OfflineIndicator variant="landing" />
      <ThemeToggle />
    </div>
    {/* Kept as a screen-reader-visible status line rather than dropped: it's
        the one-sentence answer to "why am I here" the dashboard's own filter
        groups don't restate, and several existing tests use it as their
        landing-vs-PR-view probe. */}
    <p className="landing-subtitle">No pull request open.</p>
    <PrSelector variant="inline" />
    <PrBrowser />
  </main>
);
