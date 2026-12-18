/**
 * The Mermaid render frame's entry (`web/mermaid-frame.vite.config.ts` bundles it, with Mermaid,
 * into one self-contained script): installs the decode fallback, then starts the runtime.
 */

import mermaid from "mermaid";
import { installDecodeFallback, startMermaidFrame } from "./runtime.ts";

installDecodeFallback(window);
startMermaidFrame(window, mermaid);
