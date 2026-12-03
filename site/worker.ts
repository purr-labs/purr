// The site is static assets. wrangler.jsonc's `run_worker_first` sends only
// these paths here:
// - /latest.json: the release manifest, read from the release bucket and
//   served from this origin so the page can read it without the bucket
//   allowing cross-origin reads.
// - / and /llms-full.txt: the asset with the current version filled in from
//   that manifest, so crawlers and agents that run no JavaScript see it.
//   latest.json is the only source of the version: when it cannot be read,
//   or its version is not a release version, the asset is served unchanged.

import { handle, type Env } from "./inject.ts";

export default {
  fetch: (request: Request, env: Env): Promise<Response> => handle(request, env, fetch),
};
