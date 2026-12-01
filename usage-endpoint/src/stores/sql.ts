import { GITHUB_HOST, isGitHubLogin, type UsageReport } from "@purr/usage-wire";
import {
  MAX_IDENTITIES_PER_INSTALL,
  normalizeHandle,
  type ReportRows,
  type UsageStore,
} from "../store.ts";

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the row shape, as the D1 binding's own type does
  all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta?: { changes?: number } }>;
  first(colName?: string): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ success: boolean; meta?: { changes?: number } }>>;
}

const changes = (results: Array<{ meta?: { changes?: number } }>, only?: number[]): number =>
  results.reduce(
    (sum, r, i) => (only === undefined || only.includes(i) ? sum + (r.meta?.changes ?? 0) : sum),
    0,
  );

export const sqlStore = (db: D1DatabaseLike): UsageStore => {
  return {
    async record(report: UsageReport, now: Date): Promise<void> {
      const nowIso = now.toISOString();
      const day = nowIso.slice(0, 10);

      const stmts: D1PreparedStatementLike[] = [
        db
          .prepare(
            `INSERT INTO installs (install_id, first_seen, last_seen, version, os, arch)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (install_id) DO UPDATE SET
               last_seen = excluded.last_seen,
               version   = excluded.version,
               os        = excluded.os,
               arch      = excluded.arch`,
          )
          .bind(report.installId, nowIso, nowIso, report.version, report.os, report.arch),
      ];

      for (const entry of report.identities) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO install_identities
                 (install_id, provider, host, handle, company, first_seen, last_seen)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (install_id, provider, host, handle, company) DO UPDATE SET
                 last_seen = excluded.last_seen`,
            )
            .bind(
              report.installId,
              entry.provider,
              entry.host,
              entry.handle === null ? "" : normalizeHandle(entry.handle),
              entry.company ?? "",
              nowIso,
              nowIso,
            ),
        );
      }

      // Keep the newest rows, named ones (a handle or a company) before anonymous
      // host rows, so a host row never pushes a real handle out.
      stmts.push(
        db
          .prepare(
            `DELETE FROM install_identities
             WHERE install_id = ? AND rowid NOT IN (
               SELECT rowid FROM install_identities
               WHERE install_id = ?
               ORDER BY (handle <> '' OR company <> '') DESC, last_seen DESC, first_seen DESC
               LIMIT ?
             )`,
          )
          .bind(report.installId, report.installId, MAX_IDENTITIES_PER_INSTALL),
        db
          .prepare(
            `INSERT INTO install_days (install_id, day) VALUES (?, ?)
             ON CONFLICT (install_id, day) DO NOTHING`,
          )
          .bind(report.installId, day),
      );

      await db.batch(stmts);
    },

    async forget(key: { installId: string } | { handle: string }): Promise<number> {
      if ("installId" in key) {
        // Delete children before parent in batch:
        return changes(
          await db.batch([
            db.prepare("DELETE FROM install_days WHERE install_id = ?").bind(key.installId),
            db.prepare("DELETE FROM install_identities WHERE install_id = ?").bind(key.installId),
            db.prepare("DELETE FROM installs WHERE install_id = ?").bind(key.installId),
          ]),
        );
      }

      const norm = normalizeHandle(key.handle);
      // '' is the stored "no handle", so an empty or malformed handle would match
      // every anonymous install. Only a real github.com login erases by handle.
      if (!isGitHubLogin(norm)) return 0;

      const candidateRows = await db
        .prepare(
          `SELECT DISTINCT install_id FROM install_identities
           WHERE provider = 'github' AND host = ? AND handle = ?`,
        )
        .bind(GITHUB_HOST, norm)
        .all<{ install_id: string }>();

      const stmts: D1PreparedStatementLike[] = [];
      const counted: number[] = [];

      for (const { install_id: id } of candidateRows.results) {
        // Only another handle is another person; host and company rows are not.
        const others = await db
          .prepare(
            "SELECT COUNT(*) AS c FROM install_identities WHERE install_id = ? AND handle <> '' AND handle <> ?",
          )
          .bind(id, norm)
          .first("c");

        if (Number(others) === 0) {
          // Sole person: delete children before the parent.
          counted.push(stmts.length, stmts.length + 1, stmts.length + 2);
          stmts.push(
            db.prepare("DELETE FROM install_days WHERE install_id = ?").bind(id),
            db.prepare("DELETE FROM install_identities WHERE install_id = ?").bind(id),
            db.prepare("DELETE FROM installs WHERE install_id = ?").bind(id),
          );
        } else {
          counted.push(stmts.length);
          stmts.push(
            db
              .prepare(
                `DELETE FROM install_identities
                 WHERE install_id = ? AND provider = 'github' AND host = ? AND handle = ?`,
              )
              .bind(id, GITHUB_HOST, norm),
          );
        }
      }

      if (stmts.length === 0) return 0;
      return changes(await db.batch(stmts), counted);
    },

    async expire(before: Date): Promise<number> {
      return changes(
        await db.batch([
          // 1. Days strictly older than the cutoff
          db
            .prepare("DELETE FROM install_days WHERE day < ?")
            .bind(before.toISOString().slice(0, 10)),
          // 2. Identity rows whose own last_seen is older
          db
            .prepare("DELETE FROM install_identities WHERE last_seen < ?")
            .bind(before.toISOString()),
          // 3. Identity rows, then installs, with no days left
          db.prepare(
            "DELETE FROM install_identities WHERE install_id NOT IN (SELECT DISTINCT install_id FROM install_days)",
          ),
          db.prepare(
            "DELETE FROM installs WHERE install_id NOT IN (SELECT DISTINCT install_id FROM install_days)",
          ),
        ]),
      );
    },

    async report(): Promise<ReportRows> {
      const activeCount = await db
        .prepare("SELECT COUNT(*) AS count FROM installs WHERE last_seen > date('now', '-30 days')")
        .first("count");

      const versionRows = await db
        .prepare(
          `SELECT version, COUNT(*) AS installs FROM installs
           WHERE last_seen > date('now', '-14 days')
           GROUP BY version ORDER BY installs DESC, version ASC`,
        )
        .all<{ version: string; installs: number }>();

      const hostRows = await db
        .prepare(
          `SELECT host, COUNT(DISTINCT install_id) AS installs FROM install_identities
           WHERE last_seen > date('now', '-30 days')
           GROUP BY host ORDER BY installs DESC, host ASC`,
        )
        .all<{ host: string; installs: number }>();

      const companyRows = await db
        .prepare(
          `SELECT company, COUNT(DISTINCT install_id) AS installs FROM install_identities
           WHERE company <> '' AND last_seen > date('now', '-30 days')
           GROUP BY company ORDER BY installs DESC, company ASC`,
        )
        .all<{ company: string; installs: number }>();

      return {
        active30d: typeof activeCount === "number" ? activeCount : Number(activeCount ?? 0),
        byVersion: versionRows.results.map((r) => ({ version: r.version, installs: r.installs })),
        byHost: hostRows.results.map((r) => ({ host: r.host, installs: r.installs })),
        byCompany: companyRows.results.map((r) => ({ company: r.company, installs: r.installs })),
      };
    },
  };
};
