declare const __PURR_PERF__: boolean;

interface Window {
  __purrPerf?: import("./perfProbe.ts").PurrPerfProbe;
}
