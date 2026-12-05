import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import Fastify from 'fastify';
import { readSnapshot } from '../infra/local-terra/producer.mjs';
import { cheaperInferenceScenario, digest } from '../infra/local-terra/scenario-one-provider.mjs';
import { recordPrimaryActivity } from '../infra/local-terra/activity.mjs';
import { processScenarioOne, journalledScenarioCall } from '../infra/local-terra/scenario-one.mjs';
import { checklistTargets, collectEvidence, evaluateChecklist } from '../infra/local-terra/scenario-one-rules.mjs';
import * as explicitNotes from '../infra/local-terra/scenario-one-notes.mjs';
const {readExplicitNotes} = explicitNotes;

test('Scenario 1 uses the exact CheaperInference model, JSON and ZDR', async () => {
  assert.equal(await cheaperInferenceScenario({}),null);
  const call = await cheaperInferenceScenario({FACADE_SCENARIO_ONE_ENABLED:'1',CHEAPER_INFERENCE_API_KEY:'synthetic-key'},async (url,init) => {
    assert.equal(url,'https://api.cheaperinference.com/v1/chat/completions');
    assert.equal(init.headers['x-client-request-id'],'test-request');
    assert.equal(init.redirect,'error');
    assert.deepEqual(JSON.parse(init.body),{model:'gemini-3.5-flash-lite',zdr:true,stream:false,max_tokens:4096,
      response_format:{type:'json_object'},messages:[{role:'system',content:'classify'},{role:'user',content:'fixture'}]});
    return Response.json({model:'gemini-3.5-flash-lite',choices:[{finish_reason:'stop',message:{content:'{"evidence":[]}'}}]});
  });
  assert.deepEqual(await call({model:'gemini-3.5-flash-lite',instruction:'classify',content:'fixture',requestId:'test-request'}),{evidence:[]});
});

test('A1 distinguishes an exhausted output budget from an invalid JSON answer and reports provider counters', async () => {
  const replies = [
    {finish_reason:'length',message:{content:'{"evidence":['}},
    {finish_reason:'stop',message:{content:'{"evidence":['}},
    {finish_reason:'content_filter',message:{content:null}},
    {finish_reason:'stop',message:{content:'{"evidence":[]}'}},
  ];
  const call = await cheaperInferenceScenario({FACADE_SCENARIO_ONE_ENABLED:'1',CHEAPER_INFERENCE_API_KEY:'synthetic-key'},async (_,init) => {
    const wire = JSON.parse(init.body);
    assert.equal(wire.max_tokens,4096);
    assert.equal(wire.zdr,true);
    return Response.json({model:'gemini-3.8-flash',choices:[replies.shift()],
      usage:{prompt_tokens:12000,completion_tokens:4089,completion_tokens_details:{reasoning_tokens:3930}}});
  });
  const request = {model:'gemini-3.8-flash',instruction:'extract',content:'fixture'};
  const issues = [];
  const telemetry = [];
  const context = {...request,onDiagnostic:code=>issues.push(code),onTelemetry:info=>telemetry.push(info)};
  assert.equal(await call(context),null);
  assert.equal(await call(context),null);
  assert.equal(await call(context),null);
  assert.deepEqual(await call(context),{evidence:[]});
  assert.deepEqual(issues,['provider_output_limit','provider_answer_invalid_json','provider_answer_refused']);
  assert.deepEqual(telemetry[0],{inputTokens:12000,outputTokens:4089,reasoningTokens:3930,outputTokenLimit:4096});
});

test('A1 keeps separate literal anchors for a value and its subject within an authored note', () => {
  const target = {id:'test/0',alternatives:[{sourceRole:'drawing',mode:'value'}]};
  const lines = [
    {id:'a',text:'Фиброцементные панели',group:'note-1', position:0,versionId:'original',anchor:'page:1, line:2'},
    {id:'b',text:'Толщина 8 мм',group:'note-1',position:1,versionId:'original',anchor:'page:1, line:3'},
    {id:'c',text:'Ламели',group:'note-2',position:2,versionId:'original',anchor:'page:1, line:4'},
  ];
  const entry = {target:'test/0',role:'drawing',line:'b',quote:'Толщина 8 мм',subject:'Фиброцементные панели',subjectLine:'a',value:'8 мм'};
  const validated = collectEvidence([target],lines,{evidence:[entry]},'value');
  assert.equal(validated.rejected,false);
  assert.equal(validated.evidence[0].source.anchor,lines[1].anchor);
  assert.equal(collectEvidence([target],[lines[0],{...lines[1],note:1}],{evidence:[entry]},'value').rejected,true);
  assert.deepEqual(validated.evidence[0].contextSource.quote,'Фиброцементные панели');
  assert.deepEqual(collectEvidence([target],lines,{evidence:[{...entry,subjectLine:'c',subject:'Ламели'}]},'value'),
    {evidence:[],rejected:true});
  assert.deepEqual(collectEvidence([target],[lines[0],{...lines[1],versionId:'other'}],{evidence:[entry]},'value'),
    {evidence:[],rejected:true});
});

