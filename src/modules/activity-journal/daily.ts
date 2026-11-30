import { openPool } from '../../platform/db.js';
import { readDatabaseUrl } from '../../platform/config.js';
import { readEvents, summarizeEvents } from './events.js';

async function main() {
  const day = process.argv[2];
  if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('invalid_report_day');
  const db = openPool(readDatabaseUrl());
  const tx = await db.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query("SET LOCAL statement_timeout = '15s'");
    const { rows: [period] } = await tx.query<{ from: Date; to: Date }>(`WITH point AS (
      SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Moscow' - interval '21 hours') + interval '21 hours' AS cutoff
    ), selected AS (
      SELECT COALESCE($1::date + interval '21 hours',cutoff) AS end_at, cutoff FROM point
    ) SELECT (end_at - interval '1 day') AT TIME ZONE 'Europe/Moscow' AS "from",
             end_at AT TIME ZONE 'Europe/Moscow' AS "to" FROM selected WHERE end_at <= cutoff`, [day ?? null]);
    if (!period) throw new Error('report_period_not_finished');
    const filter = { from: period.from.toISOString(), to: period.to.toISOString() };
    const summary = await summarizeEvents(tx, filter);
    const { events, nextCursor } = await readEvents(tx, filter, 100);
    const issues = await readEvents(tx, { ...filter, issues: true }, 100);
    const { rows: outstanding } = await tx.query(`SELECT c.project_id AS "projectId", p.name AS "projectName",
      c.receipt_id AS "receiptId", r.number::text AS "receiptNumber", c.provider_request_id AS "requestId",
      c.created_at AS "startedAt"
      FROM intake_scenario_one_calls c JOIN projects p ON p.id=c.project_id
      JOIN intake_receipts r ON r.project_id=c.project_id AND r.id=c.receipt_id
      WHERE c.state='sending' AND c.created_at < now() - interval '3 minutes'
      ORDER BY c.created_at DESC LIMIT 101`);
    // The report needs the project and its state, but no account logins.
    const withoutActors = ({ actor: _actor, ...event }: (typeof events)[number]) => event;
    await tx.query('COMMIT');
    console.log(JSON.stringify({
      ...filter, zone: 'Europe/Moscow', summary,
      recent: events.map(withoutActors), recentTruncated: Boolean(nextCursor),
      issues: issues.events.map(withoutActors), issuesTruncated: Boolean(issues.nextCursor),
      outstandingA1: outstanding.slice(0,100), outstandingA1Truncated: outstanding.length>100,
    }));
  } finally {
    tx.release(true);
    await db.end();
  }
}

main().catch((error: { code?: string }) => {
  console.error('activity-journal-report-failed', error.code ?? 'read_failed');
  process.exitCode = 1;
});
