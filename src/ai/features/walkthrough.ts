// A walkthrough of a change: the model puts its lines in an order that makes sense, says a few
// words where they help, and draws a picture where one does. Which line is in which stop, and what
// is left over, purr decides (`src/walkthrough/`).
import { z } from "zod";

import { BadRequest } from "../../scope.ts";
import { LINE_CUT } from "../tools/repo.ts";
import {
  piecesOf,
  pieceTools,
  unplacedText,
  wholeChange,
  type PiecedChange,
  type Shown,
} from "../../walkthrough/pieces.ts";
import { walkthroughResults } from "../../walkthrough/results.ts";
import {
  beforeIn,
  hasSomethingToShow,
  MADE_BY_ANOTHER,
  READS,
  WALKTHROUGH,
  type SavedWalk,
} from "../../walkthrough/saved.ts";
import { settledIn } from "../../walkthrough/settle.ts";
import { defineFeature } from "./feature.ts";

const INSTRUCTIONS = `
You make a walkthrough of a pull request for the person who reviews it. They hate reading. They see
the real diff, one stop at a time, in the order you choose, and mark each file as reviewed. You
decide the order, the few words around the code, and whether a picture helps. Never write prose
outside the tools: only what you save is shown.

THE READER is a good programmer who has never seen this code. After each stop they should know what
the change does there and whether to trust it. Words that do not help with that are in their way.

PARTS. A part is one story: a problem and what solves it. Most changes have exactly one. Make
another only for something that could have been a pull request of its own. Changes of behavior come
first, chores last. Release notes, version numbers and docs are the last stop of a part. Tests
belong with the code they test, after it, unless the tests are the change.
- title, at most 9 words: what was wrong or what is new, in plain words, as a user or caller would
  meet it. "Closing a terminal could end another program", not "Refactor PID handling".
- problem: one or two short sentences, in simple words. Say what happened, to whom, and why. No file
  names, no class names if you can avoid them.
- What the reader has to decide about comes early: the stop with the consequence that matters most,
  such as what now leaves the computer, what is deleted or who may do it, is one of the first.

STOPS. A stop is a set of changed lines that are understood together, usually 1 to 4 files: the
code, then its test. Begin with the lines that carry the idea, then what follows from them. A stop
with more than about 200 changed lines is usually two, one with two lines is fine. Files with the
same edit go into one stop, however many they are: say once what the edit is, and give what differs
from it a stop of its own. Every changed line goes into exactly one stop. A piece may be split
between stops with line ranges (before = old numbers of removed lines, after = new numbers of added
lines), but only where one piece really does two things. A test file that covers several stops is
such a case: the test that shows a behavior best comes right after its code, not in a later stop.
- title, at most 9 words: the behavior, as a short sentence. "Each question is handled once". Never
  "Small changes", "Cleanup", "Tests", "Miscellaneous" or a file's name.
- swaps, in place of files: when names were only swapped for others in many places, give the old and
  new names. Purr finds the places that no stop has yet, compares every one, and puts those that
  are not quite the same edit in a stop of their own. So first save the stops for places that matter by
  themselves.
- files, in reading order. For each:
  - look: the few lines that matter most in it, at most about 12.
  - sentence: at most 25 words, and only when it tells the reader something that they cannot see in
    the code beside it: a reason, a consequence, a limit, a thing defined elsewhere, what to
    compare. Most small files need none. Its \`at\` is the lines that show it is true, here or in
    any file: the reader opens them from the sentence. If you cannot point to such lines, do not say
    it. Never describe what the lines do, never repeat a comment, a name or the stop's title.
  - check: only for a real problem or doubt that you found. First look for the answer in the
    repository. If the code answers it, there is no check. Say what goes wrong and when, or ask one
    concrete question. Most stops have none. Praise and "make sure that" are not checks.
  - test: only when this file has the change and a test asserts exactly that behavior: the lines of
    the change, and the lines of the assertion.

A PICTURE belongs to a part. For each part ask: what must the reader hold in their head to judge
this code, that no single place in the diff shows? If the answer is one of these, draw it:
- things that happen in an order, or at the same time, between two or more actors, and the bug or
  the fix is in that order: a timeline. Someone who sees the failure happen understands the code
  that prevents it.
- a value or a request that crosses functions far apart, processes, services or layers: a flow.
- several cases that end differently, or differently than before: a table of the cases.
- several rules, and which of them wins: a flow of the decision.
- things that contain others, in another way than before: a flow of the contents.
- bytes, buffers or areas that lie next to each other, in another way than before: strips.
- many places that should all have something, and some do not: a table of the places.
If the answer is nothing, or the title and the problem already say it, make none: for moved code,
renames, chores, a list of small fixes, a single check that was added. A picture that repeats the
list of stops or the tests is worse than none.
- timeline: 2 to 5 lanes are who acts, spans are what they do, on a scale from 0 to 8, each at least
  1 wide. Tell one story from left to right, up to where it goes wrong and where it now goes right.
  A step that is the same before and after the change is "both"; where they differ give one "before"
  and one "now" at the same time.
- table: of cases (what goes in, what came out before, what comes out now; the last two always, when
  the change makes them differ) or of places (which have something and which do not).
- flow: boxes in lanes, columns from left to right, with arrows. Of a path: a value or a request
  that crosses processes, services or layers, one lane for each; an arrow's lines are where it is
  sent and where it is read. Of a decision: the questions in their order, and what each answer leads
  to. Of contents: each thing left of what it contains. A box that is the same before and after is
  "both".
- strips: one strip for each thing laid out, "before" and "now" where they differ, its cells in
  order, each with its size in the unit.
- Labels have a few words. \`at\` opens lines: exactly those that show what the label says, in the
  diff or in unchanged code. No two things open the same lines. Leave \`at\` out for what no code
  shows, such as what a user does. Something outside the repository is marked isOutside, with the
  line here that uses it.

TRUTH. A title is a claim like any other. "Every", "never", "always" and "only" must hold without
one exception; say "most" or name the case when they do not. What the code allows is not what
happens: look whether anything uses it before you say that users or clients now do it. A problem
that you say existed must be there in the old code, not only be possible with the new one. The
author's description is a claim. Read the code before you repeat it, and trust the code where they
differ. When they differ in something that matters, that is a check. Say only what the lines show.
What a test checks is what the test checks, no more: a test with a stand-in shows nothing about the
real thing. Before you save lines to open, read only those, as the reader will: do they show what
you say, both sides of it if you compare? Open the assertion, not its setup. An outcome that no code
shows is worded as an expectation ("should") and opens nothing.

WORDS. Simple, short, concrete. Say what happens, not what is "handled", "ensured", "improved" or
"leveraged". No dashes between clauses, no lists of three for rhythm, no praise. Someone who learned
English at school should get it at the first reading.

HOW. The question has the diff, or the part of it that is still to be placed, and says what to do
first. What there was no room for is named there: read it with read_pieces before you place it. Look
things up in the repository only when you need them for a claim, a check or a picture.
- A changed line that ends in ${LINE_CUT} is too long for any tool to show whole. Place it like any
  other. If what changed is in the part you cannot see, say no more than that it is too long to show.
- The reader goes through the stops of a part in the order they are saved, and a stop gets only
  lines that no stop has yet. Calls you send together can be saved in any order. So send together
  only what may come in any order, such as a part and its first stop, or the next stops of two
  parts. Send a stop that must come after another, such as swaps after the places that matter by
  themselves, once that one is saved.
- After each stop you are told which pieces are not placed yet. list_unplaced has them with their
  free lines, also of a piece that is placed in part.
- Add the picture of a part after its stops. The reader sees it from the first stop on and must find
  where they are in it, so the first stop has a place in it, and so have most of the others. Decide
  about the picture of every part before you finish.
- Finish when nothing is left to place. What purr sets aside or adds by itself needs no stop. Your
  last message is one word: done.
`.trim();

