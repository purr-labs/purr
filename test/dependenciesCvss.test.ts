import { test } from "node:test";
import assert from "node:assert/strict";
import { cvss3BaseScore, severityFromScore } from "../src/dependencies/cvss.ts";

const VECTOR_CASES: [string, number | null][] = [
  ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
  ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10.0],
  ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H", 8.8],
  ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N", 5.9],
  ["CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N", 5.5],
  ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L", 5.3],
  ["CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N", 6.4],
  ["CVSS:3.1/AV:P/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N", 1.6],
  ["CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
  ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N", 0],
  ["CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N", null],
  ["not a vector", null],
];

const BAND_CASES: [number | null, "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | null][] = [
  [9.8, "CRITICAL"],
  [7.0, "HIGH"],
  [6.9, "MODERATE"],
  [4.0, "MODERATE"],
  [3.9, "LOW"],
  [0, null],
  [null, null],
];

void test("CVSS v3 base score calculation from vector", () => {
  for (const [vector, expectedScore] of VECTOR_CASES) {
    const actual = cvss3BaseScore(vector);
    assert.equal(actual, expectedScore, `score for vector ${vector}`);
  }
});

void test("severity derivation from CVSS score", () => {
  for (const [score, expectedBand] of BAND_CASES) {
    const actual = severityFromScore(score);
    assert.equal(actual, expectedBand, `band for score ${score}`);
  }
});
