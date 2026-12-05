import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const databaseUrl = process.env.FACADE_WORK_SLICE_TEST_DB;
const dist = process.env.FACADE_WORK_SLICE_TEST_DIST ?? resolve('dist');
const built = name => import(pathToFileURL(resolve(dist, 'src', name + '.js')).href);

test('project processing shows persisted transitions, receipt stops and scoped access', {skip: !databaseUrl}, async t => {
  const target = new URL(databaseUrl);
  assert.equal(target.hostname,'127.0.0.1');
  assert.match(target.pathname,/^\/test_work_slice_[a-z0-9_]+$/);
  const db = new pg.Pool({connectionString:databaseUrl});
  t.after(()=>db.end());
  const {createApi} = await built('platform/api');
  const {digest,randomSecret} = await built('modules/access/auth');
  const app = await createApi({databaseUrl,dataDir:'/tmp',host:'127.0.0.1',port:19482});
  t.after(()=>app.close());
  const [org,user,project,receipt,later,orig,doc,version,occ,archive] = Array.from({length:10},randomUUID);
  const token=randomSecret(), hash='7'.repeat(64);
  await db.query("INSERT INTO organizations(id,name) VALUES($1,'Processing fixture')",[org]);
  await db.query("INSERT INTO users(id,organization_id,login,password_hash,state) VALUES($1,$2,$3,'$argon2id$fixture','active')",[user,org,user]);
  await db.query("INSERT INTO access_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[user,digest(token)]);
  await db.query("INSERT INTO projects(id,organization_id,name,intake_mode) VALUES($1,$2,'Processing fixture',true)",[project,org]);
  await db.query("INSERT INTO project_memberships(organization_id,project_id,user_id,role) VALUES($1,$2,$3,'viewer')",[org,project,user]);
  const get=()=>app.inject({url:'/api/projects/'+project+'/processing-status',headers:{cookie:'facade_session='+token}});
  const receipts=async()=>{
    const response=await get();
    assert.equal(response.statusCode,200,response.payload);
    assert.equal(response.json().projectId,project);
    return response.json().receipts;
  };
  assert.deepEqual(await receipts(),[]);
  const newReceipt = id => db.query("INSERT INTO intake_receipts(id,project_id,source,created_by,sealed_at) VALUES($1,$2,'upload',$3,now())",[id,project,user]);
  await newReceipt(receipt);
  assert.equal(typeof (await receipts())[0].number,'number');
  await db.query("INSERT INTO intake_originals(id,project_id,object_key,size,sha256) VALUES($1,$2,$3,1,$4)",[orig,project,orig,hash]);
  await db.query("INSERT INTO intake_documents(id,project_id) VALUES($1,$2)",[doc,project]);
  await db.query("INSERT INTO intake_document_versions(id,project_id,document_id,original_id,media_type) VALUES($1,$2,$3,$4,'application/zip')",[version,project,doc,orig]);
  await db.query("INSERT INTO intake_occurrences(id,project_id,receipt_id,relative_path,declared_media_type,version_id,state) VALUES($1,$2,$3,'test.zip','application/zip',$4,'accepted')",[occ,project,receipt,version]);
  await db.query("INSERT INTO intake_reader_jobs(project_id,receipt_id,document_id,version_id,original_id) VALUES($1,$2,$3,$4,$5)",[project,receipt,doc,version,orig]);
  await db.query("INSERT INTO import_jobs(id,project_id,receipt_id,occurrence_id,root_occurrence_id,version_id,relative_path,depth) VALUES($1,$2,$3,$4,$4,$5,'test.zip',1)",[archive,project,receipt,occ,version]);
  const step=async stage=>(await receipts()).find(r=>r.receiptId===receipt)?.steps.find(s=>s.stage===stage);
  assert.equal((await step('archive')).state,'waiting');
  const worker=await db.connect();
  try{
    await worker.query("SELECT pg_advisory_lock(hashtextextended('facade/import/job/'||$1,0))",[archive]);
    await db.query("UPDATE import_jobs SET status='running' WHERE id=$1",[archive]);
    assert.equal((await step('archive')).state,'running');
  }finally{await worker.query('SELECT pg_advisory_unlock_all()');worker.release();}
  assert.equal((await step('archive')).reason,'archive_recovery');
  await db.query("UPDATE import_jobs SET status='failed',reason='archive_encrypted' WHERE id=$1",[archive]);
  assert.equal((await step('archive')).reason,'archive_encrypted');
  await db.query("UPDATE import_jobs SET status='completed',reason=NULL WHERE id=$1",[archive]);
  assert.equal((await step('archive')).state,'done');
  // Model a subsequent ordinary document with its own version: archive containers do not need a search index.
  assert.equal(await step('index'),undefined);
  const originalFile=randomUUID(),textFile=randomUUID();
  await db.query("INSERT INTO intake_originals(id,project_id,object_key,size,sha256) VALUES($1,$2,$1::uuid::text,1,$3)",[originalFile,project,'8'.repeat(64)]);
  await db.query("INSERT INTO intake_document_versions(id,project_id,document_id,original_id,media_type) VALUES($1,$2,$3,$4,'text/plain')",[textFile,project,doc,originalFile]);
  await db.query("INSERT INTO intake_occurrences(project_id,receipt_id,relative_path,declared_media_type,version_id,state) VALUES($1,$2,'item.txt','text/plain',$3,'accepted')",[project,receipt,textFile]);
  await db.query("INSERT INTO intake_reader_jobs(project_id,receipt_id,document_id,version_id,original_id) VALUES($1,$2,$3,$4,$5)",[project,receipt,doc,textFile,originalFile]);
  await db.query("INSERT INTO project_memory_versions(project_id,version_id,contract,total,last_error) VALUES($1,$2,1,0,'unsupported_format')",[project,textFile]);
  assert.equal((await step('index')).reason,'index_limited');
  await newReceipt(later);
  const addMap=name=>db.query("INSERT INTO reader_maps(project_id,document_id,version_id,reader_version,receipt_id,original_sha256,format,units) VALUES($1,$2,$3,$4,$5,$6,'txt','[]')",[project,doc,textFile,name,receipt,'8'.repeat(64)]);
  await addMap('v1');
  await db.query("UPDATE project_memory_versions SET reader_version='v1',total=2,next_ordinal=1,last_error=NULL WHERE version_id=$1",[textFile]);
  assert.equal((await step('index')).state,'running');
  await db.query("UPDATE project_memory_versions SET next_ordinal=2 WHERE version_id=$1",[textFile]);
  await addMap('v2');
  assert.equal((await step('index')).state,'waiting');
  await db.query("INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,reason,attempt_key) VALUES($1,$2,'deep_reading','partial','operator_stopped','stop')",[project,receipt]);
  await db.query("INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,attempt_key) VALUES($1,$2,'revision','published','later')",[project,receipt]);
  assert.equal((await step('reading')).reason,'operator_stopped');

  const gen=randomUUID();
  await db.query('INSERT INTO gateway_projects(project_id) VALUES($1)',[project]);
  await db.query('INSERT INTO gateway_generations(project_id,generation_id) VALUES($1,$2)',[project,gen]);
  async function job(state,reason=null,payload={},kind='harness_research') {
    const id=randomUUID();
    await db.query(`INSERT INTO gateway_jobs(id,project_id,generation_id,job_key,kind,purpose,subject_id,spec_hash,payload,priority,state,worker_id,lease_until,reason)
      VALUES($1,$2,$3,$1::uuid::text,$9,'review',$4,$5,$8,0,$6,CASE WHEN $6='leased' THEN 'ui-test' END,
      CASE WHEN $6='leased' THEN now()+interval '5 minutes' END,$7)`,[id,project,gen,textFile,hash,state,reason,JSON.stringify(payload),kind]);
    return id;
  }
  const activeJob=await job('leased');
  await job('held','unknown_charge');
  const refused=await job('done');
  await db.query("UPDATE gateway_jobs SET result=$2 WHERE id=$1",[refused,JSON.stringify({kind:'final_refusal'})]);
  let reading=await step('reading');
  assert.equal(reading.state,'stopped');
  assert.equal(reading.running,1);
  assert.equal(reading.reason,'operator_stopped');
  assert.equal(reading.total,3);
  await db.query("UPDATE gateway_jobs SET lease_until=now()-interval '1 minute' WHERE id=$1",[activeJob]);
  reading=await step('reading');
  assert.equal(reading.running,0);

  // Reusing a document version in a supplement must not move its jobs to the older receipt.
  const prep=randomUUID(),win=randomUUID();
  await db.query("INSERT INTO intake_occurrences(project_id,receipt_id,relative_path,declared_media_type,version_id,state) VALUES($1,$2,'same.txt','text/plain',$3,'accepted')",[project,later,textFile]);
  await db.query("INSERT INTO intake_package_preparations(id,project_id,receipt_id,revision,snapshot_hash,manifest) VALUES($1,$2,$3,1,$4,'{}')",[prep,project,later,hash]);
  await db.query('INSERT INTO intake_package_preparation_current VALUES($1,$2,$3)',[project,later,prep]);
  await db.query('INSERT INTO harness_package_projects(project_id,generation_id) VALUES($1,$2)',[project,gen]);
  await db.query("INSERT INTO harness_package_maps(project_id,version_id,fingerprint,reader_version,format) VALUES($1,$2,'map','v2','txt')",[project,textFile]);
  await db.query("INSERT INTO harness_package_windows(id,project_id,version_id,map_fingerprint,ordinal,place) VALUES($1,$2,$3,'map',1,'{}')",[win,project,textFile]);
  const primary=await job('done',null,{packageWindow:{preparationId:prep}});
  await db.query("INSERT INTO harness_package_branches(window_id,job_id,branch,settings,profile_hash) VALUES($1,$2,'A','{}','synthetic')",[win,primary]);
  const followup=await job('leased',null,{packageWindow:{}},'harness_package_followup');
  await db.query("INSERT INTO harness_package_followups(root_job_id,job_id,window_id,branch,blocks,plan_key) VALUES($1,$2,$3,'A','[]','again')",[primary,followup,win]);
  const after=await receipts();
  assert.equal(after.find(r=>r.receiptId===later).steps.find(s=>s.stage==='reading').running,1);
  assert.equal(after.find(r=>r.receiptId===receipt).steps.find(s=>s.stage==='reading').running,0);

  // The deployed deep-reading worker queues jobs under its own kind.
  const catalogue=randomUUID();
  await db.query("INSERT INTO catalog_versions(id,organization_id,catalog_key,revision,name,requirements,created_by) VALUES($1,$2,'review',1,'Catalogue','[]',$3)",[catalogue,org,user]);
  await db.query("UPDATE projects SET project_stage='project',catalog_version_id=$2 WHERE id=$1",[project,catalogue]);
  await db.query("UPDATE gateway_jobs SET state='done',lease_until=NULL,worker_id=NULL WHERE id=$1",[followup]);
  await db.query("UPDATE gateway_jobs SET kind='local_terra_production_research',state='ready',payload=$2 WHERE id=$1",
    [primary,JSON.stringify({packageWindow:{preparationId:prep,productionReview:{catalogVersionId:catalogue,stage:'project'}}})]);
  const laterReading=async()=>(await receipts()).find(r=>r.receiptId===later).steps.find(s=>s.stage==='reading');
  assert.equal((await laterReading()).state,'waiting');
  await db.query("UPDATE gateway_jobs SET state='leased',worker_id='production',lease_until=now()+interval '2 minutes' WHERE id=$1",[primary]);
  assert.equal((await laterReading()).state,'running');
  await db.query("UPDATE gateway_jobs SET state='done',worker_id=NULL,lease_until=NULL WHERE id=$1",[primary]);
  assert.equal((await laterReading()).state,'done');

  const upload=randomUUID(),pending=randomUUID();
  await db.query("INSERT INTO intake_occurrences(id,project_id,receipt_id,relative_path,declared_media_type) VALUES($1,$2,$3,'large.pdf','application/pdf')",[pending,project,later]);
  await db.query(`INSERT INTO intake_uploads(id,project_id,receipt_id,occurrence_id,size,sha256,part_size,declaration_hash,expires_at)
    VALUES($1,$2,$3,$4,20,$5,10,$5,now()+interval '1 hour')`,[upload,project,later,pending,hash]);
  const transfer=async()=>(await receipts()).find(r=>r.receiptId===later).steps.find(s=>s.stage==='upload');
  assert.equal((await transfer()).state,'waiting');
  await db.query(`INSERT INTO project_reading_activity(project_id,receipt_id,stage,status,attempt_key,fields)
    VALUES($1,$2,'upload_part','completed','part',jsonb_build_object('uploadId',$3::text,'part',1,'size',10))`,[project,later,upload]);
  assert.equal((await transfer()).state,'running');
  await db.query("UPDATE project_reading_activity SET event_time=now()-interval '5 minutes' WHERE project_id=$1 AND stage='upload_part'",[project]);
  assert.equal((await transfer()).reason,'next_part');
  await db.query("UPDATE intake_uploads SET expires_at=now()-interval '1 minute' WHERE id=$1",[upload]);
  assert.equal((await transfer()).reason,'upload_expired');

  const scope=(await db.query("INSERT INTO project_scopes(project_id,name,stage) VALUES($1,'A','1') RETURNING id",[project])).rows[0].id;
  await db.query("UPDATE project_memberships SET scope_id=$1,expires_at=now()+interval '1 hour',reason='Synthetic check' WHERE project_id=$2 AND user_id=$3",[scope,project,user]);
  const hidden=await get();
  assert.equal(hidden.statusCode,404);
  assert.ok(!hidden.payload.includes(receipt));
});
