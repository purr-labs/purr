// A D1DatabaseLike backed by Cloudflare's D1 HTTP API.
//
// This exists so erasure requests run the SAME `sqlStore.forget()` the
// contract suite tests, against the real database, from an operator's
// machine. The alternatives were worse: re-implementing the erasure rules
// in a script would be a fourth copy of logic that is conditional and easy
// to get subtly wrong, and exposing an admin endpoint on the Worker would
// add an authenticated destructive route to a service whose whole appeal is
// that it only accepts one tiny POST.
import type { D1DatabaseLike, D1PreparedStatementLike } from "./sql.ts";

export interface HttpD1Options {
  accountId: string;
  databaseId: string;
  apiToken: string;
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injectable for tests. */
  endpoint?: (accountId: string, databaseId: string) => string;
}

interface QueryResult {
  results?: unknown[];
  success: boolean;
  meta?: { changes?: number } | object;
}

const defaultEndpoint = (accountId: string, databaseId: string): string =>
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;

export const httpD1 = (options: HttpD1Options): D1DatabaseLike => {
  const doFetch = options.fetch ?? globalThis.fetch;
  const url = (options.endpoint ?? defaultEndpoint)(options.accountId, options.databaseId);

  const run = async (sql: string, params: unknown[]): Promise<QueryResult> => {
    const response = await doFetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
      // The request carries an API token: never follow it anywhere else.
      redirect: "error",
    });
    if (!response.ok) {
      throw new Error(`D1 HTTP ${response.status}: ${await response.text()}`);
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("result" in body)) {
      throw new Error("D1 HTTP: unexpected response shape");
    }
    const { result } = body;
    if (!Array.isArray(result) || result.length === 0) {
      throw new Error("D1 HTTP: empty result set");
    }
    const first: unknown = result[0];
    if (typeof first !== "object" || first === null) {
      throw new Error("D1 HTTP: unexpected result shape");
    }
    const rows = "results" in first && Array.isArray(first.results) ? first.results : [];
    const meta = "meta" in first && typeof first.meta === "object" ? first.meta : undefined;
    return {
      results: rows,
      success: "success" in first ? Boolean(first.success) : true,
      ...(meta !== null && meta !== undefined ? { meta } : {}),
    };
  };

  const statement = (sql: string, params: unknown[]): D1PreparedStatementLike => ({
    bind: (...values: unknown[]) => statement(sql, values),
    run: async () => {
      const r = await run(sql, params);
      return { success: r.success, meta: r.meta };
    },
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- must match D1PreparedStatementLike, which d1.ts declares the same way
    all: async <T>() => {
      const r = await run(sql, params);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows come off the wire as unknown; the caller names their shape, exactly as the D1 binding does
      return { results: (r.results ?? []) as T[], success: r.success, meta: r.meta };
    },
    first: async (colName?: string) => {
      const r = await run(sql, params);
      const row = r.results?.[0];
      if (row === undefined) return null;
      if (colName === undefined) return row;
      if (typeof row !== "object" || row === null) return null;
      // Object.entries rather than an index assertion: the row shape comes
      // off the wire and is genuinely unknown here.
      return Object.entries(row).find(([key]) => key === colName)?.[1] ?? null;
    },
  });

  return {
    prepare: (sql: string) => statement(sql, []),
    // The HTTP API has no transactional batch, so these run in order. For
    // `forget` that is the same children-before-parents order the binding
    // uses; a failure partway leaves children gone and the parent present,
    // which errs toward erasure rather than against it.
    batch: async (statements: D1PreparedStatementLike[]) => {
      const out: Array<{ success: boolean; meta?: { changes?: number } }> = [];
      for (const st of statements) out.push(await st.run());
      return out;
    },
  };
};
