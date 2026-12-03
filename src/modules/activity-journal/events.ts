import type { Pool, PoolClient } from 'pg';

export type JournalFilter = {
  from: string;
  to: string;
  organizationId?: string;
  projectId?: string;
  receiptId?: string;
  issues?: boolean;
};

type Cursor = {
  at: string;
  source: string;
  id: string;
};

type JournalEvent = Cursor & {
  projectId: string | null;
  projectName: string | null;
  receiptId: string | null;
  receiptNumber: string | null;
  actor: string | null;
  action: string;
  status: string;
  reason: string | null;
  issue: boolean;
  requestId: string | null;
  objectId: string | null;
  httpStatus: number | null;
  history: string | null;
  part: number | null;
  size: number | null;
  uploadAttempt: string | null;
  readBytes: number | null;
  expectedBytes: number | null;
};

const statesWithIssues = "'failed','rejected','unknown','limited','partial','held','waiting','final_refusal','expired','paused'";
const code = (value: string) => `CASE WHEN ${value} ~ '^[a-zA-Z0-9_.:-]{1,120}$' THEN ${value}
    WHEN ${value} IS NOT NULL THEN 'reason_not_classified' END`;

// Keep only structured identifiers and codes. Neither audit details nor intake and model payloads leave their source tables.
const events = `WITH events AS NOT MATERIALIZED (
  SELECT a.occurred_at AS stamp, 'audit' AS source, a.id, a.project_id, receipt.id AS receipt_id,
    user_account.login AS actor, a.action, CASE WHEN a.outcome='ok' THEN 'ok' ELSE 'failed' END AS status,
    CASE WHEN a.outcome<>'ok' THEN ${code('a.outcome')} END AS reason,
    a.outcome<>'ok' AS issue, a.request_id, a.object_id,
    CASE WHEN a.action LIKE 'http.%' AND jsonb_typeof(a.details->'httpStatus')='number'
         THEN (a.details->>'httpStatus')::int END AS http_status,
    NULL::text AS history,
    CASE WHEN a.action LIKE 'http.%' AND jsonb_typeof(a.details->'part')='number'
         THEN (a.details->>'part')::int END AS part, NULL::int AS size,
    CASE WHEN a.action='http.PUT /api/uploads/:uploadId/parts/:number'
          AND a.details->>'uploadAttempt' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
         THEN a.details->>'uploadAttempt' END AS upload_attempt,
    CASE WHEN a.action='http.PUT /api/uploads/:uploadId/parts/:number' AND a.details->>'readBytes' ~ '^[0-9]{1,9}$'
         THEN (a.details->>'readBytes')::int END AS read_bytes,
    CASE WHEN a.action='http.PUT /api/uploads/:uploadId/parts/:number' AND a.details->>'expectedBytes' ~ '^[0-9]{1,9}$'
         THEN (a.details->>'expectedBytes')::int END AS expected_bytes
  FROM access_audit a
  LEFT JOIN users user_account ON user_account.id=a.actor_id AND user_account.organization_id=a.organization_id
  LEFT JOIN intake_uploads upload ON upload.project_id=a.project_id AND upload.id=a.object_id
    AND a.action IN ('intake.declare','intake.manifest_upload','intake.complete','intake.cancel')
  LEFT JOIN intake_receipts receipt ON receipt.project_id=a.project_id AND receipt.id::text=coalesce(
    a.details->>'receiptId',upload.receipt_id::text,
    CASE WHEN a.action IN ('intake.create_receipt','intake.seal','intake.manifest_append') THEN a.object_id::text END)
  WHERE a.occurred_at >= $2 AND a.occurred_at < $3
    AND ($1::uuid IS NULL OR a.organization_id=$1)
    AND (a.outcome='ok' OR a.request_id IS NULL OR a.action LIKE 'http.%' OR NOT EXISTS (
      SELECT 1 FROM access_audit mirror WHERE mirror.request_id=a.request_id AND mirror.action LIKE 'http.%'
    ))

  UNION ALL
  SELECT i.created_at, 'intake', i.id, i.project_id, i.receipt_id, NULL, i.type,
    coalesce(i.data->>'status','ok'), ${code("i.data->>'reason'")},
    coalesce(i.data->>'status' IN (${statesWithIssues}),false) OR i.type='intake.upload_expired',
    NULL, coalesce(u.id,v.id), NULL, NULL, NULL, NULL, NULL, NULL, NULL
  FROM intake_events i JOIN projects p ON p.id=i.project_id
  LEFT JOIN intake_uploads u ON u.project_id=i.project_id AND u.id::text=i.data->>'uploadId'
  LEFT JOIN intake_document_versions v ON v.project_id=i.project_id AND v.id::text=i.data->>'versionId'
  WHERE i.created_at >= $2 AND i.created_at < $3 AND ($1::uuid IS NULL OR p.organization_id=$1)

  UNION ALL
  SELECT a.event_time, 'reading', a.id, a.project_id, a.receipt_id, NULL, a.stage, a.status,
    ${code('a.reason')}, a.status IN (${statesWithIssues}) OR a.reason IS NOT NULL,
    CASE WHEN a.fields->>'requestId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
         THEN a.fields->>'requestId' END,
    CASE WHEN a.fields->>'versionId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
         THEN (a.fields->>'versionId')::uuid
         WHEN a.stage='upload_part' THEN (a.fields->>'uploadId')::uuid
         ELSE a.preparation_id END, NULL,
    CASE WHEN a.fields->>'history' IN ('stored','state_at_install','last_recorded_state')
         THEN a.fields->>'history' END,
    CASE WHEN a.stage='upload_part' THEN (a.fields->>'part')::int END,
    CASE WHEN a.stage='upload_part' THEN (a.fields->>'size')::int END, NULL, NULL, NULL
  FROM project_reading_activity a JOIN projects p ON p.id=a.project_id
  WHERE a.event_time >= $2 AND a.event_time < $3 AND ($1::uuid IS NULL OR p.organization_id=$1)
), filtered AS NOT MATERIALIZED (
  SELECT * FROM events
  WHERE ($4::uuid IS NULL OR project_id=$4) AND ($5::uuid IS NULL OR receipt_id=$5)
    AND (NOT $6::boolean OR issue)
)`;

