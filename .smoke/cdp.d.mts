export function getFreePort(): Promise<number>;

/** A message from Chrome: a reply (`id`) or an event (`method`), on a session or the browser. */
export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

/** Chrome ended, or dropped the connection, while it was being driven. */
export class ChromeGoneError extends Error {}

export class ChromeClient {
  constructor(
    proc: unknown,
    ws: unknown,
    port: number,
    versionData: unknown,
    profileDir: string,
    args: string[],
  );
  /** Called with every message Chrome sends, events from every session included. */
  eventListeners: Set<(message: CdpMessage) => void>;
  static launch(
    chromeProfileDir: string,
    options?: { reducedMotion?: boolean; extraArgs?: string[] },
  ): Promise<ChromeClient>;
  createTarget(): Promise<{ targetId: string; sessionId: string }>;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  close(): Promise<void>;
}
