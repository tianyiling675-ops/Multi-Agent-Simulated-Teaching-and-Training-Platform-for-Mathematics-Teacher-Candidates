'use client';

import { useMemo, useState } from 'react';
import { BookOpen, Focus, Sparkles } from 'lucide-react';
import type { SessionDetail } from '@/lib/teacher-training/contracts';
import {
  assistantCategoryLabels,
  type AssistantHint,
} from '@/lib/teacher-training/assistant-coach-contracts';
import type { FaceEvidence } from '@/lib/teacher-training/face-evidence';
import type { FaceReviewClip } from '@/lib/teacher-training/face-review';
import {
  dimensionNames,
  reportStatusNames,
  type ReviewReport,
} from '@/lib/teacher-training/report-contracts';
import type { ReviewAnalytics } from '@/lib/teacher-training/review-analytics';
import {
  followUpLabels,
  questionLevelLabels,
  stPatternLabels,
  type QuestionAnalysis,
  type QuestionLevel,
  type STAnalysis,
  type TaskCrossSummary,
} from '@/lib/teacher-training/review-insights';
import { formatDuration, type EvidenceRow } from '@/lib/teacher-training/review-model';
import {
  reviewFeedback,
  reviewFeedbackLabels,
  reviewRubricVersion,
} from '@/lib/teacher-training/review-rubric';
import { ClassroomTaskReview, type ClassroomTaskReviewData } from './classroom-task-review';
import { FaceReviewPanel } from './face-review-panel';
import { RehearsalComparison } from './rehearsal-comparison';
import { StudentRuntimeHistory } from './student-runtime-history';
import type { useReviewReport } from './use-review-report';
import styles from './review-dashboard.module.css';

export type ReviewRightTab = 'tasks' | 'st' | 'questions' | 'rubric' | 'transcript';
export type TaskLoadStatus = 'loading' | 'ready' | 'unavailable' | 'error';

const TASK_COLORS: Record<string, string> = {
  explanation: '#2d644c',
  question: '#bd882c',
  exercise: '#5b6ea3',
  check: '#367486',
  unknown: '#b8bfb5',
};

const LEVEL_COLORS: Record<QuestionLevel, string> = {
  remember: '#9da79d',
  understand: '#2d644c',
  analyze: '#bd882c',
  transfer: '#367486',
};

const pct = (value: number | null) => (value === null ? '—' : `${Math.round(value * 100)}%`);

