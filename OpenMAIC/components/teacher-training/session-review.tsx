'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  ArrowRight,
  Clock3,
  Download,
  GitCompareArrows,
  MessageSquare,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  Users,
} from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { sessionStatusLabels } from '@/lib/teacher-training/class-form';
import { trainingApi } from '@/lib/teacher-training/client';
import type { SessionDetail, TrainingSession } from '@/lib/teacher-training/contracts';
import type { AssistantHintsView } from '@/lib/teacher-training/assistant-coach-contracts';
import type { FaceEvidence } from '@/lib/teacher-training/face-evidence';
import { faceReviewClips } from '@/lib/teacher-training/face-review';
import { downloadReviewReport } from '@/lib/teacher-training/report-export';
import { buildReviewAnalytics } from '@/lib/teacher-training/review-analytics';
import {
  buildQuestionAnalysis,
  buildSTAnalysis,
  buildTaskCrossSummary,
  buildThreeTrackTimeline,
  type StudentRuntimeReviewSnapshot,
} from '@/lib/teacher-training/review-insights';
import {
  evidenceScene,
  formatDuration,
  type EvidenceRow,
} from '@/lib/teacher-training/review-model';
import type { ClassroomTaskReviewData } from './classroom-task-review';
import { ProjectComparisonDialog } from './project-comparison-dialog';
import {
  ReviewAnalysisPanels,
  type ReviewRightTab,
  type TaskLoadStatus,
} from './review-analysis-panels';
import { ReviewTimelineChart } from './review-timeline-chart';
import { useReviewReport } from './use-review-report';
import styles from './review-dashboard.module.css';
import wbStyles from './workbench.module.css';

const TrainingSlide = dynamic(
  () => import('./slide-surface').then((module) => module.TrainingSlide),
  { ssr: false },
);

interface StudentHistoryPage extends StudentRuntimeReviewSnapshot {
  watermark: number;
  next: number;
  more: boolean;
}

