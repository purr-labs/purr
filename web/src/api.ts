export const api = async <T = unknown>(path: string, options?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { "content-type": "application/json" } : undefined,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || payload.error || "request failed");
  return payload;
};

/** A JSON-bodied request with an explicit method (POST, PATCH, DELETE…). */
export const send = <T = unknown>(method: string, path: string, body?: unknown): Promise<T> =>
  api<T>(path, { method, body: JSON.stringify(body ?? {}) });

export const post = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  send<T>("POST", path, body);
