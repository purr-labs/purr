import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import "./styles.css";

import { App } from "./App.tsx";
import { queryClient } from "./queryClient.ts";
import { initTheme } from "./theme.ts";

// Applies the persisted/system theme and injects the matching hljs
// stylesheet before the app renders — see theme.ts and the no-flash inline
// snippet in index.html, which sets `data-theme` even earlier.
initTheme();

const container = document.getElementById("root");
if (!container) throw new Error("missing element #root");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
