import { handle } from "../src/handler.ts";
import { retentionCutoff } from "../src/store.ts";
import { sqlStore, type D1DatabaseLike } from "../src/stores/sql.ts";

export interface Env {
  DB: D1DatabaseLike;
  // Set to "1" to retire the program: every client that hears 410 opts itself
  // out permanently, so an abandoned release stops pinging a dead endpoint.
  RETIRED?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.RETIRED === "1") {
      return new Response(null, { status: 410 });
    }
    const store = sqlStore(env.DB);
    return handle(request, store, new Date());
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    const store = sqlStore(env.DB);
    const cutoff = retentionCutoff(new Date());
    await store.expire(cutoff);
  },
};