test('A1 drafts grounded format and installation requests even with remaining coverage limits', async () => {
  const {requirements} = JSON.parse(await readFile('infra/catalogs/intake-stage-1.json','utf8'));
  const targets = checklistTargets(requirements);
  const fixture = [
    ['note-a','Входные обрамления выполняются из'],
    ['note-a','композитных листов толщиной 4 мм с покрытием'],
    ['note-b','Размеры фиброцементных панелей'],
    ['note-b','800х1200 мм'],
    ['note-b','Толщина панели 8 мм'],
    ['note-c','Наружные стены выполнять из ячеистобетонных блоков D700'],
    ['note-c','2. Перегородки выполнять из ячеистобетонных блоков'],
    ['note-c','марка D400'],
    ['note-b','3. Детали обрамления фиброцементных панелей'],
    ['note-b','толщиной 2 мм'],
    ['note-e','Комплект 110-КЖ упомянут в составе проекта'],
  ].map(([group,text],position)=>({id:String(position),group,text,position,versionId:'pdf',originalSha256:'a'.repeat(64),anchor:'line:'+position}));
  const found = readExplicitNotes(fixture,targets,requirements);
  assert.deepEqual(found.map(({target,value})=>[target,value]),[
    ['data.cladding/1','4 мм'],['facts/cladding-panel','800х1200 мм'],['data.cladding/1','8 мм'],['facts/doc.concrete','D700'],
    ['data.cladding/1','2 мм'],
  ]);
  const reference = collectEvidence(targets,fixture,{evidence:[{target:'doc.concrete/0',line:'10',
    quote:'110-КЖ упомянут в составе проекта',role:'drawing',reference:true}]},'presence').evidence;
  const files = [{versionId:'pdf',format:'pdf'},{versionId:'dwg',format:'dwg'}];
  const draft = evaluateChecklist(requirements,[...found,...reference],files,false,{inventoryComplete:true});
  const row = key => draft.rows.find(item=>item.key===key);
  const text = key => draft.requests.find(item=>item.key===key)?.text;
  assert.equal(row('doc.floor_plans').status,'unassessed');
  assert.equal(row('doc.concrete').status,'partial');
  assert.equal(row('doc.revit').status,'not_found');
  assert.equal(row('doc.anchor_tests').status,'unassessed');
  assert.match(text('doc.floor_plans'),/сверить.+DWG/);
  assert.match(text('doc.concrete'),/КЖ.+DWG/);
  assert.match(text('data.cladding'),/Входные обрамления \(4 мм\).+исходных листов/);
  assert.match(text('doc.anchor_tests'),/D700.+на вырыв.+противопожарного/);
  assert.doesNotMatch(text('doc.anchor_tests'),/D400/);
  assert.equal(evaluateChecklist(requirements,[],files,false).rows.find(row=>row.key==='doc.revit').status,'unassessed');
});

