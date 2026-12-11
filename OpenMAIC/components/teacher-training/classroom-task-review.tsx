'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionDetail } from '@/lib/teacher-training/contracts';
import {
  expectedActions,
  taskKinds,
  type ClassroomTask,
  type ExpectedAction,
} from '@/lib/teacher-training/classroom-task-contracts';
import type { readClassroomTaskReview } from '@/lib/teacher-training/classroom-task-review';
import { trainingApi } from '@/lib/teacher-training/client';
import { formatDuration, classroomEventLabels } from '@/lib/teacher-training/review-model';
import styles from './classroom-task-review.module.css';

export type ClassroomTaskReviewData = Awaited<ReturnType<typeof readClassroomTaskReview>>;
type View = ClassroomTaskReviewData;
const kinds = {
  unknown: '待确认',
  explanation: '讲解',
  question: '提问',
  exercise: '练习',
  check: '理解检查',
};
const actions = {
  unknown: '待确认',
  listen: '听取',
  think: '思考',
  answer: '回答',
  practice: '练习',
  none: '未要求参与',
};
const verdicts = {
  responds: '回应了任务',
  partial: '部分回应',
  off_topic: '未回应当前要求',
  unknown: '回应情况待复核',
};

function TaskEditor({
  task,
  detail,
  revision,
  onSaved,
  onCancel,
}: {
  task?: ClassroomTask;
  detail: SessionDetail;
  revision: number;
  onSaved(): Promise<void>;
  onCancel(): void;
}) {
  const teacherEvents = detail.events.filter((e) => e.type === 'teacher_text' && e.payload.text);
  const [instruction, setInstruction] = useState(task?.instruction ?? '');
  const [kind, setKind] = useState<ClassroomTask['kind']>(task?.kind ?? 'unknown');
  const [assignments, setAssignments] = useState<Record<string, ExpectedAction>>(
    task?.assignments ??
      Object.fromEntries(detail.classConfig.students.map((s) => [s.id, 'unknown' as const])),
  );
  const [start, setStart] = useState(
    detail.events.find((e) => e.seq === task?.startSeq)?.id ?? teacherEvents[0]?.id ?? '',
  );
  const [end, setEnd] = useState(detail.events.find((e) => e.seq === task?.endSeq)?.id ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<{ signature: string; id: string } | undefined>(undefined);
  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    const event = teacherEvents.find((e) => e.id === start);
    const boundary = end ? detail.events.find((e) => e.id === end) : null;
    const evidence = [
      ...(task?.evidence ?? []).filter((e) => {
        const source = detail.events.find((row) => row.id === e.eventId);
        return (
          source &&
          event &&
          source.seq >= event.seq &&
          (!boundary || source.seq <= boundary.seq) &&
          e.eventId !== event.id
        );
      }),
      ...(event ? [{ eventId: event.id, quote: event.payload.text!.slice(0, 1000) }] : []),
    ];
    const body = {
      expectedRevision: revision,
      ...(task ? { taskId: task.id } : {}),
      kind,
      instruction,
      assignments,
      startEventId: start,
      endEventId: end || null,
      evidence,
    };
    const signature = JSON.stringify(body);
    if (request.current?.signature !== signature)
      request.current = { signature, id: crypto.randomUUID() };
    try {
      await trainingApi(`sessions/${detail.session.id}/task-corrections`, {
        ...body,
        clientRequestId: request.current.id,
      });
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '任务修正未能保存。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className={styles.editor}
      aria-label={task ? '修正任务识别' : '补记课堂任务'}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p>依据本轮实际记录修正解释，原识别和学生当时的记忆会保留。</p>
      <label>
        任务要求
        <textarea
          aria-label="任务要求"
          maxLength={600}
          required
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
      </label>
      <div className={styles.fields}>
        <label>
          活动类型
          <select
            aria-label="活动类型"
            value={kind}
            onChange={(e) => setKind(e.target.value as ClassroomTask['kind'])}
          >
            {taskKinds.map((value) => (
              <option key={value} value={value}>
                {kinds[value]}
              </option>
            ))}
          </select>
        </label>
        <label>
          开始记录
          <select
            aria-label="开始记录"
            value={start}
            required
            onChange={(e) => setStart(e.target.value)}
          >
            {teacherEvents.map((e) => (
              <option key={e.id} value={e.id}>
                事件 {e.seq} · {e.payload.text?.slice(0, 48)}
              </option>
            ))}
          </select>
        </label>
        <label>
          结束边界
          <select aria-label="结束边界" value={end} onChange={(e) => setEnd(e.target.value)}>
            <option value="">未明确结束</option>
            {detail.events
              .filter((e) => e.seq > (detail.events.find((row) => row.id === start)?.seq ?? 0))
              .map((e) => (
                <option key={e.id} value={e.id}>
                  事件 {e.seq} ·{' '}
                  {e.payload.text?.slice(0, 42) ?? classroomEventLabels[e.type] ?? '课堂操作'}
                </option>
              ))}
          </select>
        </label>
      </div>
      <fieldset>
        <legend>分别要求学生做什么</legend>
        <div className={styles.fields}>
          {detail.classConfig.students.map((student) => (
            <label key={student.id}>
              {student.name}
              <select
                aria-label={`${student.name}的任务要求`}
                value={Object.hasOwn(assignments, student.id) ? assignments[student.id] : 'unknown'}
                onChange={(e) =>
                  setAssignments((previous) => ({
                    ...previous,
                    [student.id]: e.target.value as ExpectedAction,
                  }))
                }
              >
                {expectedActions.map((value) => (
                  <option key={value} value={value}>
                    {actions[value]}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </fieldset>
      <blockquote>{teacherEvents.find((e) => e.id === start)?.payload.text}</blockquote>
      {error && <p role="alert">{error}</p>}
      <div className={styles.buttons}>
        <button type="submit" disabled={busy || !start}>
          {busy ? '正在保存…' : '保存复核'}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}

export function ClassroomTaskReview({
  detail,
  initialView,
  onEvidence,
  onChanged,
  onViewUpdated,
}: {
  detail: SessionDetail;
  initialView?: View;
  onEvidence(id: string): void;
  onChanged(): void;
  onViewUpdated?(next: View): void;
}) {
  const [view, setView] = useState<View | undefined>(initialView);
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [visible, setVisible] = useState(12);
  const controller = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const initialProvided = initialView !== undefined;
  useEffect(() => {
    if (initialView !== undefined) setView(initialView);
  }, [initialView]);
  const read = useCallback(
    async (previous?: View) => {
      const signal = controller.current?.signal;
      if (!signal || signal.aborted || pending.current) return undefined;
      pending.current = true;
      setBusy(true);
      setError('');
      try {
        const query = previous ? `?after=${previous.next}&through=${previous.watermark}` : '';
        const next = await trainingApi<View>(
          `sessions/${detail.session.id}/tasks${query}`,
          undefined,
          { signal },
        );
        if (!signal.aborted) {
          const merged = previous ? { ...next, entries: [...previous.entries, ...next.entries] } : next;
          setView(merged);
          if (!previous) onViewUpdated?.(merged);
          return merged;
        }
      } catch (cause) {
        if (!signal.aborted)
          setError(cause instanceof Error ? cause.message : '任务记录暂时无法读取。');
      } finally {
        pending.current = false;
        if (!signal.aborted) setBusy(false);
      }
      return undefined;
    },
    [detail.session.id, onViewUpdated],
  );
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    if (!initialProvided) void read();
    return () => {
      abort.abort();
      pending.current = false;
    };
  }, [read, initialProvided]);
  const hasSpeech = detail.events.some(
    (e) =>
      (e.type === 'teacher_text' || e.type === 'student_speech') &&
      Boolean(e.payload.text?.trim()),
  );
  const canAnalyze =
    detail.session.status === 'ended' &&
    hasSpeech &&
    Boolean(
      view &&
        (!view.available ||
          view.processedSeq < detail.session.seq ||
          view.processing === 'failed'),
    );
  async function analyze() {
    if (analyzing || busy) return;
    setAnalyzing(true);
    setError('');
    try {
      const next = await trainingApi<View>(
        `sessions/${detail.session.id}/tasks`,
        {},
        { method: 'POST', model: true, timeoutMs: 240_000 },
      );
      if (controller.current?.signal.aborted) return;
      setView(next);
      onViewUpdated?.(next);
      onChanged();
    } catch (cause) {
      if (!controller.current?.signal.aborted) {
        const message =
          cause instanceof Error ? cause.message : '课堂任务识别未能完成，请重试。';
        // Reload so any earlier batches that already committed appear immediately.
        await read();
        if (!controller.current?.signal.aborted) setError(message);
      }
    } finally {
      if (!controller.current?.signal.aborted) setAnalyzing(false);
    }
  }
  const start = Date.parse(
    detail.events.find((e) => e.type === 'start')?.receivedAt ?? detail.session.createdAt,
  );
  const time = (seq: number) =>
    formatDuration(
      Math.max(
        0,
        Math.floor(
          (Date.parse(
            detail.events.find((e) => e.seq === seq)?.receivedAt ?? detail.session.createdAt,
          ) -
            start) /
            1000,
        ),
      ),
    );
  const name = (id: string) => detail.classConfig.students.find((s) => s.id === id)?.name ?? '学生';
  async function saved() {
    await read();
    setEditing(null);
    onChanged();
  }
  return (
    <section className={styles.panel} aria-label="课堂任务与响应">
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>课堂任务</p>
          <h3>这节课布置了什么，学生怎样回应</h3>
          <p>按实际记录识别任务。模拟响应、公开回应与教师后续发言分别呈现。</p>
        </div>
        <button
          type="button"
          className={styles.secondaryBtn}
          disabled={busy || analyzing}
          onClick={() => void read()}
        >
          {busy ? '正在读取…' : '刷新任务'}
        </button>
      </header>
      {error && (
        <p className={styles.errorText} role="alert">
          {error}
        </p>
      )}
      {!view && busy && <p role="status">正在读取课堂任务…</p>}
      {view && (
        <>
          {view.observedFromSeq > 1 && (
            <p className={styles.notice}>
              任务识别从事件 {view.observedFromSeq} 开始，此前片段没有自动补记。
            </p>
          )}
          {view.processing !== 'current' && (
            <p className={styles.notice}>
              {view.processing === 'failed'
                ? '后台任务识别暂未完成，保留未确认片段；可点击下方按钮补齐识别或手动补记。'
                : view.processing === 'unavailable'
                  ? '本轮尚无自动识别的课堂任务，可点击下方按钮基于发言记录一键识别，或手动补记。'
                  : `任务已处理到事件 ${view.processedSeq}（共 ${detail.session.seq} 条记录），其后片段待确认。`}
            </p>
          )}
          {view.processing === 'current' && !view.feedback.length && (
            <p className={styles.notice}>
              本轮未识别出有明确布置依据的任务（教案计划和展示题目不会自动计作已布置练习），可依据发言手动补记。
            </p>
          )}
          {detail.session.status === 'ended' && editing === null && (
            <div className={styles.actionRow}>
              {canAnalyze && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={analyzing || busy}
                  onClick={() => void analyze()}
                >
                  {analyzing
                    ? '正在 AI 识别课堂任务…'
                    : view.available && view.processedSeq > 0
                      ? 'AI 补齐未识别片段'
                      : 'AI 识别本轮课堂任务'}
                </button>
              )}
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={analyzing || busy}
                onClick={() => setEditing('new')}
              >
                依据记录补记任务
              </button>
            </div>
          )}
          {editing === 'new' && (
            <TaskEditor
              detail={detail}
              revision={view.revision}
              onSaved={saved}
              onCancel={() => setEditing(null)}
            />
          )}
          <div className={styles.tasks}>
            {view.feedback.slice(0, visible).map((row) => (
              <article key={row.task.id} className={styles.task}>
                <div className={styles.taskHeading}>
                  <span className={styles.number}>{String(row.task.number).padStart(2, '0')}</span>
                  <div>
                    <span className={styles.tag}>
                      {kinds[row.task.kind]} ·{' '}
                      {row.task.status === 'corrected'
                        ? '教师已修正'
                        : row.task.status === 'pending'
                          ? '待确认'
                          : 'AI 识别'}
                    </span>
                    <h4>{row.task.instruction}</h4>
                    <small>
                      {time(row.task.startSeq)} —{' '}
                      {row.task.endSeq === null ? '结束待确认' : time(row.task.endSeq)}
                      {row.task.restoredFrom ? ' · 从原片段恢复' : ''}
                    </small>
                  </div>
                </div>
                <div className={styles.metrics}>
                  <div>
                    <strong>{row.assignedStudents.length}</strong>
                    <span>有明确要求</span>
                  </div>
                  <div>
                    <strong>{row.simulatedStudents.length}</strong>
                    <span>有模拟响应</span>
                  </div>
                  <div>
                    <strong>{row.publicStudents.length}</strong>
                    <span>有公开回应</span>
                  </div>
                  <div>
                    <strong>{row.unknownStudents.length}</strong>
                    <span>模拟情况待确认</span>
                  </div>
                </div>
                <p className={styles.assignments}>
                  {detail.classConfig.students.map((student) => (
                    <span key={student.id}>
                      {student.name} ·{' '}
                      {
                        actions[
                          Object.hasOwn(row.task.assignments, student.id)
                            ? row.task.assignments[student.id]
                            : 'unknown'
                        ]
                      }
                    </span>
                  ))}
                </p>
                {row.task.status === 'corrected' && (
                  <p className={styles.notice}>
                    修正后的任务用于复盘；原模拟记录不回写，回应判断保留待复核。
                  </p>
                )}
                <div className={styles.buttons}>
                  {row.task.evidence.map((e) => (
                    <button key={e.eventId} type="button" onClick={() => onEvidence(e.eventId)}>
                      查看任务依据
                    </button>
                  ))}
                  {detail.session.status === 'ended' && editing !== row.task.id && (
                    <button type="button" onClick={() => setEditing(row.task.id)}>
                      修正识别
                    </button>
                  )}
                </div>
                {editing === row.task.id && (
                  <TaskEditor
                    key={row.task.id}
                    task={row.task}
                    detail={detail}
                    revision={view.revision}
                    onSaved={saved}
                    onCancel={() => setEditing(null)}
                  />
                )}
                {!!row.responses.length && (
                  <ul className={styles.responses}>
                    {row.responses.map((response) => (
                      <li key={response.eventIds.join(':')}>
                        <div>
                          <strong>{name(response.studentId)}</strong>
                          <span>{verdicts[response.verdict]}</span>
                        </div>
                        {response.instructionAtResponse && (
                          <p className={styles.notice}>
                            当时要求：{response.instructionAtResponse}
                          </p>
                        )}
                        <div className={styles.buttons}>
                          <button type="button" onClick={() => onEvidence(response.eventIds[0])}>
                            查看公开回应
                          </button>
                          {response.followUpEventIds.map((id) => (
                            <button key={id} type="button" onClick={() => onEvidence(id)}>
                              查看教师后续发言
                            </button>
                          ))}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </div>
          {view.feedback.length > visible && (
            <button type="button" onClick={() => setVisible((n) => n + 12)}>
              继续查看任务
            </button>
          )}
          {!!view.entries.length && (
            <details className={styles.history}>
              <summary>识别与修正历史</summary>
              <ol>
                {view.entries.map((entry) => (
                  <li key={entry.revision}>
                    <span>
                      版本 {entry.revision} ·{' '}
                      {entry.source === 'teacher'
                        ? '教师复核'
                        : entry.source === 'model'
                          ? '模型识别'
                          : '课堂运行'}
                    </span>
                    <span>
                      {entry.kind === 'task'
                        ? `任务 ${entry.task.number} · ${entry.task.instruction}`
                        : '公开回应判断更新'}
                    </span>
                  </li>
                ))}
              </ol>
              {view.more && (
                <button type="button" disabled={busy} onClick={() => void read(view)}>
                  继续读取任务历史
                </button>
              )}
            </details>
          )}
          <p className={styles.caption}>
            待确认不等于未参与。公开回应可能来自任务对象之外的学生；出现教师后续发言，也需要结合内容复核是否利用了回答。
          </p>
        </>
      )}
    </section>
  );
}
