// The model extracts evidence. This code owns the checklist and the draft.
const clean = value => value.trim().replace(/\s+/gu, ' ');
const fold = value => clean(value).normalize('NFC').toLocaleLowerCase('ru').replaceAll('ё', 'е');

const documentHints = new Map([
  ['doc.facades', 'Листы фасадов с обозначением фасада или его осей.'],
  ['doc.floor_plans', 'Поэтажные планы, планы на отметках, подвала и кровли. Кладочный план учитывай отдельно от поэтажного.'],
  ['doc.sections', 'Листы или заголовки разрезов здания с номерами либо осями.'],
  ['doc.architecture', 'Раздел АР. Различай полный комплект и один рабочий лист АР.'],
  ['doc.architecture_details', 'Объектные архитектурные узлы, сечения и примыкания. Оглавление, ссылки и типовой альбом учитывай как ссылки.'],
  ['doc.concrete', 'Раздел КЖ, листы железобетонных конструкций. Запись в составе проекта учитывай как ссылку.'],
  ['doc.steel', 'Раздел КМ, листы металлических конструкций. Запись в составе проекта учитывай как ссылку.'],
  ['doc.glazing', 'Различай ведомость заполнения оконных, витражных, дверных проёмов и ворот и объектные установочные узлы. Схема заполнения сама по себе не подтверждает узел установки.'],
  ['doc.anchor_tests', 'Объектное испытание на вырыв либо расчётное усилие для конкретного основания. Момент затяжки и типовая инструкция сами по себе не подтверждают усилие.'],
]);

export function checklistTargets(requirements) {
  return requirements.flatMap(requirement => (requirement.evidenceRule?.allOf ?? []).map(({anyOf}, index) => ({
    id: requirement.key + '/' + index,
    key: requirement.key,
    title: requirement.part,
    notes: [requirement.completenessCriterion, documentHints.get(requirement.key)].filter(Boolean).join(' '),
    alternatives: anyOf.filter(option => option.sourceRole !== 'inventory'),
  })));
}

export function sourceOf(line, quote) {
  return {versionId:line.versionId, originalSha256:line.originalSha256, anchor:line.anchor, quote};
}

export function sharesNote(line, other) {
  return Boolean(line.group && line.group === other.group && line.note === other.note && line.versionId === other.versionId &&
    Math.abs(line.position-other.position) <= 10);
}

export function collectEvidence(targets, lines, output, kind) {
  const byId = new Map(lines.map(line => [line.id, line]));
  const allowed = new Map(targets.map(target => [target.id, target]));
  if (!output || !Array.isArray(output.evidence) || output.evidence.length > 160) return null;
  const evidence = output.evidence.flatMap(entry => {
    const target = allowed.get(entry?.target);
    const line = byId.get(entry?.line);
    const {quote, value, subject, subjectLine, reference} = entry ?? {};
    if (!target || !line || typeof quote !== 'string' || !quote.trim() || quote.length > 800 || !line.text.includes(quote)) return [];
    if (!target.alternatives.some(option => option.sourceRole === entry.role && option.mode === kind)) return [];
    const subjectSource = subjectLine === undefined ? line : byId.get(subjectLine);
    if (kind === 'value' && (typeof value !== 'string' || value.length > 180 || !value.trim() || !quote.includes(value) ||
        typeof subject !== 'string' || subject.length > 180 || !subject.trim() ||
        !subjectSource?.text.includes(subject) ||
        (subjectSource === line ? !quote.includes(subject) : !sharesNote(line,subjectSource)))) return [];
    // A schedule of rooms can point to a plan, but cannot prove a plan was supplied.
    const scheduleOnly = target.key==='doc.floor_plans' && [quote,line.text].some(
      text=>/^\s*экспликация помещений(?:\s|$)/iu.test(text));
    const dimensionQuote = target.id==='data.cladding/1' && containingDimensions(line.text,quote);
    return [{target:target.id, role:entry.role, quote, ...(kind === 'value' && {value,subject,
      ...(subjectSource !== line && {contextSource:sourceOf(subjectSource,subject)})}),
      ...(dimensionQuote && {dimensionQuote}),
      ...(kind === 'presence' && (reference === true || scheduleOnly) && {reference:true}), source:sourceOf(line,quote)}];
  });
  return {evidence, rejected:evidence.length !== output.evidence.length};
}

