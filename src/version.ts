// src/version.ts
// The running purr version. A static import, not a readFileSync of a
// sibling path: `scripts/build-desktop-sidecar.ts` bundles the server into
// one ESM file, where no package.json sits next to the module.
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
