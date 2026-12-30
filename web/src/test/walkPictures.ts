import type { WalkArrow, WalkBox, WalkMark, WalkPicture, WalkPlace } from "@purr/api-types";

let line = 1;
/** Lines no other mark of these pictures has. */
export const placeIn = (path: string): WalkPlace => {
  line += 10;
  return { path, side: "after", from: line, to: line + 4 };
};
const opens = (path = "src/queue.ts"): Pick<WalkMark, "at"> => ({ at: [placeIn(path)] });

const LONG = "waits until the other one lets go"; // 33
const WORD = "acknowledgeEverythingReceivedSoFar"; // 34, one word

const cases: WalkPicture = {
  id: "cases",
  name: "Case by case",
  drawing: {
    kind: "table",
    columns: ["What the reader gets", "Before", "Now"],
    rows: [
      [
        { text: "A short read", ...opens() },
        { text: "queue cleared, may hang", tone: "bad", ...opens() },
        { text: "queue kept", tone: "good", ...opens() },
      ],
      [
        { text: "An empty read" },
        { text: "queue cleared", isOld: true, ...opens() },
        { text: "queue cleared", ...opens("test/queue.test.ts") },
      ],
      [
        { text: "The other end is gone" },
        { text: "waits for ever", tone: "bad" },
        { text: "fails at once", tone: "good" },
      ],
      [{ text: "A full read" }, { text: "queue kept" }, { text: "1", ...opens() }],
    ],
  },
};

const fullTable: WalkPicture = {
  id: "full-table",
  name: "Who has it",
  drawing: {
    kind: "table",
    columns: ["Where the retry of a request is decided", "Before", "Now", "What a test checks"],
    rows: Array.from({ length: 10 }, (_, row): WalkMark[] => [
      { text: `Place ${String(row + 1)} in src/transport/connectionPoolManager.ts`, ...opens() },
      {
        text: "tries again without a limit while the connection is refused",
        tone: "bad",
        ...(row % 3 === 0 ? {} : opens()),
      },
      { text: "gives up after three", tone: "good", ...opens() },
      row % 4 === 1
        ? { text: "" }
        : { text: "resetsTheCounterAfterTheFirstAnswerThatWasNotRefusedAtAll1", ...opens() },
    ]),
  },
};

const race: WalkPicture = {
  id: "race",
  name: "What happens when",
  drawing: {
    kind: "timeline",
    lanes: ["First worker", "Queue", "Second worker"],
    spans: [
      { text: "takes the lock", lane: 0, start: 0, end: 2, when: "both", ...opens() },
      { text: "marks the job as taken", lane: 1, start: 2, end: 3.5, when: "both", ...opens() },
      {
        text: "listener fails, lock is dropped",
        lane: 0,
        start: 3.5,
        end: 5.75,
        when: "before",
        tone: "bad",
        ...opens(),
      },
      {
        text: "listener fails, only logged",
        lane: 0,
        start: 3.5,
        end: 4.6,
        when: "now",
        tone: "good",
        ...opens(),
      },
      { text: "keeps the lock", lane: 0, start: 4.6, end: 8, when: "now", isOld: true, ...opens() },
      { text: "two own one job", lane: 2, start: 6, end: 8, when: "before", tone: "bad" },
      { text: "is refused", lane: 2, start: 6, end: 8, when: "now", tone: "good", ...opens() },
    ],
  },
};

const fullTime: WalkPicture = {
  id: "full-time",
  name: "What happens when",
  drawing: {
    kind: "timeline",
    lanes: ["Connection manager", "Scheduler", "Worker", "Object storage", "Browser"],
    spans: [
      ...Array.from({ length: 8 }, (_, at) => ({
        text: at % 3 === 1 ? WORD : LONG,
        lane: 0,
        start: at,
        end: at + 1,
        when: at % 2 === 0 ? ("before" as const) : ("now" as const),
        ...(at % 3 === 0 ? { tone: "bad" as const } : {}),
        ...opens(),
      })),
      { text: LONG, lane: 1, start: 0, end: 1, when: "both", ...opens() },
      { text: "polls", lane: 1, start: 1, end: 2, when: "both", ...opens() },
      { text: LONG, lane: 1, start: 2, end: 8, when: "both" },
      { text: "reads", lane: 2, start: 1, end: 2.5, when: "now", isOutside: true, ...opens() },
      { text: LONG, lane: 2, start: 2.5, end: 3.5, when: "now", isOld: true, ...opens() },
      { text: "writes", lane: 2, start: 3.5, end: 8, when: "both", tone: "good", ...opens() },
      { text: LONG, lane: 3, start: 4, end: 5, when: "before", tone: "bad" },
      { text: "stores", lane: 3, start: 5, end: 6, when: "both", isOutside: true, ...opens() },
      { text: "opens", lane: 4, start: 0, end: 1, when: "both" },
      { text: "shows it", lane: 4, start: 7, end: 8, when: "both", ...opens() },
    ],
  },
};

