import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

// Dockview's structural styles first, so styles.css (the purr theme variable
// block included) can override them.
import "dockview/dist/styles/dockview.css";
import "./styles.css";

import { App } from "./App.tsx";
import { initColorVision } from "./colorVision.ts";
import { queryClient } from "./queryClient.ts";
import { initTheme } from "./theme.ts";

// Applies the persisted/system theme and injects the matching hljs
// stylesheet before the app renders — see theme.ts and the no-flash inline
// snippet in index.html, which sets `data-theme` even earlier.
initTheme();
// Same no-flash treatment for the color-vision pref — see colorVision.ts
// and the same inline snippet, which sets `data-color-vision` even earlier.
initColorVision();

const container = document.getElementById("root");
if (!container) throw new Error("missing element #root");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
