import { describe, it, expect } from 'vitest';
import { parseXml } from '../src/parser/XmlParser';
import { serializeTiming } from '../src/serializer/timingSerializer';
import { importPptx } from '../src/import-pipeline';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';

const effect = (id: number, kind: string, target: number, extra = '', cls = 'entr', dur = 500) =>
  `<p:par><p:cTn id="${id}" nodeType="${kind}" presetClass="${cls}"><p:childTnLst><p:animEffect filter="fade"><p:cBhvr><p:cTn dur="${dur}"/><p:tgtEl><p:spTgt spid="${target}">${extra}</p:spTgt></p:tgtEl></p:cBhvr></p:animEffect></p:childTnLst></p:cTn></p:par>`;
const timing = (content: string) => `<p:timing><p:tnLst><p:par><p:cTn nodeType="tmRoot"><p:childTnLst>${content}</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
const xml = (content: string) => `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">${timing(content)}</p:sld>`;
describe('PowerPoint timing', () => {
  it('preserves click groups, simultaneous effects and after-effect delays', () => {
    const plan = serializeTiming(parseXml(xml(effect(1,'clickEffect',2)+effect(2,'withEffect',3)+effect(3,'afterEffect',4)+effect(4,'clickEffect',5))));
    expect(plan?.steps.map((s) => s.map((e) => e.shapeId))).toEqual([['2','3','4'],['5']]);
    expect(plan?.steps[0].map((e) => e.delayMs)).toEqual([0,0,500]);
  });
  it('keeps paragraph ranges and exit semantics', () => {
    const plan = serializeTiming(parseXml(xml(effect(1,'clickEffect',2,'<p:txEl><p:pRg st="1" end="2"/></p:txEl>')+effect(2,'clickEffect',3,'','exit'))));
    expect(plan?.steps[0][0].paragraphs).toEqual([1,2]);
    expect(plan?.steps[1][0].action).toBe('hide');
  });
  it('does not invent animations for a timing root without effects', () => {
    expect(serializeTiming(parseXml(xml('')))).toBeUndefined();
  });
  it('binds actual source shape IDs to imported canvas IDs through the whole importer', async () => {
    const ppt = new PptxGenJS(); ppt.layout = 'LAYOUT_WIDE';
    const slide = ppt.addSlide(); slide.addText('QUESTION',{ x:1,y:1,w:4,h:1 }); slide.addText('SECRET_CANARY',{ x:1,y:3,w:4,h:1 });
    const data = await ppt.write({ outputType:'arraybuffer' });
    const zip = await JSZip.loadAsync(data);
    const source = await zip.file('ppt/slides/slide1.xml')!.async('string');
    const ids = [...source.matchAll(/<p:cNvPr id="(\d+)"/g)].map((m) => Number(m[1]));
    zip.file('ppt/slides/slide1.xml',source.replace('</p:sld>',timing(effect(1,'clickEffect',ids.at(-1)!))+'</p:sld>'));
    const result = await importPptx(await zip.generateAsync({type:'arraybuffer'}));
    const plan = (result[0] as unknown as {pptxPlayback:{steps:{elementId:string}[][];warnings:string[]}}).pptxPlayback;
    expect(plan.steps).toHaveLength(1); expect(plan.warnings).toEqual([]);
    const target = result[0].elements.find((e) => e.id === plan.steps[0][0].elementId);
    expect(JSON.stringify(target)).toContain('SECRET_CANARY');
  });
});