const path: WalkPicture = {
  id: "path",
  name: "Where it goes",
  drawing: {
    kind: "flow",
    lanes: ["Editor", "Session", "View", "Browser"],
    boxes: [
      {
        id: "edit",
        text: "Sends its problems",
        lane: 0,
        column: 0,
        when: "both",
        ...opens("a.ts"),
      },
      { id: "read", text: "Reads the problems", lane: 1, column: 1, when: "now", ...opens("b.ts") },
      {
        id: "keep",
        text: "Keeps the last list",
        lane: 1,
        column: 2,
        when: "now",
        tone: "good",
        ...opens("b.ts"),
      },
      {
        id: "push",
        text: "Open page: sends an event",
        lane: 2,
        column: 3,
        when: "now",
        ...opens("c.ts"),
      },
      {
        id: "first",
        text: "New page: gets the kept list",
        lane: 2,
        column: 4,
        when: "now",
        ...opens("c.ts"),
      },
      {
        id: "draw",
        text: "Underlines each line",
        lane: 3,
        column: 5,
        when: "both",
        isOutside: true,
        ...opens("d.ts"),
      },
    ],
    arrows: [
      { from: "edit", to: "read", text: "editor update" },
      { from: "read", to: "keep", text: "operation" },
      { from: "keep", to: "push" },
      { from: "keep", to: "first", at: [placeIn("b.ts"), placeIn("c.ts")] },
      { from: "push", to: "draw", text: "line_markers", at: [placeIn("c.ts"), placeIn("d.ts")] },
      { from: "first", to: "draw", text: "editor_start", at: [placeIn("c.ts"), placeIn("d.ts")] },
    ],
  },
};

const swapped: WalkPicture = {
  id: "swapped",
  name: "What decides",
  drawing: {
    kind: "flow",
    lanes: ["Sender", "Rule", "Receiver"],
    boxes: [
      { id: "take", text: "Takes the payment", lane: 0, column: 0, when: "both", ...opens() },
      {
        id: "old",
        text: "Checks only the length",
        lane: 0,
        column: 1,
        when: "before",
        tone: "bad",
        ...opens(),
      },
      {
        id: "rule",
        text: "An empty address is refused",
        lane: 1,
        column: 1,
        when: "now",
        tone: "good",
        ...opens(),
      },
      {
        id: "back",
        text: "The payment goes back",
        lane: 1,
        column: 2,
        when: "now",
        tone: "good",
        isOld: true,
        ...opens(),
      },
      { id: "send", text: "Sends to nobody", lane: 0, column: 2, when: "before" },
      {
        id: "stuck",
        text: "The payment is lost",
        lane: 2,
        column: 3,
        when: "before",
        tone: "bad",
        ...opens(),
      },
    ],
    arrows: [
      { from: "take", to: "old" },
      { from: "take", to: "rule", text: "address" },
      { from: "rule", to: "back" },
      { from: "back", to: "take", text: "returns it", at: [placeIn("a.ts"), placeIn("b.ts")] },
      { from: "old", to: "send" },
      { from: "send", to: "stuck", text: "message" },
    ],
  },
};

const crowded: WalkPicture = {
  id: "crowded",
  name: "Where it goes",
  drawing: {
    kind: "flow",
    lanes: ["Host and git", "Reads", "Features", "Model"],
    boxes: [
      { id: "reviews", text: "Comments and reviews", lane: 0, column: 0, when: "both", ...opens() },
      { id: "commits", text: "Commit messages", lane: 0, column: 2, when: "both", ...opens() },
      { id: "files", text: "Attached files", lane: 0, column: 3, when: "both", ...opens() },
      {
        id: "unsent",
        text: "Drop what is not sent",
        lane: 1,
        column: 1,
        when: "now",
        tone: "good",
        ...opens(),
      },
      {
        id: "who",
        text: "Mark author, reviewer, bot",
        lane: 1,
        column: 2,
        when: "now",
        ...opens(),
      },
      {
        id: "short",
        text: "Overview, within 3 seconds",
        lane: 2,
        column: 3,
        when: "now",
        ...opens(),
      },
      { id: "tools", text: "Four tools to read", lane: 2, column: 4, when: "now", ...opens() },
      {
        id: "clean",
        text: "Texts cannot fake a block",
        lane: 2,
        column: 5,
        when: "now",
        tone: "good",
        ...opens(),
      },
      { id: "prompt", text: "First question", lane: 3, column: 5, when: "both", ...opens() },
      { id: "answer", text: "Answer to a tool call", lane: 3, column: 6, when: "both" },
    ],
    arrows: [
      { from: "reviews", to: "unsent" },
      { from: "unsent", to: "who" },
      { from: "who", to: "short", text: "author's, asked lines" },
      { from: "who", to: "tools", text: "all of them" },
      { from: "commits", to: "short", text: "first lines" },
      { from: "commits", to: "tools", text: "full messages" },
      { from: "files", to: "short", text: "titles" },
      { from: "files", to: "tools", text: "full text" },
      { from: "short", to: "clean" },
      { from: "tools", to: "clean" },
      { from: "clean", to: "prompt" },
      { from: "clean", to: "answer" },
    ],
  },
};

