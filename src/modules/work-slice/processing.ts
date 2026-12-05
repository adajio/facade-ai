import type { AccessDb, SessionAccount } from '../access/auth.js';
import { memoryVersion } from '../project-memory/contracts.js';
import { productionDeepReading } from '../harness/directed-reading.js';
import { waitingForResearchSlot } from '../harness/stops.js';
import type { ProcessStage, ProcessState, ProcessingStatus, ProjectListProcessing, ReceiptProcess } from './processing-contract.js';

type Signal = { projectId: string; receiptId: string | null; number: number | null; reviewId: string | null;
  stage: ProcessStage | null; state: ProcessState; reason: string | null; units: boolean; done: number; total: number; at: Date | null };

// Counts are per file, archive or reading job within a stage. A published assessment is a
// separate signal and does not complete outstanding reading, indexing or file transfers.
const signals = `
WITH project_ids AS MATERIALIZED (
  SELECT requested.id FROM unnest($1::uuid[]) AS requested(id)
  WHERE $3::uuid IS NULL OR EXISTS (
    SELECT 1 FROM project_memberships m WHERE m.project_id=requested.id AND m.user_id=$3
      AND m.organization_id=$4 AND m.scope_id IS NULL
      AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())
  )
),
receipts AS MATERIALIZED (
  SELECT r.id,r.project_id,r.number,r.created_at,r.sealed_at,r.manifest_mode
  FROM project_ids p JOIN intake_receipts r ON r.project_id=p.id
),
versions AS MATERIALIZED (
  SELECT DISTINCT r.project_id,r.id AS receipt_id,o.version_id FROM receipts r
  JOIN intake_occurrences o ON o.project_id=r.project_id AND o.receipt_id=r.id AND o.state='accepted'
),
reviews AS MATERIALIZED (
  SELECT DISTINCT ON (pr.receipt_id) pr.receipt_id,pr.id FROM project_ids ids JOIN projects p ON p.id=ids.id
  JOIN preliminary_package_reviews pr ON pr.project_id=p.id AND pr.stage=p.project_stage AND pr.catalog_version_id=p.catalog_version_id
  ORDER BY pr.receipt_id,pr.created_at DESC,pr.id DESC
),
uploads AS (
  SELECT r.project_id,r.id AS receipt_id, m.accepted_at IS NOT NULL AS accepted, CASE WHEN u.state='uploading' AND u.expires_at<=statement_timestamp() THEN 'expired' ELSE u.state END AS state, u.finalize_error,
    u.finalize_after, u.id AS upload_id, i.state AS imported, coalesce(m.accepted_at,i.updated_at,r.created_at) AS at
  FROM receipts r JOIN intake_manifest_items m ON m.receipt_id=r.id AND m.excluded_at IS NULL
  LEFT JOIN intake_uploads u ON u.id=m.upload_id LEFT JOIN intake_imports i ON i.id=m.import_id
  UNION ALL
  SELECT r.project_id,u.receipt_id,u.state='complete',CASE WHEN u.state='uploading' AND u.expires_at<=statement_timestamp() THEN 'expired' ELSE u.state END,u.finalize_error,u.finalize_after,u.id,NULL,u.created_at
    FROM intake_uploads u JOIN receipts r ON r.id=u.receipt_id WHERE r.manifest_mode IS NULL
  UNION ALL
  SELECT r.project_id,i.receipt_id,i.state='completed',NULL,NULL,NULL,NULL,i.state,i.updated_at
    FROM intake_imports i JOIN receipts r ON r.id=i.receipt_id WHERE r.manifest_mode IS NULL
),
jobs AS (
  SELECT j.id,j.kind,j.project_id,j.subject_id,j.state,j.reason,j.lease_until,j.lease_epoch,j.result,j.payload,j.created_at,
    coalesce(j.payload#>>'{packageWindow,preparationId}',root.payload#>>'{packageWindow,preparationId}') AS preparation,
    (j.state='held' AND ${waitingForResearchSlot('j')}) AS queued_for_slot
  FROM project_ids p JOIN gateway_jobs j ON j.project_id=p.id JOIN gateway_generations g USING(generation_id)
  LEFT JOIN harness_package_followups f ON f.job_id=j.id
  LEFT JOIN gateway_jobs root ON root.id=f.root_job_id
  WHERE g.current AND j.kind IN ('harness_research','harness_package_followup','${productionDeepReading.kind}')
    AND (j.payload->'packageWindow' IS NULL OR EXISTS (
      SELECT 1 FROM harness_package_branches b JOIN harness_package_windows w ON w.id=b.window_id
      JOIN harness_package_maps m ON m.project_id=w.project_id AND m.version_id=w.version_id AND m.fingerprint=w.map_fingerprint
      WHERE b.job_id=coalesce(f.root_job_id,j.id) AND b.active AND m.active))
),
job_receipts AS (
  SELECT j.id,p.receipt_id FROM jobs j JOIN intake_package_preparations p ON p.project_id=j.project_id
    AND p.id=CASE WHEN pg_input_is_valid(j.preparation,'uuid') THEN j.preparation::uuid END
    WHERE j.kind<>'${productionDeepReading.kind}' OR EXISTS (
      SELECT 1 FROM intake_package_preparation_current c JOIN projects project ON project.id=c.project_id
      WHERE c.project_id=p.project_id AND c.receipt_id=p.receipt_id AND c.manifest_id=p.id
        AND j.payload#>>'{packageWindow,productionReview,catalogVersionId}'=project.catalog_version_id::text
        AND j.payload#>>'{packageWindow,productionReview,stage}'=project.project_stage)
  UNION
  SELECT j.id,v.receipt_id FROM jobs j
    CROSS JOIN LATERAL (VALUES (j.subject_id),(j.payload#>>'{place,source,versionId}'),
      (j.payload#>>'{dispute,a,place,source,versionId}'),(j.payload#>>'{dispute,b,place,source,versionId}')) ref(version)
    JOIN intake_reader_jobs v ON v.project_id=j.project_id
      AND v.version_id=CASE WHEN pg_input_is_valid(ref.version,'uuid') THEN ref.version::uuid END
    WHERE j.preparation IS NULL AND j.kind<>'${productionDeepReading.kind}'
),
activity AS (
  SELECT DISTINCT ON (a.receipt_id) a.receipt_id,a.stage,a.status,a.reason,a.event_time
  FROM project_reading_activity a JOIN receipts r ON r.id=a.receipt_id AND a.project_id=r.project_id
  JOIN projects p ON p.id=r.project_id
  LEFT JOIN intake_package_preparation_current prep ON prep.project_id=p.id AND prep.receipt_id=r.id
  WHERE a.stage IN ('primary_review','revision','a1_ocr','a1_classification','a1_facts','review_saved')
    AND (a.preparation_id IS NULL OR a.preparation_id=prep.manifest_id)
    AND (a.stage<>'review_saved' OR EXISTS (SELECT 1 FROM preliminary_package_reviews pr
      WHERE pr.id::text=a.fields->>'reviewId' AND pr.project_id=p.id AND pr.stage=p.project_stage AND pr.catalog_version_id=p.catalog_version_id))
  ORDER BY a.receipt_id,a.event_time DESC,a.id DESC
),
facts(receipt_id,stage,state,reason,at) AS (
  SELECT receipt_id,'upload',CASE WHEN accepted OR imported='completed' THEN 'done'
    WHEN imported IN ('failed','limited') OR state='expired' OR (finalize_error IS NOT NULL AND finalize_after IS NULL) THEN 'failed'
    WHEN imported IN ('cancelled','paused') OR state='cancelled' THEN 'stopped'
    WHEN imported='running' OR (state='uploading' AND finalize_after IS NULL AND part.at>statement_timestamp()-interval '1 minute') THEN 'running' ELSE 'waiting' END,
    CASE WHEN state='expired' THEN 'upload_expired' WHEN finalize_after IS NOT NULL THEN 'finalizing' WHEN imported='queued' THEN 'import_queue'
      WHEN state='uploading' AND part.at IS NOT NULL AND part.at<=statement_timestamp()-interval '1 minute' THEN 'next_part' END,
    greatest(u.at,part.at)
    FROM uploads u LEFT JOIN LATERAL (
      SELECT a.event_time AS at FROM project_reading_activity a WHERE u.state='uploading'
        AND a.project_id=u.project_id AND a.receipt_id=u.receipt_id AND a.stage='upload_part' AND a.fields->>'uploadId'=u.upload_id::text
      ORDER BY a.event_time DESC,a.id DESC LIMIT 1) part ON true
  UNION ALL
  SELECT r.id,'upload','done',NULL,r.sealed_at FROM receipts r
    WHERE r.sealed_at IS NOT NULL AND EXISTS (SELECT 1 FROM versions v WHERE v.receipt_id=r.id) AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.receipt_id=r.id)
  UNION ALL
  SELECT j.receipt_id,'archive', CASE j.status WHEN 'running' THEN CASE WHEN lock.held THEN 'running' ELSE 'waiting' END WHEN 'queued' THEN 'waiting'
    WHEN 'completed' THEN 'done' WHEN 'paused' THEN 'stopped' WHEN 'cancelled' THEN 'stopped' ELSE 'failed' END,
    CASE WHEN j.status='running' AND NOT lock.held THEN 'archive_recovery'
      WHEN j.reason IN ('archive_encrypted','archive_corrupt','archive_timeout') THEN j.reason
      WHEN j.status='limited' THEN 'partial_archive' END,j.updated_at
    FROM project_ids p JOIN import_jobs j ON j.project_id=p.id CROSS JOIN LATERAL (SELECT EXISTS(
      SELECT 1 FROM pg_locks l WHERE j.status='running' AND l.granted AND l.locktype='advisory' AND l.objsubid=1
        AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND l.classid=(hashtextextended('facade/import/job/'||j.id,0)>>32)::int::oid
        AND l.objid=(hashtextextended('facade/import/job/'||j.id,0) & 4294967295)::oid
    ) AS held) lock WHERE j.occurrence_id IS NOT NULL
  UNION ALL
  SELECT v.receipt_id,'index',CASE
    WHEN target.reader_version IS NOT NULL AND target.reader_version IS DISTINCT FROM m.reader_version THEN 'waiting'
    WHEN m.last_error IS NOT NULL AND m.total=m.next_ordinal THEN 'failed'
    WHEN m.last_error IS NOT NULL THEN 'stopped'
    WHEN m.total IS NOT NULL AND m.total=m.next_ordinal THEN 'done'
    WHEN m.next_ordinal>0 AND m.updated_at > statement_timestamp()-interval '1 minute' THEN 'running' ELSE 'waiting' END,
    CASE WHEN target.reader_version IS DISTINCT FROM m.reader_version AND target.reader_version IS NOT NULL THEN NULL
      WHEN m.last_error IS NOT NULL AND m.total=m.next_ordinal THEN 'index_limited'
      WHEN m.last_error IS NOT NULL THEN 'index_retry' END,m.updated_at
    FROM versions v JOIN intake_reader_jobs j ON j.project_id=v.project_id AND j.version_id=v.version_id
    LEFT JOIN project_memory_versions m ON m.project_id=j.project_id AND m.version_id=j.version_id AND m.contract=$2
    JOIN intake_originals original ON original.project_id=j.project_id AND original.id=j.original_id
    LEFT JOIN LATERAL (
      SELECT r.reader_version FROM reader_maps r
      LEFT JOIN harness_package_maps p ON p.project_id=r.project_id AND p.version_id=r.version_id
        AND p.reader_version=r.reader_version AND p.active
      WHERE r.project_id=j.project_id AND r.version_id=j.version_id AND r.document_id=j.document_id AND r.original_sha256=original.sha256
      ORDER BY (p.version_id IS NOT NULL) DESC,r.created_at DESC,r.reader_version DESC LIMIT 1
    ) target ON true
    WHERE NOT EXISTS (SELECT 1 FROM import_jobs archive WHERE archive.project_id=j.project_id
      AND archive.receipt_id=v.receipt_id AND archive.version_id=v.version_id AND archive.occurrence_id IS NOT NULL)
  UNION ALL
  SELECT x.receipt_id,'reading',CASE WHEN state='done' AND result->>'kind'='final_refusal' THEN 'failed' WHEN state='done' THEN 'done'
    WHEN state='held' AND NOT queued_for_slot THEN 'stopped'
    WHEN state='leased' AND lease_until>statement_timestamp() THEN 'running' WHEN state='leased' THEN 'stopped' ELSE 'waiting' END,
    CASE WHEN j.state='leased' AND j.lease_until<=statement_timestamp() THEN 'lease_expired' WHEN j.state='held' AND j.reason IN ('unknown_charge','subscription_outcome_unknown') THEN 'window_unknown'
      WHEN j.state='done' AND result->>'kind'='final_refusal' THEN 'window_refused' ELSE 'window' END,
    coalesce((SELECT max(e.created_at) FROM gateway_outbox e WHERE e.job_id=j.id AND e.lease_epoch=j.lease_epoch),j.created_at)
    FROM job_receipts x JOIN jobs j ON x.id=j.id WHERE state IN ('leased','done','ready','held')
  UNION ALL
  (SELECT DISTINCT ON (r.id) r.id,'reading','stopped',a.reason,a.event_time
    FROM receipts r JOIN projects p ON p.id=r.project_id
    JOIN project_reading_activity a ON a.project_id=r.project_id AND a.receipt_id=r.id
    LEFT JOIN intake_package_preparation_current prep ON prep.project_id=p.id AND prep.receipt_id=r.id
    LEFT JOIN reviews review ON review.receipt_id=r.id
    WHERE a.stage='deep_reading' AND a.status='partial' AND (a.reason='operator_stopped'
      OR a.preparation_id=prep.manifest_id AND a.fields->>'catalogVersionId'=p.catalog_version_id::text AND a.fields->>'projectStage'=p.project_stage
        AND (a.reason IS DISTINCT FROM 'no_addressed_goal' OR a.fields->>'reportId'=review.id::text))
    ORDER BY r.id,(a.reason='operator_stopped') DESC,a.event_time DESC,a.id DESC
  ) UNION ALL (
  SELECT receipt_id,'reading', CASE WHEN status IN ('unknown','rejected') THEN 'failed'
    WHEN stage='review_saved' OR status='published' THEN 'done' ELSE 'waiting' END,
    CASE WHEN status='unknown' THEN 'unknown_response'
      WHEN status='rejected' THEN 'request_rejected' WHEN status='sending' THEN 'awaiting_response'
      WHEN stage='review_saved' OR status='published' THEN 'published'
      WHEN status='completed' THEN 'preparing_result' END,event_time
    FROM activity)
)
SELECT p.id AS "projectId",r.id AS "receiptId",r.number::float8 AS number,review.id AS "reviewId",
  f.stage,f.state,f.reason,(f.stage<>'reading' OR f.reason IN ('window','window_unknown','window_refused','lease_expired')) AS units,count(*)::int AS total,
  count(*) FILTER(WHERE f.state='done')::int AS done,max(f.at) AS at
FROM project_ids p LEFT JOIN receipts r ON r.project_id=p.id LEFT JOIN facts f ON f.receipt_id=r.id
LEFT JOIN reviews review ON review.receipt_id=r.id
GROUP BY p.id,r.id,r.number,review.id,f.stage,f.state,f.reason ORDER BY p.id,r.number DESC`;

