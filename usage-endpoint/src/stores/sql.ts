import type { UsagePing } from "@purr/usage-wire";
import {
  MAX_LOGINS_PER_INSTALL,
  normalizeLogin,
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

export const sqlStore = (db: D1DatabaseLike): UsageStore => {
  return {
    async record(ping: UsagePing, now: Date): Promise<void> {
      const nowIso = now.toISOString();
      const day = nowIso.slice(0, 10);
      const normLogin = ping.login !== null ? normalizeLogin(ping.login) : null;

      const stmts: D1PreparedStatementLike[] = [];

      // 1. Insert parent: installs
      stmts.push(
        db
          .prepare(
            `INSERT INTO installs (install_id, login, first_seen, last_seen, version, os, arch)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (install_id) DO UPDATE SET
             login     = excluded.login,
             last_seen = excluded.last_seen,
             version   = excluded.version,
             os        = excluded.os,
             arch      = excluded.arch`,
          )
          .bind(ping.installId, normLogin, nowIso, nowIso, ping.version, ping.os, ping.arch),
      );

      // 2. Insert child: install_logins (if login is non-null)
      if (normLogin !== null) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO install_logins (install_id, login, first_seen, last_seen)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (install_id, login) DO UPDATE SET
               last_seen = excluded.last_seen`,
            )
            .bind(ping.installId, normLogin, nowIso, nowIso),
        );

        stmts.push(
          db
            .prepare(
              `DELETE FROM install_logins
             WHERE install_id = ? AND login NOT IN (
               SELECT login FROM install_logins
               WHERE install_id = ?
               ORDER BY last_seen DESC, first_seen DESC
               LIMIT ?
             )`,
            )
            .bind(ping.installId, ping.installId, MAX_LOGINS_PER_INSTALL),
        );
      }

      // 3. Insert child: pings
      stmts.push(
        db
          .prepare(
            `INSERT INTO pings (install_id, day, host) VALUES (?, ?, ?)
           ON CONFLICT (install_id, day) DO UPDATE SET
             host = excluded.host`,
          )
          .bind(ping.installId, day, ping.host),
      );

      await db.batch(stmts);
    },

    async forget(key: { installId: string } | { login: string }): Promise<number> {
      if ("installId" in key) {
        // Delete children before parent in batch:
        const results = await db.batch([
          db.prepare("DELETE FROM pings WHERE install_id = ?").bind(key.installId),
          db.prepare("DELETE FROM install_logins WHERE install_id = ?").bind(key.installId),
          db.prepare("DELETE FROM installs WHERE install_id = ?").bind(key.installId),
        ]);
        return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
      }

      const norm = normalizeLogin(key.login);

      const candidateRows = await db
        .prepare(
          `SELECT DISTINCT install_id FROM (
             SELECT install_id FROM install_logins WHERE login = ?
             UNION
             SELECT install_id FROM installs WHERE login = ?
           )`,
        )
        .bind(norm, norm)
        .all<{ install_id: string }>();

      const soleInstalls: string[] = [];
      const sharedInstalls: string[] = [];

      for (const row of candidateRows.results) {
        const count = await db
          .prepare("SELECT COUNT(*) AS c FROM install_logins WHERE install_id = ? AND login != ?")
          .bind(row.install_id, norm)
          .first("c");

        if (Number(count) === 0) {
          soleInstalls.push(row.install_id);
        } else {
          sharedInstalls.push(row.install_id);
        }
      }

      const stmts: D1PreparedStatementLike[] = [];

      // For sole installs: delete children before parents
      for (const id of soleInstalls) {
        stmts.push(db.prepare("DELETE FROM pings WHERE install_id = ?").bind(id));
        stmts.push(db.prepare("DELETE FROM install_logins WHERE install_id = ?").bind(id));
        stmts.push(db.prepare("DELETE FROM installs WHERE install_id = ?").bind(id));
      }

      // For shared installs: delete login row, clear installs.login if equal
      for (const id of sharedInstalls) {
        stmts.push(
          db
            .prepare("DELETE FROM install_logins WHERE install_id = ? AND login = ?")
            .bind(id, norm),
        );
        stmts.push(
          db
            .prepare("UPDATE installs SET login = NULL WHERE install_id = ? AND login = ?")
            .bind(id, norm),
        );
      }

      if (stmts.length === 0) return 0;

      const results = await db.batch(stmts);

      let totalRemoved = 0;
      for (let i = 0; i < stmts.length; i++) {
        const soleCount = soleInstalls.length * 3;
        if (i < soleCount) {
          totalRemoved += results[i]?.meta?.changes ?? 0;
        } else {
          const sharedIndex = i - soleCount;
          if (sharedIndex % 2 === 0) {
            totalRemoved += results[i]?.meta?.changes ?? 0;
          }
        }
      }

      return totalRemoved;
    },

    async expire(before: Date): Promise<number> {
      const beforeDay = before.toISOString().slice(0, 10);
      const beforeIso = before.toISOString();

      const results = await db.batch([
        // 1. Delete pings strictly older than cutoff (child)
        db.prepare("DELETE FROM pings WHERE day < ?").bind(beforeDay),
        // 2. Delete install_logins older than cutoff (child)
        db.prepare("DELETE FROM install_logins WHERE last_seen < ?").bind(beforeIso),
        // 3. Delete childless install_logins (child)
        db.prepare(
          "DELETE FROM install_logins WHERE install_id NOT IN (SELECT DISTINCT install_id FROM pings)",
        ),
        // 4. Delete childless installs (parent)
        db.prepare(
          "DELETE FROM installs WHERE install_id NOT IN (SELECT DISTINCT install_id FROM pings)",
        ),
      ]);

      return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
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
          `SELECT host, COUNT(DISTINCT install_id) AS installs FROM pings
           WHERE day > date('now', '-30 days')
           GROUP BY host ORDER BY installs DESC, host ASC`,
        )
        .all<{ host: string; installs: number }>();

      return {
        active30d: typeof activeCount === "number" ? activeCount : Number(activeCount ?? 0),
        byVersion: versionRows.results.map((r) => ({
          version: r.version,
          installs: r.installs,
        })),
        byHost: hostRows.results.map((r) => ({
          host: r.host,
          installs: r.installs,
        })),
      };
    },
  };
};
