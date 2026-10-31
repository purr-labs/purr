-- usage-endpoint/queries.sql
-- Run with: bun run usage:report (or wrangler d1 execute purr-usage --file queries.sql)

-- installs alive right now (30d active)
SELECT COUNT(*) AS active_30d FROM installs WHERE last_seen > date('now', '-30 days');

-- version adoption
SELECT version, COUNT(*) AS installs FROM installs
WHERE last_seen > date('now', '-14 days')
GROUP BY version ORDER BY installs DESC, version ASC;

-- host breakdown (distinct installs over 30d)
SELECT host, COUNT(DISTINCT install_id) AS installs FROM pings
WHERE day > date('now', '-30 days')
GROUP BY host ORDER BY installs DESC, host ASC;

-- 30-day retention by weekly cohort -- the one that matters
SELECT strftime('%Y-W%W', i.first_seen) AS cohort,
       COUNT(DISTINCT i.install_id) AS installed,
       COUNT(DISTINCT CASE WHEN julianday(p.day) - julianday(i.first_seen)
                                BETWEEN 28 AND 35 THEN p.install_id END) AS still_here
FROM installs i LEFT JOIN pings p USING (install_id)
GROUP BY cohort ORDER BY cohort;