// Keep the same explanation across polls when several jobs share a state.
const reasons = ['operator_stopped','unknown_response','window_unknown','request_rejected','lease_expired','archive_encrypted',
  'archive_corrupt','archive_timeout','index_limited','index_retry','upload_expired','published'];
function reasonOrder(value: string | null) {
  const index = value ? reasons.indexOf(value) : -1;
  return index >= 0 ? index : value && value !== 'window' ? reasons.length : reasons.length + 1;
}

const priority: Record<ProcessState, number> = {failed:0, stopped:1, running:2, waiting:3, done:4};

function stateOrder(state: ProcessState, reason: string | null) {
  return reason === 'operator_stopped' ? -1 : priority[state];
}

async function processesForProjects(db: AccessDb, projectIds: string[], member?: SessionAccount) {
  const { rows } = await db.query<Signal>(signals, [projectIds,memoryVersion,member?.id ?? null,member?.organizationId ?? null]);
  const projects = new Map<string, Map<string, ReceiptProcess>>();
  for (const row of rows) {
    let receipts = projects.get(row.projectId);
    if (!receipts) {
      receipts = new Map();
      projects.set(row.projectId, receipts);
    }
    if (!row.receiptId || row.number === null) continue;
    let receipt = receipts.get(row.receiptId);
    if (!receipt) {
      receipt = { receiptId:row.receiptId, number:row.number, steps:[] };
      if (row.reviewId) receipt.reviewId = row.reviewId;
      receipts.set(row.receiptId,receipt);
    }
    if (!row.stage) continue;
    let step = receipt.steps.find(item => item.stage === row.stage);
    if (!step) {
      step = {stage:row.stage, state:row.state, reason:row.reason, done:0,total:0,running:0,changedAt:null};
      receipt.steps.push(step);
    }
    const nextOrder = stateOrder(row.state,row.reason);
    const currentOrder = stateOrder(step.state,step.reason);
    if (nextOrder < currentOrder || (nextOrder === currentOrder && reasonOrder(row.reason) < reasonOrder(step.reason))) {
      step.state = row.state; step.reason = row.reason;
    }
    // Report and model-call signals have no common denominator with document windows.
    if (row.state === 'running') step.running += row.total;
    if (row.units) {
      step.done += row.done; step.total += row.total;
    }
    const at = row.at?.toISOString();
    if (at && (!step.changedAt || at > step.changedAt)) step.changedAt = at;
  }
  return projects;
}

