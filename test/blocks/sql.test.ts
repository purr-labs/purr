import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, keywords, PUNCTUATION, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("sql", code), code);

void test("tables, types and rows", async () => {
  const code = `CREATE TABLE a (
  b INT,
  PRIMARY KEY (b)
);
create type c as enum (
  'd'
);
INSERT INTO a (
  b
) VALUES
  (1),
  (
    2
  );
INSERT INTO a VALUES (1), (2);
CREATE TABLE e (b INT);`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-4 "CREATE TABLE a (" )',
    'entry 5-7 "create type c as enum (" )',
    'entry 8-14 "INSERT INTO a ( / b / ) VALUES"',
    '  array 8-10 "(" )',
    '  array 12-14 "(" )',
  ]);
});

void test("queries with a name, and those in parentheses", async () => {
  const code = `CREATE VIEW a AS
SELECT 1
FROM b;
CREATE MATERIALIZED VIEW c AS
SELECT 1
FROM b;
CREATE TABLE d AS
SELECT 1
FROM b;
WITH e AS (
  SELECT 1
), f (g) AS (
  SELECT 2
)
SELECT (
  SELECT max(g) FROM f
)
FROM (
  SELECT 1 FROM e
) h
WHERE g IN (
  SELECT 1
) AND (
  g = 1
  OR g = 2
);
SELECT 1
FROM b;`.split("\n");
  assert.deepEqual(await details(code), [
    'block 1-3 "CREATE VIEW a AS"',
    'block 4-6 "CREATE MATERIALIZED VIEW c AS"',
    'block 7-9 "CREATE TABLE d AS"',
    'block 10-12 "e AS (" )',
    'block 12-14 "f (g) AS (" )',
    'scope 15-17 "(" )',
    'scope 18-20 "(" )',
    'scope 21-23 "(" )',
  ]);
});

void test("case", async () => {
  const code = `SELECT
  CASE
    WHEN a THEN 1
    ELSE CASE b
      WHEN 1 THEN 2
    end
  END AS c,
  CASE WHEN a THEN 1 END
FROM d;`.split("\n");
  assert.deepEqual(await details(code), ['switch 2-7 "CASE" END', '  switch 4-6 "CASE" end']);
});

void test("functions and procedures, in each kind of quotes or none", async () => {
  const code = `CREATE FUNCTION a(b INT) RETURNS INT
LANGUAGE plpgsql AS $$
BEGIN
  RETURN 1;
END;
$$;
CREATE OR REPLACE FUNCTION a(b INT) RETURNS INT AS $f$
  SELECT 1;
$f$ LANGUAGE sql;
CREATE FUNCTION a() RETURNS INT AS '
  SELECT 1
' LANGUAGE sql;
CREATE FUNCTION a() RETURNS INT
BEGIN ATOMIC
  SELECT 1;
END;
CREATE PROCEDURE a AS
BEGIN
  BEGIN
    SELECT 1
  END
END;
CREATE PROCEDURE a() LANGUAGE sql AS $$
BEGIN
  SELECT 1;
END;
$$;`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-6 "CREATE FUNCTION a(b INT) RETURNS INT / LANGUAGE plpgsql AS $$" $$',
    'function 7-9 "CREATE OR REPLACE FUNCTION a(b INT) RETURNS INT AS $f$" $f$',
    'function 10-12 "CREATE FUNCTION a() RETURNS INT AS"',
    'function 13-16 "CREATE FUNCTION a() RETURNS INT / BEGIN" END',
    'function 17-22 "CREATE PROCEDURE a AS / BEGIN" END',
    'function 23-27 "CREATE PROCEDURE a() LANGUAGE sql AS $$" $$',
  ]);
});

void test("loops, blocks and transactions", async () => {
  const code = `WHILE a < 1
BEGIN
  SELECT 1
END;
BEGIN;
UPDATE a SET b = 1;
COMMIT;
BEGIN TRANSACTION;
UPDATE a SET b = 1;
ROLLBACK;
BEGIN
  SELECT 1;
END;`.split("\n");
  assert.deepEqual(await details(code), [
    'loop 1-4 "WHILE a < 1 / BEGIN" END',
    'scope 5-7 "BEGIN" COMMIT',
    'scope 8-10 "BEGIN" ROLLBACK',
    'scope 11-13 "BEGIN" END',
  ]);
});

void test("statements the grammar doesn't know cost what is around them", async () => {
  const table = "CREATE TABLE a (\n  b INT\n);\n";
  const policy = "CREATE POLICY p ON a FOR SELECT USING (true);\n";
  assert.equal(await outline("sql", table + policy), "entry 1-3");
  const body = (code: string): string =>
    `${table}CREATE FUNCTION f() RETURNS INT AS $$\nBEGIN\n  ${code}\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;`;
  assert.equal(await outline("sql", body("SELECT 1;")), "entry 1-3\nfunction 4-9");
  for (const code of ["IF b THEN\n  SELECT 1;\n  END IF;", "FOR b IN 1..2 LOOP\n  END LOOP;"])
    assert.doesNotMatch((await outline("sql", body(code))) ?? "", /function/, code);
});

testDamagedCode([
  {
    file: "harbour.sql",
    language: "sql",
    damages: [
      ...PUNCTUATION.slice(1, 2),
      ["comma", /,/g, cut],
      ["semicolon", /;/g, cut],
      ["dollar quote", /\$\$/g, cut],
      ["quote", /'/g, cut],
      ...keywords(
        "CREATE|TYPE|TABLE|VIEW|FUNCTION|PROCEDURE|RETURNS|AS|WITH|INSERT|VALUES|SELECT|FROM|CASE|WHEN|THEN|ELSE|END|BEGIN|COMMIT",
      ),
      [
        "doubled word",
        /\b(?:AS|SELECT|CASE|WHEN|THEN|ELSE|END|BEGIN|COMMIT)\b/g,
        (w) => `${w} ${w}`,
      ],
    ],
  },
]);
