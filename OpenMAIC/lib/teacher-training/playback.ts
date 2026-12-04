import type { Slide, PPTElement } from '@openmaic/dsl';

export interface PlaybackEffect {
  elementId: string;
  paragraphs?: [number, number];
  action: 'show' | 'hide' | 'emphasis';
  filter: string;
  delayMs: number;
  durationMs: number;
}
export interface PlaybackPlan {
  version: 1;
  initial: PlaybackEffect[];
  steps: PlaybackEffect[][];
  warnings: string[];
  sourceIds?: Record<string, string[]>;
}
export interface DisplayState { pageId: string; step: number; full?: boolean }
export type PlaybackSlide = Slide & { pptxPlayback?: PlaybackPlan };
export const playbackPlan = (slide: Slide) => (slide as PlaybackSlide).pptxPlayback;
export const stepCount = (slide: Slide) => playbackPlan(slide)?.steps.length ?? 0;
export function stepDuration(slide: Slide, step: number) {
  const plan = playbackPlan(slide);
  const effects = step ? plan?.steps[step - 1] : plan?.initial;
  return Math.max(0, ...(effects ?? []).map((e) => e.delayMs + e.durationMs));
}
export function validatePlayback(slide: Slide): boolean {
  const plan = playbackPlan(slide);
  if (!plan) return true;
  if (plan.version !== 1 || !Array.isArray(plan.steps) || plan.steps.length > 500 || !Array.isArray(plan.initial)
    || !Array.isArray(plan.warnings) || plan.warnings.some((w) => typeof w !== 'string')) return false;
  const ids = new Set(slide.elements.map((e) => e.id));
  return [plan.initial, ...plan.steps].every((group) => Array.isArray(group) && group.length <= 1000 && group.every((e) =>
    ids.has(e.elementId) && ['show','hide','emphasis'].includes(e.action) && typeof e.filter === 'string'
    && [e.delayMs,e.durationMs].every((n) => Number.isFinite(n) && n >= 0 && n <= 60_000)
    && (!e.paragraphs || (Array.isArray(e.paragraphs) && e.paragraphs.length === 2
      && e.paragraphs.every((n) => Number.isInteger(n) && n >= 0 && n < 1000) && e.paragraphs[0] <= e.paragraphs[1]))));
}
export function paragraphHtml(html: string, visible: (index: number) => boolean, screen: boolean) {
  let index = 0;
  return html.replace(/<(p|li)\b([^>]*)>[\s\S]*?<\/\1>/gi, (paragraph, tag: string, attrs: string) => {
    if (visible(index++)) return paragraph;
    // Keep the original line box on screen. Student projection removes the entire fragment.
    if (!screen) return '';
    const styled = /\bstyle\s*=\s*(["'])/i.test(attrs)
      ? attrs.replace(/\bstyle\s*=\s*(["'])/i, (_: string, quote: string) => `style=${quote}visibility:hidden;`)
      : `${attrs} style="visibility:hidden"`;
    return `<${tag}${styled}>${paragraph.replace(/^<[^>]+>|<\/[^>]+>$/g, '')}</${tag}>`;
  });
}
/** The same deterministic projection drives the screen, replay and all AI entry points. */
export function projectSlide(slide: Slide, display: Pick<DisplayState,'step'|'full'>, screen = false, initialComplete = true): Slide {
  const plan = playbackPlan(slide);
  if (!plan || display.full) return slide;
  const whole = new Map<string, boolean>(), paragraphs = new Map<string, Map<number, boolean>>();
  const all = [plan.initial, ...plan.steps].flat();
  const apply = (e: PlaybackEffect, initial = false) => {
    if (e.action === 'emphasis') return;
    const visible = initial ? e.action !== 'show' : e.action === 'show';
    if (e.paragraphs) {
      const state = paragraphs.get(e.elementId) ?? new Map<number, boolean>();
      for (let p=e.paragraphs[0];p<=e.paragraphs[1];p++)
        if (!initial || !state.has(p)) state.set(p, visible);
      paragraphs.set(e.elementId, state);
    } else if (!initial || !whole.has(e.elementId)) whole.set(e.elementId, visible);
  };
  all.forEach((e) => apply(e, true));
  [...(initialComplete ? plan.initial : []), ...plan.steps.slice(0, Math.max(0, display.step)).flat()].forEach((e) => apply(e));
  const elements = slide.elements.flatMap((e): PPTElement[] => {
    if (whole.get(e.id) === false) return [];
    const state = paragraphs.get(e.id);
    if (!state) return [e];
    const filter = (html: string) => paragraphHtml(html, (i) => state.get(i) !== false, screen);
    if (e.type === 'text') return [{ ...e, content: filter(e.content) }];
    if (e.type === 'shape' && e.text) return [{ ...e, text: { ...e.text, content: filter(e.text.content) } }];
    // A paragraph target on a non-text object cannot expose a safe partial fragment.
    return [...state.values()].some((v) => !v) ? [] : [e];
  });
  return { ...slide, elements };
}
