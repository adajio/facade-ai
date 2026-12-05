import { sharesNote, sourceOf } from './scenario-one-rules.mjs';

// Read literal values from authored notes when text extraction has split the designation and value.
export const noteStart = /^\s*\d{1,3}[.)]\s+/u;
const wall = /(?:(?:наружные|внутренние|несущие)\s+)?стен[аы](?!\p{L})/iu;
const wallMaterial = /(?:бетон|газоблок|пеноблок|блоки\s+автоклавного)\p{L}*/iu;
const density = /(?<![\p{L}\p{N}])[DД]\s*\d{3,4}(?!\d)/iu;
const claddingWord = /(?:облицов|алюмини|лист|кассет|панел|композит|керамогранит|плитк|клинкер|ламел|фиброцемент)/iu;
const thickness = /толщин\p{L}*\s*(?:\p{L}{2,24}\s+)?[:=]?\s*\d+(?:[,.]\d+)?\s*мм(?!\p{L})/iu;
const itemSize = /(?<!\d)\d{2,5}\s*[xх×]\s*\d{2,5}\s*(?:мм)?(?![\d\p{L}])/giu;
const claddingElement = /(?:облицов|обрамл|кассет|панел|пилон|карниз|ламел|фасадн\p{L}* элемент)/iu;
const namedPart = /(?:обрамлен|облицовк)\p{L}*\s+.{3,130}(?=$)/iu;
const preparingSubject = /^(?:\s*\d+[.)]\s*)?(.{3,170}?)\s+(?:выполня(?:ется|ются)|изготавлива(?:ется|ются))\s/iu;
const productSubject = /(?:размеры|габариты)\s+(.{3,145}?)(?=\s+(?:с\s|\d)|[:.;,]|$)/iu;

function previousInNote(lines, index) {
  const current = lines[index];
  if (noteStart.test(current.text)) return [];
  const previous = [];
  for (let i=index-1; i>=Math.max(0,index-10) && sharesNote(current,lines[i]); i--) {
    previous.push(lines[i]);
    if (noteStart.test(lines[i].text)) break;
  }
  return previous;
}

function fact(target, line, value, subjectLine, subject) {
  const quote = line.text.length <= 800 ? line.text : value;
  return {target,role:'drawing',quote,value,subject,source:sourceOf(line,quote),
    contextSource:sourceOf(subjectLine,subject)};
}

const axis = String.raw`(?:\d{1,4}|\p{L}{1,3}\d{0,3})(?:/\d{1,3})?`;
const span = axis + String.raw`\s*[-–—]\s*` + axis;
const facadeCaption = new RegExp(String.raw`^фасады?\s+(?:в\s+осях\s+)?` +
  span + String.raw`(?:[,;\s]+` + span + String.raw`)*$`, 'iu');
const detailCaption = /^(?:узел\s+(?:№\s*)?(?:\d{1,4}|[а-я])(?:[.\s]|$)|(?:узлы?|деталь)\s+(?:примыкани|утеплен|креплен|обрамлен))/iu;
const detailReference = /^(?:\d+[.)]\s*)?(?:детали\s+и\s+)?узлы\s+(?:примыкани|креплен|обрамлен).*(?:см\.|по\s+(?:технологии|альбому|разделу)|разработать|производител)/iu;
const facadeLayout = /(?:фасад|наружн\p{L}*\s+отделк|облицов)/iu;
const facadeMaterial = /(?:плитк|клинкер|камень|кирпич|панел|керамогранит|фиброцемент|композит|ламел|кассет)/iu;
const productRow = /^(?<name>\p{L}[^{}]{2,149}?)\s*[,;:]?\s+(?<dimensions>(?:\d{1,5}\s*[xх×]\s*){2,3}\d{1,5}\s*мм)\s*[.;]?$/iu;

export function readDrawingCaptions(lines, targets, format) {
  if (!['dwg','dxf'].includes(format)) return [];
  const targetFor = (key, mode) => targets.find(target=>target.key===key && target.alternatives.some(
    option=>option.mode===mode && option.sourceRole==='drawing'));
  const facade = targetFor('doc.facades','presence');
  const detail = targetFor('doc.architecture_details','presence');
  const cladding = targetFor('data.cladding','value');
  const result = [];
  for (const line of lines) {
    const space = line.cadSpace ?? '';
    for (const row of line.text.split(/\r?\n/u)) {
      const quote = row.trim().replace(/^\{\\(?:C\d+|f[^;]+);/iu,'').replace(/\}$/u,'').trim();
      if (!quote || quote.length > 800) continue;
      if (facade && facadeCaption.test(space.trim()) && facadeCaption.test(quote))
        result.push({target:facade.id,role:'drawing',quote,source:sourceOf(line,quote)});
      if (detail) {
        const reference = detailReference.test(quote);
        if (reference || detailCaption.test(quote)) result.push({
          target:detail.id,role:'drawing',quote,source:sourceOf(line,quote),...(reference && {reference:true}),
        });
      }
      const product = cladding && facadeLayout.test(space) && productRow.exec(quote)?.groups;
      if (product && facadeMaterial.test(product.name)) result.push({
        target:'facts/cladding-product',role:'drawing',quote,source:sourceOf(line,quote),
        subject:product.name.trim(),value:product.dimensions,
      });
    }
  }
  return result;
}

export function readExplicitNotes(lines, targets, requirements) {
  const canRead = new Set(targets.filter(target=>target.alternatives.some(option=>option.mode==='value' &&
    option.sourceRole==='drawing')).map(target=>target.id));
  const keys = new Set(requirements.filter(item=>item.sourceRoles?.includes('drawing')).map(item=>item.key));
  const findings = [];
  for (const [index,line] of lines.entries()) {
    if (!line.group) continue;
    const mark = keys.has('doc.concrete') && density.exec(line.text)?.[0];
    const thick = canRead.has('data.cladding/1') && thickness.exec(line.text)?.[0];
    const dimensions = keys.has('data.cladding') ? [...line.text.matchAll(itemSize)] : [];
    if (!mark && !thick && !dimensions?.length) continue;
    const note = [line,...previousInNote(lines,index)];
    if (mark && note.some(item=>wallMaterial.test(item.text))) {
      const subjectLine = note.find(item=>wall.test(item.text));
      const subject = subjectLine && wall.exec(subjectLine.text)[0];
      if (subject)
        findings.push(fact('facts/doc.concrete',line,mark,subjectLine,subject));
    }
    const productLine = note.find(item=>productSubject.test(item.text) && claddingWord.test(item.text));
    const product = productLine && productSubject.exec(productLine.text)?.[1].trim();
    if (thick && note.some(item=>claddingWord.test(item.text))) {
      const designLine = note.find(item=>preparingSubject.test(item.text));
      const partLine = note.find(item=>namedPart.test(item.text));
      const subjectLine = designLine ?? partLine ?? productLine;
      const subject = designLine ? preparingSubject.exec(designLine.text)?.[1].trim() :
        partLine ? namedPart.exec(partLine.text)?.[0].trim() : product;
      if (subject && subjectLine && claddingElement.test(subject)) {
        const value = /\d+(?:[,.]\d+)?\s*мм/iu.exec(thick)[0];
        findings.push(fact('data.cladding/1',line,value,subjectLine,subject));
      }
    }
    if (product && dimensions.length && /(?:панел|кассет|издели|ламел)/iu.test(product) &&
        !/(?:заготов|исходн|листов|постав)/iu.test(product)) {
      for (const [value] of dimensions) findings.push(fact('facts/cladding-panel',line,value.trim(),productLine,product));
    }
  }
  return findings;
}
