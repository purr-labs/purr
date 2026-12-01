# Purr Usage Telemetry Endpoint

A portable HTTP endpoint receiving daily usage heartbeats from purr clients.

Ingestion is standards-only (`Request` -> `Response`) over a four-method storage
port (`record`, `forget`, `expire`, `report`), implemented as one SQL store
(`sqlStore`) over one SQL interface with three adapters: the Cloudflare D1
Worker binding (passed to `sqlStore` as is), a standalone SQLite instance (`sqliteStore` via
`bunSqliteDb`), and Cloudflare's D1 HTTP API (`httpD1`).

## Deployment (Cloudflare Workers + D1)

1. Create the D1 database:

   ```bash
   wrangler d1 create purr-usage
   ```

2. Paste the returned `database_id` into `usage-endpoint/wrangler.toml` under `[[d1_databases]]`.

3. Apply the database schema to a fresh database (or reset an existing one — see "Reset & deploy" below):

   ```bash
   wrangler d1 execute purr-usage --remote --file schema.sql
   ```

4. Deploy the Worker:

   ```bash
   wrangler deploy
   ```

5. **Custom hostname:** `wrangler.toml` declares `usage.purr-labs.com` as a
   custom domain, so `wrangler deploy` attaches it, DNS record and certificate
   included. The hostname is permanent in practice because shipped clients bake
   in the URL they were built with; changing providers in the future is a DNS
   change.

6. **Retention cron:**
   The daily retention cron (`0 0 * * *`) is configured in `wrangler.toml` and runs
   `store.expire(cutoff)` (24 months back, clamped to month end). Verify in the dashboard
   under Triggers that the Scheduled Event is active.

7. **Rate limiting:**
   Rate limiting is enforced at Cloudflare's edge, not in application code (no IP addresses
   are logged or stored). In Cloudflare Dashboard -> Security -> WAF -> Rate Limiting Rules:
   - Match: URI path equals `/usage/v1` (`USAGE_PATH` in `@purr/constants`).
     The free plan allows one rule per zone, matching on path only.
   - Rate: 3 requests per 10 seconds per IP (the free plan counts in 10-second windows)
   - Action: Block (429) or Managed Challenge

   One request now writes up to ten rows (the install, up to eight identities
   and the day) instead of three. Check the D1 plan's daily write limit.

8. **Operational Policy: Never restore from Time Travel:**
   The telemetry database is a usage counter, not a system of record.
   **Never restore the telemetry database from D1 Time Travel.**
   A point-in-time restore could resurrect installs, identity rows or days that were erased under a GDPR/privacy erasure request.
   If data is lost, it stays lost. If a disaster recovery restore is ever unavoidable, re-run `expire` and replay all pending `forget` requests immediately.

9. Set `USAGE_ENDPOINT` in `packages/constants/src/index.ts` to the deployed custom domain URL once verified.

## Reset & deploy

When rolling out a schema change to the remote D1 database, drop the existing
tables, re-apply `schema.sql`, and deploy the Worker from `usage-endpoint/`:

```sh
wrangler d1 execute purr-usage --remote --command "DROP TABLE IF EXISTS pings; DROP TABLE IF EXISTS install_logins; DROP TABLE IF EXISTS installs; DROP TABLE IF EXISTS install_identities; DROP TABLE IF EXISTS install_days;"
wrangler d1 execute purr-usage --remote --file schema.sql
wrangler deploy
```

Until older clients update, their reports are refused (`400`) and retried
without opting them out. Never restore from D1 Time Travel.

## Erasure requests

`PRIVACY.md` promises people can have their data deleted. Honour it with:

```sh
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_D1_DATABASE_ID=... CLOUDFLARE_API_TOKEN=...
bun usage-endpoint/scripts/forget.ts --install-id <uuid>
bun usage-endpoint/scripts/forget.ts --handle <github-username>
```

Anyone can email a username, so check the request comes from its owner
before erasing by handle — for example, ask for the install ID (shown in
Settings → Privacy and by `purr telemetry`), which only the user's machine
holds.

This runs the same `forget` the contract suite tests, over the D1 HTTP API,
rather than hand-written SQL: erasure by handle has conditional rules (drop
that handle's rows; drop the install only when no other handle remains on it)
that are easy to get subtly wrong at 11pm with someone waiting on a reply.

`--handle` matches github.com usernames only, and spares an install that
another handle also used. Anonymous host rows and company signals do not
count as another person. An Enterprise Managed User's name is never stored
(only the company shortcode is), so erase that person's install by install
ID. Accounts on a GitHub Enterprise Server host are erased by install ID too:
their names are never stored. Erasing by install ID removes it outright.

Note that erasure does not stop collection — a user who keeps running purr
with reporting on reappears the next day as a new record. Say so when you
reply, or they will reasonably think the deletion failed.
