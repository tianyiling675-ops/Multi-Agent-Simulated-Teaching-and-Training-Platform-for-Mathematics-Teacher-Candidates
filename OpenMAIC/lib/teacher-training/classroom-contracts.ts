import { z } from 'zod';
import type { Slide, PPTElement } from '@openmaic/dsl';
import { blankSlide } from './slides';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
function validElement(value: unknown): value is PPTElement {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  const finite = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100_000;
  if (
    typeof e.id !== 'string' ||
    !id.safeParse(e.id).success ||
    !finite(e.left) ||
    !finite(e.top) ||
    !finite(e.width)
  )
    return false;
  if (e.type !== 'line' && (!finite(e.height) || !finite(e.rotate))) return false;
  switch (e.type) {
    case 'text':
      return typeof e.content === 'string';
    case 'image':
    case 'video':
    case 'audio':
      return typeof e.src === 'string';
    case 'latex':
      return typeof e.latex === 'string';
    case 'shape':
      return (
        typeof e.path === 'string' &&
        Array.isArray(e.viewBox) &&
        e.viewBox.length === 2 &&
        e.viewBox.every(finite)
      );
    case 'line':
      return [e.start, e.end].every((p) => Array.isArray(p) && p.length === 2 && p.every(finite));
    case 'chart':
      if (!e.data || typeof e.data !== 'object') return false;
      const chart = e.data as Record<string, unknown>;
      const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string');
      return (
        ['bar', 'column', 'line', 'pie', 'ring', 'area', 'radar', 'scatter'].includes(
          String(e.chartType),
        ) &&
        strings(chart.labels) &&
        strings(chart.legends) &&
        strings(e.themeColors) &&
        Array.isArray(chart.series) &&
        chart.series.every(
          (row) =>
            Array.isArray(row) && row.every((n) => typeof n === 'number' && Number.isFinite(n)),
        )
      );
    case 'table':
      return (
        Array.isArray(e.data) &&
        e.data.every(
          (row) =>
            Array.isArray(row) &&
            row.every(
              (cell) =>
                cell &&
                typeof cell === 'object' &&
                typeof cell.text === 'string' &&
                typeof cell.id === 'string' &&
                Number.isInteger(cell.colspan) &&
                cell.colspan > 0 &&
                Number.isInteger(cell.rowspan) &&
                cell.rowspan > 0,
            ),
        ) &&
        Array.isArray(e.colWidths) &&
        e.colWidths.every(finite)
      );
    case 'code':
      return (
        Array.isArray(e.lines) && e.lines.every((line) => line && typeof line.content === 'string')
      );
    default:
      return false;
  }
}
export const slideSchema = z.custom<Slide>((value) => {
  if (!value || typeof value !== 'object') return false;
  const slide = value as Slide;
  return (
    typeof slide.id === 'string' &&
    slide.viewportSize > 0 &&
    slide.viewportSize <= 10_000 &&
    slide.viewportRatio >= 0.1 &&
    slide.viewportRatio <= 10 &&
    !!slide.theme &&
    Array.isArray(slide.theme.themeColors) &&
    typeof slide.theme.fontName === 'string' &&
    Array.isArray(slide.elements) &&
    slide.elements.length <= 500 &&
    slide.elements.every(validElement)
  );
}, '课件页面数据无效');
export const pageSchema = z
  .object({
    id,
    title: z.string().trim().min(1).max(200),
    canvas: slideSchema,
    source: z.enum(['uploaded', 'generated', 'edited']),
    // Optional: historical snapshots keep their original shape and hash.
    teacherNotes: z.string().max(5000).optional(),
  })
  .strict();
export type TrainingPage = z.infer<typeof pageSchema>;

export const boardOperationSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('add'), element: z.custom<PPTElement>(validElement, '板书元素无效') })
    .strict(),
  z.object({ kind: z.literal('remove'), elementId: id }).strict(),
  z.object({ kind: z.literal('clear') }).strict(),
]);
export type BoardOperation = z.infer<typeof boardOperationSchema>;
export interface StudentConceptState {
  concept: string;
  level: 'confused' | 'partial' | 'demonstrated';
  revision: number;
  evidenceIds: string[];
}
export const reactionSchema = z
  .object({
    hands: z.array(id).max(8),
    speech: z.string().max(1800),
    changes: z
      .array(
        z
          .object({
            concept: z.string().trim().min(1).max(200),
            oldRevision: z.number().int().nonnegative(),
            level: z.enum(['confused', 'partial', 'demonstrated']),
            evidenceIds: z.array(id).min(1).max(20),
            demonstratedBy: z.enum(['none', 'explanation', 'new_example', 'transfer_answer']),
          })
          .strict(),
      )
      .max(8),
  })
  .strict();