const pairs: [string, string][] = [
  ["0 0", "0 1"],
  ["0 1", "0 0"],
  ["0 0", "0 1"],
  ["0 1", "1 2"],
  ["1 2", "2 3"],
  ["2 3", "0 1"],
  ["1 0", "3 6"],
  ["3 6", "1 0"],
  ["2 3", "2 5"],
  ["2 5", "2 3"],
  ["4 0", "4 2"],
  ["4 2", "3 4"],
  ["3 4", "2 5"],
  ["2 5", "3 6"],
  ["0 4", "1 5"],
  ["1 5", "0 4"],
  ["3 1", "4 2"],
  ["0 6", "0 0"],
];
const spots = [...new Set(pairs.flat())];

/** As much as a flow may have: five lanes, seven columns, an arrow back between neighbors. */
const fullFlow: WalkPicture = {
  id: "full-flow",
  name: "Where it goes",
  drawing: {
    kind: "flow",
    lanes: ["Connection manager", "Scheduler", "Worker", "Object storage", "Browser"],
    boxes: spots.map((id, index): WalkBox => {
      const [lane, column] = id.split(" ").map(Number);
      return {
        id,
        lane: lane!,
        column: column!,
        text: index === 4 ? WORD : index % 2 === 0 ? LONG : "stores it",
        when: index % 5 === 0 ? "before" : "both",
        ...(index % 4 === 1 ? { tone: "good" as const } : {}),
        ...(index % 3 === 0 ? {} : opens()),
      };
    }),
    arrows: pairs.map(([from, to], index): WalkArrow => ({
      from,
      to,
      ...(index % 3 === 2
        ? {}
        : { text: ["asks for the next one", "answer", "thirtyMessagesAtATime"][(index % 7) % 3]! }),
      ...(index % 2 === 0 ? { at: [placeIn("a.ts"), placeIn("b.ts")] } : {}),
    })),
  },
};

const bytes: WalkPicture = {
  id: "bytes",
  name: "How it is laid out",
  drawing: {
    kind: "strips",
    unit: "bytes",
    strips: [
      {
        name: "Header",
        when: "before",
        cells: [
          { text: "length", size: 4, ...opens() },
          { text: "kind", size: 1, ...opens() },
          { text: "unused", size: 3, tone: "bad" },
          { text: "message", size: 24, ...opens() },
        ],
      },
      {
        name: "Header",
        when: "now",
        cells: [
          { text: "length", size: 4, ...opens() },
          { text: "kind", size: 1, ...opens() },
          { text: "checksum of the message", size: 3, tone: "good", ...opens() },
          { text: "message", size: 24, isOld: true, ...opens() },
        ],
      },
    ],
  },
};

const fullStrips: WalkPicture = {
  id: "full-strips",
  name: "How it is laid out",
  drawing: {
    kind: "strips",
    unit: "bytes",
    strips: Array.from({ length: 6 }, (_, strip) => ({
      name: ["Connection manager", "Index", "Block", "Block", "Footer", "Spare"][strip]!,
      when: (["both", "both", "before", "now", "both", "both"] as const)[strip]!,
      cells: Array.from({ length: strip === 0 ? 12 : strip + 1 }, (_cell, cell) => ({
        text: cell === 2 ? WORD : cell % 2 === 0 ? LONG : "size",
        size: [1, 0.1, 4096, 1e9][(cell + strip) % 4]!,
        ...(cell % 3 === 0 ? {} : opens()),
        ...(cell % 5 === 1 ? { tone: "good" as const } : {}),
      })),
    })),
  },
};

/** One of each kind as they usually are, and one of each with as much in it as it may have. */
export const walkPictures: readonly WalkPicture[] = [
  cases,
  race,
  path,
  swapped,
  crowded,
  bytes,
  fullTable,
  fullTime,
  fullFlow,
  fullStrips,
];