test('A1 preserves drawing captions and addresses an open mounting question alongside a thickness conflict', async () => {
  const {requirements} = JSON.parse(await readFile('infra/catalogs/intake-stage-1.json','utf8'));
  const targets = checklistTargets(requirements);
  const source = {versionId:'dwg',originalSha256:'a'.repeat(64)};
  const heading = {id:'a',...source,text:'Фасад К2–Р4',cadSpace:'Фасады К2-Р4',anchor:'cad caption'};
  const scheduleQuote = 'Экспликация помещений на отм. +2,400';
  const schedule = {id:'b',...source,text:'{'+scheduleQuote+'}',anchor:'room schedule'};
  const dimensions = ['Кассета — 2 мм','Кассета — 3 мм','Кассета — алюминиевый лист','Кассета — алюминиевый профилированный лист',
    'Кассета — цоколь','Кассета — аттик'].map((text,index)=>({id:String(index),...source,text,anchor:'detail:'+index}));
  const caption = explicitNotes.readDrawingCaptions([heading,{...heading,cadSpace:'Модель'}],targets,'dwg');
  assert.deepEqual(caption.map(item=>item.source.quote),['Фасад К2–Р4']);
  const evidence = collectEvidence(targets,[schedule],{evidence:[{target:'doc.floor_plans/0',line:schedule.id,
    role:'drawing',quote:scheduleQuote}]},'presence').evidence;
  assert.equal(evidence[0].reference,true);
  const values = dimensions.map((line,index)=>({target:'data.cladding/'+[1,1,0,0,2,2][index],
    line:line.id,role:'drawing',quote:line.text,subject:'Кассета',value:line.text.split(' — ')[1]}));
  const verified = collectEvidence(targets,dimensions,{evidence:values},'value').evidence;
  const result=evaluateChecklist(requirements,[...caption,...evidence,...verified],[{versionId:'dwg',format:'dwg'}],false);
  assert.equal(result.rows.find(row=>row.key==='doc.facades').status,'present');
  assert.equal(result.requests.some(row=>row.key==='doc.facades'),false);
  const cladding=result.requests.find(row=>row.key==='data.cladding').text;
  assert.match(cladding,/расхождение.+способ крепления/);
  const withCoverage=evaluateChecklist(requirements,verified.filter(item=>item.value!=='3 мм'),[{versionId:'dwg',format:'dwg'}],false);
  assert.doesNotMatch(withCoverage.requests.find(row=>row.key==='data.cladding').text,/расхождение/);
});

test('A1 preserves literal material names and drawing references when model evidence changes order or omits them', async () => {
  const catalog = JSON.parse(await readFile('infra/catalogs/intake-stage-1.json','utf8'));
  const requirements = catalog.requirements.filter(item=>['data.cladding','doc.architecture_details'].includes(item.key));
  const targets = checklistTargets(requirements);
  const files = [
    {versionId:'facade',path:'01-Facades.dwg',format:'dwg'},
    {versionId:'detail',path:'02-Details.dwg',format:'dwg'},
    {versionId:'schedule',path:'03-Panel-schedule.dwg',format:'dwg'},
  ];
  const line = (id,versionId,text,cadSpace) => ({id,text,cadSpace,versionId,anchor:'line:'+id,
    originalSha256:createHash('sha256').update(versionId).digest('hex')});
  const product = line('p','facade','Система облицовки\nКлинкерная плитка Vega V-4, 250х68х18 мм\nДекоративный камень Granit R7 210×95×42 мм','Фасады 1-3');
  const detail = line('d','detail','Узел 5.','Примыкания');
  const reference = line('r','schedule','{\\C256;2. Детали и узлы примыкания обрамлений выполняются по технологии производителя.}','Схема облицовки');
  const incidental = line('i','schedule','Клинкерная плитка для пола 200х100х9 мм','План полов');
  const deterministic = files.flatMap(file=>explicitNotes.readDrawingCaptions(
    [product,detail,reference,incidental].filter(item=>item.versionId===file.versionId),targets,file.format));
  const plinth = line('h','facade','Плинтус из керамогранита h=80 мм','Фасады 1-3');
  const model = collectEvidence(targets,[product,plinth],{evidence:[
    {target:'data.cladding/1',role:'drawing',line:'p',
      subject:'V-4, 250х68х18 мм',value:'18 мм',quote:'Клинкерная плитка Vega V-4, 250х68х18 мм'},
    {target:'data.cladding/1',role:'drawing',line:'h',
      subject:'Плинтус из керамогранита',value:'80 мм',quote:plinth.text},
  ]},'value').evidence;
  const request = (result,key) => result.requests.find(item=>item.key===key)?.text ?? '';
  const result = evaluateChecklist(requirements,[...model,...deterministic],files,false);
  const withoutModel = evaluateChecklist(requirements,deterministic.toReversed(),files.toReversed(),false);
  for (const current of [result,withoutModel]) {
    const materials = request(current,'data.cladding');
    assert.match(materials,/Клинкерная плитка Vega V-4 \(250х68х18 мм\)/);
    assert.match(materials,/Декоративный камень Granit R7 \(210×95×42 мм\)/);
    assert.match(materials,/01-Facades\.dwg/);
    assert.doesNotMatch(materials,/для пола|V-4, 250х68х18 мм \(18 мм\)|Плинтус/);
    const details = request(current,'doc.architecture_details');
    assert.match(details,/02-Details\.dwg/);
    assert.match(details,/Указания.+03-Panel-schedule\.dwg/);
    assert.equal(current.rows.find(row=>row.key==='doc.architecture_details').status,'partial');
  }
  assert.deepEqual(result.requests,withoutModel.requests);
});

