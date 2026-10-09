import { test } from "node:test";
import assert from "node:assert/strict";
import type { DiffFile } from "@purr/api-types";
import { scenario } from "./helpers/reviewScenario.ts";
import { shapeOf } from "../src/review.ts";

const BEFORE = `export const syncIwgAvailabilityHandler = (req: Request, res: Response) => {
  const { range } = syncIwgAvailabilityHandlerRequestBodyZod.parse(req.body);
  return withJobMonitor(RANGE_TO_MONITOR[range], async () => {
    res.status(HttpStatusCode.NoContent).send();
    await iwgAvailabilityService.syncIwgAvailabilityForRecentlyViewedContainers(
      range
    );
  });
};

const setHostOrganizationFieldsToSelect = [
  'hostOrganizationConfig',
  '_id',
] as const satisfies (keyof IUser)[];

export const setHostOrganizationHandler = (req: Request, res: Response) => {
  return withJobMonitor(
    JOB_MONITOR_NAME.set_host_organization_on_spaces,
    async () => {
      res.status(HttpStatusCode.NoContent).send();
      await User.find<
        Pick<IUser, (typeof setHostOrganizationFieldsToSelect)[number]>
      >({
        type: UserType.Host,
        'hostOrganizationConfig.hostOrganization': { $ne: null },
      })
        .select(setHostOrganizationFieldsToSelect)
        .lean()
        .cursor()
        .eachAsync(
          async (userBatch) => {
            await setHostOrganizationOnAllSpaces(
              userBatch as Required<
                Pick<IUser, (typeof setHostOrganizationFieldsToSelect)[number]>
              >[]
            );
          },
          { batchSize: 100 }
        );
    }
  );
`;

const AFTER = `export const syncIwgAvailabilityHandler = (req: Request, res: Response) => {
  const { range } = syncIwgAvailabilityHandlerRequestBodyZod.parse(req.body);
  return withJobMonitor(IWG_RANGE_TO_MONITOR[range], async () => {
    res.status(HttpStatusCode.NoContent).send();
    await iwgAvailabilityService.syncIwgAvailabilityForRecentlyViewedContainers(
      range
    );
  });
};

const syncNexudusAvailabilityHandlerRequestBodyZod = z.object({
  range: z.enum(AVAILABILITY_SYNC_RANGES),
});

const NEXUDUS_RANGE_TO_MONITOR: Record<
  AvailabilitySyncRange,
  JOB_MONITOR_NAME
> = {
  near: JOB_MONITOR_NAME.sync_nexudus_availability_near,
  mid: JOB_MONITOR_NAME.sync_nexudus_availability_mid,
  far: JOB_MONITOR_NAME.sync_nexudus_availability_far,
};

export const syncNexudusAvailabilityHandler = (req: Request, res: Response) => {
  const { range } = syncNexudusAvailabilityHandlerRequestBodyZod.parse(
    req.body
  );
  return withJobMonitor(NEXUDUS_RANGE_TO_MONITOR[range], async () => {
    res.status(HttpStatusCode.NoContent).send();
    await nexudusAvailabilityService.syncNexudusAvailabilityForRecentlyViewedContainers(
      range
    );
  });
};

const setHostOrganizationFieldsToSelect = [
  'hostOrganizationConfig',
  '_id',
] as const satisfies (keyof IUser)[];

export const setHostOrganizationHandler = (req: Request, res: Response) => {
  return withJobMonitor(
    JOB_MONITOR_NAME.set_host_organization_on_spaces,
    async () => {
      res.status(HttpStatusCode.NoContent).send();
      await User.find<
        Pick<IUser, (typeof setHostOrganizationFieldsToSelect)[number]>
      >({
        type: UserType.Host,
        'hostOrganizationConfig.hostOrganization': { $ne: null },
      })
        .select(setHostOrganizationFieldsToSelect)
        .lean()
        .cursor()
        .eachAsync(
          async (userBatch) => {
            await setHostOrganizationOnAllSpaces(
              userBatch as Required<
                Pick<IUser, (typeof setHostOrganizationFieldsToSelect)[number]>
              >[]
            );
          },
          { batchSize: 100 }
        );
    }
  );
`;

interface DiffRow {
  side: "LEFT" | "RIGHT";
  line: number;
}

void test("shapeOf: a -U1 hunk with two change runs yields two regions", () => {
  const file: DiffFile = {
    path: "test.ts",
    oldPath: "test.ts",
    displayPath: "test.ts",
    oldBlob: "1111111111111111111111111111111111111111",
    newBlob: "2222222222222222222222222222222222222222",
    status: "modified",
    binary: false,
    additions: 2,
    deletions: 2,
    hunks: [
      {
        header: "@@ -2,5 +2,5 @@",
        oldStart: 2,
        newStart: 2,
        lines: [
          { type: "context", oldNumber: 2, newNumber: 2, text: "c1" },
          { type: "del", oldNumber: 3, newNumber: null, text: "del1" },
          { type: "add", oldNumber: null, newNumber: 3, text: "add1" },
          { type: "context", oldNumber: 4, newNumber: 4, text: "c2" },
          { type: "del", oldNumber: 5, newNumber: null, text: "del2" },
          { type: "add", oldNumber: null, newNumber: 5, text: "add2" },
          { type: "context", oldNumber: 6, newNumber: 6, text: "c3" },
        ],
      },
    ],
  };

  const shape = shapeOf(file);
  assert.deepEqual(shape.regions, [3, 1, 3, 1, 5, 1, 5, 1]);
});

for (const mode of ["shown", "hidden"] as const) {
  void test(`repro: reviewable changes where -U0 and -U1 disagree on placement (${mode} mode)`, async (t) => {
    const s = await scenario(t, [{ "repro.ts": BEFORE }, { "repro.ts": AFTER }]);
    if (mode === "hidden") {
      await s.setMode("hidden");
    }

    const url =
      mode === "hidden" ? `${s.pr}/diff?path=repro.ts&ws=hide` : `${s.pr}/diff?path=repro.ts`;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    const data = (await res.json()) as { files: DiffFile[] };
    assert.equal(data.files.length, 1);
    const displayFile = data.files[0]!;

    const rows: DiffRow[] = [];
    for (const hunk of displayFile.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "del" && typeof line.oldNumber === "number") {
          rows.push({ side: "LEFT", line: line.oldNumber });
        } else if (line.type === "add" && typeof line.newNumber === "number") {
          rows.push({ side: "RIGHT", line: line.newNumber });
        }
      }
    }

    assert.ok(rows.length > 0, "display diff has changed rows");

    for (const r of rows) {
      const writeRes = await s.lines("head", "repro.ts", r.side, r.line, r.line, true, mode);
      assert.equal(writeRes.status, 200);
      const cov = await s.coverage("head", "repro.ts", mode);
      if (r.side === "RIGHT") {
        assert.ok(
          cov.newLines.includes(r.line),
          `RIGHT line ${r.line} of repro.ts should be covered`,
        );
      } else {
        assert.ok(
          cov.oldLines.includes(r.line),
          `LEFT line ${r.line} of repro.ts should be covered`,
        );
      }
    }

    const session = await s.session();
    const f = session.headFiles.find((file) => file.path === "repro.ts");
    assert.ok(f, "repro.ts present in headFiles");
    assert.equal(f.reviewed, true, "file should finish review");
    assert.equal(f.coverage?.covered, f.coverage?.total);
    assert.equal(f.coverage?.total, rows.length);
  });
}
