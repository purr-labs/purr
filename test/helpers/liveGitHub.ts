// Bootstrap imported for live test files: keeps purr's state and caches out of
// the user's real directories, but permits `gh` and real GitHub interactions.
//
// Git environment scrubbing and network/secret guards are intentionally absent
// for now and will be introduced in subsequent tasks.

import { join } from "node:path";
import { processTmpDir } from "./tmp.ts";

const scratchHome = processTmpDir("purr-test-dirs-");
process.env.PURR_STATE_DIR = join(scratchHome, "state");
process.env.PURR_CACHE_DIR = join(scratchHome, "cache");
process.env.XDG_STATE_HOME = join(scratchHome, "xdg-state");
process.env.XDG_CACHE_HOME = join(scratchHome, "xdg-cache");