test('A1 keeps all grounded drawing sources in a stable order with distinct reference wording', () => {
  const requirement = {key:'doc.architecture_details',part:'Узлы АР',formats:['dwg'],
    evidenceRule:{allOf:[{anyOf:[{mode:'presence',sourceRole:'drawing'}]}]}};
  const files = Array.from({length:8},(_,index)=>({versionId:String(index),path:'Лист '+index+'.dwg',format:index===7?'pdf':'dwg'}));
  files[7].path='Альбом.pdf';
  const evidence = files.map(({versionId},index)=>({target:'doc.architecture_details/0',role:'drawing',
    source:{versionId,anchor:'line:1',quote:'Узел А'},...(index===7&&{reference:true})}));
  const evaluate = (sources, inventory)=>evaluateChecklist([requirement],sources,inventory,false).requests[0].text;
  const text = evaluate(evidence,files);
  assert.equal(text,evaluate(evidence.toReversed(),files.toReversed()));
  for (const file of files.slice(0,-1)) assert.ok(text.includes(file.path));
  assert.match(text,/Указания по позиции есть в файлах Альбом\.pdf\./);
});

test('A1 consolidates a recorded product and linked dimensional aliases while preserving distinct measurements and sources', async () => {
  const catalog = JSON.parse(await readFile('infra/catalogs/intake-stage-1.json','utf8'));
  const requirements = catalog.requirements.filter(item=>item.key==='data.cladding');
  const files = [
    {versionId:'facades',path:'Фасады.dwg',format:'dwg'},
    {versionId:'notes',path:'Альбом.pdf',format:'pdf'},
    {versionId:'other',path:'Ведомость.pdf',format:'pdf'},
    {versionId:'ref',path:'Ссылки.pdf',format:'pdf'},
  ];
  const fact = (target,versionId,subject,value,quote,anchor) => ({
    target,role:'drawing',subject,value,quote,source:{versionId,anchor,quote},
  });
  const facts = [
    fact('facts/cladding-product','facades','Клинкерная плитка Vega Original P 201','250х68х18 мм',
      'Клинкерная плитка Vega Original P 201, 250х68х18 мм','product'),
    fact('data.cladding/1','notes','Клинкерная плитка Vega Original P','18 мм','201, 250×68×18мм','variant'),
    fact('data.cladding/1','notes','Клинкерная плитка Vega Original P 201','21 мм','толщина 21 мм для цоколя','plinth'),
    fact('data.cladding/1','other','Клинкерная плитка Vega Original P 202','18 мм','Толщина 18 мм','other'),
    fact('data.cladding/1','other','Панель кассетная Z толщиной','2,0 мм','Панель кассетная Z толщиной 2,0 мм','panel-a'),
    fact('data.cladding/1','notes','панель кассетная Z','2.0мм','панель кассетная Z 2.0мм','panel-b'),
    fact('data.cladding/1','ref','к разрезу Б.4-204:','0,8 мм','лист оцинкованный 600×0,8 мм','reference'),
    fact('data.cladding/1','ref','см. узел S-1','0,7 мм','лист 0,7 мм','another-reference'),
    fact('data.cladding/1','ref','Лист из стали с','1 мм','толщина 1 мм','fragment'),
  ];
  const request = (items,inventory)=>evaluateChecklist(requirements,items,inventory,false).requests[0].text;
  const text = request(facts,files);
  assert.equal(text,request(facts.toReversed(),files.toReversed()));
  assert.match(text,/Клинкерная плитка Vega Original P 201 \(размер 250х68х18 мм, толщина 21 мм\)/);
  assert.match(text,/Клинкерная плитка Vega Original P 202 \(18 мм\)/);
  assert.doesNotMatch(text,/Original P \(18 мм\)|разрезу|см\. узел|Лист из стали с|Ссылки\.pdf/);
  assert.equal([...text.matchAll(/панель кассетная Z/giu)].length,1);
  for (const file of files.slice(0,3)) assert.ok(text.includes(file.path));
  const fallback = request(facts.slice(-3),files);
  assert.match(fallback,/подтвердить толщину и способ крепления облицовки/);
  assert.doesNotMatch(fallback,/разрезу|см\. узел|Лист из стали с/);
});

