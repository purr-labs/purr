# Rate-limit response headers

All edge routes attach `X-RateLimit-Remaining` and `X-RateLimit-Reset` before forwarding upstream.

| Header | Meaning |
| --- | --- |
| `X-RateLimit-Remaining` | Requests left in the current window. |
| `X-RateLimit-Reset` | Seconds until the window resets. |