// Criticality of positions mapped in the September checklist.
const requiredCritical = new Set(['doc.facades','doc.floor_plans','doc.sections','doc.architecture','data.cladding']);
const optionalRequests = new Set(['doc.revit','doc.thermal']);
const editableDrawings = new Set([
  'doc.facades','doc.floor_plans','doc.sections','doc.architecture','doc.architecture_details','doc.concrete','doc.glazing',
]);
const fullSets = new Set(['doc.floor_plans','doc.architecture','doc.architecture_details','doc.thermal']);
const requiredFormats = new Map([
  ['doc.colors',['pdf']],
  ['doc.glazing',['dwg']],
]);
const draftLabels = new Map([
  ['doc.glazing', 'ведомость оконных, витражных, дверных конструкций и ворот, а также их установочные чертежи и узлы'],
  ['doc.facade_brief', 'подписанное техническое задание на проектирование НВФ'],
]);

function sourcePaths(items, byVersion) {
  return [...new Set(items.map(item=>byVersion.get(item.source.versionId)?.path).filter(Boolean))].sort();
}

function drawingRequest(requirement, status, missing, formats, accepted, byVersion) {
  const format = [...formats].map(item => item.toUpperCase()).join(' или ');
  const name = draftLabels.get(requirement.key) ?? requirement.part;
  const parts = missing.map(item=>item.alternatives.find(option=>option.subject)?.subject).filter(Boolean);
  const needed = parts.length && missing.length < (requirement.evidenceRule?.allOf?.length ?? 0) ? parts.join(', ') : name;
  const ask = status === 'unassessed'
    ? 'Просим сверить, переданы ли материалы по позиции «' + needed + '» в формате ' + format + ', и дослать их при отсутствии.'
    : 'Просим направить недостающие материалы по позиции «' + needed + '» в формате ' + format + '.';
  const direct = sourcePaths(accepted.filter(item=>!item.reference),byVersion);
  const references = sourcePaths(accepted.filter(item=>item.reference),byVersion).filter(path=>!direct.includes(path));
  return [ask,
    direct.length && 'В разборе подтверждены отдельные сведения в файлах ' + direct.join(', ') + '.',
    references.length && 'Указания по позиции есть в файлах ' + references.join(', ') + '.',
  ].filter(Boolean).join(' ');
}

const sheetMaterial = /(?:из лист|алюмини|металлическ|оцинкован|композит|кассет|ламел)/iu;
const genericAttribute = /^(?:толщин\p{L}*|материал|размеры?|габариты)(?!\p{L})/iu;
const numericLabel = /^(?:[\p{N}\s.,/×хx-]|мм)+$/iu;
const referenceLabel = /^(?:(?:к|на|по|для|согласно|см\.?|смотри)\s+(?:узл|узел|детал|разрез|сечени|чертеж|схем|лист|позиц)\p{L}*(?!\p{L})|(?:узел|деталь|разрез|сечение|черт[её]ж|схема|лист|поз\.)\s+(?:№\s*)?[\p{L}.-]*\d)/iu;
const unfinishedLabel = /(?:^|\s)(?:в|к|по|на|с|со|из|для|под|без|и|или)$|(?:…|\.\.\.)$/iu;
const dimensionsInQuote = /(?:\d{1,5}\s*[xх×]\s*){2,3}\d{1,5}\s*мм(?!\p{L})/giu;
const facadeSystemName = /^(?:(?:конструкци\p{L}*\s+)?(?:навесн|вентилируем)\p{L}*.*систем\p{L}*|НВФ(?:\s|$))/iu;
const specificFixing = /(?:кляммер|закл[её]п|саморез|винт|штифт|анкер|скоб|клипс|кле(?:й|ю|ем)|сварк|креп[её]ж|скрыт\p{L}*\s+креплен)/iu;
const displaySubject = subject => clean(subject).replace(/^\d{1,3}[.)]\s+/u,'');
const displayValue = item => item.target==='data.cladding/1'
  ? clean(item.value).replace(/^[-–—]\s+(?=\d)/u,'') : clean(item.value);