export function ReviewAnalysisPanels({
  detail,
  analytics,
  st,
  questions,
  taskCross,
  taskStatus,
  taskError,
  taskView,
  onRetryTasks,
  onTaskViewUpdated,
  reports,
  report,
  activeTab,
  onTabChange,
  currentSecond,
  selectedRow,
  disabled,
  rehearsalBusy,
  face,
  faceError,
  assistantHints = [],
  clips,
  faceDeletion,
  onFaceClear,
  onSelectRow,
  onEvidenceId,
  onMaterial,
  onRehearse,
  onTasksChanged,
}: {
  detail: SessionDetail;
  analytics: ReviewAnalytics;
  st: STAnalysis;
  questions: QuestionAnalysis;
  taskCross: TaskCrossSummary;
  taskStatus: TaskLoadStatus;
  taskError?: string;
  taskView?: ClassroomTaskReviewData;
  onRetryTasks(): void;
  onTaskViewUpdated(next: ClassroomTaskReviewData): void;
  reports: ReturnType<typeof useReviewReport>;
  report: ReviewReport | null;
  activeTab: ReviewRightTab;
  onTabChange(tab: ReviewRightTab): void;
  currentSecond: number;
  selectedRow?: EvidenceRow;
  disabled: boolean;
  rehearsalBusy: boolean;
  face?: FaceEvidence;
  faceError?: boolean;
  assistantHints?: AssistantHint[];
  clips: FaceReviewClip[];
  faceDeletion: number;
  onFaceClear(): void;
  onSelectRow(row: EvidenceRow): void;
  onEvidenceId(id: string): void;
  onMaterial(): void;
  onRehearse(row: EvidenceRow): void;
  onTasksChanged(): void;
}) {
  const [filter, setFilter] = useState<'all' | 'speech' | 'board'>('all');
  const [studentFilter, setStudentFilter] = useState('');
  const [search, setSearch] = useState('');
  const [showControls, setShowControls] = useState(false);

  const eventMap = useMemo(
    () => new Map(analytics.rows.flatMap((row) => row.eventIds.map((id) => [id, row] as const))),
    [analytics],
  );

  const feedback = useMemo(
    () =>
      reviewFeedback(
        detail,
        analytics.rows,
        clips.filter((clip) => clip.evidence.usable && clip.anchor).map((clip) => clip.anchor!),
      ),
    [detail, analytics.rows, clips],
  );

  const studentName = (id?: string) =>
    id ? (detail.classConfig.students.find((s) => s.id === id)?.name ?? '学生') : '我 · 教师';

  const visibleTranscript = useMemo(
    () =>
      analytics.rows.filter((row) => {
        if (studentFilter && row.studentId !== studentFilter) return false;
        if (search.trim()) {
          const needle = search.trim().toLowerCase();
          const hay = `${studentName(row.studentId)} ${row.title} ${row.text}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        if (filter === 'speech') {
          return (
            row.type === 'student_speech' ||
            row.type === 'voice_interrupted' ||
            (row.type === 'teacher_text' && (row.intent !== 'explain' || Boolean(row.voice)))
          );
        }
        if (filter === 'board') {
          return ['page_exposure', 'board_operation', 'board_visibility'].includes(row.type);
        }
        return showControls || Boolean(row.text) || row.type === 'voice_interrupted';
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [analytics.rows, studentFilter, search, filter, showControls, detail.classConfig.students],
  );

  const canRehearseRow = (row: EvidenceRow) =>
    detail.session.status === 'ended' &&
    !row.rehearsalSeed &&
    ((row.type === 'student_speech' && Boolean(row.studentId)) ||
      (row.type === 'teacher_text' &&
        Boolean(
          detail.events.find(
            (event) =>
              event.id === row.id && ['question', 'check'].includes(event.payload.intent ?? ''),
          ),
        )));

  // Rose / Donut geometry for Tab 1 (Task Distribution)
  const roseSlices = useMemo(() => {
    if (!taskCross.available || taskCross.totalSeconds <= 0) return [];
    let angle = -Math.PI / 2;
    const cx = 78;
    const cy = 78;
    const rIn = 30;
    return taskCross.byKind.map((row) => {
      const frac = row.seconds / taskCross.totalSeconds;
      const nextAngle = angle + frac * Math.PI * 2;
      const rOut = 44 + Math.min(28, frac * 54);
      const large = frac > 0.5 ? 1 : 0;
      const pt = (r: number, a: number) =>
        `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
      const d =
        frac >= 0.999
          ? `M ${cx},${cy - rOut} A ${rOut} ${rOut} 0 1 1 ${cx - 0.1},${cy - rOut} Z M ${cx},${cy - rIn} A ${rIn} ${rIn} 0 1 0 ${cx - 0.1},${cy - rIn} Z`
          : `M ${pt(rIn, angle)} L ${pt(rOut, angle)} A ${rOut} ${rOut} 0 ${large} 1 ${pt(rOut, nextAngle)} L ${pt(rIn, nextAngle)} A ${rIn} ${rIn} 0 ${large} 0 ${pt(rIn, angle)} Z`;
      angle = nextAngle;
      return {
        row,
        d,
        color: TASK_COLORS[row.kind] ?? '#b8bfb5',
      };
    });
  }, [taskCross]);

  // S-T SVG coordinates
  const stPlot = useMemo(() => {
    if (!st.available || !st.steps.length) return null;
    const maxT = Math.max(10, st.teacherSeconds);
    const maxS = Math.max(10, st.studentSeconds);
    const points = st.steps
      .map(
        (step) =>
          `${(26 + (step.t / maxT) * 148).toFixed(1)},${(114 - (step.s / maxS) * 94).toFixed(1)}`,
      )
      .join(' ');
    let activeStep = st.steps[0];
    for (const step of st.steps) {
      if (step.second <= currentSecond) activeStep = step;
      else break;
    }
    const cx = 26 + (activeStep.t / maxT) * 148;
    const cy = 114 - (activeStep.s / maxS) * 94;
    return { points, cx, cy };
  }, [st, currentSecond]);

  const qx = (r: number) => 26 + Math.max(0, Math.min(1, r)) * 150;
  const qy = (c: number) => 118 - Math.max(0, Math.min(1, c)) * 96;

  return (
    <aside className={`${styles.panel} ${styles.rightSuite}`} aria-label="多维分析面板">
      <nav className={styles.rightTabs} role="tablist" aria-label="复盘分析维度">
        {(
          [
            ['rubric', '量表诊断'],
            ['tasks', '课堂任务'],
            ['st', 'S-T分析'],
            ['questions', '提问追问'],
            ['transcript', '课堂文本'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={activeTab === key}
            onClick={() => onTabChange(key)}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className={styles.rightBody}>
        {/* TAB 1: 课堂任务 (对标参考系统“课堂场景”) */}
        <div hidden={activeTab !== 'tasks'} className={styles.tabPane}>
          {taskCross.available ? (
            <>
              <div className={styles.twoUpCharts}>
                <div className={styles.miniCard}>
                  <h4>任务时长与频次</h4>
                  <svg viewBox="0 0 156 156" className={styles.roseSvg} aria-label="课堂任务分布图">
                    {roseSlices.map(({ row, d, color }) => (
                      <path key={row.kind} d={d} fill={color} fillRule="evenodd" opacity={0.9}>
                        <title>
                          {row.label}：{formatDuration(row.seconds)}，{row.count} 次
                        </title>
                      </path>
                    ))}
                    <text x={78} y={75} textAnchor="middle" fontSize={14} fontWeight={700} fill="#29483b">
                      {taskCross.totalTasks} 项
                    </text>
                    <text x={78} y={90} textAnchor="middle" fontSize={9.5} fill="#6b7c70">
                      {formatDuration(taskCross.totalSeconds)}
                    </text>
                  </svg>
                  <div className={styles.miniLegend}>
                    {taskCross.byKind.map((row) => (
                      <span key={row.kind}>
                        <i style={{ background: TASK_COLORS[row.kind] ?? '#b8bfb5' }} />
                        {row.label} {formatDuration(row.seconds)}（{row.count}）
                      </span>
                    ))}
                  </div>
                </div>

                <div className={styles.miniCard}>
                  <h4>响应结构对比</h4>
                  {taskCross.byKind.length >= 3 ? (
                    <svg viewBox="0 0 156 156" className={styles.roseSvg} aria-label="各任务响应雷达">
                      {[0.33, 0.66, 1].map((scale) => (
                        <polygon
                          key={scale}
                          fill="none"
                          stroke="#dde3d7"
                          points={taskCross.byKind
                            .map((_, idx) => {
                              const a = -Math.PI / 2 + (idx * Math.PI * 2) / taskCross.byKind.length;
                              return `${(78 + scale * 48 * Math.cos(a)).toFixed(1)},${(78 + scale * 48 * Math.sin(a)).toFixed(1)}`;
                            })
                            .join(' ')}
                        />
                      ))}
                      <polygon
                        fill="#2d644c"
                        fillOpacity={0.2}
                        stroke="#2d644c"
                        strokeWidth={1.8}
                        points={taskCross.byKind
                          .map((row, idx) => {
                            const a = -Math.PI / 2 + (idx * Math.PI * 2) / taskCross.byKind.length;
                            const v = row.simulatedRate ?? 0;
                            return `${(78 + v * 48 * Math.cos(a)).toFixed(1)},${(78 + v * 48 * Math.sin(a)).toFixed(1)}`;
                          })
                          .join(' ')}
                      />
                      <polygon
                        fill="#bd882c"
                        fillOpacity={0.18}
                        stroke="#bd882c"
                        strokeWidth={1.8}
                        points={taskCross.byKind
                          .map((row, idx) => {
                            const a = -Math.PI / 2 + (idx * Math.PI * 2) / taskCross.byKind.length;
                            const v = row.publicRate ?? 0;
                            return `${(78 + v * 48 * Math.cos(a)).toFixed(1)},${(78 + v * 48 * Math.sin(a)).toFixed(1)}`;
                          })
                          .join(' ')}
                      />
                      {taskCross.byKind.map((row, idx) => {
                        const a = -Math.PI / 2 + (idx * Math.PI * 2) / taskCross.byKind.length;
                        return (
                          <text
                            key={row.kind}
                            x={78 + 62 * Math.cos(a)}
                            y={78 + 62 * Math.sin(a) + 3}
                            textAnchor="middle"
                            fontSize={9.5}
                            fill="#314e40"
                          >
                            {row.label.slice(0, 4)}
                          </text>
                        );
                      })}
                    </svg>
                  ) : (
                    <div className={styles.barsCompact}>
                      {taskCross.byKind.map((row) => (
                        <div key={row.kind} className={styles.compactBarItem}>
                          <span>{row.label}</span>
                          <div className={styles.track}>
                            <i
                              style={{
                                width: `${(row.simulatedRate ?? 0) * 100}%`,
                                background: TASK_COLORS[row.kind] ?? '#2d644c',
                              }}
                            />
                          </div>
                          <strong>{pct(row.simulatedRate)}</strong>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className={styles.miniLegend}>
                    <span>
                      <i style={{ background: '#2d644c' }} />
                      模拟一致率
                    </span>
                    <span>
                      <i style={{ background: '#bd882c' }} />
                      公开回应覆盖
                    </span>
                  </div>
                </div>
              </div>

              <div className={styles.tableWrap}>
                <table className={styles.crossTable}>
                  <thead>
                    <tr>
                      <th>观测指标</th>
                      <th>总体</th>
                      {taskCross.byKind.map((row) => (
                        <th key={row.kind}>{row.label.slice(0, 4)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>模拟响应一致</td>
                      <td>
                        <strong>{pct(taskCross.overall.simulatedRate)}</strong>
                      </td>
                      {taskCross.byKind.map((row) => (
                        <td key={row.kind}>{pct(row.simulatedRate)}</td>
                      ))}
                    </tr>
                    <tr>
                      <td>公开回应覆盖</td>
                      <td>
                        <strong>{pct(taskCross.overall.publicRate)}</strong>
                      </td>
                      {taskCross.byKind.map((row) => (
                        <td key={row.kind}>{pct(row.publicRate)}</td>
                      ))}
                    </tr>
                    <tr>
                      <td>待确认占比</td>
                      <td>{pct(taskCross.overall.unknownRate)}</td>
                      {taskCross.byKind.map((row) => (
                        <td key={row.kind}>{pct(row.unknownRate)}</td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
            </>
          ) : taskStatus === 'loading' ? (
            <p className={styles.band} role="status">
              正在读取本轮课堂任务…
            </p>
          ) : taskStatus === 'unavailable' ? (
            <p className={styles.band}>
              当前环境未启用独立后台课堂任务识别服务，左侧中轨已自动基于课堂发言意图分段；S-T 结构、提问追问、量表诊断与课堂文本均已完整可用。
            </p>
          ) : taskStatus === 'error' ? (
            <p className={styles.band} role="alert">
              {taskError || '课堂任务暂时无法读取，请稍后重试。'}{' '}
              <button type="button" className={styles.link} onClick={onRetryTasks}>
                重新读取
              </button>
            </p>
          ) : null}

          {taskStatus === 'ready' && (
            <ClassroomTaskReview
              detail={detail}
              initialView={taskView}
              onViewUpdated={onTaskViewUpdated}
              onChanged={onTasksChanged}
              onEvidence={onEvidenceId}
            />
          )}
        </div>

        {/* TAB 2: S-T 分析 */}
        <div hidden={activeTab !== 'st'} className={styles.tabPane}>
          <div className={styles.kpiRow3}>
            <div className={styles.kpiSmall}>
              <span>教师占有率 Rₜ</span>
              <strong>{st.rt !== null ? `${Math.round(st.rt * 100)}%` : '—'}</strong>
            </div>
            <div className={styles.kpiSmall}>
              <span>师生转换率 Cₕ</span>
              <strong>{st.ch !== null ? st.ch.toFixed(2) : '—'}</strong>
            </div>
            <div className={styles.kpiSmall}>
              <span>课型结构判定</span>
              <strong>{stPatternLabels[st.pattern]}</strong>
            </div>
          </div>

          {st.available && stPlot ? (
            <div className={styles.twoUpCharts}>
              <div className={styles.miniCard}>
                <h4>S-T 行为阶梯图</h4>
                <svg viewBox="0 0 192 134" className={styles.stSvg} aria-label="S-T 阶梯曲线">
                  <line x1={26} y1={114} x2={178} y2={114} stroke="#cfd7ca" />
                  <line x1={26} y1={16} x2={26} y2={114} stroke="#cfd7ca" />
                  <line
                    x1={26}
                    y1={114}
                    x2={174}
                    y2={20}
                    stroke="#dfe5da"
                    strokeDasharray="3 3"
                  />
                  <polyline
                    points={stPlot.points}
                    fill="none"
                    stroke="#2d644c"
                    strokeWidth={2.2}
                    strokeLinejoin="round"
                  />
                  <circle
                    cx={stPlot.cx}
                    cy={stPlot.cy}
                    r={4.5}
                    fill="#bd882c"
                    stroke="#ffffff"
                    strokeWidth={1.5}
                  />
                  <text x={178} y={128} textAnchor="end" fontSize={9.5} fill="#66776c">
                    T 教师 ({formatDuration(st.teacherSeconds)})
                  </text>
                  <text x={22} y={13} textAnchor="end" fontSize={9.5} fill="#66776c">
                    S
                  </text>
                </svg>
              </div>

              <div className={styles.miniCard}>
                <h4>Rₜ – Cₕ 课型象限图</h4>
                <svg viewBox="0 0 196 134" className={styles.stSvg} aria-label="Rt-Ch 课型诊断图">
                  <polygon
                    points={`${qx(0)},${qy(0)} ${qx(0.5)},${qy(1)} ${qx(1)},${qy(0)}`}
                    fill="#eef3ea"
                    stroke="#cbd4c5"
                    strokeWidth={1.2}
                  />
                  <line
                    x1={qx(0.3)}
                    y1={qy(0)}
                    x2={qx(0.3)}
                    y2={qy(0.6)}
                    stroke="#d2dacb"
                    strokeDasharray="3 3"
                  />
                  <line
                    x1={qx(0.7)}
                    y1={qy(0)}
                    x2={qx(0.7)}
                    y2={qy(0.6)}
                    stroke="#d2dacb"
                    strokeDasharray="3 3"
                  />
                  <line
                    x1={qx(0.2)}
                    y1={qy(0.4)}
                    x2={qx(0.8)}
                    y2={qy(0.4)}
                    stroke="#d2dacb"
                    strokeDasharray="3 3"
                  />
                  <text x={qx(0.17)} y={qy(0.12)} textAnchor="middle" fontSize={9} fill="#6a7b70">
                    练习型
                  </text>
                  <text x={qx(0.5)} y={qy(0.66)} textAnchor="middle" fontSize={9} fill="#6a7b70">
                    对话型
                  </text>
                  <text x={qx(0.5)} y={qy(0.18)} textAnchor="middle" fontSize={9} fill="#2d644c">
                    混合型
                  </text>
                  <text x={qx(0.83)} y={qy(0.12)} textAnchor="middle" fontSize={9} fill="#6a7b70">
                    讲授型
                  </text>
                  {st.rt !== null && st.ch !== null && (
                    <g>
                      <circle
                        cx={qx(st.rt)}
                        cy={qy(st.ch)}
                        r={5}
                        fill="#bd882c"
                        stroke="#ffffff"
                        strokeWidth={1.6}
                      />
                      <text
                        x={Math.min(168, qx(st.rt) + 7)}
                        y={Math.max(16, qy(st.ch) - 5)}
                        fontSize={9.5}
                        fontWeight={700}
                        fill="#29483b"
                      >
                        本轮
                      </text>
                    </g>
                  )}
                  <text x={qx(0.5)} y={131} textAnchor="middle" fontSize={9} fill="#6c7d72">
                    Rₜ (0.0 → 1.0)
                  </text>
                  <text x={11} y={qy(0.5)} textAnchor="middle" fontSize={9} fill="#6c7d72">
                    Cₕ
                  </text>
                </svg>
              </div>
            </div>
          ) : (
            <p className={styles.band}>当前有效课堂行为样本不足，完成更多师生交互后将绘制 S-T 曲线与课型象限。</p>
          )}

          <div className={styles.miniCard}>
            <h4>结构口径说明</h4>
            <p className={styles.caption}>
              共采纳 {st.sampleCount} 个等距有效时段样本，检测到 {st.transitions} 次 T↔S 行为切换；
              教师行为约 {formatDuration(st.teacherSeconds)}、学生公开回应约{' '}
              {formatDuration(st.studentSeconds)}。
            </p>
            <p className={styles.caption}>
              时间口径：{st.timingBasis === 'voice-mixed' ? '语音优先采用已保存播放/起止时长，其余按相邻事件间隔估算' : '纯文字模式按相邻有效事件间隔与文本长度估算'}
              ；已扣除暂停区间，不包含片段重练的固定开场。Rₜ 与 Cₕ 描述结构特征，不代表优劣分值。
            </p>
          </div>
        </div>

        {/* TAB 3: 提问与追问 (IRF 闭环 + 参与分布 + 认知层次) */}
        <div hidden={activeTab !== 'questions'} className={styles.tabPane}>
          <div className={styles.kpiRow4}>
            <div className={styles.kpiSmall}>
              <span>全班提问</span>
              <strong>{questions.totalQuestions} 次</strong>
            </div>
            <div className={styles.kpiSmall}>
              <span>理解检查</span>
              <strong>{questions.totalChecks} 次</strong>
            </div>
            <div className={styles.kpiSmall}>
              <span>估算候答</span>
              <strong>{questions.avgWaitSeconds !== null ? `${questions.avgWaitSeconds}s` : '—'}</strong>
            </div>
            <div className={styles.kpiSmall}>
              <span>追问跟进率</span>
              <strong>{pct(questions.followUpRate)}</strong>
            </div>
          </div>

          <div className={styles.miniCard}>
            <div className={styles.panelHeader}>
              <h4>学生公开参与分布</h4>
              <span className={styles.caption}>点击学生筛选课堂文本</span>
            </div>
            <div className={styles.bars}>
              {analytics.students.map((student) => (
                <button
                  type="button"
                  className={styles.barRow}
                  key={student.id}
                  onClick={() => {
                    setStudentFilter(student.id);
                    setFilter('all');
                    onTabChange('transcript');
                  }}
                  aria-label={`${student.name} ${student.answers} 轮回答，查看记录`}
                >
                  <span>{student.name}</span>
                  <span className={styles.track}>
                    <i
                      style={{
                        width: `${(student.answers / Math.max(1, ...analytics.students.map((entry) => entry.answers))) * 100}%`,
                      }}
                    />
                  </span>
                  <strong>{student.answers}</strong>
                </button>
              ))}
            </div>
            <p className={styles.band}>
              {analytics.participants} 位参与 · {analytics.students.length - analytics.participants}{' '}
              位暂无公开回答
              {analytics.interruptions > 0 ? ` · ${analytics.interruptions} 次语音中断另记` : ''}
            </p>
          </div>

          <div className={styles.miniCard}>
            <div className={styles.panelHeader}>
              <h4>提问认知层次分布</h4>
              <span className={styles.caption}>
                {questions.hasCognitiveLevels ? 'AI 绑定 eventIds 分类' : '生成本轮分析后显示'}
              </span>
            </div>
            {questions.hasCognitiveLevels ? (
              <div className={styles.barsCompact}>
                {(['remember', 'understand', 'analyze', 'transfer'] as const).map((level) => {
                  const totalTagged = Object.values(questions.cognitiveCounts).reduce(
                    (sum, n) => sum + n,
                    0,
                  );
                  const count = questions.cognitiveCounts[level];
                  return (
                    <div key={level} className={styles.compactBarItem}>
                      <span>{questionLevelLabels[level]}</span>
                      <div className={styles.track}>
                        <i
                          style={{
                            width: `${totalTagged ? (count / totalTagged) * 100 : 0}%`,
                            background: LEVEL_COLORS[level],
                          }}
                        />
                      </div>
                      <strong>{count} 次</strong>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className={styles.caption}>
                当前仅展示确定性提问/检查统计。在「量表诊断」中生成本轮 AI 分析后，将为每条提问补充记忆/理解/推理/迁移层次标注。
              </p>
            )}
          </div>

          <div className={styles.chainList}>
            <h4>IRF 问答与追问链（共 {questions.chains.length} 组）</h4>
            {!questions.chains.length && (
              <p className={styles.empty}>
                当前尚未识别到明确标记或 AI 分类为“全班提问 / 理解检查”的教师发言。
              </p>
            )}
            {questions.chains.map((chain, index) => {
              const firstStudent = chain.responses.find((r) => r.type === 'student_speech');
              const rehearseAnchor = firstStudent ?? chain.question;
              return (
                <article key={chain.id} className={styles.irfCard}>
                  <div className={styles.irfHead}>
                    <strong>
                      问答链 #{index + 1} · {formatDuration(chain.question.seconds)}
                    </strong>
                    <div className={styles.irfTags}>
                      {chain.cognitiveLevel && (
                        <span className={`${styles.pill} ${styles.amber}`}>
                          {questionLevelLabels[chain.cognitiveLevel]}
                        </span>
                      )}
                      {chain.waitSeconds !== null && (
                        <span className={styles.caption}>
                          候答≈{chain.waitSeconds}s
                          {chain.waitTiming === 'estimated' ? '（估）' : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className={styles.irfSteps}>
                    <button
                      type="button"
                      className={styles.irfStepBtn}
                      onClick={() => onSelectRow(chain.question)}
                    >
                      <strong>I · {chain.question.intent === 'check' ? '理解检查' : '提问'}：</strong>
                      <span>{chain.question.text.slice(0, 90)}</span>
                    </button>
                    {chain.responses.map((resp) => (
                      <button
                        key={resp.id}
                        type="button"
                        className={styles.irfStepBtn}
                        onClick={() => onSelectRow(resp)}
                      >
                        <strong className={styles.irfStudent}>
                          R · {studentName(resp.studentId)}：
                        </strong>
                        <span>
                          {resp.text
                            ? resp.text.slice(0, 90)
                            : `语音中断（约 ${((resp.voice?.playedMs ?? 0) / 1000).toFixed(1)} 秒）`}
                        </span>
                      </button>
                    ))}
                    {chain.followUp ? (
                      <button
                        type="button"
                        className={styles.irfStepBtn}
                        onClick={() => onSelectRow(chain.followUp!)}
                      >
                        <strong className={styles.irfTeacher}>
                          F · {followUpLabels[chain.followUpKind]}：
                        </strong>
                        <span>{chain.followUp.text.slice(0, 90)}</span>
                      </button>
                    ) : (
                      <div className={styles.irfStepMuted}>
                        F · {followUpLabels[chain.followUpKind]}
                      </div>
                    )}
                  </div>
                  {canRehearseRow(rehearseAnchor) && (
                    <div className={styles.irfFooter}>
                      <button
                        type="button"
                        className={styles.link}
                        disabled={disabled || rehearsalBusy}
                        onClick={() => onRehearse(rehearseAnchor)}
                      >
                        {rehearsalBusy ? '正在准备片段…' : '从此节点重练 · 5 分钟 →'}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </div>

        {/* TAB 4: 量表与 AI 诊断 */}
        <div hidden={activeTab !== 'rubric'} className={styles.tabPane}>
          <section className={styles.miniCard}>
            <div className={styles.panelHeader}>
              <h4>本轮 AI 诊断与关键发现</h4>
              <Sparkles size={15} />
            </div>
            {report ? (
              <div className={styles.savedAnalysisBlock}>
                <strong className={styles.savedBadge}>本轮已保存分析</strong>
                <p className={styles.summary}>{report.analysis.summary}</p>
                <div className={styles.dimensionList}>
                  {report.analysis.dimensions.map((dimension) => (
                    <div className={styles.dimensionCompact} key={dimension.id}>
                      <div className={styles.dimensionTop}>
                        <strong>{dimensionNames[dimension.id]}</strong>
                        <span
                          className={`${styles.pill} ${dimension.status === 'attention' ? styles.amber : ''}`}
                        >
                          {reportStatusNames[dimension.status]}
                        </span>
                      </div>
                      <p className={styles.dimensionNote}>{dimension.note}</p>
                      {dimension.eventIds.length > 0 && (
                        <div className={styles.evidenceLinks}>
                          {dimension.eventIds.slice(0, 3).map((id) => {
                            const row = eventMap.get(id);
                            return row ? (
                              <button
                                key={id}
                                type="button"
                                className={styles.link}
                                onClick={() => onSelectRow(row)}
                              >
                                {formatDuration(row.seconds)} {row.title}
                              </button>
                            ) : null;
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                {report.analysis.findings.map((finding, index) => (
                  <button
                    key={index}
                    type="button"
                    className={styles.finding}
                    onClick={() => {
                      const row = eventMap.get(finding.eventIds[0]);
                      if (row) onSelectRow(row);
                    }}
                  >
                    <span
                      className={`${styles.pill} ${finding.kind === 'improvement' ? styles.amber : ''}`}
                    >
                      {finding.kind === 'strength' ? '亮点' : '优先改进'}
                    </span>
                    <strong>{finding.title}</strong>
                    <small>{finding.note}</small>
                    {finding.practice && (
                      <small className={styles.practiceHint}>练习建议：{finding.practice}</small>
                    )}
                  </button>
                ))}
                {!report.analysis.findings.length && (
                  <p className={styles.empty}>当前证据不足以形成具体亮点或改进结论。</p>
                )}
              </div>
            ) : (
              <div className={styles.analysisEmpty}>
                <Focus size={24} />
                <p>{reports.loading ? '正在读取已保存分析…' : '先看课堂事实，再生成本轮分析'}</p>
                <small>依据本轮发言、任务与冻结材料归纳亮点、四维反馈与提问层次，不自动评分。</small>
              </div>
            )}

            <button
              className={styles.generate}
              type="button"
              disabled={
                disabled ||
                reports.generating ||
                reports.loading ||
                detail.session.status !== 'ended' ||
                !analytics.rows.some((row) => row.text)
              }
              onClick={() => void reports.generate()}
            >
              {reports.generating ? '正在分段分析…' : report ? '重新生成分析' : '生成本轮分析'}
            </button>
            {detail.session.status !== 'ended' && (
              <p className={styles.caption}>结束本轮后可生成分析。</p>
            )}
            {reports.error && (
              <p role="alert" className={styles.error}>
                {reports.error}
              </p>
            )}
            {reports.stale && (
              <p role="status" className={styles.error}>
                已保存分析所依据的记录或任务已变化，请重新生成。
              </p>
            )}
            {report && (
              <p className={styles.caption}>
                已分析 {report.coverage.analyzed}／{report.coverage.total} 条发言
                {report.coverage.partial
                  ? ` · 部分记录分析（${report.coverage.excerpted} 条长发言节选）`
                  : ' · 全部发言文本'}
                {report.coverage.materialExcerpted ? ' · 材料已节选' : ''} ·{' '}
                {new Date(report.generatedAt).toLocaleString('zh-CN')} 保存
              </p>
            )}
          </section>

          <section className={styles.miniCard}>
            <div className={styles.panelHeader}>
              <h4>试讲复盘量表 v{reviewRubricVersion}</h4>
              <span className={styles.caption}>4 维 14 项观测点 · 总分与等级暂缓发布</span>
            </div>
            {feedback.map((dimension) => (
              <details key={dimension.title} className={styles.rubricDimension}>
                <summary>
                  <strong>{dimension.title}</strong>
                  <span>权重 {dimension.weight}</span>
                </summary>
                <ul>
                  {dimension.items.map((item) => (
                    <li key={item.id}>
                      <div className={styles.rubricItemHead}>
                        <strong>{item.title}</strong>
                        <span className={styles.pill}>{reviewFeedbackLabels[item.status]}</span>
                      </div>
                      <p className={styles.caption}>
                        权重 {item.weight} · {item.criterion}
                      </p>
                      <p className={styles.rubricNote}>{item.note}</p>
                      {(item.rows.length > 0 || item.material) && (
                        <div className={styles.evidenceLinks}>
                          {item.material && (
                            <button type="button" className={styles.link} onClick={onMaterial}>
                              对照冻结教案
                            </button>
                          )}
                          {item.rows.map((row) => (
                            <button
                              key={row.id}
                              type="button"
                              className={styles.link}
                              onClick={() => onSelectRow(row)}
                            >
                              {formatDuration(row.seconds)} {row.title}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </section>

          {detail.session.rehearsal && (
            <div className={styles.miniCard}>
              <RehearsalComparison
                key={`${detail.session.id}:${faceDeletion}`}
                sessionId={detail.session.id}
                projectId={detail.session.projectId}
                sourceId={detail.session.rehearsal.sourceSessionId}
              />
            </div>
          )}

          <section className={styles.miniCard} aria-label="AI 助教小矩课中记录">
            <div className={styles.xiaojuReviewHead}>
              <img
                src="/avatars/assistant-xiaoju.png"
                alt="AI 助教小矩"
                width={32}
                height={38}
                className={styles.xiaojuReviewAvatar}
              />
              <div>
                <strong>AI 助教 · 小矩课中记录</strong>
                <p className={styles.caption}>
                  {detail.session.trainingConfig.assistance === 'coached'
                    ? '本轮采用辅导练习模式（课中静默提醒）'
                    : '本轮采用独立试讲模式（课中仅后台旁听）'}
                  {assistantHints.length > 0
                    ? ` · 共记录 ${assistantHints.length} 条（口误核对 ${assistantHints.filter((h) => h.category === 'math_error').length} 条，引导建议 ${assistantHints.filter((h) => h.category === 'guidance_gap').length} 条）`
                    : ' · 本轮未触发高置信度课中提醒'}
                </p>
              </div>
            </div>
            {assistantHints.length > 0 && (
              <ul className={styles.xiaojuReviewList}>
                {assistantHints.map((hint) => {
                  const row = eventMap.get(hint.eventId);
                  return (
                    <li key={hint.id} className={styles.xiaojuReviewItem}>
                      <div className={styles.dimensionTop}>
                        <strong>{hint.title}</strong>
                        <span
                          className={`${styles.pill} ${hint.category === 'math_error' ? styles.amber : ''}`}
                        >
                          {assistantCategoryLabels[hint.category]}
                        </span>
                      </div>
                      <p className={styles.dimensionNote}>{hint.detail}</p>
                      <p className={styles.caption}>
                        引文：“{hint.quote}” · 建议：{hint.suggestion}
                      </p>
                      <button
                        type="button"
                        className={styles.link}
                        onClick={() => (row ? onSelectRow(row) : onEvidenceId(hint.eventId))}
                      >
                        定位该课堂时刻{row ? `（${formatDuration(row.seconds)}）` : ''} →
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {face && (
            <div className={styles.miniCard}>
              <FaceReviewPanel
                key={detail.session.id}
                sessionId={detail.session.id}
                evidence={face}
                clips={clips}
                onScene={onSelectRow}
                onClear={onFaceClear}
              />
            </div>
          )}
          {faceError && (
            <p className={styles.caption} role="status">
              表情证据暂未加载，可刷新重试。
            </p>
          )}
        </div>

        {/* TAB 5: 课堂文本与记录 */}
        <div hidden={activeTab !== 'transcript'} className={styles.tabPane}>
          <div className={styles.transcriptTools}>
            <input
              type="search"
              aria-label="搜索课堂发言"
              placeholder="搜索发言内容或学生姓名…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              aria-label="筛选学生记录"
              value={studentFilter}
              onChange={(e) => setStudentFilter(e.target.value)}
            >
              <option value="">全部学生与教师</option>
              {detail.classConfig.students.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.transcriptFilterRow}>
            <div className={styles.segmented}>
              {(
                [
                  ['all', '全部记录'],
                  ['speech', '提问与回答'],
                  ['board', '板书与翻页'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {filter === 'all' && (
              <label className={styles.checkInline}>
                <input
                  type="checkbox"
                  checked={showControls}
                  onChange={(e) => setShowControls(e.target.checked)}
                />
                显示课堂操作
              </label>
            )}
          </div>

          <div className={styles.transcriptList} aria-label="课堂事件记录">
            {!visibleTranscript.length && (
              <div className={styles.emptyBox}>
                <BookOpen size={22} />
                <p>
                  {detail.events.length
                    ? '当前筛选下没有记录。'
                    : '开始课堂后，这里按发生顺序保存记录。'}
                </p>
              </div>
            )}
            {visibleTranscript.map((row) => {
              const active = selectedRow?.id === row.id;
              return (
                <article
                  key={row.id}
                  className={`${styles.transcriptItem} ${active ? styles.transcriptActive : ''}`}
                >
                  <button
                    type="button"
                    className={styles.transcriptMain}
                    onClick={() => onSelectRow(row)}
                  >
                    <div className={styles.transcriptMeta}>
                      <time>{formatDuration(row.seconds)}</time>
                      <strong>{studentName(row.studentId)}</strong>
                      <span className={styles.pill}>
                        {row.intent === 'question'
                          ? '全班提问'
                          : row.intent === 'check'
                            ? '理解检查'
                            : row.title}
                      </span>
                      {row.inferred && <span className={styles.caption}>AI 识别</span>}
                    </div>
                    {row.text && <p className={styles.transcriptText}>{row.text}</p>}
                    {row.type === 'voice_interrupted' && row.voice?.playedMs !== undefined && (
                      <p className={styles.caption}>
                        打断前约播放 {(row.voice.playedMs / 1000).toFixed(1)} 秒。
                      </p>
                    )}
                  </button>
                  {canRehearseRow(row) && (
                    <button
                      type="button"
                      className={styles.link}
                      disabled={disabled || rehearsalBusy}
                      onClick={() => onRehearse(row)}
                    >
                      重练这段 →
                    </button>
                  )}
                </article>
              );
            })}
          </div>

          <details className={styles.rubricDimension}>
            <summary>
              <strong>学生状态跟进日志（完整明细）</strong>
              <span>点击展开</span>
            </summary>
            <div className={styles.runtimeHistoryWrap}>
              <StudentRuntimeHistory detail={detail} onEvidence={onEvidenceId} />
            </div>
          </details>
        </div>
      </div>
    </aside>
  );
}