export type StudentReaction = z.infer<typeof reactionSchema>;
export interface StudentTurn {
  id: string;
  requestId: string;
  triggerId: string;
  studentId?: string;
  epoch: number;
  cutoff: number;
  status: 'generating' | 'proposed' | 'delivered' | 'cancelled' | 'failed';
  reaction?: StudentReaction;
  committedLength: number;
  streamedSentences?: number;
  createdAt: string;
}
export interface ClassroomRun {
  display?: import('./playback').DisplayState & { seq: number };
  pageId: string | null;
  boardOpen: boolean;
  board: Slide;
  hands: string[];
  activeStudentId: string | null;
  studentStates: Record<string, StudentConceptState[]>;
  turns: Record<string, StudentTurn>;
  voiceRoom?: ClassroomVoiceRoom;
  voiceCall?: {
    triggerId: string;
    id?: string;
    floorEpoch?: number;
    inputId?: string;
    blockedInputId?: string;
    lastSpokenAt?: number;
    intent?: {
      kind: 'question' | 'answer';
      id: string;
      reason: string;
      evidenceIds: string[];
      sourceSeq: number;
      expiresAt: number;
    };
    output?: { id: string; epoch: number; expiresAt: number };
  };
}
export type VoiceStudentPhase = 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error';
export interface StudentSpeechIntent {
  id: string;
  status: 'tentative' | 'waiting' | 'resolved' | 'withdrawn';
  kind: 'question' | 'answer';
  reason: string;
  evidenceIds: string[];
  inputId: string;
  revision: number;
  contextVersion: number;
  expiresAt: number;
  opportunity?: 'wait' | 'brief_question';
  asked?: boolean;
  privatePreview?: boolean;
}
export interface ClassroomVoiceRoom {
  id: string;
  epoch: number;
  claimed: boolean;
  participation: 'reactive' | 'proactive';
  contentVersion: number;
  floorEpoch: number;
  capabilities?: { recoverablePlayback: boolean; segmentedInput: boolean };
  intervention?: {
    id: string;
    inputId: string;
    responseId: string;
    epoch: number;
    revision: number;
    status: 'pending' | 'acknowledgement' | 'interrupt';
    expiresAt: number;
  };
  inputId?: string;
  draft?: {
    inputId: string;
    revision: number;
    confirmed: string;
    tentative: string;
    stopped: boolean;
    final: boolean;
    matchedFromVersion?: number;
    matchedToVersion?: number;
  };
  thoughts?: Record<string, StudentSpeechIntent>;
  questionRevision?: number;
  observationErrors?: Record<string, string>;
  blocked?: boolean;
  selectedStudentId?: string;
  calledStudentId?: string;
  lastSpokenAt?: number;
  students: Record<string, { phase: VoiceStudentPhase; heardSeq: number; lastSpokenAt?: number }>;
  output?: {
    id: string;
    studentId: string;
    epoch: number;
    version: number;
    expiresAt: number;
    draftRevision?: number;
    intentId?: string;
    overlap?: boolean;
    resumedAfter?: string;
  };
  // Short ledger lets delayed playback receipts survive a floor switch.
  outputs: Record<string, { studentId: string; epoch: number; intentId?: string }>;
}
export type ClassroomView = Pick<
  ClassroomRun,
  'pageId' | 'boardOpen' | 'board' | 'hands' | 'activeStudentId' | 'display'
>;
export function emptyClassroom(): ClassroomRun {
  return {
    pageId: null,
    boardOpen: false,
    board: blankSlide('board'),
    hands: [],
    activeStudentId: null,
    studentStates: {},
    turns: {},
  };
}
export function publicClassroom(run: ClassroomRun): ClassroomView {
  return {
    pageId: run.pageId,
    ...(run.display ? { display: run.display } : {}),
    boardOpen: run.boardOpen,
    board: run.board,
    hands: run.hands,
    activeStudentId: run.activeStudentId,
  };
}
