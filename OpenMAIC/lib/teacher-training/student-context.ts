import type { PPTElement, Slide } from '@openmaic/dsl';
import type { TrainingState, ClassroomEvent } from './contracts';
import type { StudentTurn } from './classroom-contracts';
import { projectSlide, stepCount, type DisplayState } from './playback';
import { taskForStudent } from './classroom-tasks';

function plain(value: string) {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function visibleElement(element: PPTElement): Record<string, unknown> {
  // Deliberately project the visible fields instead of serializing scene JSON.
  const e = element as PPTElement & {
    content?: string;
    latex?: string;
    text?: { content?: string };
    data?: unknown;
    lines?: { content: string }[];
    alt?: string;
  };
  return {
    type: e.type,
    left: e.left,
    top: e.top,
    width: e.width,
    ...('height' in e ? { height: e.height } : {}),
    ...(e.type === 'text' ? { text: plain(e.content ?? '') } : {}),
    ...(e.type === 'latex' ? { formula: e.latex } : {}),
    ...(e.type === 'shape'
      ? {
          text: plain(e.text?.content ?? ''),
          shape: 'path' in e ? e.path : undefined,
          viewBox: e.viewBox,
        }
      : {}),
    ...(e.type === 'line' ? { start: e.start, end: e.end } : {}),
    ...(e.type === 'image'
      ? { description: '课堂展示的图片；只能依据实际提供的视觉输入判断，不能猜测细节。' }
      : {}),
    ...(e.type === 'table'
      ? { rows: e.data.map((row) => row.map((cell) => plain(cell.text))) }
      : {}),
    ...(e.type === 'chart'
      ? { labels: e.data.labels, legends: e.data.legends, series: e.data.series }
      : {}),
    ...(e.type === 'code' ? { lines: e.lines?.map((line) => line.content) } : {}),
  };
}
function boardAt(events: ClassroomEvent[], cutoff: number): PPTElement[] {
  let elements: PPTElement[] = [];
  for (const event of events) {
    if (event.seq > cutoff) break;
    const op = event.payload.operation;
    if (event.type !== 'board_operation' || !op) continue;
    if (op.kind === 'add') elements.push(op.element);
    else if (op.kind === 'clear') elements = [];
    else elements = elements.filter((e) => e.id !== op.elementId);
  }
  return elements;
}
export function studentVisibleContext(state: TrainingState, sessionId: string, turn: StudentTurn) {
  const session = state.sessions[sessionId];
  const material = state.materials[session.materialVersionId];
  const config = state.classes[session.classConfigVersionId];
  const events = state.events[sessionId].filter((e) => e.seq <= turn.cutoff);
  const exposures = events.filter((e) => e.type === 'page_exposure');
  const visiblePages = (material.content.pages ?? []).flatMap((page) => {
    const history = exposures.filter((e) => e.payload.pageId === page.id);
    if (!history.length) return [];
    const seen = new Map<string, PPTElement>();
    for (const event of history) {
      const projected = projectSlide(
        page.canvas,
        {
          step: event.payload.step ?? stepCount(page.canvas),
          full: event.payload.full ?? event.payload.step === undefined,
        },
        false,
        event.payload.displaySeq !== undefined || event.payload.step !== 0,
      );
      for (const element of projected.elements) {
        const previous = seen.get(element.id);
        // Already public fragments remain in student memory after a backward step.
        const merge = (a: string, b: string) =>
          [
            ...new Set([
              ...(a.match(/<(?:p|li)\b[^>]*>[\s\S]*?<\/(?:p|li)>/gi) ?? [a]),
              ...(b.match(/<(?:p|li)\b[^>]*>[\s\S]*?<\/(?:p|li)>/gi) ?? [b]),
            ]),
          ].join('');
        if (previous?.type === 'text' && element.type === 'text')
          seen.set(element.id, { ...element, content: merge(previous.content, element.content) });
        else if (
          previous?.type === 'shape' &&
          element.type === 'shape' &&
          previous.text &&
          element.text
        )
          seen.set(element.id, {
            ...element,
            text: { ...element.text, content: merge(previous.text.content, element.text.content) },
          });
        else seen.set(element.id, element);
      }
    }
    return [{ ...page, canvas: { ...page.canvas, elements: [...seen.values()] } }];
  });
  const last = exposures.at(-1);
  const currentPage = material.content.pages?.find((p) => p.id === last?.payload.pageId);
  const display: Pick<DisplayState, 'step' | 'full'> = {
    step: last?.payload.step ?? (currentPage ? stepCount(currentPage.canvas) : 0),
    full: last?.payload.full ?? last?.payload.step === undefined,
  };
  const students = config.students.filter((s) => !turn.studentId || s.id === turn.studentId);
  const classroomEvents = events.filter((e) =>
    ['teacher_text', 'student_speech', 'page_exposure', 'board_operation', 'call_on'].includes(
      e.type,
    ),
  );
  return {
    visualAssets: visibleImages(visiblePages.map((p) => p.canvas)),
    cutoff: turn.cutoff,
    triggerId: turn.triggerId,
    respondingStudentId: turn.studentId ?? null,
    ...(turn.studentId
      ? { classroomTask: taskForStudent(state, sessionId, turn.studentId, turn.cutoff) }
      : {}),
    currentDisplay: currentPage
      ? {
          pageId: currentPage.id,
          ...display,
          elements: projectSlide(
            currentPage.canvas,
            display,
            false,
            last?.payload.displaySeq !== undefined || last?.payload.step !== 0,
          ).elements.map(visibleElement),
        }
      : null,
    students: students.map((s) => ({
      ...s,
      concepts:
        state.studentRuntimes?.[sessionId]?.students[s.id]?.concepts ??
        state.classrooms?.[sessionId]?.studentStates[s.id] ??
        [],
      task: state.studentRuntimes?.[sessionId]?.students[s.id]?.task,
      question: state.studentRuntimes?.[sessionId]?.students[s.id]?.question,
    })),
    pages: visiblePages.map((p) => ({
      id: p.id,
      title: p.title,
      elements: p.canvas.elements.map(visibleElement),
    })),
    board: boardAt(events, turn.cutoff).map(visibleElement),
    events: classroomEvents.map((e) => ({
      id: e.id,
      seq: e.seq,
      type: e.type,
      actor: e.actorType,
      text: e.payload.text,
      studentId: e.payload.studentId,
      pageId: e.payload.pageId,
      step: e.payload.step,
      full: e.payload.full,
      intent: e.payload.intent,
    })),
  };
}

export function visibleImages(slides: Slide[]): string[] {
  return slides
    .flatMap((slide) =>
      slide.elements.flatMap((e, index) => {
        if (e.type !== 'image' || !/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(e.src))
          return [];
        // A raw image must never reveal pixels concealed by a crop or an overlay.
        // Omit occluded images conservatively until a full slide compositor is available.
        const overlapped = slide.elements
          .slice(index + 1)
          .some(
            (cover) =>
              cover.left < e.left + e.width &&
              cover.left + cover.width > e.left &&
              cover.top < e.top + e.height &&
              cover.top + ('height' in cover ? cover.height : 0) > e.top,
          );
        if (overlapped || (e.clip && e.clip.shape !== 'rect')) return [];
        if (!e.clip) return [e.src];
        const [[x, y], [right, bottom]] = e.clip.range;
        if (right <= x || bottom <= y) return [];
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${Math.max(1, Math.round((1200 * e.height) / e.width))}" viewBox="${x} ${y} ${right - x} ${bottom - y}"><image href="${e.src}" width="100" height="100" preserveAspectRatio="none"/></svg>`;
        return ['data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')];
      }),
    )
    .slice(-6);
}
