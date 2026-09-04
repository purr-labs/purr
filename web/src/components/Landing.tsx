// The sessionless state: the PR selector is the landing page's main UI.
// With an empty query it lists recents (saved sessions + the cwd repo's open
// PRs); typing searches everything gh can see.

import type { ReactNode } from "react";

import { PrSelector } from "./PrSelector.tsx";

export const Landing = (): ReactNode => (
  <main className="landing">
    <h1>purr</h1>
    <p>No pull request open.</p>
    <PrSelector variant="inline" />
  </main>
);