const materialSubject = item => displaySubject(item.subject).replace(/[,;:]+$/u,'').replace(/\s+толщин\p{L}*$/iu,'').trimEnd();

function measurementKey(value) {
  const compact = fold(value).replace(/\s/gu,'').replace(/[xх]/gu,'×').replaceAll(',','.');
  const scalar = /^(?:[bбtт][:=\-–—])?(\d+(?:\.\d+)?)мм$/u.exec(compact);
  return scalar ? Number(scalar[1]) + 'мм' : compact;
}

function containingDimensions(text, quote) {
  const start = text.indexOf(quote);
  if (text.indexOf(quote,start+1)!==-1) return;
  return [...text.matchAll(dimensionsInQuote)].find(match=>match.index<=start &&
    match.index+match[0].length>=start+quote.length)?.[0];
}

function completeMaterialSubject(item) {
  const subject = materialSubject(item);
  return Boolean(subject && !genericAttribute.test(subject) && !numericLabel.test(subject) &&
    !referenceLabel.test(subject) && !unfinishedLabel.test(subject));
}

function otherDimension(item) {
  const units = /(?:\bh\s*[:=]|(?:высот|глубин|ширин|длин)\p{L}*\s*[:=]?)\s*(\d+(?:[,.]\d+)?\s*мм)(?!\p{L})/giu;
  const compact = value => fold(value).replace(/\s/gu,'');
  return [...item.quote.matchAll(units)].some(([,value])=>compact(value)===compact(displayValue(item)));
}

function recordedProduct(item, products) {
  if (item.target==='facts/cladding-product') return item;
  const subject = fold(materialSubject(item));
  const thickness = measurementKey(displayValue(item));
  const sizes = new Set([item.dimensionQuote,...[...item.quote.matchAll(dimensionsInQuote)].map(([value])=>value)]
    .filter(Boolean).map(measurementKey));
  const candidates = new Map();
  for (const product of products) {
    const size = measurementKey(product.value);
    if (size.split('×').at(-1)!==thickness) continue;
    const sameRow = product.source.versionId===item.source.versionId && product.source.anchor===item.source.anchor &&
      (product.quote.includes(item.quote) || item.quote.includes(product.quote));
    const name = fold(materialSubject(product));
    // Across originals, require agreement on the whole recorded size and an unambiguous name.
    if (sameRow || sizes.has(size) && (name===subject || name.startsWith(subject+' ')))
      candidates.set(JSON.stringify([name,size]),product);
  }
  return candidates.size===1 ? candidates.values().next().value : undefined;
}

function claddingRequest(matches, extra, byVersion) {
  const products = extra.filter(item=>item.target==='facts/cladding-product' && completeMaterialSubject(item));
  const thickness = matches.filter(item=>item.target==='data.cladding/1' && item.value && !otherDimension(item));
  const method = matches.filter(item=>item.target==='data.cladding/3' && item.value &&
    (!facadeSystemName.test(item.value.trim()) || specificFixing.test(item.value)));
  const sizes = extra.filter(item=>item.target==='facts/cladding-stock' && item.value);
  const lacks = (items,subject)=>!items.some(item=>fold(item.subject)===fold(subject));
  const sheetVariants = thickness.filter(item=>completeMaterialSubject(item) &&
    (sheetMaterial.test(item.subject) || sheetMaterial.test(item.source.quote)));
  const open = [...thickness,...products].filter(({subject})=>lacks(method,subject));
  const missingStock = sheetVariants.filter(({subject})=>lacks(sizes,subject));
  if (!open.length && !missingStock.length) return;
  const sentences = [];
  const related = [...missingStock];
  const variants = new Map();
  function addMaterial(item, pending) {
    const subject = materialSubject(item);
    const name = fold(subject);
    const value = displayValue(item);
    const entry = variants.get(name) ?? {subject, pending:false, values:new Map()};
    if (subject < entry.subject) entry.subject = subject;
    entry.pending ||= pending;
    const product = item.target==='facts/cladding-product';
    const key = JSON.stringify([product,measurementKey(value)]);
    if (!entry.values.has(key) || value < entry.values.get(key).value) entry.values.set(key,{value,product});
    variants.set(name,entry);
  }
  for (const item of open) {
    const product = recordedProduct(item,products);
    if (!product && !completeMaterialSubject(item)) continue;
    const representative = product ?? item;
    addMaterial(representative,true);
    related.push(item,representative);
  }
  for (const item of products) {
    addMaterial(item,false);
    related.push(item);
  }
  const labelsFor = pending => [...variants.values()].filter(entry=>entry.pending===pending).map(({subject,values})=>{
    const measurements = [...values.values()].map(({value,product})=>
      values.size===1 ? value : (product ? 'размер ' : 'толщина ') + value).sort();
    return subject + ' (' + measurements.join(', ') + ')';
  }).sort().join(', ');
  if (open.length) {
    const names = labelsFor(true);
    sentences.push('Просим подтвердить толщину и способ крепления ' +
      (names ? 'для элементов «' + names + '»' : 'облицовки') + ' и приложить проектные узлы.');
  }
  if (missingStock.length) sentences.push('Для листовых элементов укажите формат исходных листов и уточните способ монтажа, например скрытые кассеты или монтаж листов на заклёпках, если применимо.');
  const recorded = labelsFor(false);
  if (recorded) sentences.push('В документации также указаны «' + recorded + '».');
  const labels = sourcePaths(related,byVersion);
  if (labels.length) sentences.push('Сведения об этих элементах приведены в файлах ' + labels.join(', ') + '.');
  return sentences.join(' ');
}

