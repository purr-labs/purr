export interface RecordedCall {
  args: string[];
  /** The stdin body, captured only for `--input -` calls (JSON GraphQL bodies). */
  stdin?: string;
}

export interface FakeGh {
  /** Every gh invocation so far, as raw argv arrays. */
  calls: () => string[][];
  /** Every gh invocation with its captured stdin (for `--input -` calls). */
  recorded: () => RecordedCall[];
  /**
   * Queues stdout payloads, consumed FIFO by calls that don't match any
   * `respondWhen` rule. `"!error"` fails the call with a generic stderr;
   * `"!error:<stderr>"` fails it with that exact stderr (e.g. a network
   * shape for connectivity-classifier tests); `"!partial:<body>"` answers
   * `<body>` on stdout AND exits non-zero with gh's own
   * `gh: <first errors[].message>` line — which is exactly what real gh does
   * for a GraphQL 200 carrying both `data` and per-alias `errors[]` (verified
   * live against a 50-alias document; see `github.pullRequestIdentities`).
   * Fine for one gh call per test; concurrent calls should use `respondWhen`
   * instead, since FIFO order across concurrently-spawned processes is not
   * deterministic.
   */
  respond: (...payloads: string[]) => void;
  /**
   * Answers only calls whose content contains `match`: the GraphQL query text (from
   * `-f query=...` or the `--input -` stdin body) for a GraphQL call, and the joined
   * ARGV for everything else — so a REST call can be named too, which is what makes
   * it possible to exercise a REST write under `defaultDeny` at all.
   *
   * Rules are tried in the order registered and each is consumed at most once —
   * register one per expected concurrent call.
   */
  respondWhen: (match: string, payload: string) => void;
  /**
   * Like `respondWhen`, but repeats indefinitely without being consumed.
   * Matching calls always receive this payload (latest-registered repeat rule wins),
   * unless overridden by a matching one-time `respondWhen` rule.
   */
  respondAlways: (match: string, payload: string) => void;
  /**
   * `respondWhen`, but the matching call holds its answer until `release()`:
   * the process signals `reached()` once it has matched, then waits. Lets a
   * test act while a caller is awaiting that exact call. Teardown releases
   * held calls with payload so a failing test never leaves a child waiting.
   */
  respondWhenGated: (
    match: string,
    payload: string,
  ) => { reached: () => Promise<void>; release: () => void };
  idle: (timeoutMs?: number) => Promise<void>;
  reset: (options?: FakeGhOptions) => void;
}

export interface FakeGhOptions {
  /**
   * Refuses (exit 1), for a test that means to exercise READS only:
   *
   *   1. any call no `respondWhen` rule and no queued FIFO payload answers;
   *   2. any GraphQL body containing `mutation` that no `respondWhen` rule
   *      matched — the FIFO queue does NOT satisfy this one;
   *   3. any REST WRITE that no rule matched — `gh api --method POST|PATCH|PUT|
   *      DELETE`, and the implicit-POST form `gh api <endpoint> -f x=y` (gh
   *      switches to POST as soon as a field is supplied, with no `--method` to
   *      grep for).
   */
  defaultDeny?: boolean;
}

export interface FakeGhEngineResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface FakeGhEngine extends FakeGh {
  execute: (args: string[], rawStdin?: string | Buffer) => Promise<FakeGhEngineResult>;
  dispose: () => void;
}

export class Gate {
  private reached = false;
  private released = false;
  private readonly reachedWaiters: (() => void)[] = [];
  private readonly releaseWaiters: (() => void)[] = [];

  signalReached(): void {
    this.reached = true;
    for (const waiter of this.reachedWaiters) waiter();
    this.reachedWaiters.length = 0;
  }

  release(): void {
    this.released = true;
    for (const waiter of this.releaseWaiters) waiter();
    this.releaseWaiters.length = 0;
  }

  async waitForReached(deadline: number, matchName: string): Promise<void> {
    if (this.reached) return;
    return new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (this.reached) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`no gh call matched gated rule "${matchName}"`));
        }
      }, 5);
      this.reachedWaiters.push(() => {
        clearInterval(timer);
        resolve();
      });
    });
  }

  async waitForRelease(): Promise<void> {
    if (this.released) return;
    return new Promise<void>((resolve) => {
      this.releaseWaiters.push(resolve);
    });
  }
}

