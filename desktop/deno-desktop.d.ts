// Ambient declaration for the `deno desktop` runtime surface `desktop/main.ts`
// uses. Deno 2.9.6's bundled libs do not expose it to `deno check`; the
// runtime object exists inside a `deno desktop`-built binary (spike: finding 5).
// Keep this to exactly what main.ts calls.
declare namespace Deno {
  interface BrowserWindowOptions {
    title?: string;
    width?: number;
    height?: number;
  }
  class BrowserWindow {
    constructor(options?: BrowserWindowOptions);
    addEventListener(type: "close", listener: () => void): void;
  }
}
