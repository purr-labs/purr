declare const __PURR_PERF__: boolean;
declare const __PURR_VERSION__: string;

interface Window {
  __purrPerf?: import("./perfProbe.ts").PurrPerfProbe;
}
