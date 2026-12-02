// A highlight worker whose first job crashes it: the crash listener is
// registered first, then the real worker, which handles every later job. One
// engine per worker, as in production: a second engine of its own would race
// the real worker's grammar loads in the same thread.
import "./crashOnFirstJob.ts";
import "../../src/highlightWorker.ts";
