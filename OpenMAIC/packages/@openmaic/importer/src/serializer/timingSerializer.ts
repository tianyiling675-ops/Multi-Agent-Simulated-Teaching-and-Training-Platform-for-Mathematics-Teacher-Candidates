import type { SafeXmlNode } from '../parser/XmlParser';

export interface TimingEffect {
  shapeId: string;
  paragraphs?: [number, number];
  action: 'show' | 'hide' | 'emphasis';
  filter: string;
  delayMs: number;
  durationMs: number;
}
export interface SourceTiming {
  initial: TimingEffect[];
  steps: TimingEffect[][];
  warnings: string[];
}
function descendants(node: SafeXmlNode, name: string): SafeXmlNode[] {
  return node.children().flatMap((c) => [ ...(c.localName === name ? [c] : []), ...descendants(c, name)]);
}
const ms = (value: string | undefined) => /^\d+$/.test(value ?? '') ? Math.min(Number(value), 60_000) : 0;

/** Preserve document order and click/with/after grouping, including text ranges.
 * Complex visual effects degrade to a fade, never to premature full-page exposure. */
export function serializeTiming(root: SafeXmlNode): SourceTiming | undefined {
  const timing = root.child('timing');
  if (!timing.exists()) return;
  const result: SourceTiming = { initial: [], steps: [], warnings: [] };
  let group = result.initial;
  let previousStart = 0, previousEnd = 0;
  for (const node of descendants(timing, 'cTn')) {
    const kind = node.attr('nodeType');
    if (!['clickEffect', 'withEffect', 'afterEffect', 'clickPar', 'withGroup', 'afterGroup'].includes(kind ?? '')) continue;
    if (kind === 'clickEffect' || kind === 'clickPar') {
      group = [];
      result.steps.push(group);
      previousStart = previousEnd = 0;
    }
    const start = (kind === 'afterEffect' || kind === 'afterGroup' ? previousEnd : previousStart)
      + ms(node.child('stCondLst').child('cond').attr('delay'));
    const cls = node.attr('presetClass');
    const behaviors = descendants(node.child('childTnLst'), 'cBhvr');
    const effects = new Map<string, TimingEffect>();
    for (const behavior of behaviors) {
      const target = behavior.child('tgtEl').child('spTgt');
      const shapeId = target.attr('spid');
      if (!shapeId) continue;
      const range = target.child('txEl').child('pRg');
      const paragraphs: [number, number] | undefined = range.exists()
        ? [range.numAttr('st') ?? 0, range.numAttr('end') ?? 0] : undefined;
      if (target.child('txEl').child('charRg').exists()) result.warnings.push('字符动画按整个文本对象分步展示');
      const parent = behavior.rawElement?.parentNode as Element | null;
      const filter = parent?.getAttribute('filter') || 'fade';
      const action = cls === 'exit' ? 'hide' : cls === 'entr' ? 'show' : 'emphasis';
      const durationMs = ms(behavior.child('cTn').attr('dur'));
      const key = shapeId + ':' + (paragraphs?.join('-') ?? '*');
      const prev = effects.get(key);
      effects.set(key, { shapeId, ...(paragraphs ? { paragraphs } : {}), action,
        filter: filter === 'fade' && prev ? prev.filter : filter, delayMs: start,
        durationMs: Math.max(prev?.durationMs ?? 0, durationMs) });
    }
    group.push(...effects.values());
    previousStart = start;
    previousEnd = Math.max(previousEnd, ...[...effects.values()].map((e) => e.delayMs + e.durationMs));
  }
  if (descendants(timing, 'cTn').some((n) => n.attr('nodeType') === 'interactiveSeq'))
    result.warnings.push('对象触发动画按顺序点击播放');
  if (!result.steps.length && !result.initial.length) return;
  return result;
}
