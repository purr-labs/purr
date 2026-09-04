import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import hljsDarkUrl from "highlight.js/styles/github-dark.min.css?url";
import hljsLightUrl from "highlight.js/styles/github.min.css?url";
import "./styles.css";

import { App } from "./App.tsx";
import { queryClient } from "./queryClient.ts";

// The hljs theme must follow the color scheme, which needs a `media` attribute
// on the stylesheet link — something a plain CSS import cannot express.
for (const [href, media] of [
  [hljsDarkUrl, "(prefers-color-scheme: dark)"],
  [hljsLightUrl, "(prefers-color-scheme: light)"],
] as const) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.media = media;
  document.head.append(link);
}

const container = document.getElementById("root");
if (!container) throw new Error("missing element #root");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
