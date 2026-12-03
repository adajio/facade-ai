import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const connectionString = process.env.PACKAGE_MAP_WORK_TEST_DATABASE_URL;
const hash = value => createHash('sha256').update(value).digest('hex');

async function until(check, label, limit = 18_000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('package-map events wake the worker and preserve queued work, retries and profile changes', {
  skip: !connectionString, timeout: 180_000,
}, async t => {
  const url = new URL(connectionString);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/test_facade_package_map_work');
  const [{WorkQueue},{preparePackageMap},{recordPackageMapProfile,runPackageMapWorker}] = await Promise.all([
    import('../../../dist/src/modules/gateway/queue.js'),
    import('../../../dist/src/modules/harness/package-dispatch.js'),
    import('../../../dist/src/modules/harness/package-map-work.js'),
  ]);
  const db = new pg.Pool({connectionString});
  const workers = [];
  t.after(async () => {
    for (const { controller, run } of workers) {
      controller.abort();
      await run;
    }
    await db.end();
  });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM projects')).rows[0].n,0);
  const { rows: [owner] } = await db.query(`WITH org AS (INSERT INTO organizations(name) VALUES('Fixture') RETURNING id),
    actor AS (INSERT INTO users(organization_id,login) SELECT id,'map-event-fixture' FROM org RETURNING id),
    project AS (INSERT INTO projects(organization_id,name,intake_mode) SELECT id,'Fixture',true FROM org RETURNING id)
    SELECT actor.id AS actor,project.id AS project FROM actor,project`);
  const queue = new WorkQueue(db);
  const attempts = [];
  const warnings = [];
  const failOnce = new Set();
  let readerVersion = 'fixture-v1';
  let beforeMap;
  const reader = {
    formatFor: () => 'pdf', readerVersion: () => readerVersion,
    async map(source) {
      attempts.push(source.versionId);
      if (failOnce.delete(source.versionId)) throw new Error('Fixture temporary reader failure');
      await beforeMap?.(source);
      const units = [{id:'1',width:200,height:200,locator:{page:1}}];
      await db.query(`INSERT INTO reader_maps(project_id,document_id,version_id,reader_version,receipt_id,original_sha256,format,units)
        SELECT project_id,document_id,version_id,$2,receipt_id,$3,'pdf',$4 FROM intake_reader_jobs WHERE version_id=$1
        ON CONFLICT (version_id,reader_version) DO NOTHING`,
      [source.versionId,readerVersion,source.sha256,JSON.stringify(units)]);
      return {source,readerVersion,format:'pdf',units};
    },
  };

  function start() {
    const controller = new AbortController();
    const run = runPackageMapWorker({connectionString,signal:controller.signal,
      refreshProfile:()=>recordPackageMapProfile(db,readerVersion),
      prepare: work=>preparePackageMap(db,queue,reader,[],work),
      warn: message=>warnings.push(message),
    });
    const worker = {controller,run};
    workers.push(worker);
    return worker;
  }

  async function accept(name, versionId = randomUUID()) {
    const { rows: [job] } = await db.query(`WITH receipt AS (INSERT INTO intake_receipts(project_id,source,created_by,sealed_at)
      VALUES($1,'upload',$2,statement_timestamp()) RETURNING id),
      original AS (INSERT INTO intake_originals(id,project_id,object_key,size,sha256)
        VALUES(gen_random_uuid(),$1,$3,1,$4) RETURNING id),
      document AS (INSERT INTO intake_documents(project_id) VALUES($1) RETURNING id),
      version_row AS (INSERT INTO intake_document_versions(id,project_id,document_id,original_id,media_type)
        SELECT $5,$1,document.id,original.id,'application/pdf' FROM original,document RETURNING id,document_id,original_id),
      occurrence AS (INSERT INTO intake_occurrences(project_id,receipt_id,relative_path,declared_media_type,version_id,state)
        SELECT $1,receipt.id,$3,'application/pdf',version_row.id,'accepted' FROM receipt,version_row RETURNING id)
      INSERT INTO intake_reader_jobs(project_id,receipt_id,document_id,version_id,original_id)
      SELECT $1,receipt.id,version_row.document_id,version_row.id,version_row.original_id FROM receipt,version_row,occurrence
      RETURNING receipt_id`,[owner.project,owner.actor,name,hash(name),versionId]);
    return {versionId,receiptId:job.receipt_id};
  }

  const pending = async () => (await db.query('SELECT count(*)::int AS n FROM harness_package_map_work')).rows[0].n;
  const mapped = async (versionId,version=readerVersion) => Boolean((await db.query(
    'SELECT 1 FROM harness_package_maps WHERE version_id=$1 AND reader_version=$2 AND active',[versionId,version])).rowCount);
  const publications = async versionId => (await db.query(
    'SELECT count(*)::int AS n FROM harness_package_maps WHERE version_id=$1',[versionId])).rows[0].n;

  const historical = await accept('pre-migration.pdf');
  await db.query('DELETE FROM harness_package_map_work WHERE version_id=$1',[historical.versionId]);
  const first = start();
  await until(async()=>await mapped(historical.versionId) && await pending()===0,'historical backlog');
  const live = await accept('live.pdf');
  await until(async()=>await mapped(live.versionId) && await pending()===0,'intake notification');
  await db.query('UPDATE intake_occurrences SET relative_path=relative_path WHERE version_id=$1',[live.versionId]);
  assert.equal(await pending(),0);

  const staleId = randomUUID();
  let release;
  const blocked = new Promise(resolve=>{release=resolve;});
  beforeMap = source=>source.versionId===staleId && attempts.filter(id=>id===staleId).length===1 ? blocked : undefined;
  try {
    await accept('changed.pdf',staleId);
    await until(()=>attempts.includes(staleId),'map in progress');
    await db.query("UPDATE intake_occurrences SET relative_path='changed-again.pdf' WHERE version_id=$1",[staleId]);
  } finally {
    release();
  }
  await until(async()=>await mapped(staleId) && await pending()===0,'new version of queued input');
  assert.equal(attempts.filter(id=>id===staleId).length,2);
  assert.equal(await publications(staleId),1);

  const retryId = randomUUID();
  failOnce.add(retryId);
  await accept('retry.pdf',retryId);
  await until(async()=>Boolean((await db.query(
    'SELECT 1 FROM harness_package_map_retries WHERE version_id=$1',[retryId])).rowCount),'scheduled retry');
  assert.equal(await mapped(retryId),false);
  await db.query("UPDATE harness_package_map_retries SET retry_at=statement_timestamp()+interval '300 milliseconds' WHERE version_id=$1",[retryId]);
  await until(async()=>await mapped(retryId) && await pending()===0,'retry deadline');

  first.controller.abort();
  await first.run;
  const offline = await accept('offline.pdf');
  assert.equal(await pending(),1);
  start();
  await until(async()=>await mapped(offline.versionId) && await pending()===0,'restart after missed notification');
  assert.equal(attempts.filter(id=>id===offline.versionId).length,1);

  readerVersion = 'fixture-v2';
  await recordPackageMapProfile(db,readerVersion);
  await until(()=>mapped(historical.versionId),'reader profile notification');
  await until(async()=>await mapped(offline.versionId) && await pending()===0,'profile backlog',70_000);
  assert.equal(await publications(offline.versionId),2);
  assert.deepEqual(warnings,[]);
});