test('A1 preserves named products when attachment is known and distinguishes a facade system from an attachment method', async () => {
  const catalog = JSON.parse(await readFile('infra/catalogs/intake-stage-1.json','utf8'));
  const requirements = catalog.requirements.filter(item=>item.key==='data.cladding');
  const targets = checklistTargets(requirements);
  const files = [{versionId:'one',path:'Фасады.dwg',format:'dwg'},{versionId:'two',path:'Указания.pdf',format:'pdf'}];
  const product = (subject,value) => ({target:'facts/cladding-product',role:'drawing',subject,value,
    quote:subject+' '+value,source:{versionId:'one',anchor:subject}});
  const anchor = {role:'drawing',source:{versionId:'two',anchor:'note'}};
  const data = [product('Фасадная плитка Alfa 13','240×80×13 мм'),product('Декоративный камень Beta','200×90×24 мм'),
    {...anchor,target:'data.cladding/3',subject:'Фасадная плитка Alfa 13',value:'Навесная фасадная система Orion',quote:'Навесная фасадная система Orion'},
    {...anchor,target:'data.cladding/3',subject:'Декоративный камень Beta',value:'на кляммерах',quote:'на кляммерах'}];
  const lines = [{id:'1',text:'Фасадная плитка Alfa',group:'g',position:1,versionId:'two',anchor:'name'},
    {id:'2',text:'13, 240х80х13 мм',group:'g',position:2,versionId:'two',anchor:'size'}];
  const short = collectEvidence(targets,lines,{evidence:[{target:'data.cladding/1',role:'drawing',
    line:'2',quote:'13 мм',value:'13 мм',subject:'Фасадная плитка Alfa',subjectLine:'1'}]},'value').evidence;
  assert.equal(short[0].dimensionQuote,'240х80х13 мм');
  const text = evaluateChecklist(requirements,[...data,...short],files,false).requests[0].text;
  assert.match(text,/для элементов «Фасадная плитка Alfa 13 \(240×80×13 мм\)»/);
  assert.match(text,/также указаны «Декоративный камень Beta \(200×90×24 мм\)»/);
  assert.doesNotMatch(text,/Alfa \(13 мм\)/);
  assert.match(text,/Указания\.pdf/);
});

