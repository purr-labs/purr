import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { LucideProvider } from "lucide-react";

// Single canonical CSS entry point: establishes native @layer order,
// imports Dockview + reset/tokens/canvas layers, and injects Panda recipes/utilities.
import "./styles/panda.css";

import { KrakenSplash } from "./components/KrakenLoader.tsx";
import { takePageSecret } from "./lib/pageSecret.ts";
import { installUiStateFlush, loadUiState, setUiStateErrorReporter } from "./lib/uiState.ts";
import { launchQuery } from "./queries/launch.ts";
import { prefetchRememberedScopes } from "./queries/scopes.ts";
import { queryClient } from "./queryClient.ts";

const container = document.getElementById("root");
if (!container) throw new Error("missing element #root");

/**
 * Boot order matters, and it is the reason `App.tsx` and `theme.ts` are imported
 * DYNAMICALLY here rather than at the top of this file:
 *
 *  1. `loadUiState()` fetches the durable UI state (open tabs, where you were,
 *     display prefs — see lib/uiState.ts) and must FINISH first.
 *  2. only then is the store module allowed to evaluate, because it reads those
 *     values in its initialiser. A static import would evaluate it during this
 *     module's own imports, painting defaults and snapping to the restored state
 *     a frame later — the exact flicker this ordering exists to prevent.
 *
 * `index.html`'s inline snippet has already painted the right `data-theme` from
 * the localStorage mirror, so nothing flashes while step 1 is in flight — and
 * the kraken splash fills the window meanwhile instead of a blank page. It
 * touches no store, so it is safe to import statically; App shows the same
 * splash until its route settles, picking up the loop where this one is.
 */
const start = async (): Promise<void> => {
  // Before anything reads the address, and ahead of every other listener: a link followed in a
  // tab that is already open changes only its hash.
  takePageSecret();
  window.addEventListener("hashchange", takePageSecret);
  const root = createRoot(container);
  if (window.location.hash === "#__ui-gallery") {
    const [{ UiGallery }, { initTheme }, { initColorVision }, { initIntralineStyle }] =
      await Promise.all([
        import("./ui/Gallery.tsx"),
        import("./theme.ts"),
        import("./colorVision.ts"),
        import("./intralineStyle.ts"),
      ]);
    initTheme();
    initColorVision();
    initIntralineStyle();
    root.render(
      <StrictMode>
        <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>
          <UiGallery />
        </LucideProvider>
      </StrictMode>,
    );
    return;
  }
  root.render(<KrakenSplash />);
  // Beside the UI state, and nothing waits for it: whose answers are whose is then known as the
  // app first asks, so what it asks is asked once.
  void queryClient.prefetchQuery(launchQuery());
  await loadUiState();
  installUiStateFlush();
  // Beside the app's own code, so that its first list doesn't wait for the chip it is narrowed to.
  prefetchRememberedScopes(queryClient);
  const [
    { App },
    { initTheme },
    { initColorVision },
    { initIntralineStyle },
    { toast },
    { installPrScope },
  ] = await Promise.all([
    import("./App.tsx"),
    import("./theme.ts"),
    import("./colorVision.ts"),
    import("./intralineStyle.ts"),
    import("./store.ts"),
    import("./queries/acting.ts"),
  ]);
  const client = queryClient;
  // Each PR tab acts as its own identity: before anything renders, every PR
  // request and PR-scoped key is scoped to its PR's acting answer.
  installPrScope();
  // A patch the server REJECTS (a value over its size cap, say) would otherwise
  // fail silently forever, and the user would only discover their layout was
  // never saved on the next launch. Reported once per session — see
  // `reportFailure`.
  setUiStateErrorReporter(toast);
  // Applies the persisted/system theme and family attributes before the app
  // renders — see theme.ts and the no-flash inline snippet in index.html,
  // which sets `data-theme`/`data-theme-family` even earlier. Syntax colors
  // are plain CSS tokens now (styles.css), not an injected stylesheet.
  initTheme();
  // Same no-flash treatment for the color-vision and intraline style prefs —
  // see colorVision.ts / intralineStyle.ts and the inline snippet in
  // index.html, which sets `data-color-vision` / `data-intraline` even earlier.
  initColorVision();
  initIntralineStyle();
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    const { installPerfProbe } = await import("./perfProbe.ts");
    installPerfProbe(client);
  }
  root.render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>
          <App />
        </LucideProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
};

void start();
