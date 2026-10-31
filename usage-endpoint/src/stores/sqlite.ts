import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { UsageStore } from "../store.ts";
import { sqlStore, type D1DatabaseLike, type D1PreparedStatementLike } from "./sql.ts";

const asBinding = (v: unknown): SQLQueryBindings => {
  if (
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint" ||
    typeof v === "boolean" ||
    v === null
  ) {
    return v;
  }
  if (v instanceof Uint8Array) {
    return v;
  }
  // Never coerce: a value bound as NULL by mistake would be stored silently.
  throw new TypeError(`bunSqliteDb: cannot bind a value of type ${typeof v}`);
};

interface BunSqlitePreparedStatement extends D1PreparedStatementLike {
  runSync(): { success: boolean; meta?: { changes?: number } };
}

const createStatement = (
  db: Database,
  sql: string,
  params: SQLQueryBindings[] = [],
): BunSqlitePreparedStatement => {
  const runSync = (): { success: boolean; meta?: { changes?: number } } => {
    const stmt = db.prepare<unknown, SQLQueryBindings[]>(sql);
    const res = stmt.run(...params);
    return { success: true, meta: { changes: res.changes } };
  };

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the row shape, as D1DatabaseLike's all() does
  const allFn: D1PreparedStatementLike["all"] = async <T>() => {
    const stmt = db.prepare<T, SQLQueryBindings[]>(sql);
    const results = stmt.all(...params);
    return { results, success: true };
  };

  const firstFn: D1PreparedStatementLike["first"] = async (colName?: string) => {
    const stmt = db.prepare<Record<string, unknown>, SQLQueryBindings[]>(sql);
    const row = stmt.get(...params);
    if (row === null || row === undefined) return null;
    if (colName === undefined) return row;
    if (typeof row === "object") {
      return Object.entries(row).find(([k]) => k === colName)?.[1] ?? null;
    }
    return null;
  };

  return {
    bind(...values: unknown[]) {
      return createStatement(db, sql, values.map(asBinding));
    },
    runSync,
    async run() {
      return runSync();
    },
    all: allFn,
    first: firstFn,
  };
};

export const bunSqliteDb = (db: Database): D1DatabaseLike => {
  const runBatchInTx = db.transaction((stmts: BunSqlitePreparedStatement[]) => {
    return stmts.map((s) => s.runSync());
  });

  return {
    prepare(query: string): D1PreparedStatementLike {
      return createStatement(db, query, []);
    },
    async batch(statements: D1PreparedStatementLike[]) {
      const sqliteStmts = statements.filter(
        (s): s is BunSqlitePreparedStatement => "runSync" in s && typeof s.runSync === "function",
      );
      if (sqliteStmts.length !== statements.length) {
        throw new Error("All statements in batch must be created by bunSqliteDb");
      }
      return runBatchInTx(sqliteStmts);
    },
  };
};

export const sqliteStore = (db: Database): UsageStore => sqlStore(bunSqliteDb(db));