function requestFor({requirement, status, missing, formats, matches, accepted, byVersion, coverageComplete, conflict, claddingGap, substrate}) {
  const name = draftLabels.get(requirement.key) ?? requirement.part;
  if (conflict) return ['Просим уточнить расхождение по позиции «' + name + '».',claddingGap].filter(Boolean).join(' ');
  if (claddingGap) return claddingGap;
  if (substrate.length && status !== 'present') {
    const grades = substrate.filter(item=>/^[DД]\s*\d{3,4}$/iu.test(item.value.trim()));
    const examples = [...new Set((grades.length ? grades : substrate)
      .map(item=>displaySubject(item.subject) + ' — ' + displayValue(item)))].slice(0,3);
    return 'Просим подтвердить фактические основания и допустимость крепления к ним НВФ. ' +
      'Просим сопоставить основания с данными проекта (' + examples.join(', ') + '). ' +
      'Для каждого основания просим предоставить объектные акты испытаний анкеров на вырыв либо расчётные усилия и подтвердить применимость противопожарного решения НВФ.';
  }
  const cadRequired = [...formats].every(format=>format==='dwg' || format==='dxf');
  if (status !== 'present' && editableDrawings.has(requirement.key) && formats.size && cadRequired && (accepted.length || missing.length))
    return drawingRequest(requirement,status,missing,formats,accepted,byVersion);
  if (!matches.length && accepted.some(item=>!item.reference) && formats.size)
    return 'Просим направить «' + name + '» в формате ' + [...formats].map(format=>format.toUpperCase()).join(' или ') + '.';
  if (status === 'not_found' || status === 'partial' && coverageComplete) {
    const absent = [...new Set(missing.flatMap(item=>item.alternatives.map(option=>option.subject).filter(Boolean)))];
    return absent.length && accepted.length ? 'Просим уточнить по позиции «' + name + '» следующие сведения: ' + absent.join(', ') + '.' :
      'Просим предоставить «' + name + '».';
  }
}

