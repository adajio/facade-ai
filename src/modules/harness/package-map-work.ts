import pg, { type Pool, type PoolClient } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';

export type PackageMapWork = { versionId: string; stamp: string };

const channel = 'facade_package_map_work';
const lock = "hashtextextended('facade-ai/package-map-worker', 0)";
const profileInterval = 60_000;

export async function currentPackageMapWork(tx: PoolClient, work: PackageMapWork) {
  const result = await tx.query(
    'SELECT 1 FROM harness_package_map_work WHERE version_id=$1 AND stamp=$2 FOR UPDATE',
    [work.versionId, work.stamp]);
  return Boolean(result.rowCount);
}

export async function recordPackageMapProfile(db: Pool, fingerprint: string) {
  await db.query(`WITH changed AS (
    INSERT INTO harness_package_map_profile(singleton, fingerprint) VALUES(true, $1)
    ON CONFLICT (singleton) DO UPDATE SET fingerprint=EXCLUDED.fingerprint
      WHERE harness_package_map_profile.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
    RETURNING singleton
  ), queued AS (
    INSERT INTO harness_package_map_work(version_id, run_at)
    SELECT j.version_id, coalesce(r.retry_at, statement_timestamp())
    FROM changed CROSS JOIN intake_reader_jobs j
    JOIN projects p ON p.id=j.project_id
    LEFT JOIN harness_package_map_retries r ON r.version_id=j.version_id
    WHERE p.intake_mode OR EXISTS (SELECT 1 FROM harness_package_projects h WHERE h.project_id=p.id)
    ON CONFLICT (version_id) DO NOTHING RETURNING version_id
  )
  SELECT pg_notify('${channel}', '') WHERE EXISTS (SELECT 1 FROM queued)`, [fingerprint]);
}

export async function runPackageMapWorker(options: {
  connectionString: string;
  signal: AbortSignal;
  refreshProfile(): Promise<void>;
  prepare(work: PackageMapWork): Promise<unknown>;
  warn(message: string): void;
}) {
  const { connectionString, signal, refreshProfile, prepare, warn } = options;
  let profileDue = 0;
  while (!signal.aborted) {
    const client = new pg.Client({ connectionString, application_name: 'facade-package-map',
      connectionTimeoutMillis: 5_000, keepAlive: true,
      keepAliveInitialDelayMillis: 15_000 });
    let disconnected = false;
    let pending = false;
    let interrupt: (() => void) | undefined;
    const wake = () => { pending = true; interrupt?.(); };
    const disconnect = () => { disconnected = true; wake(); };
    client.on('error', disconnect);
    client.on('end', disconnect);
    client.on('notification', wake);
    signal.addEventListener('abort', wake);

    async function wait(ms: number) {
      if (!pending && !signal.aborted) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, Math.max(1, ms));
          interrupt = () => { clearTimeout(timer); resolve(); };
        });
      }
      interrupt = undefined;
      pending = false;
    }

    try {
      await client.connect();
      await client.query(`LISTEN ${channel}`);
      await client.query("SET lock_timeout = '3s'");
      while (!signal.aborted && !disconnected) {
        if (Date.now() >= profileDue) {
          try {
            await refreshProfile();
            profileDue = Date.now() + profileInterval;
          } catch {
            warn('Package-map reader profile check will retry');
            profileDue = Date.now() + 5_000;
          }
        }

        const { rows: [slot] } = await client.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_lock(${lock}) AS acquired`);
        if (!slot.acquired) {
          await wait(1_000);
          continue;
        }

        let work: PackageMapWork | undefined;
        try {
          const result = await client.query<PackageMapWork>(`UPDATE harness_package_map_work w SET stamp=gen_random_uuid()
            WHERE w.version_id=(
              SELECT candidate.version_id FROM harness_package_map_work candidate
              JOIN intake_reader_jobs j USING(version_id)
              LEFT JOIN harness_package_maps m ON m.version_id=j.version_id AND m.active
              LEFT JOIN harness_package_map_retries r ON r.version_id=j.version_id
              WHERE candidate.run_at<=statement_timestamp()
              ORDER BY (m.version_id IS NOT NULL OR r.version_id IS NOT NULL),
                coalesce(r.retry_at,j.created_at),j.created_at,j.id LIMIT 1 FOR UPDATE OF candidate
            ) RETURNING w.version_id AS "versionId",w.stamp`);
          work = result.rows[0];
          if (work) {
            try {
              await prepare(work);
            } catch {
              warn('Package-map work will retry after an operational failure');
              await client.query(`UPDATE harness_package_map_work SET run_at=statement_timestamp()+interval '5 seconds'
                WHERE version_id=$1 AND stamp=$2`, [work.versionId, work.stamp]);
              continue;
            }
            await client.query('DELETE FROM harness_package_map_work WHERE version_id=$1 AND stamp=$2',
              [work.versionId, work.stamp]);
          }
        } finally {
          if (!disconnected) await client.query(`SELECT pg_advisory_unlock(${lock})`);
        }
        if (work) continue;

        const { rows: [deadline] } = await client.query<{ ms: number | null }>(`SELECT
          extract(epoch FROM (min(run_at)-statement_timestamp()))::float8*1000 AS ms FROM harness_package_map_work`);
        await wait(Math.min(profileDue - Date.now(), deadline.ms ?? profileInterval));
      }
    } catch {
      if (!signal.aborted) warn('Package-map notification connection will reconnect');
    } finally {
      signal.removeEventListener('abort', wake);
      await client.end().catch(() => undefined);
    }
    if (!signal.aborted) await delay(1_000, undefined, { signal }).catch(() => undefined);
  }
}