export const createFakeGhEngine = ({ defaultDeny = false }: FakeGhOptions = {}): FakeGhEngine => {
  const queue: string[] = [];
  interface RuleEntry {
    match: string;
    payload: string;
    gate?: Gate;
    repeat?: boolean;
    claimed?: boolean;
  }
  const allRules: RuleEntry[] = [];
  const allGates: Gate[] = [];
  const recordedCalls: RecordedCall[] = [];
  let callCounter = 0;
  let inFlight = 0;

  const execute = async (
    args: string[],
    rawStdin?: string | Buffer,
  ): Promise<FakeGhEngineResult> => {
    inFlight++;
    try {
      const inputAt = args.indexOf("--input");
      const hasStdin = inputAt >= 0 && args[inputAt + 1] === "-";
      let stdin: string | undefined;
      if (hasStdin) {
        if (typeof rawStdin === "string") {
          stdin = rawStdin;
        } else if (Buffer.isBuffer(rawStdin)) {
          stdin = rawStdin.toString("utf8");
        } else {
          stdin = "";
        }
      }

      // Indexing: Every call takes the next index when it arrives (after its stdin)
      const callIndex = callCounter++;
      recordedCalls.push(stdin === undefined ? { args: [...args] } : { args: [...args], stdin });

      const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
      let queryText = queryArg ? queryArg.slice("query=".length) : undefined;
      if (queryText === undefined && stdin !== undefined) {
        try {
          queryText = JSON.parse(stdin).query;
        } catch {
          // stdin wasn't the expected {query, variables} shape; fall through to FIFO.
        }
      }

      let next: string | undefined;
      let matched = false;
      let matchedGate: Gate | undefined;
      const matchTarget = queryText !== undefined ? queryText : args.join(" ");

      // 1. One-shot rules oldest-first, each claimed once
      for (let i = 0; i < allRules.length; i++) {
        const rule = allRules[i]!;
        if (rule.repeat) continue;
        if (!matchTarget.includes(rule.match)) continue;
        if (rule.claimed) continue;
        rule.claimed = true;
        next = rule.payload;
        matched = true;
        matchedGate = rule.gate;
        break;
      }

      // 2. Repeat rules newest-first
      if (!matched) {
        for (let i = allRules.length - 1; i >= 0; i--) {
          const rule = allRules[i]!;
          if (!rule.repeat) continue;
          if (!matchTarget.includes(rule.match)) continue;
          next = rule.payload;
          matched = true;
          break;
        }
      }

      // 3. Queue[callIndex]
      if (!matched) {
        next = queue[callIndex];
      }

      let status = 0;
      let stdoutData = Buffer.alloc(0);
      let stderrData = Buffer.alloc(0);

      const waitForGateIfAny = async (): Promise<void> => {
        if (matchedGate) {
          matchedGate.signalReached();
          await matchedGate.waitForRelease();
        }
      };

      // 4. defaultDeny
      if (defaultDeny) {
        const body = [queryText, stdin].filter((text) => typeof text === "string").join("\n");
        if (/mutation/.test(body) && !matched) {
          status = 1;
          stderrData = Buffer.from("fake gh (default-deny): refused an unregistered mutation body");
          await waitForGateIfAny();
          return { status, stdout: stdoutData, stderr: stderrData };
        }
        const isGraphql = args.includes("graphql");
        const explicitWrite = args.some((a, i) =>
          a === "--method" || a === "-X"
            ? /^(POST|PATCH|PUT|DELETE)$/i.test(args[i + 1] ?? "")
            : false,
        );
        const implicitWrite =
          !isGraphql &&
          args.some((a) => a === "-f" || a === "-F" || a === "--field" || a === "--raw-field");
        if (args[0] === "api" && (explicitWrite || implicitWrite) && !matched) {
          status = 1;
          stderrData = Buffer.from(
            "fake gh (default-deny): refused an unregistered REST write: " + args.join(" "),
          );
          await waitForGateIfAny();
          return { status, stdout: stdoutData, stderr: stderrData };
        }
        if (next === undefined) {
          status = 1;
          stderrData = Buffer.from("fake gh (default-deny): no rule for: " + args.join(" "));
          await waitForGateIfAny();
          return { status, stdout: stdoutData, stderr: stderrData };
        }
      }

      // 5. Payload forms
      if (typeof next === "string" && next.startsWith("!partial:")) {
        const body = next.slice("!partial:".length);
        stdoutData = Buffer.from(body, "utf8");
        let message = "gh: request failed";
        try {
          const first = JSON.parse(body).errors?.[0]?.message;
          if (first) message = "gh: " + first;
        } catch {
          // generic stands
        }
        stderrData = Buffer.from(message, "utf8");
        status = 1;
      } else if (typeof next === "string" && next.startsWith("!error")) {
        const errText = next.startsWith("!error:") ? next.slice("!error:".length) : "gh: kaboom";
        stderrData = Buffer.from(errText, "utf8");
        status = 1;
      } else {
        stdoutData = Buffer.from(next ?? "{}", "utf8");
        status = 0;
      }

      await waitForGateIfAny();
      return { status, stdout: stdoutData, stderr: stderrData };
    } finally {
      inFlight--;
    }
  };

  const recorded = (): RecordedCall[] =>
    recordedCalls.map((call) => ({
      args: [...call.args],
      ...(call.stdin !== undefined ? { stdin: call.stdin } : {}),
    }));

  return {
    recorded,
    calls: () => recorded().map((call) => call.args),
    respond: (...payloads: string[]): void => {
      queue.push(...payloads);
    },
    respondWhen: (match: string, payload: string): void => {
      allRules.push({ match, payload });
    },
    respondAlways: (match: string, payload: string): void => {
      allRules.push({ match, payload, repeat: true });
    },
    respondWhenGated: (
      match: string,
      payload: string,
    ): { reached: () => Promise<void>; release: () => void } => {
      const gate = new Gate();
      allGates.push(gate);
      allRules.push({ match, payload, gate });
      return {
        reached: async (): Promise<void> => {
          const deadline = Date.now() + 10_000;
          await gate.waitForReached(deadline, match);
        },
        release: (): void => {
          gate.release();
        },
      };
    },
    idle: async (timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (inFlight === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Timed out waiting for fake gh to be idle");
    },
    reset: (newOpts?: FakeGhOptions): void => {
      callCounter = 0;
      queue.length = 0;
      allRules.length = 0;
      recordedCalls.length = 0;
      if (newOpts?.defaultDeny !== undefined) {
        defaultDeny = newOpts.defaultDeny;
      }
    },
    execute,
    dispose: (): void => {
      for (const gate of allGates) {
        gate.release();
      }
    },
  };
};
