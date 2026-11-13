import { parentPort } from "node:worker_threads";
import type {
  MoveWorkerDetectRequest,
  MoveWorkerErrorResponse,
  MoveWorkerSuccessResponse,
} from "../../src/moveWorker.ts";

const send = (msg: unknown): void => {
  parentPort?.["postMessage"](msg);
};

parentPort?.on("message", (req: MoveWorkerDetectRequest) => {
  // Phase A runs without outlines; simulate successful Phase A
  if (!req.outlines) {
    const success: MoveWorkerSuccessResponse = {
      id: req.id,
      ok: true,
      result: {
        moves: [],
        curtailed: false,
        skippedFiles: 0,
        skippedPaths: [],
      },
    };
    send(success);
    return;
  }

  // Phase B and historical runs pass outlines; simulate cat-file failure during blob loading
  const response: MoveWorkerErrorResponse = {
    id: req.id,
    ok: false,
    error: "git cat-file failed with status 1: fatal: simulated cat-file process failure",
  };
  send(response);
});
