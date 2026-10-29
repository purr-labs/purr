/**
 * CVSS v3.0 / v3.1 base score computation and severity derivation according to
 * the FIRST specification (using the v3.1 Roundup algorithm).
 */

const ATTACK_VECTOR: Record<string, number> = {
  N: 0.85,
  A: 0.62,
  L: 0.55,
  P: 0.2,
};

const ATTACK_COMPLEXITY: Record<string, number> = {
  L: 0.77,
  H: 0.44,
};

const PRIVILEGES_REQUIRED_UNCHANGED: Record<string, number> = {
  N: 0.85,
  L: 0.62,
  H: 0.27,
};

const PRIVILEGES_REQUIRED_CHANGED: Record<string, number> = {
  N: 0.85,
  L: 0.68,
  H: 0.5,
};

const USER_INTERACTION: Record<string, number> = {
  N: 0.85,
  R: 0.62,
};

const IMPACT_METRIC: Record<string, number> = {
  N: 0,
  L: 0.22,
  H: 0.56,
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: known metric keys set
const KNOWN_METRIC_KEYS = new Set([
  "AV",
  "AC",
  "PR",
  "UI",
  "S",
  "C",
  "I",
  "A",
  "E",
  "RL",
  "RC",
  "CR",
  "IR",
  "AR",
  "MAV",
  "MAC",
  "MPR",
  "MUI",
  "MS",
  "MC",
  "MI",
  "MA",
]);

/**
 * The CVSS v3.1 Roundup function defined by FIRST in Appendix A: Floating Point Arithmetic:
 * Returns the smallest number, specified to one decimal place, that is greater than or equal to its input.
 */
const roundup = (val: number): number => {
  const intVal = Math.round(val * 100000);
  if (intVal % 10000 === 0) {
    return intVal / 100000;
  }
  return (Math.floor(intVal / 10000) + 1) / 10;
};

/** CVSS v3.0/v3.1 base score (FIRST spec; v3.1 Roundup), or null for an unparseable or non-v3 vector. */
export const cvss3BaseScore = (vector: string): number | null => {
  if (typeof vector !== "string") return null;

  const parts = vector.split("/");
  if (parts.length < 9) return null;

  const prefix = parts[0];
  if (prefix !== "CVSS:3.0" && prefix !== "CVSS:3.1") {
    return null;
  }

  const metrics = new Map<string, string>();
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const colonIndex = part.indexOf(":");
    if (colonIndex === -1) return null;
    const key = part.slice(0, colonIndex);
    const value = part.slice(colonIndex + 1);
    if (!KNOWN_METRIC_KEYS.has(key)) return null;
    if (metrics.has(key)) return null; // duplicate metric
    metrics.set(key, value);
  }

  const avVal = metrics.get("AV");
  const acVal = metrics.get("AC");
  const prVal = metrics.get("PR");
  const uiVal = metrics.get("UI");
  const sVal = metrics.get("S");
  const cVal = metrics.get("C");
  const iVal = metrics.get("I");
  const aVal = metrics.get("A");

  if (
    avVal === undefined ||
    acVal === undefined ||
    prVal === undefined ||
    uiVal === undefined ||
    sVal === undefined ||
    cVal === undefined ||
    iVal === undefined ||
    aVal === undefined
  ) {
    return null;
  }

  const av = ATTACK_VECTOR[avVal];
  const ac = ATTACK_COMPLEXITY[acVal];
  const ui = USER_INTERACTION[uiVal];
  const c = IMPACT_METRIC[cVal];
  const i = IMPACT_METRIC[iVal];
  const a = IMPACT_METRIC[aVal];

  if (
    av === undefined ||
    ac === undefined ||
    ui === undefined ||
    c === undefined ||
    i === undefined ||
    a === undefined
  ) {
    return null;
  }

  if (sVal !== "U" && sVal !== "C") return null;
  const scopeChanged = sVal === "C";

  const pr = scopeChanged
    ? PRIVILEGES_REQUIRED_CHANGED[prVal]
    : PRIVILEGES_REQUIRED_UNCHANGED[prVal];
  if (pr === undefined) return null;

  const iss = 1 - (1 - c) * (1 - i) * (1 - a);

  let impact: number;
  if (!scopeChanged) {
    impact = 6.42 * iss;
  } else {
    impact = 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  }

  if (impact <= 0) {
    return 0;
  }

  const exploitability = 8.22 * av * ac * pr * ui;

  if (!scopeChanged) {
    return roundup(Math.min(impact + exploitability, 10));
  }
  return roundup(Math.min(1.08 * (impact + exploitability), 10));
};

/** GHSA-style band for a score: CRITICAL ≥ 9.0, HIGH ≥ 7.0, MODERATE ≥ 4.0, LOW > 0, else null. */
export const severityFromScore = (
  score: number | null,
): "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | null => {
  if (score === null || typeof score !== "number" || Number.isNaN(score) || score <= 0) {
    return null;
  }
  if (score >= 9.0) return "CRITICAL";
  if (score >= 7.0) return "HIGH";
  if (score >= 4.0) return "MODERATE";
  return "LOW";
};
