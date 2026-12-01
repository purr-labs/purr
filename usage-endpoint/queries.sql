-- usage-endpoint/queries.sql
-- Run with: wrangler d1 execute purr-usage --remote --command="$(cat queries.sql)"
-- (a remote --file run prints no rows)
-- (there is no package script: the report needs the owner's wrangler login)

-- installs alive right now (30d active)
SELECT COUNT(*) AS active_30d FROM installs WHERE last_seen > date('now', '-30 days');

-- version adoption
SELECT version, COUNT(*) AS installs FROM installs
WHERE last_seen > date('now', '-14 days')
GROUP BY version ORDER BY installs DESC, version ASC;

-- host breakdown (distinct installs over 30d)
SELECT host, COUNT(DISTINCT install_id) AS installs FROM install_identities
WHERE last_seen > date('now', '-30 days')
GROUP BY host ORDER BY installs DESC, host ASC;

-- company breakdown: Enterprise Managed User shortcodes (distinct installs over 30d)
SELECT company, COUNT(DISTINCT install_id) AS installs FROM install_identities
WHERE company <> '' AND last_seen > date('now', '-30 days')
GROUP BY company ORDER BY installs DESC, company ASC;

-- 30-day retention by weekly cohort -- the one that matters
SELECT strftime('%Y-W%W', i.first_seen) AS cohort,
       COUNT(DISTINCT i.install_id) AS installed,
       COUNT(DISTINCT CASE WHEN julianday(d.day) - julianday(i.first_seen)
                                BETWEEN 28 AND 35 THEN d.install_id END) AS still_here
FROM installs i LEFT JOIN install_days d USING (install_id)
GROUP BY cohort ORDER BY cohort;
