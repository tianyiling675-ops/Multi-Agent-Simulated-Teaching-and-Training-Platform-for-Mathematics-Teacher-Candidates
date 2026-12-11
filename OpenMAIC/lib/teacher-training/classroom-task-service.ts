import { randomUUID } from 'node:crypto';
import { TrainingError, type TrainingState, type ClassroomEvent } from './contracts';
import type { SessionStorageOptions, TrainingStore } from './store';
import { studentVisibleContext } from './student-context';
import {
  appendTaskEntry,
  classroomTasks,
  newClassroomTask,
  taskAt,
  taskEntries,
  refreshTaskSnapshots,
} from './classroom-tasks';
import {
  taskAnalysisSchema,
  taskCorrectionSchema,
  type TaskAnalysis,
  type ClassroomTask,
} from './classroom-task-contracts';

function contextFor(state: TrainingState, sessionId: string, fromSeq: number, throughSeq: number) {
  const session = state.sessions[sessionId];
  const currentTask = taskAt(state, sessionId, fromSeq);
  let budget = 24_000;
  const selected = state.events[sessionId]
    .filter(
      (e) =>
        e.seq <= throughSeq &&
        ['teacher_text', 'student_speech', 'call_on', 'pause', 'recover', 'resume', 'end'].includes(
          e.type,
        ),
    )
    .slice(-48)
    .reverse()
    .filter((e) => {
      const size = e.payload.text?.length ?? 0;
      if (size > budget) return false;
      budget -= size;
      return true;
    })
    .reverse();
  const carried = (currentTask?.evidence ?? []).flatMap((e) => {
    if (selected.some((row) => row.id === e.eventId)) return [];
    const original = state.events[sessionId].find(
      (row) => row.id === e.eventId && row.seq <= fromSeq,
    );
    return original ? [{ ...original, payload: { ...original.payload, text: e.quote } }] : [];
  });
  const visible = studentVisibleContext(state, sessionId, {
    id: 'task',
    requestId: 'task',
    triggerId: 'task',
    epoch: 0,
    cutoff: throughSeq,
    status: 'generating',
    committedLength: 0,
    createdAt: new Date().toISOString(),
  });
  const needsVisualAssets =
    visible.visualAssets.length === 0 &&
    (visible.pages.slice(-3).some((p) => p.elements.some((e) => e.type === 'image')) ||
      (visible.currentDisplay?.elements.some((e) => e.type === 'image') ?? false) ||
      visible.board.some((e) => e.type === 'image'));
  return {
    fromSeq,
    throughSeq,
    events: [...carried, ...selected]
      .sort((a, b) => a.seq - b.seq)
      .map((e) => ({
        id: e.id,
        seq: e.seq,
        type: e.type,
        text: e.payload.text,
        studentId: e.payload.studentId,
        turnId: e.payload.turnId,
        intent: e.payload.intent,
        intentSource: e.payload.intentSource,
      })),
    currentTask,
    students: state.classes[session.classConfigVersionId].students.map((s) => ({
      id: s.id,
      name: s.name,
    })),
    planSegments: state.materials[session.materialVersionId].content.segments,
    pages: visible.pages
      .slice(-3)
      .map((page) => ({ id: page.id, title: page.title, text: readable(page.elements, 4000) })),
    currentDisplay: visible.currentDisplay
      ? {
          pageId: visible.currentDisplay.pageId,
          text: readable(visible.currentDisplay.elements, 4000),
        }
      : null,
    board: readable(visible.board, 2000),
    visualAssets: visible.visualAssets.slice(-2),
    needsVisualAssets,
  };
}
async function hydrateTaskVisualAssets(
  store: TrainingStore,
  owner: string,
  sessionId: string,
  claim: { cutoff: number; context: TaskRecognitionContext; needsVisualAssets?: boolean },
) {
  if (!claim.needsVisualAssets || !store.readSession) return;
  const fullState = await store.readSession(owner, sessionId, {
    includeAssets: true,
    includeMaterial: true,
  });
  claim.context.visualAssets = studentVisibleContext(fullState, sessionId, {
    id: 'task',
    requestId: 'task',
    triggerId: 'task',
    epoch: 0,
    cutoff: claim.cutoff,
    status: 'generating',
    committedLength: 0,
    createdAt: new Date().toISOString(),
  }).visualAssets.slice(-2);
}
function readable(elements: Record<string, unknown>[], limit: number) {
  return elements
    .map((e) =>
      typeof e.text === 'string' ? e.text : typeof e.formula === 'string' ? e.formula : '',
    )
    .join('\n')
    .slice(0, limit);
}
function mergeEvidence(current: ClassroomTask['evidence'], next: ClassroomTask['evidence']) {
  const all = [...new Map([...current, ...next].map((e) => [e.eventId, e])).values()];
  return all.length <= 12 ? all : [all[0], ...all.slice(-11)];
}
export type TaskRecognitionContext = Omit<ReturnType<typeof contextFor>, 'needsVisualAssets'>;
export interface TaskRecognizer {
  (context: TaskRecognitionContext, signal: AbortSignal): Promise<unknown>;
  verify?: (
    context: Omit<TaskRecognitionContext, 'planSegments' | 'currentTask'>,
    change: TaskAnalysis['changes'][number],
    signal: AbortSignal,
  ) => Promise<boolean>;
  verifyBatch?: (
    context: Omit<TaskRecognitionContext, 'planSegments' | 'currentTask'>,
    changes: TaskAnalysis['changes'],
    signal: AbortSignal,
  ) => Promise<string[]>;
}
function write<T>(
  store: TrainingStore,
  owner: string,
  sessionId: string,
  mutation: (state: TrainingState) => T,
  options?: SessionStorageOptions,
) {
  return store.updateSession
    ? store.updateSession(owner, sessionId, mutation, options)
    : store.update(owner, mutation);
}
function normalizeQuoteText(value: string) {
  return value.replace(/[\s，。？！、；：,.?!;:'"“”‘’()（）\-—…]/g, '').toLowerCase();
}
function quoteMatches(source: string | undefined, quote: string) {
  if (!source) return false;
  if (source.includes(quote)) return true;
  const normalizedSource = normalizeQuoteText(source);
  const normalizedQuote = normalizeQuoteText(quote);
  if (normalizedQuote.length >= 2 && normalizedSource.includes(normalizedQuote)) return true;
  if (/\.{2,}|…+/.test(quote)) {
    const parts = quote
      .split(/\.{2,}|…+/)
      .map(normalizeQuoteText)
      .filter((part) => part.length >= 2);
    if (parts.length >= 2) {
      let cursor = 0;
      for (const part of parts) {
        const idx = normalizedSource.indexOf(part, cursor);
        if (idx < 0) return false;
        cursor = idx + part.length;
      }
      return true;
    }
  }
  return false;
}
function normalizeAnalysis(
  result: TaskAnalysis,
  context: TaskRecognitionContext,
  lenient = false,
): TaskAnalysis {
  const events = new Map(context.events.map((e) => [e.id, e]));
  const studentIds = new Set(context.students.map((s) => s.id));
  const studentByName = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const s of context.students) nameCounts.set(s.name, (nameCounts.get(s.name) ?? 0) + 1);
  for (const s of context.students) {
    if (nameCounts.get(s.name) === 1) studentByName.set(s.name, s.id);
  }
  const planIds = new Set(context.planSegments.map((s) => s.id));

  const seenBoundary = new Set<string>();
  const changes = [...result.changes]
    .filter((change) => {
      const ev = events.get(change.eventId);
      return Boolean(ev && ev.type === 'teacher_text' && ev.seq > context.fromSeq);
    })
    .sort((a, b) => (events.get(a.eventId)?.seq ?? 0) - (events.get(b.eventId)?.seq ?? 0))
    .filter((change) => {
      if (seenBoundary.has(change.eventId)) return false;
      seenBoundary.add(change.eventId);
      return true;
    })
    .map((change) => {
      const boundary = events.get(change.eventId)!;
      const assignments: TaskAnalysis['changes'][number]['assignments'] = {};
      for (const [key, action] of Object.entries(change.assignments)) {
        const mapped = studentIds.has(key) ? key : studentByName.get(key);
        if (mapped) assignments[mapped] = action;
      }
      const planSegmentId =
        change.planSegmentId && planIds.has(change.planSegmentId) ? change.planSegmentId : null;
      // Keep only valid evidence items when the boundary event itself is validly quoted;
      // this ignores harmless extra citations (e.g. call_on) without hiding forged quotes.
      const validEvidence = change.evidence.filter((e) => {
        const target = events.get(e.eventId);
        return Boolean(target && target.seq <= boundary.seq && quoteMatches(target.text, e.quote));
      });
      const hasBoundaryQuote = validEvidence.some((e) => e.eventId === boundary.id);
      const evidence = hasBoundaryQuote ? validEvidence : change.evidence;
      return { ...change, assignments, planSegmentId, evidence };
    })
    .filter((change) => {
      if (!lenient) return true;
      const boundary = events.get(change.eventId)!;
      return (
        change.evidence.some((e) => e.eventId === boundary.id) &&
        change.evidence.every((e) => {
          const target = events.get(e.eventId);
          return Boolean(
            target && target.seq <= boundary.seq && quoteMatches(target.text, e.quote),
          );
        })
      );
    });

  // Degrade malformed individual response items to omitted (recorded as 'unknown' in commitBatch)
  // rather than failing the entire batch when a model groups multiple turns or omits self-citations.
  const responses: TaskAnalysis['responses'] = [];
  for (const response of result.responses) {
    const selected = response.eventIds
      .map((id) => events.get(id))
      .filter((e): e is NonNullable<typeof e> => Boolean(e && e.type === 'student_speech'));
    if (!selected.length || !selected.some((e) => e.seq > context.fromSeq)) continue;
    if (
      new Set(selected.map((e) => e.studentId)).size !== 1 ||
      new Set(selected.map((e) => e.turnId ?? e.id)).size !== 1
    )
      continue;
    const eventIds = [...new Set(selected.map((e) => e.id))];
    const last = Math.max(...selected.map((e) => e.seq));
    const evidenceIds = [
      ...new Set([
        ...response.evidenceIds.filter((id) => {
          const ev = events.get(id);
          return Boolean(ev && ev.seq <= last);
        }),
        ...eventIds,
      ]),
    ];
    responses.push({ eventIds, verdict: response.verdict, evidenceIds });
  }
  return { changes, responses };
}
function validateChanges(result: TaskAnalysis, context: TaskRecognitionContext) {
  const events = new Map(context.events.map((e) => [e.id, e]));
  const students = new Set(context.students.map((s) => s.id));
  let previous = context.fromSeq;
  const boundaries = new Set<string>();
  for (const change of result.changes) {
    const event = events.get(change.eventId);
    if (
      !event ||
      event.type !== 'teacher_text' ||
      event.seq <= context.fromSeq ||
      event.seq < previous ||
      boundaries.has(change.eventId)
    )
      throw new Error('Invalid task boundary');
    previous = event.seq;
    boundaries.add(change.eventId);
    if (
      !change.evidence.some((e) => e.eventId === event.id) ||
      change.evidence.some(
        (e) =>
          !quoteMatches(events.get(e.eventId)?.text, e.quote) ||
          events.get(e.eventId)!.seq > event.seq,
      )
    )
      throw new Error('Invalid task quotation');
    if (Object.keys(change.assignments).some((id) => !students.has(id)))
      throw new Error('Invalid task audience');
    if (change.planSegmentId && !context.planSegments.some((s) => s.id === change.planSegmentId))
      throw new Error('Unknown planned segment');
  }
  for (const response of result.responses) {
    const selected = response.eventIds.map((id) => events.get(id));
    if (
      selected.some((e) => !e || e.type !== 'student_speech') ||
      !selected.some((e) => e!.seq > context.fromSeq)
    )
      throw new Error('Unpublished task response');
    if (
      new Set(selected.map((e) => e!.studentId)).size !== 1 ||
      new Set(selected.map((e) => e!.turnId ?? e!.id)).size !== 1
    )
      throw new Error('Mixed task response');
    const last = Math.max(...selected.map((e) => e!.seq));
    if (
      response.evidenceIds.some((id) => !events.has(id) || events.get(id)!.seq > last) ||
      !response.eventIds.every((id) => response.evidenceIds.includes(id))
    )
      throw new Error('Invalid response evidence');
  }
}
function lifecycleAt(state: TrainingState, sessionId: string, event: ClassroomEvent) {
  const current = taskAt(state, sessionId, event.seq - 1, Number.MAX_SAFE_INTEGER, true);
  if (!current) return;
  if (event.type === 'call_on') {
    const id = event.payload.studentId;
    if (!id) return;
    appendTaskEntry(state, sessionId, {
      kind: 'task',
      source: 'program',
      effectiveSeq: event.seq,
      task: {
        ...current,
        version: current.version + 1,
        assignments: { ...current.assignments, [id]: 'answer' },
      },
    });
  } else if (['pause', 'recover', 'resume', 'end'].includes(event.type)) {
    const targetPhase =
      event.type === 'resume' ? 'active' : event.type === 'end' ? 'closed' : 'paused';
    const alreadyRecorded = taskEntries(state, sessionId).some(
      (entry) =>
        entry.kind === 'task' &&
        entry.source === 'program' &&
        entry.effectiveSeq === event.seq &&
        entry.task.id === current.id &&
        entry.task.phase === targetPhase &&
        entry.task.version >= current.version,
    );
    if (alreadyRecorded) return;
    appendTaskEntry(state, sessionId, {
      kind: 'task',
      source: 'program',
      effectiveSeq: event.seq,
      task: {
        ...current,
        version: current.version + 1,
        phase: targetPhase,
        ...(event.type === 'end' ? { endSeq: event.seq } : {}),
      },
    });
  }
}

type ClaimedBatch = {
  epoch: number;
  fromSeq: number;
  cutoff: number;
  context: TaskRecognitionContext;
};

function selectBatchCutoff(events: ClassroomEvent[], fromSeq: number, throughSeq: number) {
  let cutoff = fromSeq;
  let total = 0;
  for (const event of events
    .filter((e) => e.seq > fromSeq && e.seq <= throughSeq)
    .slice(0, 12)) {
    const size = event.payload.text?.length ?? 0;
    if (total + size > 12_000 && cutoff > fromSeq) break;
    cutoff = event.seq;
    total += size;
  }
  return cutoff;
}

async function evaluateBatch(
  claim: ClaimedBatch,
  generate: TaskRecognizer,
  signal: AbortSignal,
  lenient = false,
) {
  const substantive = claim.context.events.some(
    (e) => e.seq > claim.fromSeq && ['teacher_text', 'student_speech'].includes(e.type),
  );
  const rawResult = substantive
    ? taskAnalysisSchema.parse(await generate(claim.context, signal))
    : { changes: [], responses: [] };
  const result = normalizeAnalysis(rawResult, claim.context, lenient);
  validateChanges(result, claim.context);
  const supported = new Set<object>();
  const { planSegments: _planned, currentTask: _previousTask, ...publicBatch } = claim.context;
  const batchSupported = generate.verifyBatch
    ? new Set(
        await generate.verifyBatch(
          publicBatch,
          result.changes.filter((c) => c.action !== 'uncertain'),
          signal,
        ),
      )
    : null;
  for (const change of result.changes) {
    if (change.action === 'uncertain') continue;
    const { planSegments: _plan, currentTask: _task, ...publicContext } = claim.context;
    // Review only public evidence, so a planned answer cannot become a task
    // instruction merely because it appeared in the teacher's preparation.
    if (
      batchSupported
        ? batchSupported.has(change.eventId)
        : generate.verify && (await generate.verify(publicContext, change, signal))
    )
      supported.add(change);
  }
  return { result, supported };
}

function commitBatch(
  state: TrainingState,
  sessionId: string,
  claim: ClaimedBatch,
  result: TaskAnalysis,
  supported: Set<object>,
) {
  const events = state.events[sessionId].filter(
    (e) => e.seq > claim.fromSeq && e.seq <= claim.cutoff,
  );
  for (const event of events) {
    for (const change of result.changes.filter((c) => c.eventId === event.id)) {
      const current = taskAt(state, sessionId, event.seq);
      const valid =
        supported.has(change) &&
        (change.action === 'close' ||
          Object.values(change.assignments).some(
            (action) => action !== 'unknown' && action !== 'none',
          ));
      if (change.action === 'close' && valid) {
        if (current)
          appendTaskEntry(state, sessionId, {
            kind: 'task',
            source: 'model',
            effectiveSeq: event.seq,
            task: {
              ...current,
              version: current.version + 1,
              phase: 'closed',
              endSeq: event.seq,
              evidence: change.evidence,
            },
          });
        continue;
      }
      const values = {
        kind: valid ? change.kind : ('unknown' as const),
        instruction: valid ? change.instruction : '任务要求待确认',
        assignments: valid
          ? Object.fromEntries(
              claim.context.students.map((s) => [
                s.id,
                Object.hasOwn(change.assignments, s.id)
                  ? change.assignments[s.id]
                  : ('unknown' as const),
              ]),
            )
          : Object.fromEntries(claim.context.students.map((s) => [s.id, 'unknown' as const])),
        status: valid ? ('inferred' as const) : ('pending' as const),
        evidence: change.evidence,
        ...(valid && change.planSegmentId ? { planSegmentId: change.planSegmentId } : {}),
      };
      if (change.action === 'update' && current)
        appendTaskEntry(state, sessionId, {
          kind: 'task',
          source: 'model',
          effectiveSeq: event.seq,
          task: {
            ...current,
            ...values,
            evidence: mergeEvidence(current.evidence, values.evidence),
            version: current.version + 1,
          },
        });
      else {
        if (current)
          appendTaskEntry(state, sessionId, {
            kind: 'task',
            source: 'model',
            effectiveSeq: event.seq,
            task: {
              ...current,
              version: current.version + 1,
              phase: 'closed',
              endSeq: event.seq,
            },
          });
        appendTaskEntry(state, sessionId, {
          kind: 'task',
          source: 'model',
          effectiveSeq: event.seq,
          task: newClassroomTask(state, sessionId, {
            ...values,
            phase: 'active',
            startSeq: event.seq,
            endSeq: null,
          }),
        });
      }
    }
    lifecycleAt(state, sessionId, event);
  }
  const responseGroups = new Set(
    events.filter((e) => e.type === 'student_speech').map((e) => e.payload.turnId ?? e.id),
  );
  for (const group of responseGroups) {
    const published = state.events[sessionId].filter(
      (e) =>
        e.type === 'student_speech' &&
        (e.payload.turnId ?? e.id) === group &&
        e.seq <= claim.cutoff,
    );
    const last = published.at(-1)!;
    const task = taskAt(state, sessionId, published[0].seq);
    if (!task || !last.payload.studentId) continue;
    const assessment = result.responses.find(
      (r) => r.eventIds.includes(last.id) && published.every((e) => r.eventIds.includes(e.id)),
    );
    const usable =
      assessment &&
      task.status !== 'pending' &&
      assessment.evidenceIds.some((id) => task.evidence.some((e) => e.eventId === id));
    appendTaskEntry(state, sessionId, {
      kind: 'response',
      source: 'model',
      effectiveSeq: last.seq,
      response: {
        key: group,
        taskId: task.id,
        taskVersion: task.version,
        studentId: last.payload.studentId,
        eventIds: published.map((e) => e.id),
        verdict: usable ? assessment.verdict : 'unknown',
        evidenceIds: usable ? assessment.evidenceIds : published.map((e) => e.id),
      },
    });
  }
}

export class ClassroomTaskService {
  constructor(
    private store: TrainingStore,
    private owner: string,
  ) {}

  async processOne(sessionId: string, generate: TaskRecognizer, signal: AbortSignal) {
    signal.throwIfAborted();
    const caller = signal;
    signal = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
    const token = randomUUID();
    const claim = await write(this.store, this.owner, sessionId, (state) => {
      const runtime = state.classroomTasks?.[sessionId];
      if (
        !runtime ||
        state.sessions[sessionId]?.status !== 'running' ||
        !runtime.pending ||
        runtime.attempts >= 3 ||
        runtime.workAt > Date.now() ||
        (runtime.token && (runtime.until ?? 0) > Date.now())
      )
        return null;
      runtime.token = token;
      runtime.until = Date.now() + 50_000;
      runtime.workAt = runtime.until;
      const cutoff = selectBatchCutoff(state.events[sessionId], runtime.processedSeq, runtime.desiredSeq);
      const { needsVisualAssets, ...context } = contextFor(
        state,
        sessionId,
        runtime.processedSeq,
        cutoff,
      );
      return {
        epoch: runtime.epoch,
        fromSeq: runtime.processedSeq,
        cutoff,
        context,
        needsVisualAssets,
      };
    }, { includeAssets: false });
    if (!claim) return false;
    try {
      await hydrateTaskVisualAssets(this.store, this.owner, sessionId, claim);
      const { result, supported } = await evaluateBatch(claim, generate, signal);
      signal.throwIfAborted();
      await write(
        this.store,
        this.owner,
        sessionId,
        (state) => {
          const runtime = state.classroomTasks?.[sessionId];
          if (!runtime || runtime.token !== token) return;
          delete runtime.token;
          delete runtime.until;
          if (
            state.sessions[sessionId].status !== 'running' ||
            runtime.epoch !== claim.epoch ||
            runtime.processedSeq !== claim.fromSeq
          )
            return;
          commitBatch(state, sessionId, claim, result, supported);
          runtime.processedSeq = claim.cutoff;
          runtime.attempts = 0;
          runtime.pending = runtime.desiredSeq > runtime.processedSeq;
          runtime.workAt = runtime.pending ? Date.now() : 0;
          refreshTaskSnapshots(state, sessionId);
        },
        { includeMaterial: false, includeAssets: false },
      );
      return true;
    } catch (error) {
      await write(
        this.store,
        this.owner,
        sessionId,
        (state) => {
          const runtime = state.classroomTasks?.[sessionId];
          if (!runtime || runtime.token !== token) return;
          delete runtime.token;
          delete runtime.until;
          if (!caller.aborted) {
            runtime.attempts++;
            runtime.workAt = Date.now() + runtime.attempts * 1500;
            runtime.pending = runtime.attempts < 3;
          }
        },
        { includeMaterial: false, includeAssets: false },
      );
      if (caller.aborted) throw error;
      return false;
    }
  }

  /** Explicit post-session task recognition for legacy or early-ended sessions.
   * Never mutates public classroom events or simulated student memories. */
  async analyzeEnded(sessionId: string, generate: TaskRecognizer, signal: AbortSignal) {
    signal.throwIfAborted();
    const overall = AbortSignal.any([signal, AbortSignal.timeout(220_000)]);
    let processedBatches = 0;
    const maxBatches = 20;

    for (let batch = 0; batch < maxBatches; batch++) {
      overall.throwIfAborted();
      const token = randomUUID();
      const claimed = await write(this.store, this.owner, sessionId, (state) => {
        const session = state.sessions[sessionId];
        if (!Object.hasOwn(state.sessions, sessionId))
          throw new TrainingError('NOT_FOUND', '课堂不存在或不属于当前使用者。', 404);
        if (session.status !== 'ended')
          throw new TrainingError('TASK_ANALYSIS_RUNNING', '请结束本轮课堂后再一键补齐任务识别。', 409);
        const events = state.events[sessionId] ?? [];
        const hasSpeech = events.some(
          (e) =>
            (e.type === 'teacher_text' || e.type === 'student_speech') &&
            Boolean(e.payload.text?.trim()),
        );
        const existing = Boolean(state.classroomTasks?.[sessionId]);
        if (!hasSpeech)
          throw new TrainingError('TASK_EVIDENCE_INSUFFICIENT', '本轮没有可识别任务的发言记录。', 409);
        const runtime = classroomTasks(state, sessionId);
        if (!existing) {
          runtime.processedSeq = 0;
          runtime.observedFromSeq = 1;
          runtime.desiredSeq = session.seq;
          runtime.pending = false;
          runtime.attempts = 0;
        }
        if (runtime.token && (runtime.until ?? 0) > Date.now())
          throw new TrainingError('TASK_ANALYSIS_BUSY', '本轮课堂任务正在识别中，请稍候。', 409);
        runtime.desiredSeq = Math.max(runtime.desiredSeq, session.seq);
        if (runtime.processedSeq >= session.seq) {
          runtime.pending = false;
          runtime.workAt = 0;
          return { done: true as const };
        }
        const cutoff = selectBatchCutoff(events, runtime.processedSeq, session.seq);
        if (cutoff <= runtime.processedSeq) {
          runtime.processedSeq = session.seq;
          runtime.pending = false;
          runtime.workAt = 0;
          return { done: true as const };
        }
        runtime.token = token;
        runtime.until = Date.now() + 50_000;
        runtime.pending = false;
        runtime.workAt = 0;
        const { needsVisualAssets, ...context } = contextFor(
          state,
          sessionId,
          runtime.processedSeq,
          cutoff,
        );
        return {
          done: false as const,
          epoch: runtime.epoch,
          fromSeq: runtime.processedSeq,
          cutoff,
          context,
          needsVisualAssets,
        };
      }, { includeAssets: false });
      if (claimed.done) return { processedBatches, completed: true };

      const batchSignal = AbortSignal.any([overall, AbortSignal.timeout(60_000)]);
      try {
        await hydrateTaskVisualAssets(this.store, this.owner, sessionId, claimed);
        let evaluated: Awaited<ReturnType<typeof evaluateBatch>> | undefined;
        let lastError: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            evaluated = await evaluateBatch(claimed, generate, batchSignal, attempt > 0);
            break;
          } catch (cause) {
            lastError = cause;
            if (batchSignal.aborted || attempt === 1) throw cause;
          }
        }
        if (!evaluated) throw lastError ?? new Error('Task batch evaluation failed');
        const { result, supported } = evaluated;
        batchSignal.throwIfAborted();
        await write(
          this.store,
          this.owner,
          sessionId,
          (state) => {
            const runtime = state.classroomTasks?.[sessionId];
            if (!runtime || runtime.token !== token) return;
            delete runtime.token;
            delete runtime.until;
            if (
              state.sessions[sessionId]?.status !== 'ended' ||
              runtime.epoch !== claimed.epoch ||
              runtime.processedSeq !== claimed.fromSeq
            )
              return;
            commitBatch(state, sessionId, claimed, result, supported);
            runtime.processedSeq = claimed.cutoff;
            runtime.attempts = 0;
            runtime.pending = false;
            runtime.workAt = 0;
            refreshTaskSnapshots(state, sessionId);
          },
          { includeMaterial: false, includeAssets: false },
        );
        processedBatches++;
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: 'classroom-task-analyze-failed',
            sessionId,
            fromSeq: claimed.fromSeq,
            cutoff: claimed.cutoff,
            reason: error instanceof Error ? `${error.name}: ${error.message.slice(0, 160)}` : 'unknown',
          }),
        );
        await write(
          this.store,
          this.owner,
          sessionId,
          (state) => {
            const runtime = state.classroomTasks?.[sessionId];
            if (!runtime || runtime.token !== token) return;
            delete runtime.token;
            delete runtime.until;
          },
          { includeMaterial: false, includeAssets: false },
        );
        if (error instanceof TrainingError) throw error;
        if (signal.aborted) throw error;
        throw new TrainingError(
          'TASK_ANALYSIS_FAILED',
          '课堂任务识别未完成，已识别部分已保留；请检查模型设置后重试。',
          502,
        );
      }
    }
    return { processedBatches, completed: false };
  }

  async correct(sessionId: string, input: unknown) {
    const body = taskCorrectionSchema.parse(input);
    return this.store.update(this.owner, (state) => {
      const session = state.sessions[sessionId];
      if (!Object.hasOwn(state.sessions, sessionId))
        throw new TrainingError('NOT_FOUND', '课堂不存在。', 404);
      if (session.status !== 'ended')
        throw new TrainingError('TASK_REVIEW_RUNNING', '请结束本轮课堂后修正任务识别。', 409);
      const key = `task-correction:${sessionId}:${body.clientRequestId}`;
      const fingerprint = JSON.stringify(body);
      const previous = state.receipts[key];
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new TrainingError('IDEMPOTENCY_CONFLICT', '请求标识已使用。', 409);
        return previous.result as ClassroomTask;
      }
      const runtime = classroomTasks(state, sessionId);
      if (body.taskId && !Object.hasOwn(runtime.tasks, body.taskId))
        throw new TrainingError('NOT_FOUND', '任务不存在。', 404);
      if (runtime.revision !== body.expectedRevision)
        throw new TrainingError('TASK_REVISION_CONFLICT', '任务记录已变化，请刷新后重试。', 409);
      const events = new Map(state.events[sessionId].map((e) => [e.id, e]));
      const start = events.get(body.startEventId),
        end = body.endEventId ? events.get(body.endEventId) : null;
      if (
        !start ||
        start.type !== 'teacher_text' ||
        (body.endEventId && !end) ||
        (end && end.seq <= start.seq)
      )
        throw new TrainingError('INVALID_TASK_BOUNDARY', '请选择有效的任务起止记录。');
      if (
        body.evidence.some(
          (e) =>
            !events.get(e.eventId)?.payload.text?.includes(e.quote) ||
            events.get(e.eventId)!.seq < start.seq ||
            (end && events.get(e.eventId)!.seq > end.seq),
        ) ||
        !body.evidence.some((e) => e.eventId === start.id)
      )
        throw new TrainingError(
          'INVALID_TASK_EVIDENCE',
          '依据引文必须来自任务范围内的课堂记录，并包含开始记录。',
        );
      const students = new Set(
        state.classes[session.classConfigVersionId].students.map((s) => s.id),
      );
      if (Object.keys(body.assignments).some((id) => !students.has(id)))
        throw new TrainingError('INVALID_TASK_AUDIENCE', '任务对象不属于本班。');
      const old = body.taskId
        ? runtime.tasks[body.taskId]
        : newClassroomTask(state, sessionId, {
            kind: body.kind,
            instruction: body.instruction,
            assignments: body.assignments,
            status: 'corrected',
            phase: 'closed',
            startSeq: start.seq,
            endSeq: null,
            evidence: [],
          });
      const endSeq = end?.seq ?? null;
      if (
        Object.values(runtime.tasks).some(
          (task) =>
            task.id !== old.id &&
            task.startSeq < (endSeq ?? Infinity) &&
            start.seq < (task.endSeq ?? Infinity),
        )
      )
        throw new TrainingError(
          'TASK_OVERLAP',
          '任务范围与其他任务重叠，请先调整相邻任务的边界。',
          409,
        );
      const task: ClassroomTask = {
        ...old,
        version: body.taskId ? old.version + 1 : 1,
        kind: body.kind,
        instruction: body.instruction,
        assignments: body.assignments,
        startSeq: start.seq,
        endSeq,
        evidence: body.evidence,
        status: 'corrected',
        phase: 'closed',
      };
      appendTaskEntry(state, sessionId, {
        kind: 'task',
        task,
        source: 'teacher',
        effectiveSeq: start.seq,
      });
      state.receipts[key] = { fingerprint, result: task };
      return task;
    });
  }
}
