// The sessionless state — the PR DASHBOARD (design §3, feedback #18). The
// dashboard IS the landing now: no wordmark, no "No pull request open" line,
// no finder embedded inline above the table — those predate the dashboard,
// from when this page was a single search box with nothing behind it.
//
// The finder itself is never rendered here. It opens as the same `dialog`
// variant used inside a PR — via ⌘K, the window-level tab strip's "+", or the search icon
// in the window-level Toolbar — mounted by `App.tsx` right alongside the
// landing, exactly like it is alongside a PR. `PrBrowser.tsx` is the whole
// body: its toolbar row carries the one shared scope chip (`landingScope.ts`)
// and the involvement filter group; its own local text box (a plain filter
// over rows already fetched) is not a second finder.

import type { ReactNode } from "react";
import { sva } from "styled-system/css";

import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { DemoOfferBanner } from "./DemoOffer.tsx";
import { PrBrowser } from "./PrBrowser.tsx";
import { SessionList } from "./SessionList.tsx";

export const landingRecipe = sva({
  slots: ["scroll", "main"],
  base: {
    scroll: {
      flex: "[1]",
      minHeight: "[0]",
      overflowY: "auto",
      scrollbarGutter: "stable",
      scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
      scrollbarWidth: "thin",
    },
    main: {
      maxWidth: "none",
      width: "[min(1400px, calc(100vw - 64px))]",
      // oxlint-disable-next-line @pandacss/no-margin-properties -- 24px auto-centered dashboard column preserves base.css .landing-browse geometry
      marginTop: "8",
      // oxlint-disable-next-line @pandacss/no-margin-properties -- auto-centered dashboard column preserves base.css .landing-browse geometry
      marginInline: "auto",
      paddingBlock: "0",
      paddingInline: "8",
    },
  },
});

const landingClasses = landingRecipe();

// The `[data-landing-scroll]` wrapper is this view's scroll container. It used to
// scroll the document instead, which is what made #11's shaking possible at
// all; `base.css` clips `html`/`body`/`#root` so no document scrollbar
// can ever appear, and every unbounded region owns its own scrolling. Full
// viewport width (the centered column is `<main>` inside it) so the
// scrollbar lands at the window's right edge, where the page's used to.
export const Landing = (): ReactNode => (
  <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>
    <div data-landing-scroll="" className={landingClasses.scroll}>
      <main className={landingClasses.main}>
        <DemoOfferBanner />
        <SessionList />
        <PrBrowser />
      </main>
    </div>
  </ReadScopeProvider>
);
