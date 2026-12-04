'use client';
import { memo, useId, useMemo, useLayoutEffect, useRef } from 'react';
import { SlideCanvas } from '@openmaic/renderer';
import type { Slide } from '@openmaic/dsl';
import { projectSlide, playbackPlan, type DisplayState } from '@/lib/teacher-training/playback';

export const TrainingSlide = memo(function TrainingSlide({ slide, display, token, onShown, active = true }: {
  slide: Slide; display?: DisplayState; token?: number;
  active?: boolean;
  onShown?: (display: DisplayState, token: number) => void;
}) {
  const instance = useId();
  const prefix = `training-${instance.replace(/[^a-zA-Z0-9_-]/g, '')}-${slide.id}-`;
  const root = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => display ? projectSlide(slide, display, true) : slide, [slide,display?.step,display?.full]);
  const callback = useRef(onShown); callback.current = onShown;
  useLayoutEffect(() => {
    if (!active || !display || token === undefined || !root.current) return;
    let cancelled = false;
    let loaded = false, finished = false, finishRequested = false;
    const animations: Animation[] = [];
    const hidden: HTMLElement[] = [];
    const plan = playbackPlan(slide);
    const effects = display.full ? [] : (display.step ? plan?.steps[display.step-1] : plan?.initial) ?? [];
    for (const effect of effects) {
      if (effect.action !== 'show') continue;
      const node = document.getElementById(prefix+effect.elementId);
      if (node) { node.style.opacity='0'; hidden.push(node); }
    }
    let timer: ReturnType<typeof setTimeout>;
    let frame = 0;
    const notify = () => {
      if (!cancelled && !finished) { finished = true; callback.current?.(display,token); }
    };
    const finish = (event: Event) => {
      if ((event as CustomEvent).detail?.token !== token) return;
      finishRequested = true;
      animations.forEach((animation) => animation.finish());
      if (loaded) { clearTimeout(timer); cancelAnimationFrame(frame); frame=requestAnimationFrame(notify); }
    };
    window.addEventListener('training-finish-step',finish);
    void (async () => {
      await Promise.all([...root.current!.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
      if (cancelled) return;
      loaded = true;
      let end = 0;
      for (const effect of effects) {
        if (effect.action !== 'show') continue;
        const target = document.getElementById(prefix+effect.elementId);
        if (!target) continue;
        const targets = effect.paragraphs ? [...target.querySelectorAll('p,li')].slice(effect.paragraphs[0],effect.paragraphs[1]+1) : [target];
        for (const node of targets) animations.push(node.animate([{ opacity: 0 },{ opacity: 1 }], {
          duration: Math.max(1,effect.durationMs), delay: effect.delayMs, fill: 'backwards',
        }));
        end = Math.max(end,effect.delayMs+effect.durationMs);
      }
      hidden.forEach((node) => { node.style.opacity=''; });
      if (finishRequested) animations.forEach((animation)=>animation.finish());
      timer = setTimeout(() => { frame = requestAnimationFrame(notify); }, finishRequested ? 0 : end);
    })();
    return () => { cancelled = true; window.removeEventListener('training-finish-step',finish); clearTimeout(timer); cancelAnimationFrame(frame); animations.forEach((a) => a.cancel()); hidden.forEach((node) => { node.style.opacity=''; }); };
  }, [slide,display?.pageId,display?.step,display?.full,token,prefix,active]);
  return (
    <div ref={root} style={{ width:'100%', height:'100%' }} data-display-step={display?.step} data-display-token={token}>
    <SlideCanvas
      slide={visible}
      canvasPercentage={96}
      chrome={false}
      elementIdPrefix={prefix}
    />
    </div>
  );
});