const url = process.env.SCENARIO_TEST_DATABASE_URL;
test('sealed Scenario 1 receipt publishes from OCR, classification and facts, preserves supplements and prevents paid replay', {skip:!url}, async () => {
  const parsed = new URL(url);
  assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname) && parsed.pathname.startsWith('/facade_test_'));
  const admin = new pg.Pool({connectionString:url});
  const schema = 'scenarios_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  const db = new pg.Pool({connectionString:url,options:'-c search_path='+schema+',public'});
  const app = Fastify();
  const previousEnabled = process.env.FACADE_SCENARIO_ONE_ENABLED;
  try {
    const migration = '43_receipt_analysis_scenario.sql';
    const migrations = (await readdir('db/migrations')).filter(name=>name.endsWith('.sql') && !name.startsWith('01_')).sort();
    for (const name of migrations.filter(name=>name<migration)) await db.query(await readFile('db/migrations/'+name,'utf8'));
    const { transaction } = await import('../dist/src/modules/gateway/types.js');
    const { lockIntakeProject } = await import('../dist/src/modules/intake/gate.js');
    const { createReceipt, getInventory } = await import('../dist/src/modules/intake/receipts.js');
    const { publishPreliminaryPackageReview, readPreliminaryPackageReviews } = await import('../dist/src/modules/assessment/preliminary-package-review.js');
    const [org,user,project,catalog] = Array.from({length:4},randomUUID);
    const requirements = [
      {key:'doc.floor_plans',part:'Планы',formats:['pdf'],evidenceRule:{allOf:[{anyOf:[{mode:'presence',sourceRole:'drawing'}]}]}},
      {key:'data.cladding',part:'Сведения об облицовке',formats:['pdf'],evidenceRule:{allOf:[{anyOf:[{mode:'value',sourceRole:'specification',subject:'Толщина облицовки'}]}]}},
      {key:'doc.revit',part:'Модель Revit',formats:['rvt'],evidenceRule:{allOf:[{anyOf:[{mode:'presence',sourceRole:'model'}]}]}},
    ];
    await db.query('INSERT INTO organizations(id,name) VALUES ($1,$2)',[org,'fixture']);
    await db.query("INSERT INTO users(id,organization_id,login,state,password_hash) VALUES ($1,$2,$3,'active',$4)",
      [user,org,'engineer','$argon2id$synthetic']);
    await db.query("INSERT INTO catalog_versions(id,organization_id,catalog_key,revision,name,requirements,created_by) VALUES($1,$2,'fixture',1,'fixture',$3,$4)",
      [catalog,org,JSON.stringify(requirements),user]);
    const oldProject = randomUUID();
    await db.query("INSERT INTO projects(id,organization_id,name,catalog_version_id,project_stage) VALUES($1,$2,'Существующий объект',$3,'Стадия 1')",[oldProject,org,catalog]);
    for (const name of migrations.filter(name=>name>=migration)) await db.query(await readFile('db/migrations/'+name,'utf8'));
    await db.query("INSERT INTO projects(id,organization_id,name,catalog_version_id,project_stage) VALUES($1,$2,'Учебный объект',$3,'Стадия 1')",[project,org,catalog]);
    process.env.FACADE_SCENARIO_ONE_ENABLED = '1';
    const create = options => transaction(db,tx=>createReceipt(tx,{projectId:project,createdBy:user,source:'upload',...options}));
    const oldReceipt = await create({projectId:oldProject});
    assert.equal(oldReceipt.analysisScenario,2);
    const explicitSecond = await create({analysisScenario:2});
    assert.equal(explicitSecond.analysisScenario,2);
    const intake = await create({});
    assert.equal(intake.analysisScenario,1);
    assert.equal((await getInventory(db,{projectId:project,receiptId:intake.receiptId})).analysisScenario,1);
    const fixture = async (receiptId, id, text) => {
      const [original,document,version,preparation] = Array.from({length:4},randomUUID);
      const sha = id.repeat(64);
      const address = {unitId:'1',locator:{page:1}};
      await db.query('UPDATE intake_receipts SET sealed_at=now() WHERE id=$1',[receiptId]);
      await db.query('INSERT INTO intake_originals(id,project_id,object_key,size,sha256) VALUES($1,$2,$3,1,$4)',[original,project,original,sha]);
      await db.query('INSERT INTO intake_documents(id,project_id) VALUES($1,$2)',[document,project]);
      await db.query("INSERT INTO intake_document_versions(id,project_id,document_id,original_id,media_type) VALUES($1,$2,$3,$4,'application/pdf')",[version,project,document,original]);
      await db.query("INSERT INTO intake_occurrences(project_id,receipt_id,relative_path,declared_media_type,version_id,state) VALUES($1,$2,'fixture.pdf','application/pdf',$3,'accepted')",[project,receiptId,version]);
      await db.query("INSERT INTO reader_maps(project_id,document_id,version_id,reader_version,receipt_id,original_sha256,format,units) VALUES($1,$2,$3,'fixture',$4,$5,'pdf','[]')",
        [project,document,version,receiptId,sha]);
      await db.query("INSERT INTO project_memory_versions(project_id,version_id,contract,reader_version,format,total,next_ordinal) VALUES($1,$2,1,'fixture','pdf',1,1)",[project,version]);
      await db.query(`INSERT INTO project_memory_blocks_all(id,project_id,version_id,contract,reader_version,ordinal,unit_id,address,limitations,remaining)
        VALUES($1,$2,$3,1,'fixture',0,'1',$4,$5,ARRAY['ocr','graphics'])`,[sha,project,version,address,text?[]:['pdf_native_empty']]);
      if (text) await db.query("INSERT INTO project_memory_lines(block_id,ordinal,line_id,literal,folded,address) VALUES($1,0,'line',$2,$2,$3)",[sha,text,address]);
      const manifest={counts:{available:1},items:[{kind:'document',state:'available',versionId:version,originalSha256:sha,readerVersion:'fixture',format:'pdf'}]};
      await db.query('INSERT INTO intake_package_preparations(id,project_id,receipt_id,revision,snapshot_hash,manifest) VALUES($1,$2,$3,1,$4,$5)',
        [preparation,project,receiptId,sha,manifest]);
      await db.query('INSERT INTO intake_package_preparation_current(project_id,receipt_id,manifest_id) VALUES($1,$2,$3)',[project,receiptId,preparation]);
      return {version,preparation};
    };
    const first = await fixture(intake.receiptId,'a');
    const requests = [];
    const provider = async ({model,content,requestId}) => {
      assert.match(requestId,/^[a-f0-9-]{36}$/u);
      requests.push({model,content});
      if (Array.isArray(content)) return {lines:['Поэтажные планы. Панель НВФ — 8 мм.']};
      const {lines} = JSON.parse(content);
      const [line,quote] = lines[0];
      if (!quote.includes('Поэтажные планы')) return {evidence:[]};
      if (model === 'gemini-3.5-flash-lite') return {evidence:[{target:'doc.floor_plans/0',line,quote,role:'drawing'}]};
      return {evidence:[{target:'data.cladding/0',line,quote,role:'specification',subject:'Панель НВФ',value:'8 мм'}]};
    };
    const reader = {open:async()=>({evidence:{mediaType:'image/png',address:{unitId:'1',locator:{page:1}},id:randomUUID()},bytes:Buffer.from('synthetic image')})};
    const runReceipt = (receiptId, overrides = {}) => processScenarioOne({db,receiptId,reader,provider,readSnapshot,transaction,lockIntakeProject,
      recordActivity:recordPrimaryActivity,publish:publishPreliminaryPackageReview,isStopped:()=>false,...overrides});
    assert.equal(await readSnapshot(db,intake.receiptId),null);
    assert.equal(await runReceipt(intake.receiptId),'published');
    assert.deepEqual(requests.map(call=>call.model),['gemini-3.8-flash','gemini-3.5-flash-lite','gemini-3.8-flash']);
    assert.equal(await runReceipt(intake.receiptId),'published');
    assert.equal(requests.length,3);
    const {rows:callEvents} = await db.query(`SELECT stage,status,fields FROM project_reading_activity
      WHERE receipt_id=$1 AND stage LIKE 'a1_%' ORDER BY id`, [intake.receiptId]);
    assert.deepEqual(callEvents.map(({stage,status})=>[stage,status]), [
      ['a1_ocr','sending'],['a1_ocr','completed'],
      ['a1_classification','sending'],['a1_classification','completed'],
      ['a1_facts','sending'],['a1_facts','completed'],
    ]);
    for (const {fields} of callEvents) assert.deepEqual(Object.keys(fields).sort(), ['requestId','versionId']);
    const report=(await readPreliminaryPackageReviews(db,project)).items[0];
    assert.deepEqual(report.rows.map(row=>row.status),['present','present','not_found']);
    assert.equal(report.rows[1].sources[0].versionId,first.version);
    assert.match(report.draftText,/Модель Revit/);
    await assert.rejects(publishPreliminaryPackageReview(db,{projectId:project,receiptId:intake.receiptId,catalogVersionId:catalog,
      model:'gpt-6.1-terra',scopeNote:'fixture',draftText:'fixture',inventory:[],rows:[]}));
    await db.query("INSERT INTO project_memberships(organization_id,project_id,user_id,role) VALUES($1,$2,$3,'engineer')",[org,project,user]);
    const session = randomBytes(32).toString('base64url');
    await db.query("INSERT INTO access_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [user,createHash('sha256').update(session).digest()]);
    const {csrfToken} = await import('../dist/src/modules/access/auth.js');
    const {register} = await import('../dist/src/modules/assessment/index.js');
    app.decorate('db',db);
    app.register(register);
    const letter = '/api/v1/projects/'+project+'/preliminary-package-reviews/'+report.id+'/scenario-one-letter';
    const command = async (payload,status=200,key=randomUUID()) => {
      const response = await app.inject({method:'POST',url:letter,payload,headers:{
        cookie:'facade_session='+session,origin:'http://localhost',host:'localhost','x-csrf-token':csrfToken(session),'idempotency-key':key,
      }});
      assert.equal(response.statusCode,status,response.body);
      return response.json();
    };
    assert.equal((await app.inject({url:letter})).statusCode,401);
    await command({kind:'draft',version:0,body:'Редакция инженера'});
    await command({kind:'sent',version:0},409);
    const sendKey = randomUUID();
    const sent = await command({kind:'sent',version:1},200,sendKey);
    const replay = await command({kind:'sent',version:1},200,sendKey);
    assert.deepEqual(sent,replay);
    assert.equal(sent.history[0].body,'Редакция инженера');
    await command({kind:'response',version:2,body:'Инженер согласовал работу по альтернативному комплекту.',
      requestKey:'doc.revit',responseState:'closed'});
    const next=await create({analysisScenario:1,analysisBaseReviewId:report.id});
    await fixture(next.receiptId,'b','Письмо заказчика о досылке дополнительных материалов.');
    assert.equal(await runReceipt(next.receiptId),'published');
    const revised=(await readPreliminaryPackageReviews(db,project)).items[0];
    assert.deepEqual(revised.rows.map(row=>row.status),['present','present','not_found']);
    assert.equal(revised.rows[1].sources[0].versionId,first.version);
    assert.equal(revised.changes.baselineId,report.id);
    assert.doesNotMatch(revised.draftText,/Модель Revit/);
    assert.match(revised.scopeNote,/Учтены зарегистрированные ответы/);
    const snapshot = await readSnapshot(db,next.receiptId,{scenarioOne:true});
    let calls=0;
    const args = {db,snapshot,transaction,lockIntakeProject,recordActivity:recordPrimaryActivity,isStopped:()=>false,
      provider:async()=>{calls++;throw new DOMException('timeout','TimeoutError');}};
    const operation = ['independent','ocr',2], request={model:'gemini-3.8-flash',instruction:'read',content:'fixture'};
    assert.equal((await journalledScenarioCall(args,operation,request)).state,'sending');
    assert.equal((await journalledScenarioCall(args,operation,request)).state,'sending');
    assert.equal((await journalledScenarioCall(args,operation,{...request,content:'changed fixture'})).state,'sending');
    assert.equal(calls,1);
    const {rows:unknown} = await db.query(`SELECT status,reason FROM project_reading_activity
      WHERE receipt_id=$1 AND stage='a1_ocr' ORDER BY id DESC LIMIT 1`,[next.receiptId]);
    assert.deepEqual(unknown,[{status:'unknown',reason:'provider_timeout_outcome_unknown'}]);

    const legacyOperation = [first.version,'value','legacy'];
    const oldAnswer = {evidence:[]};
    await db.query(`INSERT INTO intake_scenario_one_calls(project_id,receipt_id,request_key,request_hash,preparation_id,model,state,result)
      VALUES($1,$2,$3,$4,$5,$6,'answered',$7)`,
      [project,next.receiptId,digest(legacyOperation),digest(request),snapshot.preparationId,request.model,oldAnswer]);
    assert.deepEqual((await journalledScenarioCall(args,legacyOperation,request)).result,oldAnswer);
    assert.equal(calls,1);
    const uncertainOperation = [first.version,'value','legacy-unknown'];
    await db.query(`INSERT INTO intake_scenario_one_calls(project_id,receipt_id,request_key,request_hash,preparation_id,model,state)
      VALUES($1,$2,$3,$4,$5,$6,'sending')`,
      [project,next.receiptId,digest(uncertainOperation),digest(request),snapshot.preparationId,request.model]);
    assert.equal((await journalledScenarioCall(args,uncertainOperation,request)).state,'sending');
    assert.equal(calls,1);

    const expanded = await create({analysisScenario:1});
    await fixture(expanded.receiptId,'c','Поэтажные планы. Панель НВФ — 8 мм.');
    const limits = [];
    const boundedProvider = async input => {
      if (input.model === 'gemini-3.5-flash-lite') return provider(input);
      assert.equal(input.reasoningEffort,'low');
      const outputTokenLimit = input.maxTokens ?? 4096;
      limits.push(outputTokenLimit);
      input.onTelemetry({outputTokenLimit});
      if (limits.length===1) {
        input.onDiagnostic('provider_output_limit');
        return null;
      }
      return provider(input);
    };
    assert.equal(await runReceipt(expanded.receiptId,{provider:boundedProvider}),'published');
    assert.deepEqual(limits,[4096,8192]);
    const {rows:recoveries} = await db.query(`SELECT status,reason,(fields->>'outputTokenLimit')::int AS cap
      FROM project_reading_activity WHERE receipt_id=$1 AND stage='a1_facts' AND status<>'sending' ORDER BY id`,[expanded.receiptId]);
    assert.deepEqual(recoveries,[{status:'rejected',reason:'provider_output_limit',cap:4096},{status:'completed',reason:null,cap:8192}]);
    const recovered=(await readPreliminaryPackageReviews(db,project)).items[0];
    assert.equal(recovered.rows.find(row=>row.key==='data.cladding').status,'present');
  } finally {
    if (previousEnabled === undefined) delete process.env.FACADE_SCENARIO_ONE_ENABLED;
    else process.env.FACADE_SCENARIO_ONE_ENABLED = previousEnabled;
    await app.close();
    await db.end();
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.end();
  }
});