export function SessionReview({
  detail,
  disabled,
  onClassroom,
  projectTitle = '本轮试讲',
  grade = '',
}: {
  detail: SessionDetail;
  disabled: boolean;
  onClassroom: (id: string) => void;
  projectTitle?: string;
  grade?: string;
}) {
  const sessionId = detail.session.id;
  const reports = useReviewReport(sessionId);
  const report = reports.stale ? null : reports.report;

  const [activeTab, setActiveTab] = useState<ReviewRightTab>('rubric');
  const [selectedId, setSelectedId] = useState('');
  const [playheadSec, setPlayheadSec] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [sceneDialogRow, setSceneDialogRow] = useState<EvidenceRow>();
  const [materialOpen, setMaterialOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [rehearsalBusy, setRehearsalBusy] = useState(false);
  const [rehearsalError, setRehearsalError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [faceDeletion, setFaceDeletion] = useState(0);
  const [taskReload, setTaskReload] = useState(0);
  const rehearsalRequests = useRef(new Map<string, string>());

  const [faceEvidence, setFaceEvidence] = useState<{
    sessionId: string;
    data?: FaceEvidence;
    error?: boolean;
  }>();
  const [taskState, setTaskState] = useState<{
    sessionId: string;
    status: TaskLoadStatus;
    data?: ClassroomTaskReviewData;
    error?: string;
  }>();
  const [studentState, setStudentState] = useState<{
    sessionId: string;
    data?: StudentRuntimeReviewSnapshot;
  }>();
  const [assistantState, setAssistantState] = useState<{
    sessionId: string;
    data?: AssistantHintsView;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    void trainingApi<AssistantHintsView>(`sessions/${sessionId}/assistant-hints`, undefined, {
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) setAssistantState({ sessionId, data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setAssistantState({ sessionId });
      });
    return () => controller.abort();
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void trainingApi<FaceEvidence>(`sessions/${sessionId}/face-evidence`, undefined, {
      signal: controller.signal,
    })
      .then((data) => setFaceEvidence({ sessionId, data }))
      .catch(() => {
        if (!controller.signal.aborted) setFaceEvidence({ sessionId, error: true });
      });
    return () => controller.abort();
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void trainingApi<ClassroomTaskReviewData>(`sessions/${sessionId}/tasks`, undefined, {
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) setTaskState({ sessionId, status: 'ready', data });
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const status = (cause as { status?: number })?.status;
        if (status === 404) {
          setTaskState({ sessionId, status: 'unavailable' });
        } else {
          setTaskState({
            sessionId,
            status: 'error',
            error: cause instanceof Error ? cause.message : '课堂任务暂时无法读取，请稍后重试。',
          });
        }
      });
    return () => controller.abort();
  }, [sessionId, taskReload]);

  useEffect(() => {
    const controller = new AbortController();
    async function loadHistory() {
      try {
        const first = await trainingApi<StudentHistoryPage>(
          `sessions/${sessionId}/student-history`,
          undefined,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const allEntries = [...first.entries];
        let cursor = first.next;
        let more = first.more;
        let pages = 0;
        while (more && pages < 5 && !controller.signal.aborted) {
          pages++;
          const next = await trainingApi<StudentHistoryPage>(
            `sessions/${sessionId}/student-history?after=${cursor}&through=${first.watermark}`,
            undefined,
            { signal: controller.signal },
          );
          allEntries.push(...next.entries);
          cursor = next.next;
          more = next.more && next.entries.length > 0;
        }
        if (!controller.signal.aborted) {
          setStudentState({
            sessionId,
            data: { ...first, entries: allEntries },
          });
        }
      } catch {
        if (!controller.signal.aborted) setStudentState({ sessionId });
      }
    }
    void loadHistory();
    return () => controller.abort();
  }, [sessionId]);

  const face = faceEvidence?.sessionId === sessionId ? faceEvidence.data : undefined;
  const taskStatus: TaskLoadStatus =
    taskState?.sessionId === sessionId ? taskState.status : 'loading';
  const taskReview =
    taskState?.sessionId === sessionId && taskState.status === 'ready' ? taskState.data : undefined;
  const taskError = taskState?.sessionId === sessionId ? taskState.error : undefined;
  const studentHistory = studentState?.sessionId === sessionId ? studentState.data : undefined;
  const assistantHints =
    assistantState?.sessionId === sessionId ? (assistantState.data?.hints ?? []) : [];

  const analytics = useMemo(
    () => buildReviewAnalytics(detail, report?.analysis.classifications),
    [detail, report],
  );
  const st = useMemo(() => buildSTAnalysis(detail, analytics), [detail, analytics]);
  const questions = useMemo(
    () =>
      buildQuestionAnalysis(detail, analytics, taskReview, report?.analysis.questionLevels),
    [detail, analytics, taskReview, report],
  );
  const timeline = useMemo(
    () =>
      buildThreeTrackTimeline(
        detail,
        analytics,
        taskReview,
        studentHistory,
        face?.windows ?? [],
      ),
    [detail, analytics, taskReview, studentHistory, face],
  );
  const taskCross = useMemo(
    () => buildTaskCrossSummary(detail, analytics, taskReview),
    [detail, analytics, taskReview],
  );
  const clips = useMemo(
    () => (face ? faceReviewClips(detail, analytics.rows, face.windows) : []),
    [detail, analytics.rows, face],
  );

  const playableRows = useMemo(
    () =>
      analytics.rows.filter(
        (row) => Boolean(row.text.trim()) || row.type === 'voice_interrupted',
      ),
    [analytics.rows],
  );

  const focus = useMemo(
    () =>
      analytics.rows.find((row) => row.id === selectedId) ??
      analytics.rows.find((row) => row.type === 'student_speech' && !row.rehearsalSeed) ??
      analytics.rows.find((row) => row.type === 'teacher_text') ??
      analytics.rows[0],
    [analytics.rows, selectedId],
  );

  const currentSecond = playheadSec ?? focus?.seconds ?? 0;

  const stageCutoff = useMemo(() => {
    if (focus && Math.abs(currentSecond - focus.seconds) <= 1) return focus.lastSeq;
    let cutoff = 0;
    for (const row of analytics.rows) {
      if (row.seconds <= currentSecond) cutoff = row.lastSeq;
      else break;
    }
    return cutoff || (focus?.lastSeq ?? 0);
  }, [analytics.rows, currentSecond, focus]);

  const stageScene = useMemo(
    () => (stageCutoff > 0 ? evidenceScene(detail, stageCutoff) : null),
    [detail, stageCutoff],
  );

  const dialogScene = useMemo(
    () => (sceneDialogRow ? evidenceScene(detail, sceneDialogRow.lastSeq) : null),
    [detail, sceneDialogRow],
  );

  const following = useMemo(
    () =>
      focus &&
      analytics.rows.find(
        (row) => row.seq > focus.lastSeq && Boolean(row.text.trim()) && row.type !== focus.type,
      ),
    [analytics.rows, focus],
  );

  const selectRow = useCallback((row: EvidenceRow) => {
    setPlaying(false);
    setSelectedId(row.id);
    setPlayheadSec(row.seconds);
  }, []);

  const handleSeek = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(timeline.duration, sec));
      setPlayheadSec(clamped);
      if (playableRows.length) {
        let best = playableRows[0];
        for (const row of playableRows) {
          if (row.seconds <= clamped) best = row;
          else break;
        }
        setSelectedId(best.id);
      }
    },
    [playableRows, timeline.duration],
  );

  const stepPlayable = useCallback(
    (delta: number) => {
      if (!playableRows.length) return;
      const idx = Math.max(
        0,
        playableRows.findIndex((row) => row.id === focus?.id),
      );
      const nextIdx = Math.max(0, Math.min(playableRows.length - 1, idx + delta));
      const target = playableRows[nextIdx];
      setSelectedId(target.id);
      setPlayheadSec(target.seconds);
    },
    [playableRows, focus?.id],
  );

  useEffect(() => {
    if (!playing || !playableRows.length) return;
    const timer = window.setInterval(() => {
      const idx = playableRows.findIndex((row) => row.id === focus?.id);
      if (idx < 0 || idx >= playableRows.length - 1) {
        setPlaying(false);
        return;
      }
      const next = playableRows[idx + 1];
      setSelectedId(next.id);
      setPlayheadSec(next.seconds);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [playing, playableRows, focus?.id]);

  const canRehearseFocus =
    focus &&
    detail.session.status === 'ended' &&
    !focus.rehearsalSeed &&
    ((focus.type === 'student_speech' && Boolean(focus.studentId)) ||
      (focus.type === 'teacher_text' &&
        Boolean(
          detail.events.find(
            (event) =>
              event.id === focus.id && ['question', 'check'].includes(event.payload.intent ?? ''),
          ),
        )));

  async function rehearse(anchorEventId: string) {
    setRehearsalError('');
    setRehearsalBusy(true);
    const requestId = rehearsalRequests.current.get(anchorEventId) ?? crypto.randomUUID();
    rehearsalRequests.current.set(anchorEventId, requestId);
    try {
      const result = await trainingApi<TrainingSession>(`sessions/${sessionId}/rehearsals`, {
        anchorEventId,
        clientRequestId: requestId,
      });
      onClassroom(result.id);
    } catch (failure) {
      setRehearsalError((failure as Error).message);
    } finally {
      setRehearsalBusy(false);
    }
  }

  async function handleDownload() {
    setExporting(true);
    setExportError('');
    try {
      await downloadReviewReport(detail, report, projectTitle, {
        taskReview,
        studentHistory,
        faceWindows: face?.windows ?? [],
      });
    } catch {
      setExportError('报告导出失败，请重试。');
    } finally {
      setExporting(false);
    }
  }

  const actorName = (row?: EvidenceRow) =>
    row?.studentId
      ? (detail.classConfig.students.find((s) => s.id === row.studentId)?.name ?? '学生')
      : row?.type === 'teacher_text'
        ? '教师'
        : '课堂操作';

  const countText = (value: typeof analytics.questions) =>
    analytics.unclassified
      ? `${value.confirmed + value.inferred} 次已分类`
      : `${value.confirmed + value.inferred} 次`;

  return (
    <section className={styles.dashboard} data-review-dashboard>
      <header className={styles.topBar}>
        <div>
          <h2 className={styles.topTitle}>本次试讲仪表盘</h2>
          <p className={styles.topMeta}>
            {projectTitle}
            {grade && ` · ${grade}`} · 材料 V{detail.material.number} ·{' '}
            {detail.session.rehearsal
              ? '片段重练'
              : detail.session.trainingConfig.assistance === 'coached'
                ? '辅导练习'
                : '独立试讲'}{' '}
            ·{' '}
            {detail.classConfig.students.length} 位虚拟学生 ·{' '}
            {sessionStatusLabels[detail.session.status]}
          </p>
        </div>
        <div className={styles.topActions}>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => setCompareOpen(true)}
          >
            <GitCompareArrows size={14} />
            对比分析
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => setMaterialOpen(true)}
          >
            查看材料 V{detail.material.number}
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={exporting || disabled || reports.stale}
            onClick={() => void handleDownload()}
          >
            <Download size={14} />
            {exporting ? '正在导出…' : '下载 Word 报告'}
          </button>
          <button type="button" className={styles.actionBtn} onClick={() => window.print()}>
            打印／另存 PDF
          </button>
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.actionPrimary}`}
            disabled={disabled}
            onClick={() => onClassroom(detail.session.id)}
          >
            {detail.session.status === 'ended' ? '查看课堂现场' : '进入／恢复课堂'}
            <ArrowRight size={14} />
          </button>
        </div>
      </header>

      {/* Compact Top KPI Strip */}
      <div>
        <div className={styles.metrics}>
          {[
            { Icon: Clock3, label: '有效试讲时长', value: formatDuration(analytics.activeSeconds) },
            { Icon: MessageSquare, label: '全班提问', value: countText(analytics.questions) },
            { Icon: Search, label: '理解检查', value: countText(analytics.checks) },
            { Icon: MessageSquare, label: '学生回答', value: `${analytics.answers} 轮` },
            {
              Icon: Users,
              label: '参与学生',
              value: `${analytics.participants} / ${analytics.students.length} 人`,
            },
          ].map(({ Icon, label, value }) => (
            <div className={styles.metric} key={label}>
              <Icon size={18} />
              <div>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            </div>
          ))}
        </div>
        <p className={styles.notice}>
          明确标记提问 {analytics.questions.confirmed} 次、检查 {analytics.checks.confirmed} 次；AI
          识别提问 {analytics.questions.inferred} 次、检查 {analytics.checks.inferred} 次。
          {analytics.unclassified > 0 && (
            <> 另有 {analytics.unclassified} 条教师发言待分类，当前次数不代表完整统计。</>
          )}{' '}
          次数不代表教学质量；计时扣除暂停，总分与等级暂缓发布。
        </p>
      </div>

      {exportError && (
        <p role="alert" className={styles.error}>
          {exportError}
        </p>
      )}
      {rehearsalError && (
        <p role="alert" className={styles.error}>
          {rehearsalError}
        </p>
      )}

      {/* Main 2-Column Workspace: Left (Stage Replay + 3-Track Timeline) / Right (5 Analysis Tabs) */}
      <div className={styles.workspaceGrid}>
        <div className={styles.leftColumn}>
          {/* Upper-Left: Synced Classroom Stage Replay */}
          <section className={`${styles.panel} ${styles.stagePanel}`} aria-label="选中课堂片段">
            <div className={styles.stageHeader}>
              <div className={styles.stageBadges}>
                <strong>课堂现场联动回放</strong>
                <span className={styles.pill}>
                  {stageScene?.boardOpen
                    ? '数字白板快照'
                    : stageScene?.page
                      ? `冻结课件 · ${stageScene.page.title || '当前页'}`
                      : '未展示课件或白板'}
                </span>
                {focus && <span className={`${styles.pill} ${styles.amber}`}>{focus.title}</span>}
              </div>
              <div className={styles.stageBadges}>
                {focus && (
                  <button
                    type="button"
                    className={styles.link}
                    onClick={() => setSceneDialogRow(focus)}
                  >
                    查看当时的课件与板书 ↗
                  </button>
                )}
                {canRehearseFocus && focus && (
                  <button
                    type="button"
                    className={`${styles.actionBtn} ${styles.actionPrimary}`}
                    disabled={disabled || rehearsalBusy}
                    onClick={() => void rehearse(focus.id)}
                  >
                    {rehearsalBusy ? '准备片段…' : '重练这段 · 5 分钟 →'}
                  </button>
                )}
              </div>
            </div>

            <div className={styles.stageCanvasWrap}>
              <div className={styles.stageSlideBox}>
                {stageScene?.boardOpen ? (
                  <TrainingSlide slide={stageScene.board} />
                ) : stageScene?.page ? (
                  <TrainingSlide slide={stageScene.page.canvas} />
                ) : (
                  <div className={styles.stageEmpty}>
                    当时尚未展示课件或打开白板。拖动下方时间轴可同步重建任意时刻的课件页与板书快照（不含后续笔迹）。
                  </div>
                )}
              </div>
            </div>

            <div className={styles.stageSubtitle}>
              {focus ? (
                <>
                  <div className={styles.subtitleRow}>
                    <span
                      className={`${styles.speakerTag} ${
                        focus.studentId
                          ? styles.speakerStudent
                          : focus.type !== 'teacher_text'
                            ? styles.speakerSystem
                            : ''
                      }`}
                    >
                      {actorName(focus)}
                    </span>
                    <div className={styles.subtitleBody}>
                      <p className={styles.quote}>
                        {focus.text ||
                          (focus.type === 'voice_interrupted'
                            ? `语音中断（打断前约播放 ${((focus.voice?.playedMs ?? 0) / 1000).toFixed(1)} 秒）`
                            : focus.title)}
                      </p>
                      {following && (
                        <div className={styles.followQuote}>
                          <strong>随后 · {actorName(following)}：</strong>
                          {following.text.slice(0, 120)}
                          {following.text.length > 120 ? '…' : ''}
                        </div>
                      )}
                      <p className={styles.caption} style={{ marginTop: 4 }}>
                        {focus.timing === 'estimated-playback'
                          ? '按语音结束与播放时长估算。'
                          : focus.timing === 'recorded'
                            ? '缺少语音起止时间，按记录写入时间定位。'
                            : focus.timing === 'voice'
                              ? '按已保存的语音开始时间定位。'
                              : '按文字提交或发布时间定位。'}
                        {focus.rehearsalSeed ? ' 本条为重练固定开场。' : ''} · 证据{' '}
                        {focus.eventIds.join('、')}
                      </p>
                    </div>
                  </div>
                </>
              ) : (
                <p className={styles.empty}>开始并保存课堂发言后，这里会同步展示现场与字幕。</p>
              )}

              <div className={styles.transportBar}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={!playableRows.length}
                  onClick={() => stepPlayable(-1)}
                  aria-label="上一段"
                >
                  <SkipBack size={13} />
                  上一段
                </button>
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.actionPrimary}`}
                  disabled={!playableRows.length}
                  onClick={() => setPlaying((prev) => !prev)}
                >
                  {playing ? <Pause size={13} /> : <Play size={13} />}
                  {playing ? '暂停步进' : '步进播放'}
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={!playableRows.length}
                  onClick={() => stepPlayable(1)}
                  aria-label="下一段"
                >
                  下一段
                  <SkipForward size={13} />
                </button>
                <input
                  type="range"
                  className={styles.scrubInput}
                  aria-label="课堂回放时间进度"
                  min={0}
                  max={timeline.duration}
                  step={1}
                  value={Math.min(timeline.duration, Math.round(currentSecond))}
                  onChange={(event) => {
                    setPlaying(false);
                    handleSeek(Number(event.target.value));
                  }}
                />
                <span className={styles.timeMono}>
                  {formatDuration(Math.round(currentSecond))} / {formatDuration(timeline.duration)}
                </span>
              </div>
            </div>
          </section>

          {/* Lower-Left: High-Res 3-Track Synced Timeline */}
          <ReviewTimelineChart
            detail={detail}
            analytics={analytics}
            timeline={timeline}
            currentSecond={currentSecond}
            selectedRow={focus}
            onSeek={(sec) => {
              setPlaying(false);
              handleSeek(sec);
            }}
            onSelectRow={selectRow}
          />
        </div>

        {/* Right Column: 5 Professional Analysis Tabs */}
        <ReviewAnalysisPanels
          detail={detail}
          analytics={analytics}
          st={st}
          questions={questions}
          taskCross={taskCross}
          taskStatus={taskStatus}
          taskError={taskError}
          taskView={taskReview}
          onRetryTasks={() => {
            setTaskState({ sessionId, status: 'loading' });
            setTaskReload((prev) => prev + 1);
          }}
          onTaskViewUpdated={(next) => {
            setTaskState({ sessionId, status: 'ready', data: next });
            void reports.refresh();
          }}
          reports={reports}
          report={report}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          currentSecond={currentSecond}
          selectedRow={focus}
          disabled={disabled}
          rehearsalBusy={rehearsalBusy}
          face={face}
          faceError={faceEvidence?.sessionId === sessionId && faceEvidence.error}
          assistantHints={assistantHints}
          clips={clips}
          faceDeletion={faceDeletion}
          onFaceClear={() => {
            setFaceEvidence({ sessionId });
            setFaceDeletion((prev) => prev + 1);
          }}
          onSelectRow={selectRow}
          onEvidenceId={(id) => {
            const row = analytics.rows.find((entry) => entry.eventIds.includes(id));
            if (row) selectRow(row);
          }}
          onMaterial={() => setMaterialOpen(true)}
          onRehearse={(row) => void rehearse(row.id)}
          onTasksChanged={() => {
            void reports.refresh();
          }}
        />
      </div>

      <footer className={styles.footer}>
        <span>账本不可变 · 区分模拟响应与公开回应 · 所有结论须结合原始证据复核</span>
        <div className={styles.exportActions}>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={exporting || disabled || reports.stale}
            onClick={() => void handleDownload()}
          >
            <Download size={13} />
            {exporting ? '正在导出…' : '下载 Word 报告'}
          </button>
          <button type="button" className={styles.actionBtn} onClick={() => window.print()}>
            打印／另存 PDF
          </button>
        </div>
      </footer>

      {/* Enlarged Scene Inspection Dialog */}
      <Dialog
        open={Boolean(sceneDialogRow)}
        onOpenChange={(open) => {
          if (!open) setSceneDialogRow(undefined);
        }}
      >
        <DialogContent className={wbStyles.evidenceDialog}>
          <DialogTitle>
            课堂片段 · {sceneDialogRow ? formatDuration(sceneDialogRow.seconds) : ''}
          </DialogTitle>
          <DialogDescription>
            来自本轮冻结材料与截至该事件的记录，仅供查看，不会恢复课堂或生成学生回答。
          </DialogDescription>
          {sceneDialogRow?.text && (
            <blockquote className={wbStyles.evidenceQuote}>{sceneDialogRow.text}</blockquote>
          )}
          {dialogScene && (
            <div className={wbStyles.evidenceScene}>
              {dialogScene.boardOpen ? (
                <TrainingSlide slide={dialogScene.board} />
              ) : dialogScene.page ? (
                <TrainingSlide slide={dialogScene.page.canvas} />
              ) : (
                <div className={wbStyles.empty}>当时尚未展示课件或打开白板，没有可重建的画面。</div>
              )}
            </div>
          )}
          <p className={wbStyles.muted}>原始证据：{sceneDialogRow?.eventIds.join('、')}</p>
        </DialogContent>
      </Dialog>

      {/* Frozen Material Dialog */}
      <Dialog open={materialOpen} onOpenChange={setMaterialOpen}>
        <DialogContent className={wbStyles.versionDialog}>
          <DialogTitle>本轮材料 V{detail.material.number}</DialogTitle>
          <DialogDescription>此版本已冻结。当前草稿的新修改不会出现在这里。</DialogDescription>
          {detail.material.content.objectives.trim() && (
            <section>
              <h3>教学目标</h3>
              <p className={wbStyles.prewrap}>{detail.material.content.objectives}</p>
            </section>
          )}
          {detail.material.content.keyPoints.trim() && (
            <section>
              <h3>重点难点</h3>
              <p className={wbStyles.prewrap}>{detail.material.content.keyPoints}</p>
            </section>
          )}
          {detail.material.content.segments.length > 0 && (
            <section>
              <h3>计划环节</h3>
              <ul>
                {detail.material.content.segments.map((segment) => (
                  <li key={segment.id}>
                    {segment.title}
                    {segment.goal && ` · ${segment.goal}`}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <h3>教学过程</h3>
          <p className={wbStyles.prewrap}>
            {detail.material.content.process || '本轮采用课件或白板试讲。'}
          </p>
          {detail.material.content.pages?.map((page) => (
            <div key={page.id}>
              <h3>{page.title}</h3>
              <div className={wbStyles.materialPreview}>
                <TrainingSlide slide={page.canvas} />
              </div>
            </div>
          ))}
        </DialogContent>
      </Dialog>

      {/* Multi-Round & Rehearsal Comparison Dialog */}
      <ProjectComparisonDialog
        open={compareOpen}
        onOpenChange={setCompareOpen}
        sessionId={sessionId}
        projectId={detail.session.projectId}
        sourceSessionId={detail.session.rehearsal?.sourceSessionId}
      />
    </section>
  );
}