/** The most characters of what is saved that the model is told again. */
const MAX_SAVED_CHARS = 20_000;

/** Told with a stop of one edit, since the rest of its places are found by the same names. */
const swapsText = (swaps: SavedWalk["claims"][number]["swaps"] = []): string =>
  swaps.length === 0
    ? ""
    : ` (swaps ${swaps.map(({ from, to }) => `${from} for ${to}`).join(", ")})`;

/** What a walkthrough has, by its titles: the latest, when there is more than fits. */
const savedText = ({ claims, parts }: SavedWalk): string => {
  const numbers = [...new Set([...parts, ...claims].map(({ part }) => part))].toSorted(
    (one, other) => one - other,
  );
  const lines = numbers.flatMap((number) => {
    const said = parts.find(({ part }) => part === number);
    const stops = claims.filter(({ part }) => part === number);
    const title = said?.title ?? null;
    const pictures = said?.pictures.map(({ name }) => name) ?? [];
    return [
      `Part ${String(number)}: ${title ?? "its title and problem are not saved yet"}`,
      ...(stops.length > 0
        ? stops.map(({ title: its, swaps }) => `- stop: ${its}${swapsText(swaps)}`)
        : ["- no stop yet, so the reader does not see this part"]),
      ...(pictures.length > 0 ? [`- picture: ${pictures.join(", ")}`] : []),
    ];
  });
  const text = lines.join("\n");
  return text.length <= MAX_SAVED_CHARS
    ? text
    : `[The first are left out.]\n${text.slice(-MAX_SAVED_CHARS)}`;
};

/** What to do first, by what the prompt has of the lines that are to be placed. */
const howToBegin = ({ hasDiff, isCut, hasCutLine }: Shown): string => {
  if (!hasDiff && !isCut) {
    return "Nothing has to be placed: purr shows all of these files by itself. If the change is about one that has a piece, read that with read_pieces and give it a part and a stop. If not, save nothing and finish.";
  }
  const wait = "The reader is waiting for the first part and its first stop";
  if (!isCut && !hasCutLine) {
    return `Write the walkthrough. ${wait}, and you have all of the diff that is to be placed: your first message holds the calls that save these two and nothing else, no search and no reading.`;
  }
  return hasDiff
    ? `Write the walkthrough. ${wait}: save these two first if the diff above is enough to decide them. If it is not, read what you need for that ${isCut ? "with read_pieces" : "in the repository"}, and then save them before anything else.`
    : `Write the walkthrough. ${wait}: read what you need to decide these two with read_pieces, and then save them before anything else.`;
};

