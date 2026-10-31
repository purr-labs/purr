/// <reference types="bun" />
import { Database } from "bun:sqlite";
import { handle } from "../src/handler.ts";
import { sqliteStore } from "../src/stores/sqlite.ts";

export interface BunServerOptions {
  port?: number;
  dbPath?: string;
}

export const startServer = (options: BunServerOptions = {}) => {
  const dbPath = options.dbPath ?? process.env.PURR_USAGE_DB ?? "usage.db";
  const db = new Database(dbPath);
  const store = sqliteStore(db);

  return Bun.serve({
    port: options.port ?? Number(process.env.PORT ?? 3000),
    fetch(req) {
      return handle(req, store, new Date());
    },
  });
};

if (import.meta.main) {
  const server = startServer();
  console.log(`purr usage endpoint listening on http://localhost:${server.port}`);
}
