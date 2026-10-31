# Provider Migration Runbook: Cloudflare D1 -> Bun/SQLite

This runbook details how to migrate the purr usage endpoint from Cloudflare Workers + D1 to a self-hosted Bun + SQLite instance (`adapters/bun.ts`).

Because the client connects to a custom domain we own, provider migration requires zero client updates.

---

## 1. Preparation

1. Provision the target host with Bun >= 1.4.3 and clone the repository.
2. Ensure the firewall and reverse proxy (e.g. Caddy/Nginx) route HTTPS for the endpoint hostname to `adapters/bun.ts`.
3. Set environment variables:
   - `PORT=3000`
   - `PURR_USAGE_DB=/var/lib/purr-usage/usage.db`

---

## 2. Export from Cloudflare D1

Export the remote D1 database to a SQL dump:

```bash
wrangler d1 export purr-usage --remote --output=/tmp/d1-export.sql
```

Inspect the dump to ensure table definitions match `schema.sql`.

---

## 3. Import into SQLite

Create and initialize the target SQLite database:

```bash
sqlite3 /var/lib/purr-usage/usage.db < /tmp/d1-export.sql
```

---

## 4. Verify Row Counts and State

Compare row counts between D1 and the target SQLite database, and verify that `pings.host` is populated:

```bash
# On D1
wrangler d1 execute purr-usage --remote --command="SELECT COUNT(*) FROM installs; SELECT COUNT(*) FROM install_logins; SELECT COUNT(*) FROM pings; SELECT COUNT(*) FROM pings WHERE host IS NULL;"

# On SQLite
sqlite3 /var/lib/purr-usage/usage.db "SELECT 'installs', COUNT(*) FROM installs; SELECT 'install_logins', COUNT(*) FROM install_logins; SELECT 'pings', COUNT(*) FROM pings; SELECT 'pings_null_host', COUNT(*) FROM pings WHERE host IS NULL;"
```

Verify that counts match exactly and no `pings.host` rows are NULL.

Run the test suite queries (`queries.sql`) against the new SQLite instance:

```bash
sqlite3 /var/lib/purr-usage/usage.db < queries.sql
```

---

## 5. Cut Over DNS

1. Update the DNS record (A/AAAA or CNAME) for the endpoint domain to point to the new Bun/SQLite server.
2. Reduce DNS TTL to 60 seconds prior to migration if possible.

---

## 6. Handle the Dual-Write Window

During DNS propagation (typically minutes to hours depending on TTL), both Cloudflare D1 and the new Bun/SQLite server may receive client pings.

1. **Pings:** Pings are idempotent (`PRIMARY KEY (install_id, day)`).
2. **Reconciliation:** After DNS propagation is complete (traffic to Cloudflare drops to 0):
   - Export any new pings written to D1 during the cutover window (copying `host` alongside `install_id` and `day`):
     ```bash
     wrangler d1 execute purr-usage --remote --command="SELECT install_id, day, host FROM pings WHERE day >= date('now', '-2 days');" --json > /tmp/d1-recent-pings.json
     ```
   - Insert any missing pings into SQLite, updating same-day host if needed (`ON CONFLICT (install_id, day) DO UPDATE SET host = excluded.host`).

---

## 7. Queue and Replay Erasure Requests (`forget`)

Erasure requests arriving during cutover are queued and applied to every copy that could still serve traffic or be rolled back to, before cutover is called complete.

1. During the cutover window, queue all incoming erasure (`forget`) requests in a migration log.
2. Execute each erasure on **both** the Cloudflare D1 database and the new Bun/SQLite database:
   ```bash
   # On D1: call forget() or run corresponding delete statements
   # On SQLite: call forget() via sqliteStore
   ```
3. Only mark the cutover complete when all queued erasures have been verified on both copies.

---

## 8. Rollback Procedure

If issues arise on the new Bun/SQLite service before full cutover:

1. Revert DNS records to point back to Cloudflare Workers.
2. Export recent pings from SQLite and replay into D1 (`INSERT OR IGNORE`).
3. Replay any erasure requests logged during the failed window against D1.
4. Verify D1 status and resume normal operations.

---

## 9. Decommissioning Cloudflare

Once DNS has fully propagated, traffic to Cloudflare is 0 for at least 48 hours, and final reconciliation and erasures are replayed:

1. Update `wrangler.toml` or set Worker environment variable `RETIRED=1`.
2. Disable the Cloudflare Worker route.
3. Delete the D1 database after a 30-day safety hold.
