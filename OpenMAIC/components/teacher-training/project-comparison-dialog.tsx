'use client';

import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { recordsHref, trainingApi } from '@/lib/teacher-training/client';
import { sessionStatusLabels, trainingDate } from '@/lib/teacher-training/class-form';
import { faceActions } from '@/lib/teacher-training/face-evidence';
import type { ProjectComparisonView } from '@/lib/teacher-training/rehearsal-review';
import { stPatternLabels } from '@/lib/teacher-training/review-insights';
import { formatDuration } from '@/lib/teacher-training/review-model';
import styles from './review-dashboard.module.css';

export function ProjectComparisonDialog({
  open,
  onOpenChange,
  sessionId,
  projectId,
  sourceSessionId,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  sessionId: string;
  projectId: string;
  sourceSessionId?: string;
}) {
  const [state, setState] = useState<{
    sessionId: string;
    data?: ProjectComparisonView;
    error?: string;
  }>();

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void trainingApi<ProjectComparisonView>(`sessions/${sessionId}/comparison`, undefined, {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setState({ sessionId, data: result });
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setState({
            sessionId,
            error: cause instanceof Error ? cause.message : '对比数据暂时无法读取。',
          });
        }
      });
    return () => controller.abort();
  }, [open, sessionId]);

  const data = state?.sessionId === sessionId ? state.data : undefined;
  const error = state?.sessionId === sessionId ? (state.error ?? '') : '';
  const loading = open && state?.sessionId !== sessionId;

  const currentIdx = data?.rounds.findIndex((r) => r.sessionId === sessionId) ?? -1;
  const currentRound = currentIdx >= 0 ? data?.rounds[currentIdx] : undefined;
  const previousRound = currentIdx > 0 ? data?.rounds[currentIdx - 1] : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={styles.compareDialog}>
        <DialogTitle>对比分析 · 同课题多轮试讲与重练对照</DialogTitle>
        <DialogDescription>
          对照同一课题各轮试讲的结构指标（仅基于已保存事实记录，不生成总分或排名）。
        </DialogDescription>

        {loading && <p role="status">正在读取同课题各轮记录…</p>}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}

        {data && (
          <div className={styles.compareBody}>
            {currentRound && previousRound && (
              <div className={styles.compareDeltaGrid}>
                <div className={styles.compareDeltaCard}>
                  <span>教师占有率 Rₜ（较第 {previousRound.roundNumber} 轮）</span>
                  <strong>
                    {currentRound.st.rt !== null ? `${Math.round(currentRound.st.rt * 100)}%` : '—'}
                  </strong>
                  <small>
                    上轮{' '}
                    {previousRound.st.rt !== null
                      ? `${Math.round(previousRound.st.rt * 100)}%`
                      : '—'}{' '}
                    · 本轮 {stPatternLabels[currentRound.st.pattern]}
                  </small>
                </div>
                <div className={styles.compareDeltaCard}>
                  <span>师生转换率 Cₕ</span>
                  <strong>
                    {currentRound.st.ch !== null ? currentRound.st.ch.toFixed(2) : '—'}
                  </strong>
                  <small>
                    上轮 {previousRound.st.ch !== null ? previousRound.st.ch.toFixed(2) : '—'}
                  </small>
                </div>
                <div className={styles.compareDeltaCard}>
                  <span>公开参与学生</span>
                  <strong>
                    {currentRound.participants} / {currentRound.studentCount} 人
                  </strong>
                  <small>
                    上轮 {previousRound.participants} / {previousRound.studentCount} 人
                  </small>
                </div>
                <div className={styles.compareDeltaCard}>
                  <span>问答追问跟进率</span>
                  <strong>
                    {currentRound.followUpRate !== null
                      ? `${Math.round(currentRound.followUpRate * 100)}%`
                      : '—'}
                  </strong>
                  <small>
                    上轮{' '}
                    {previousRound.followUpRate !== null
                      ? `${Math.round(previousRound.followUpRate * 100)}%`
                      : '—'}
                  </small>
                </div>
              </div>
            )}

            <section>
              <h4>同课题各轮结构对照（共 {data.rounds.length} 轮）</h4>
              <div className={styles.tableWrap}>
                <table className={styles.crossTable}>
                  <thead>
                    <tr>
                      <th>轮次</th>
                      <th>材料</th>
                      <th>有效时长</th>
                      <th>Rₜ / Cₕ</th>
                      <th>课型</th>
                      <th>提问 / 检查</th>
                      <th>回答 / 参与</th>
                      <th>识别任务</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rounds.map((round) => (
                      <tr
                        key={round.sessionId}
                        className={round.sessionId === sessionId ? styles.currentRow : undefined}
                      >
                        <td>
                          <strong>第 {round.roundNumber} 轮</strong>
                          <span className={styles.tableSub}>
                            {round.isRehearsal ? '片段重练' : sessionStatusLabels[round.status]} ·{' '}
                            {trainingDate(round.createdAt)}
                          </span>
                        </td>
                        <td>V{round.materialNumber}</td>
                        <td>{formatDuration(round.activeSeconds)}</td>
                        <td>
                          {round.st.rt !== null && round.st.ch !== null
                            ? `${Math.round(round.st.rt * 100)}% / ${round.st.ch.toFixed(2)}`
                            : '—'}
                        </td>
                        <td>{stPatternLabels[round.st.pattern]}</td>
                        <td>
                          {round.questions} / {round.checks}
                        </td>
                        <td>
                          {round.answers} 轮 · {round.participants}/{round.studentCount} 人
                        </td>
                        <td>{round.taskCount > 0 ? `${round.taskCount} 项` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data.rounds.length <= 1 && (
                <p className={styles.caption}>
                  当前课题仅有 1 轮试讲。完成第二轮或发起 5 分钟片段重练后，这里会自动并排对照变化。
                </p>
              )}
            </section>

            {data.rehearsal && (
              <section>
                <h4>5 分钟片段重练前后对照</h4>
                <div className={styles.rehearsalGrid}>
                  {(
                    [
                      ['原片段', data.rehearsal.original],
                      ['本次重练', data.rehearsal.current],
                    ] as const
                  ).map(([heading, side]) => (
                    <div key={heading} className={styles.rehearsalCard}>
                      <strong>{heading}</strong>
                      {side ? (
                        <>
                          <p>{side.before}</p>
                          <p className={styles.rehearsalFollow}>
                            {side.after ?? '暂无后续回答或教师反馈。'}
                          </p>
                          <span className={styles.caption}>
                            {side.observation
                              ? side.observation.map((action) => faceActions[action]).join('、') ||
                                '未标记明显面部动作'
                              : '表情证据不足'}
                            {side.durationMs !== undefined &&
                              ` · 约 ${(side.durationMs / 1000).toFixed(1)} 秒`}
                          </span>
                        </>
                      ) : (
                        <p className={styles.caption}>尚无可对照的课堂发言。</p>
                      )}
                    </div>
                  ))}
                </div>
                {sourceSessionId && (
                  <a className={styles.link} href={recordsHref(projectId, sourceSessionId)}>
                    打开原轮次记录 ↗
                  </a>
                )}
              </section>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
