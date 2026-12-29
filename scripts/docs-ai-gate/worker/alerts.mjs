// Spending alerts: the ledger side. Row A7.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#alerts-and-the-off-switch
//
// The ledger decides which alerts are due and remembers which were posted, so
// each threshold alerts once however often, late or early the hourly
// docs-ai-alerts.yml runs. An alert is due when:
//
// - month:<YYYY-MM>:<pct>  live spend for the UTC month (settled charges plus
//   open holds, attributed to the start month, as reserve.mjs counts it)
//   reaches 50, 75 or 90 percent of the month's allowance. The previous month
//   is checked too, so a crossing just before midnight is not lost.
// - pr:<owner/name>#<pr>   a PR's live spend reaches its allowance, or a job on
//   it was refused with pr-limit since the start of the previous month.
//   Reservations hold a job's full cap, so a PR is usually refused before its
//   charges reach the exact allowance.
//
// Detection inserts each alert once by its ID. It stays pending until the
// workflow reports it posted, so a failed Slack post is retried next run and a
// posted alert never comes back, even if settlement later lowers the spend.
// Replays never count. The off switch does not stop alerts: they call no model.

export const THRESHOLDS = [50, 75, 90];
export const ALERT_ID = new RegExp(
  `^(month:\\d{4}-\\d{2}:(${THRESHOLDS.join("|")})|pr:[\\w.-]+/[\\w.-]+#[1-9]\\d*)$`
);

// Mark `sent` alert IDs as posted, record any newly due alert, and return the
// alerts still to post, oldest first. One D1 batch, so one transaction.
export async function syncAlerts(db, policy, sent, {now = Date.now} = {}) {
  const at = new Date(now());
  const iso = at.toISOString();
  const prevMonth = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1))
    .toISOString()
    .slice(0, 7);
  const results = await db.batch([
    db
      .prepare(
        `UPDATE alerts SET sent_at = ?2
         WHERE sent_at IS NULL AND alert_id IN (SELECT value FROM json_each(?1))`
      )
      .bind(JSON.stringify(sent), iso),
    db
      .prepare(
        `INSERT OR IGNORE INTO alerts (alert_id, kind, month, threshold_pct,
           spent_usd_micros, limit_usd_micros, detected_at)
         SELECT 'month:' || s.month || ':' || t.pct, 'month', s.month, t.pct, s.spent, ?2, ?3
         FROM (SELECT month, SUM(charged_usd_micros) AS spent FROM runs
               WHERE scope = 'live' AND month >= ?1 GROUP BY month) AS s,
              (${THRESHOLDS.map((p) => `SELECT ${p} AS pct`).join(" UNION ALL ")}) AS t
         WHERE s.spent * 100 >= t.pct * ?2`
      )
      .bind(prevMonth, policy.limits.month_usd_micros, iso),
    db
      .prepare(
        `INSERT OR IGNORE INTO alerts (alert_id, kind, repo, pr,
           spent_usd_micros, limit_usd_micros, detected_at)
         SELECT 'pr:' || p.repo || '#' || p.pr, 'pr', p.repo, p.pr,
           (SELECT COALESCE(SUM(charged_usd_micros), 0) FROM runs
            WHERE scope = 'live' AND repo = p.repo AND pr = p.pr), ?1, ?2
         FROM (SELECT repo, pr FROM runs WHERE scope = 'live' GROUP BY repo, pr
                 HAVING SUM(charged_usd_micros) >= ?1
               UNION
               SELECT json_extract(request_key, '$.repo'), json_extract(request_key, '$.pr')
               FROM reserve_decisions WHERE scope = 'live' AND outcome = 'pr-limit'
                 AND decided_at >= ?3) AS p
         WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE alert_id = 'pr:' || p.repo || '#' || p.pr)`
      )
      .bind(policy.limits.pr_usd_micros, iso, `${prevMonth}-01T00:00:00.000Z`),
    db.prepare(
      `SELECT alert_id, kind, month, threshold_pct, repo, pr, spent_usd_micros,
         limit_usd_micros, detected_at
       FROM alerts WHERE sent_at IS NULL ORDER BY detected_at, alert_id`
    )
  ]);
  return results.at(-1).results;
}