export async function receiptProcesses(db: AccessDb, projectId: string): Promise<ProcessingStatus> {
  const projects = await processesForProjects(db, [projectId]);
  const receipts = projects.get(projectId)?.values() ?? [];
  return {projectId, receipts:[...receipts].filter((r,index) =>
    index === 0 || r.steps.some(s => s.state !== 'done'))};
}

function receiptPriority(receipt: ReceiptProcess) {
  return receipt.steps.length ? Math.min(...receipt.steps.map(step => priority[step.state])) : priority.waiting;
}

export async function projectListProcessing(db: AccessDb, projectIds: string[], member: SessionAccount): Promise<ProjectListProcessing> {
  const projects = await processesForProjects(db, projectIds, member);
  return { projects: Object.fromEntries([...projects].map(([projectId, receipts]) => {
    let selected: ReceiptProcess | null = null;
    let latest: ReceiptProcess | undefined;
    for (const receipt of receipts.values()) {
      if (!latest || receipt.number > latest.number) latest = receipt;
      if (!selected || receiptPriority(receipt) < receiptPriority(selected)) selected = receipt;
    }
    if (selected && latest && selected !== latest && receiptPriority(selected) <= priority.stopped) {
      return [projectId, { ...selected, latest }];
    }
    return [projectId, selected];
  })) };
}
