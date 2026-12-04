'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionDetail } from '@/lib/teacher-training/contracts';
import type { readStudentRuntimeReview } from '@/lib/teacher-training/student-runtime-review';
import { trainingApi } from '@/lib/teacher-training/client';
import { formatDuration } from '@/lib/teacher-training/review-model';
import styles from './student-runtime-history.module.css';

type View = Awaited<ReturnType<typeof readStudentRuntimeReview>>;
const taskLabels = {
  unknown: '尚未判断',
  listening: '处理讲解',
  thinking: '思考问题',
  answering: '准备回答',
  practicing: '进行练习',
  waiting: '等待任务',
  completed: '任务结束',
  paused: '课堂暂停',
};
const transportLabels = {
  unknown: '未确认',
  connecting: '连接中',
  connected: '已连接',
  error: '连接故障',
  disconnected: '已断开',
};
const deliveryLabels = {
  unknown: '播放未确认',
  preparing: '准备播放',
  playing: '正在播放',
  holding: '暂缓播放',
  idle: '播放已停止',
};
const processingLabels = {
  pending: '等待更新',
  current: '已处理到此处',
  failed: '更新失败',
  stopped: '已停止更新',
};

export function StudentRuntimeHistory({
  detail,
  onEvidence,
}: {
  detail: SessionDetail;
  onEvidence(id: string): void;
}) {
  const [view, setView] = useState<View>();
  const [student, setStudent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const pending = useRef<AbortController | null>(null);
  const read = useCallback(
    async (previous?: View) => {
      const abort = controller.current;
      if (!abort || (pending.current && !pending.current.signal.aborted)) return;
      pending.current = abort;
      setBusy(true);
      setError('');
      try {
        const query = previous ? `?after=${previous.next}&through=${previous.watermark}` : '';
        const next = await trainingApi<View>(
          `sessions/${detail.session.id}/student-history${query}`,
          undefined,
          { signal: abort?.signal },
        );
        if (!abort?.signal.aborted)
          setView(previous ? { ...next, entries: [...previous.entries, ...next.entries] } : next);
      } catch (cause) {
        if (!abort?.signal.aborted)
          setError(cause instanceof Error ? cause.message : '状态记录暂时无法读取。');
      } finally {
        if (pending.current === abort) pending.current = null;
        if (!abort?.signal.aborted) setBusy(false);
      }
    },
    [detail.session.id],
  );
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    void read();
    return () => abort.abort();
  }, [read]);
  const start = Date.parse(
    detail.events.find((event) => event.type === 'start')?.receivedAt ?? detail.session.createdAt,
  );
  const name = (id: string) => detail.classConfig.students.find((s) => s.id === id)?.name ?? '学生';
  return (
    <section className={styles.panel} aria-label="学生状态变化历史">
      <header className={styles.header}>
        <div>
          <h3>学生怎样跟进这节课</h3>
          <p>任务状态来自模拟推断；连接与播放来自运行记录。时间按记录提交定位。</p>
        </div>
        <button type="button" disabled={busy} onClick={() => void read()}>
          刷新记录
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {busy && !view && <p role="status">正在读取状态记录…</p>}
      {view && !view.available && <p>本轮没有学生状态历史。旧记录与未观测时段不计为听讲。</p>}
      {view?.available && (
        <>
          {!view.configured && (
            <p className={styles.notice}>
              后台学生状态模型尚未配置。已保留的连接、播放和课堂记录仍可查看。
            </p>
          )}
          <label className={styles.filter}>
            查看学生{' '}
            <select value={student} onChange={(e) => setStudent(e.target.value)}>
              <option value="">全班学生</option>
              {detail.classConfig.students.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <div className={styles.roster}>
            {Object.entries(view.students)
              .filter(([id]) => !student || student === id)
              .map(([id, value]) => (
                <div key={id}>
                  <strong>{name(id)}</strong>
                  <span>{taskLabels[value.task]}</span>
                  {value.taskRef && (
                    <small>
                      任务 {value.taskRef.number} · {value.taskRef.instruction}
                    </small>
                  )}
                  {value.taskRecognition === 'pending' && <small>任务识别尚未跟进</small>}
                  <small>
                    {transportLabels[value.transport]} · {deliveryLabels[value.delivery]}
                  </small>
                  <small>
                    {processingLabels[value.processing]} · 事件 {value.processedSeq}
                  </small>
                </div>
              ))}
          </div>
          <ol className={styles.history}>
            {view.entries
              .filter((entry) => !student || student === entry.studentId)
              .map((entry) => (
                <li key={entry.revision}>
                  <time dateTime={entry.recordedAt}>
                    {formatDuration(
                      Math.max(0, Math.floor((Date.parse(entry.recordedAt) - start) / 1000)),
                    )}
                  </time>
                  <div>
                    <strong>{name(entry.studentId)}</strong>
                    {entry.state.taskRef && (
                      <small>
                        任务 {entry.state.taskRef.number} · {entry.state.taskRef.instruction}
                      </small>
                    )}
                    <span>
                      {taskLabels[entry.state.task]} · {transportLabels[entry.state.transport]} ·{' '}
                      {deliveryLabels[entry.state.delivery]}
                    </span>
                    <small>
                      {entry.source === 'model'
                        ? '模型状态更新'
                        : entry.source === 'published_response'
                          ? '公开回答后的更新'
                          : '运行记录'}{' '}
                      · {processingLabels[entry.state.processing]}
                    </small>
                    <div className={styles.evidence}>
                      {entry.state.evidenceIds.map((id) => (
                        <button type="button" key={id} onClick={() => onEvidence(id)}>
                          查看依据
                        </button>
                      ))}
                    </div>
                  </div>
                </li>
              ))}
          </ol>
          {view.more && (
            <button type="button" disabled={busy} onClick={() => void read(view)}>
              {busy ? '正在读取…' : '继续读取历史'}
            </button>
          )}
          <p className={styles.caption}>
            保留状态变化与未知区间；这些记录不直接代表真实学生注意力或学习效果。
          </p>
        </>
      )}
    </section>
  );
}
