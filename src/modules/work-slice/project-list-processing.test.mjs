import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const databaseUrl = process.env.FACADE_WORK_SLICE_TEST_DB;
const dist = process.env.FACADE_WORK_SLICE_TEST_DIST ?? resolve('dist');
const built = name => import(pathToFileURL(resolve(dist, 'src', name + '.js')).href);

test('project list status follows the highest-priority receipt and full-project access', { skip: !databaseUrl }, async t => {
  const database = new URL(databaseUrl);
  assert.equal(database.hostname, '127.0.0.1');
  assert.match(database.pathname, /^\/test_work_slice_[a-z0-9_]+$/);
  const db = new pg.Pool({ connectionString: databaseUrl });
  t.after(() => db.end());
  const { createApi } = await built('platform/api');
  const { digest, randomSecret } = await built('modules/access/auth');
  const app = await createApi({ databaseUrl, dataDir: '/tmp', host: '127.0.0.1', port: 19482 });
  t.after(() => app.close());
  const [org, user, project, empty, scoped, expired, unrelated, catalog, blocked, latest, otherReceipt,
    expiredReceipt, unrelatedReceipt, firstReview, currentReview, wrongStage, latestReview] = Array.from({ length: 17 }, randomUUID);
  const token = randomSecret();
  const headers = { cookie: 'facade_session=' + token };

  await db.query("INSERT INTO organizations(id,name) VALUES($1,'Project list fixture')", [org]);
  await db.query("INSERT INTO users(id,organization_id,login,password_hash,state) VALUES($1,$2,$3,'$argon2id$fixture','active')", [user, org, user]);
  await db.query("INSERT INTO access_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [user, digest(token)]);
  await db.query(`INSERT INTO catalog_versions(id,organization_id,catalog_key,revision,name,requirements,created_by)
    VALUES($1,$2,'list-fixture',1,'Catalogue','[]',$3)`, [catalog, org, user]);
  for (const id of [project, empty, scoped, expired, unrelated]) {
    await db.query("INSERT INTO projects(id,organization_id,name,project_stage,intake_mode,catalog_version_id) VALUES($1,$2,'Fixture','project',true,$3)", [id, org, catalog]);
  }
  const { rows: [scope] } = await db.query("INSERT INTO project_scopes(project_id,name,stage) VALUES($1,'A','1') RETURNING id", [scoped]);
  await db.query(`INSERT INTO project_memberships(organization_id,project_id,user_id,role,scope_id,expires_at,reason)
    VALUES ($1,$2,$3,'engineer',NULL,NULL,NULL), ($1,$4,$3,'viewer',NULL,NULL,NULL),
           ($1,$5,$3,'viewer',$6,now()+interval '1 hour','Scope only'),
           ($1,$7,$3,'viewer',NULL,now()-interval '1 hour','Expired')`, [org, project, user, empty, scoped, scope.id, expired]);
  for (const [id, projectId] of [[blocked, project], [latest, project], [otherReceipt, scoped], [expiredReceipt, expired], [unrelatedReceipt, unrelated]]) {
    await db.query("INSERT INTO intake_receipts(id,project_id,source,created_by) VALUES($1,$2,'upload',$3)", [id, projectId, user]);
  }
  await db.query(`INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,attempt_key,event_time)
    VALUES($1,$2,'primary_review','rejected','failed',now()-interval '1 minute'),
          ($1,$3,'primary_review','sending','active',now())`, [project, blocked, latest]);

  const path = '/api/me/project-processing?projectIds=' + [project, empty, scoped, expired, unrelated].join(',');
  const get = async () => {
    const response = await app.inject({ url: path, headers });
    assert.equal(response.statusCode, 200, response.payload);
    return response.json().projects;
  };
  assert.equal((await app.inject(path)).statusCode, 401);
  const initial = await get();
  assert.deepEqual(Object.keys(initial).sort(), [project, empty].sort());
  assert.equal(initial[empty], null);
  assert.equal(initial[project].receiptId, blocked);
  assert.equal(initial[project].steps[0].reason, 'request_rejected');
  assert.equal(initial[project].reviewId, undefined);
  assert.equal(initial[project].latest.receiptId, latest);
  assert.equal(initial[project].latest.steps[0].reason, 'awaiting_response');
  assert.equal((await app.inject({ url: '/api/me', headers })).json().projects.find(row => row.id === project).receiptNumber,
    (await db.query('SELECT number::float8 FROM intake_receipts WHERE id=$1', [latest])).rows[0].number);

  for (const [id, receiptId, stage, hash, age] of [
    [firstReview, blocked, 'project', '1'.repeat(64), 30],
    [currentReview, blocked, 'project', '2'.repeat(64), 20],
    [wrongStage, blocked, 'working', '3'.repeat(64), 10],
    [latestReview, latest, 'project', '4'.repeat(64), 5],
  ]) {
    await db.query(`INSERT INTO preliminary_package_reviews(id,project_id,receipt_id,catalog_version_id,model,stage,
      input_generation,inventory,scope_note,rows,draft_text,content_hash,created_at)
      VALUES($1,$2,$3,$4,'gemini-3.8-flash',$5,0,'[]','','[]','',$6,now()-make_interval(secs => $7))`,
    [id, project, receiptId, catalog, stage, hash, age]);
  }
  await db.query(`INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,attempt_key,event_time)
    VALUES($1,$2,'primary_review','rejected','still-failed',now())`, [project, blocked]);
  const stillBlocked = await get();
  assert.equal(stillBlocked[project].receiptId, blocked);
  assert.equal(stillBlocked[project].reviewId, currentReview);
  assert.equal(stillBlocked[project].latest.reviewId, latestReview);
  const inside = await app.inject({ url: '/api/projects/' + project + '/processing-status', headers });
  assert.equal(inside.statusCode, 200, inside.payload);
  const { receipts } = inside.json();
  assert.equal(receipts.find(row => row.receiptId === blocked).reviewId, currentReview);
  assert.deepEqual(receipts[0], stillBlocked[project].latest);

  await db.query(`INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,attempt_key)
    VALUES($1,$2,'primary_review','published','recovered')`, [project, blocked]);
  const recovered = await get();
  assert.equal(recovered[project].receiptId, latest);
  assert.equal(recovered[project].reviewId, latestReview);
  assert.equal(recovered[project].latest, undefined);
  const { rows: [restricted] } = await db.query("INSERT INTO project_scopes(project_id,name,stage) VALUES($1,'A','1') RETURNING id", [project]);
  await db.query(`UPDATE project_memberships SET role='viewer',scope_id=$2,expires_at=now()+interval '1 hour',reason='Scope only'
    WHERE project_id=$1`, [project, restricted.id]);
  assert.deepEqual(await get(), { [empty]: null });

  const oversized = await app.inject({
    url: '/api/me/project-processing?projectIds=' + Array.from({ length: 101 }, randomUUID).join(','), headers,
  });
  assert.equal(oversized.statusCode, 422);
});
