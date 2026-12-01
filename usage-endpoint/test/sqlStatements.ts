/** Splits a SQL file into statements, for adapters that run one statement at a time. */
export const sqlStatements = (sql: string): string[] =>
  sql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
