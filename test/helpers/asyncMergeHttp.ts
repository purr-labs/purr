// What `gh api --include` prints for a merge-async response: the status line,
// headers, a blank line, then the JSON body. `httpError` wraps it in fakeGh's
// `!partial:` form: gh exits 1 for a non-2xx status but stdout still has it all.

export const http = (status: string, body: unknown): string =>
  `HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`;

export const httpError = (status: string, body: unknown): string =>
  `!partial:${http(status, body)}`;
