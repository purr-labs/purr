// Line correspondence off the server's event loop: a large hunk's similarity
// scoring can take a while, and the service kills this worker when a call
// runs past its budget. See src/correspondenceService.ts.
import { parentPort } from "node:worker_threads";

import { previousLine, type CorrespondenceInput, type PreviousLine } from "./lineCorrespondence.ts";

export interface CorrespondenceJob {
  id: number;
  input: CorrespondenceInput;
}

export interface CorrespondenceResult {
  id: number;
  result: PreviousLine;
}

parentPort?.on("message", (job: CorrespondenceJob) => {
  const reply: CorrespondenceResult = { id: job.id, result: previousLine(job.input) };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(reply);
});