function values(filter: JournalFilter) {
  return [filter.organizationId ?? null, filter.from, filter.to, filter.projectId ?? null, filter.receiptId ?? null, filter.issues ?? false];
}

export async function readEvents(db: Pool | PoolClient, filter: JournalFilter, limit: number, cursor?: Cursor) {
  const { rows } = await db.query<JournalEvent>(`${events}
    SELECT event.source, event.id::text AS id,
      to_char(event.stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      event.project_id AS "projectId", project.name AS "projectName",
      event.receipt_id AS "receiptId", receipt.number::text AS "receiptNumber",
      event.actor, event.action, event.status, event.reason, event.issue, event.request_id AS "requestId",
      event.object_id AS "objectId", event.http_status AS "httpStatus", event.history, event.part, event.size,
      event.upload_attempt AS "uploadAttempt", event.read_bytes AS "readBytes", event.expected_bytes AS "expectedBytes"
    FROM (
      SELECT * FROM filtered
      WHERE ($7::timestamptz IS NULL OR (stamp,source,id) < ($7::timestamptz,$8::text,$9::bigint))
      ORDER BY stamp DESC,source DESC,id DESC LIMIT $10
    ) event
    LEFT JOIN projects project ON project.id=event.project_id
    LEFT JOIN intake_receipts receipt ON receipt.project_id=event.project_id AND receipt.id=event.receipt_id
    ORDER BY event.stamp DESC,event.source DESC,event.id DESC`,
    [...values(filter), cursor?.at ?? null, cursor?.source ?? null, cursor?.id ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    events: page,
    nextCursor: last && Buffer.from(JSON.stringify({ at: last.at, source: last.source, id: last.id })).toString('base64url'),
  };
}

export function parseCursor(raw: unknown): Cursor | undefined {
  if (raw === undefined) return;
  if (typeof raw !== 'string' || !/^[a-z0-9_-]{1,200}$/i.test(raw)) throw new Error('invalid_cursor');
  const cursor: Cursor = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  if (!cursor || typeof cursor.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.at) ||
      !Number.isFinite(Date.parse(cursor.at)) || new Date(cursor.at).toISOString() !== cursor.at.slice(0, 23) + 'Z' ||
      !['audit', 'intake', 'reading'].includes(cursor.source) ||
      typeof cursor.id !== 'string' || !/^[1-9]\d{0,18}$/.test(cursor.id) || BigInt(cursor.id) > 9_223_372_036_854_775_807n) {
    throw new Error('invalid_cursor');
  }
  return cursor;
}

export async function summarizeEvents(db: PoolClient, filter: JournalFilter) {
  const { rows: [summary] } = await db.query(`${events}
    SELECT count(*)::int AS events, count(DISTINCT project_id)::int AS projects,
      count(DISTINCT receipt_id)::int AS receipts, count(*) FILTER (WHERE issue)::int AS issues
    FROM filtered`, values(filter));
  const { rows: causes } = await db.query(`${events}
    SELECT f.project_id AS "projectId", p.name AS "projectName", f.receipt_id AS "receiptId",
      r.number::text AS "receiptNumber", f.action,f.status,f.reason,
      f.count,f.first,f.last
    FROM (
      SELECT project_id, receipt_id, action, status, reason,
        count(*)::int AS count, min(stamp) AS first, max(stamp) AS last
      FROM filtered WHERE issue GROUP BY project_id,receipt_id,action,status,reason
      ORDER BY count DESC,last DESC LIMIT 100
    ) f LEFT JOIN projects p ON p.id=f.project_id
    LEFT JOIN intake_receipts r ON r.project_id=f.project_id AND r.id=f.receipt_id
    ORDER BY f.count DESC,f.last DESC`, values(filter));
  const { rows: actions } = await db.query(`${events}
    SELECT action,status,count(*)::int AS count FROM filtered
    GROUP BY action,status ORDER BY count DESC,action,status LIMIT 100`, values(filter));
  return { ...summary, actions, causes };
}