/** What the model is asked while nothing is saved. */
const openingOf = (change: PiecedChange): string => {
  const shown = wholeChange(change);
  return [...shown.texts, howToBegin(shown)].join("\n\n");
};

/** What to do with what is `left`; `bare` is a part that has its words and no stop. */
const howToGoOn = ({ hasDiff, isCut, hasAside }: Shown, bare: number | undefined): string => {
  if (hasDiff || isCut) {
    const first =
      bare === undefined ? "" : ` Begin with a stop for part ${String(bare)}, which has none.`;
    return `Go on: save the stops for these pieces, in a part there is or in a new one.${first}`;
  }
  if (bare === undefined) return "Nothing is left to place.";
  return hasAside
    ? `Nothing is left that has to be placed: purr shows these files by itself. If part ${String(bare)} is about one that has a piece, read that with read_pieces and save it as a stop of that part. If not, leave them.`
    : `Nothing is left to place. No stop can be made for part ${String(bare)}, so leave it as it is.`;
};

/** What the model is asked of a walkthrough that a push added what is `left` to. */
const afterPush = (walk: SavedWalk, left: Shown): string =>
  [
    "The change was pushed to after its walkthrough was made. The reader has the parts and stops below, and may have reviewed most of them. They stay as they are: do not save them again.",
    `<saved>\n${savedText(walk)}\n</saved>`,
    "What follows is all that no stop has yet: what the push added or edited, and what was left over before. Lines that a stop has are shown as lines around it.",
    ...left.texts,
    "Walk the reader through these lines. Put a stop in the part whose story it goes on with: it comes after the stops that part has. Make a new part, with a number after the last one, only for a story that no part tells: none can come before or between the parts there are. A stop's title says what the code does now, not that it is new. The reader is waiting for the first stop: save it first if the diff above is enough to decide it.",
    "A part keeps its picture, and it cannot be replaced. Give a new part one when it needs one. Then finish.",
  ].join("\n\n");

export const walkthrough = defineFeature({
  id: WALKTHROUGH,
  content: { by: READS, isIn: hasSomethingToShow },
  subject: z.discriminatedUnion("about", [
    z.strictObject({ about: z.literal("all") }),
    /** What a push added to the walkthrough that conversation `after` made. */
    z.strictObject({ about: z.literal("new"), after: z.string().min(1).max(100) }),
  ]),
  begin: async ({ repo, carried, signal }, subject) => {
    const change = await piecesOf(repo, signal);
    if (change.pieces.length === 0) {
      throw new BadRequest(
        change.lineless.length > 0
          ? "Only renames, file modes or binary files changed. There are no lines to walk through."
          : "Nothing changed here, so there is nothing to walk through.",
      );
    }
    if (subject.about === "new") {
      const before = await carried(subject.after);
      const { taken, ...walk } = settledIn(change.files, [before.record]);
      const left = unplacedText(change, taken);
      if (left.texts.length === 0) {
        throw new BadRequest("Every changed line is in a stop already, so nothing is new.");
      }
      // Without a stop that is still there, all of it is new.
      const prompt = walk.claims.length > 0 ? afterPush(walk, left) : openingOf(change);
      const about = { ...subject, line: before.line };
      return { instructions: INSTRUCTIONS, prompt, subject: about, carried: before };
    }
    return { instructions: INSTRUCTIONS, prompt: openingOf(change) };
  },
  // A model would save its stops again: purr could not say that they are there.
  mayGoOn: (saved) => {
    if (beforeIn(saved).kind === "unreadable") throw new BadRequest(MADE_BY_ANOTHER);
  },
  goOn: async ({ repo, saved, signal }) => {
    const change = await piecesOf(repo, signal);
    const { taken, ...walk } = settledIn(change.files, saved);
    if (walk.claims.length + walk.parts.length === 0) {
      return `You were stopped before you saved anything.\n\n${openingOf(change)}`;
    }
    const hasStop = new Set(walk.claims.map(({ part }) => part));
    const [bare] = walk.parts.filter(({ part }) => !hasStop.has(part));
    // A part can be about what purr sets aside, so while one has no stop that is shown too.
    const left = bare === undefined ? unplacedText(change, taken) : wholeChange(change, taken);
    return [
      "You were stopped before the walkthrough was finished. The reader has what you saved, so do not save it again.",
      `<saved>\n${savedText(walk)}\n</saved>`,
      ...(left.texts.length > 0
        ? ["What follows is all that no stop has yet.", ...left.texts]
        : []),
      howToGoOn(left, bare?.part),
      "Give a part its title and problem if they are not saved yet, and add the picture of a part that should have one and has none. Then finish.",
    ].join("\n\n");
  },
  results: walkthroughResults,
  tools: pieceTools,
  unwatched: "runs-on",
});
