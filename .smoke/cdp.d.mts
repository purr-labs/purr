export function getFreePort(): Promise<number>;

/** A message from Chrome: a reply (`id`) or an event (`method`), on a session or the browser. */
export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export class ChromeClient {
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