export function evaluateChecklist(requirements, evidence, files, coverageComplete, {inventoryComplete = coverageComplete} = {}) {
  const targets = checklistTargets(requirements);
  const byVersion = new Map(files.map(file => [file.versionId, file]));
  const verified = evidence.filter(item=>byVersion.has(item.source.versionId));
  const rows = [];
  const requests = [];
  for (const requirement of requirements) {
    const positions = targets.filter(target => target.key === requirement.key);
    const targetsById = new Set(positions.map(position => position.id));
    const factTargets = requirement.key === 'data.cladding'
      ? ['facts/data.cladding','facts/cladding-panel','facts/cladding-stock','facts/cladding-product'] : ['facts/'+requirement.key];
    const extra = verified.filter(item => factTargets.includes(item.target));
    const accepted = verified.filter(item => targetsById.has(item.target));
    const formats = new Set(requiredFormats.get(requirement.key) ?? [...(requirement.formats ?? []), ...(requirement.equivalents ?? [])]);
    const matches = accepted.filter(item => !item.reference && (!formats.size || formats.has(byVersion.get(item.source.versionId).format)));
    const confirmed = new Set(matches.map(item => item.target));
    const missing = positions.filter(position => !confirmed.has(position.id));
    const values = new Map();
    // Several material labels, zones and fixing options can apply to the same cladding.
    // A clash requires distinct thickness values for the same designation.
    const constrained = requirement.key==='data.cladding' ? matches.filter(item=>item.target==='data.cladding/1') : matches;
    for (const item of constrained.filter(x => x.value)) {
      const scope = JSON.stringify([item.target, fold(item.subject)]);
      const variants = values.get(scope) ?? new Set();
      variants.add(fold(item.value).replace(/(\d)\s+(?=[a-zа-я])/gu,'$1'));
      values.set(scope, variants);
    }
    const conflict = [...values.values()].some(variants => variants.size > 1);
    const claddingGap = requirement.key==='data.cladding' && claddingRequest(matches, extra, byVersion);
    const substrate = requirement.key==='doc.anchor_tests'
      ? verified.filter(item=>item.target==='facts/doc.concrete' && item.value) : [];
    const allFound = positions.length > 0 && !missing.length && !conflict && !claddingGap && !(fullSets.has(requirement.key) && !coverageComplete);
    const formatAbsent = inventoryComplete && formats.size > 0 && !files.some(file=>formats.has(file.format));
    const status = allFound ? 'present' : accepted.length || extra.length ? 'partial' :
      (coverageComplete || formatAbsent) && positions.length ? 'not_found' : 'unassessed';
    const sources = [...new Map([...accepted,...extra,...substrate].flatMap(item => [item.contextSource,item.source].filter(Boolean))
      .map(source => [JSON.stringify(source),source])).values()].slice(0, 100);
    const details = [...new Set([...accepted,...extra].filter(item => item.value).map(item =>
      displaySubject(item.subject) + ' — ' + displayValue(item) +
      (item.target==='facts/cladding-panel' ? ' (размер готового изделия)' : item.target==='facts/cladding-stock' ? ' (размер исходного листа)' : '')))];
    const text = requestFor({requirement,status,missing,formats,matches,accepted,byVersion,coverageComplete,conflict,claddingGap,substrate});
    const description = conflict ? 'По одному обозначению извлечены разные значения. Требуется сверка областей применения.' :
      allFound ? 'Найдены сведения по всем правилам наличия и значения.' :
      status === 'partial' ? (accepted.length && accepted.every(item=>item.reference)
        ? 'Найдена ссылка на документ. Сам документ по этой ссылке не подтверждён.'
        : !matches.length && accepted.length ? 'Найдены сведения в другом формате.' : 'Подтверждена часть сведений.') :
      status === 'not_found' ? (formatAbsent ? 'В закрытой описи отсутствует оригинал требуемого формата.' : 'В классифицированных материалах позиция не найдена.') :
      'Нужная позиция не установлена по доступному тексту.';
    rows.push({key:requirement.key,status,finding:[description,...details.slice(0,16)].join(' '),sources});
    if (text) requests.push({key:requirement.key,critical:requiredCritical.has(requirement.key),optional:optionalRequests.has(requirement.key),text});
  }
  return {rows,requests};
}

export function composeScenarioOneDraft(requests, objectName, covered) {
  if (!requests.length) return covered
    ? 'Вопросов по итогам проверки чек-листа нет.'
    : 'Черновик запроса пока пуст. Проверьте неоценённые позиции и ограничения чтения.';
  const sections = [
    ['Для начала проектирования просим предоставить или уточнить:', requests.filter(item => item.critical)],
    ['Также просим предоставить или уточнить:', requests.filter(item => !item.critical && !item.optional)],
    ['При наличии просим направить:', requests.filter(item => item.optional)],
  ];
  return ['Добрый день!', 'Объект: ' + clean(objectName) + '.',
    ...sections.flatMap(([heading,items]) => items.length ? [heading,items.map((item,index) => (index+1) + '. ' + item.text).join('\n')] : []),
    'С уважением,'].join('\n\n');
}
