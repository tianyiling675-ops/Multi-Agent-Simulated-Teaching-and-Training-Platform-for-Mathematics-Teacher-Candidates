'use client';

import { useMemo, useRef, useState } from 'react';
import type { SessionDetail } from '@/lib/teacher-training/contracts';
import type { ReviewAnalytics } from '@/lib/teacher-training/review-analytics';
import {
  ribbonKindLabels,
  type RibbonKind,
  type ThreeTrackTimeline,
  type TrackStudentState,
} from '@/lib/teacher-training/review-insights';
import { formatDuration, type EvidenceRow } from '@/lib/teacher-training/review-model';
import styles from './review-dashboard.module.css';

const RIBBON_COLORS: Record<RibbonKind, string> = {
  explanation: '#2d644c',
  question: '#bd882c',
  check: '#367486',
  exercise: '#5b6ea3',
  pause: '#e5e0cf',
  unknown: '#c5cbc1',
};

const STUDENT_STATE_META: Record<TrackStudentState, { label: string; color: string }> = {
  answering: { label: '举手/回答', color: '#3b8c66' },
  listening: { label: '处理讲解', color: '#d49a3a' },
  thinking: { label: '思考问题', color: '#46849c' },
  practicing: { label: '进行练习', color: '#6b7cb2' },
  waiting: { label: '等待任务', color: '#9ab3a2' },
  unknown: { label: '待确认', color: '#c4cac1' },
};

const CURVE_COLORS = {
  consistency: '#2d644c',
  speech: '#367486',
  activity: '#bd882c',
  face: '#508f62',
};

function splinePath(points: [number, number][]) {
  if (points.length < 2) return '';
  let d = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

function stepPath(points: [number, number][]) {
  if (points.length < 2) return '';
  let d = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
  for (let i = 1; i < points.length; i++) {
    d += ` H${points[i][0].toFixed(1)} V${points[i][1].toFixed(1)}`;
  }
  return d;
}

function buildCurveSegments(
  samples: ThreeTrackTimeline['samples'],
  xOf: (t: number) => number,
  yOf: (v: number) => number,
  pick: (sample: ThreeTrackTimeline['samples'][number]) => number | null,
  smooth: boolean,
) {
  const segments: [number, number][][] = [];
  let current: [number, number][] = [];
  for (const sample of samples) {
    const val = pick(sample);
    if (val === null) {
      if (current.length >= 2) segments.push(current);
      current = [];
    } else {
      current.push([xOf(sample.t), yOf(val)]);
    }
  }
  if (current.length >= 2) segments.push(current);
  return segments.map((pts) => (smooth ? splinePath(pts) : stepPath(pts)));
}

export function ReviewTimelineChart({
  detail,
  analytics,
  timeline,
  currentSecond,
  selectedRow,
  onSeek,
  onSelectRow,
}: {
  detail: SessionDetail;
  analytics: ReviewAnalytics;
  timeline: ThreeTrackTimeline;
  currentSecond: number;
  selectedRow?: EvidenceRow;
  onSeek(second: number): void;
  onSelectRow(row: EvidenceRow): void;
}) {
  const [curveMode, setCurveMode] = useState<'smooth' | 'raw'>('smooth');
  const [track3Mode, setTrack3Mode] = useState<'stack' | 'lanes'>('stack');
  const [zoom, setZoom] = useState(1);
  const [showConsistency, setShowConsistency] = useState(true);
  const [showSpeech, setShowSpeech] = useState(true);
  const [showActivity, setShowActivity] = useState(true);
  const [showFace, setShowFace] = useState(true);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragging = useRef(false);

  const duration = timeline.duration;
  const width = 660 * zoom;
  const height = 296;
  const padL = 8;
  const padR = 34;
  const plotW = width - padL - padR;
  const xOf = (sec: number) => padL + (Math.max(0, Math.min(duration, sec)) / duration) * plotW;

  const t1Top = 10;
  const t1H = 106;
  const t2Y = 142;
  const t2H = 22;
  const t3Top = 174;
  const t3H = 112;
  const yOf = (val: number) => t1Top + t1H - Math.max(0, Math.min(1, val)) * t1H;

  const activeSample = useMemo(() => {
    let best = timeline.samples[0];
    for (const sample of timeline.samples) {
      if (Math.abs(sample.t - currentSecond) <= Math.abs((best?.t ?? 0) - currentSecond)) {
        best = sample;
      }
    }
    return best;
  }, [timeline.samples, currentSecond]);

  const activeRibbon = useMemo(
    () =>
      timeline.ribbon.find((seg) => currentSecond >= seg.start && currentSecond <= seg.end) ??
      timeline.ribbon[0],
    [timeline.ribbon, currentSecond],
  );

  const eventMarkers = useMemo(() => {
    const buckets = new Map<string, { row: EvidenceRow; count: number; label: string }>();
    for (const row of analytics.rows) {
      if (row.rehearsalSeed) continue;
      if (row.type !== 'teacher_text' && row.type !== 'student_speech' && row.type !== 'voice_interrupted') {
        continue;
      }
      const label =
        row.type === 'student_speech'
          ? '学生回答'
          : row.type === 'voice_interrupted'
            ? '语音中断'
            : row.intent === 'question'
              ? '全班提问'
              : row.intent === 'check'
                ? '理解检查'
                : '教师发言';
      const bucketKey = `${label}:${Math.round((row.seconds / duration) * 64 * zoom)}`;
      const existing = buckets.get(bucketKey);
      if (existing) {
        existing.count++;
        if (row.id === selectedRow?.id) existing.row = row;
      } else {
        buckets.set(bucketKey, { row, count: 1, label });
      }
    }
    return [...buckets.values()];
  }, [analytics.rows, duration, zoom, selectedRow?.id]);

  const stackedPaths = useMemo(() => {
    if (!timeline.availability.studentHistory || !timeline.samples.length) return [];
    const order: TrackStudentState[] = [
      'answering',
      'listening',
      'thinking',
      'practicing',
      'waiting',
      'unknown',
    ];
    const cum = timeline.samples.map(() => 0);
    return order.map((key) => {
      const topPts: [number, number][] = [];
      const botPts: [number, number][] = [];
      timeline.samples.forEach((sample, idx) => {
        const x = padL + (sample.t / duration) * plotW;
        const yTop = t3Top + cum[idx] * t3H;
        const frac = sample.stacked[key];
        const nextCum = Math.min(1, cum[idx] + frac);
        const yBot = t3Top + nextCum * t3H;
        topPts.push([x, yTop]);
        botPts.push([x, yBot]);
        cum[idx] = nextCum;
      });
      let d = `M${topPts[0][0].toFixed(1)},${topPts[0][1].toFixed(1)}`;
      for (let i = 1; i < topPts.length; i++) {
        d += ` L${topPts[i][0].toFixed(1)},${topPts[i][1].toFixed(1)}`;
      }
      for (let i = botPts.length - 1; i >= 0; i--) {
        d += ` L${botPts[i][0].toFixed(1)},${botPts[i][1].toFixed(1)}`;
      }
      d += ' Z';
      return { key, d, color: STUDENT_STATE_META[key].color };
    });
  }, [timeline, duration, plotW]);

  const studentCounts = useMemo(() => {
    const counts: Record<TrackStudentState, number> = {
      answering: 0,
      listening: 0,
      thinking: 0,
      practicing: 0,
      waiting: 0,
      unknown: 0,
    };
    if (activeSample && timeline.availability.studentHistory) {
      for (const state of Object.values(activeSample.studentStates)) counts[state]++;
    }
    return counts;
  }, [activeSample, timeline.availability.studentHistory]);

  function seekFromPointer(clientX: number) {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = ((clientX - rect.left) * width) / rect.width;
    const ratio = Math.max(0, Math.min(1, (x - padL) / plotW));
    onSeek(Math.round(ratio * duration));
  }

  const smooth = curveMode === 'smooth';
  const consistencyPaths =
    showConsistency && timeline.availability.tasks && timeline.availability.studentHistory
      ? buildCurveSegments(
          timeline.samples,
          xOf,
          yOf,
          (s) => (smooth ? s.taskConsistency : s.rawTaskConsistency),
          smooth,
        )
      : [];
  const speechPaths =
    showSpeech && timeline.availability.events
      ? buildCurveSegments(timeline.samples, xOf, yOf, (s) => s.speechDensity, smooth)
      : [];
  const activityPaths =
    showActivity && timeline.availability.events
      ? buildCurveSegments(timeline.samples, xOf, yOf, (s) => s.interactionActivity, smooth)
      : [];
  const facePaths =
    showFace && timeline.availability.face
      ? buildCurveSegments(timeline.samples, xOf, yOf, (s) => s.faceActivityRate, smooth)
      : [];

  const tickCount = Math.max(4, Math.min(8, 4 * zoom));
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) =>
    Math.round((duration * i) / tickCount),
  );
  const students = detail.classConfig.students;

  return (
    <section className={`${styles.panel} ${styles.timelinePanel}`} aria-label="课堂互动时间线">
      <div className={styles.panelHeader}>
        <div>
          <h3>三轨联动时序图</h3>
          <span className={styles.caption}>
            拖动或点击时间轴同步上方现场 · 滑动窗基于真实事件时间戳计算
          </span>
        </div>
        <div className={styles.toolbarGroup}>
          <div className={styles.segmented} role="group" aria-label="曲线形态">
            <button
              type="button"
              aria-pressed={curveMode === 'smooth'}
              onClick={() => setCurveMode('smooth')}
            >
              平滑曲线
            </button>
            <button
              type="button"
              aria-pressed={curveMode === 'raw'}
              onClick={() => setCurveMode('raw')}
            >
              原始阶梯
            </button>
          </div>
          <div className={styles.segmented} role="group" aria-label="学生轨道视图">
            <button
              type="button"
              aria-pressed={track3Mode === 'stack'}
              onClick={() => setTrack3Mode('stack')}
            >
              堆叠面积
            </button>
            <button
              type="button"
              aria-pressed={track3Mode === 'lanes'}
              onClick={() => setTrack3Mode('lanes')}
            >
              分学生泳道({students.length}人)
            </button>
          </div>
          <div className={styles.segmented} role="group" aria-label="放大时间线">
            {[1, 2, 4].map((level) => (
              <button
                key={level}
                type="button"
                aria-pressed={zoom === level}
                onClick={() => setZoom(level)}
              >
                {level}X
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className={styles.readoutBar} aria-live="polite">
        <strong className={styles.readoutTime}>{formatDuration(currentSecond)}</strong>
        <span>
          {activeRibbon
            ? `${activeRibbon.label}（${Math.max(1, Math.round(activeRibbon.end - activeRibbon.start))}″）`
            : '暂无分段'}
        </span>
        <span>
          一致度：
          <strong>
            {activeSample?.taskConsistency !== null && activeSample?.taskConsistency !== undefined
              ? `${Math.round((smooth ? activeSample.taskConsistency : (activeSample.rawTaskConsistency ?? activeSample.taskConsistency)) * 100)}%`
              : '未采集'}
          </strong>
        </span>
        <span>
          语流密度：
          <strong>
            {activeSample?.speechDensity !== null && activeSample?.speechDensity !== undefined
              ? activeSample.speechDensity.toFixed(2)
              : '—'}
          </strong>
        </span>
        <span>
          互动活跃：
          <strong>
            {activeSample?.interactionActivity !== null &&
            activeSample?.interactionActivity !== undefined
              ? activeSample.interactionActivity.toFixed(2)
              : '—'}
          </strong>
        </span>
        {timeline.availability.face && (
          <span>
            表情率：
            <strong>
              {activeSample?.faceActivityRate !== null && activeSample?.faceActivityRate !== undefined
                ? activeSample.faceActivityRate.toFixed(2)
                : '0.00'}
            </strong>
          </span>
        )}
        {timeline.availability.studentHistory && (
          <span className={styles.readoutStudents}>
            回答:{studentCounts.answering} · 听讲:{studentCounts.listening} · 思考:
            {studentCounts.thinking} · 练习:{studentCounts.practicing} · 待确认:
            {studentCounts.unknown}
          </span>
        )}
      </div>

      <div className={styles.timelineShell}>
        <div className={styles.timelineRail}>
          <div className={styles.railCurves}>
            <label
              className={!timeline.availability.tasks || !timeline.availability.studentHistory ? styles.railDisabled : ''}
              title={
                timeline.availability.tasks && timeline.availability.studentHistory
                  ? '处于与当前任务相容模拟状态的学生占比'
                  : '需同时具备课堂任务识别与学生状态记录'
              }
            >
              <input
                type="checkbox"
                checked={showConsistency}
                disabled={!timeline.availability.tasks || !timeline.availability.studentHistory}
                onChange={(e) => setShowConsistency(e.target.checked)}
              />
              <i style={{ background: CURVE_COLORS.consistency }} />
              <span>任务一致度</span>
            </label>
            <label className={!timeline.availability.events ? styles.railDisabled : ''}>
              <input
                type="checkbox"
                checked={showSpeech}
                disabled={!timeline.availability.events}
                onChange={(e) => setShowSpeech(e.target.checked)}
              />
              <i style={{ background: CURVE_COLORS.speech }} />
              <span>语流板书</span>
            </label>
            <label className={!timeline.availability.events ? styles.railDisabled : ''}>
              <input
                type="checkbox"
                checked={showActivity}
                disabled={!timeline.availability.events}
                onChange={(e) => setShowActivity(e.target.checked)}
              />
              <i style={{ background: CURVE_COLORS.activity }} />
              <span>互动活跃</span>
            </label>
            <label
              className={!timeline.availability.face ? styles.railDisabled : ''}
              title={timeline.availability.face ? '2秒采样窗内的嘴角/眉部动作率' : '本轮未开启摄像头表情采样'}
            >
              <input
                type="checkbox"
                checked={showFace}
                disabled={!timeline.availability.face}
                onChange={(e) => setShowFace(e.target.checked)}
              />
              <i style={{ background: CURVE_COLORS.face }} />
              <span>{timeline.availability.face ? '表情动作率' : '表情未采集'}</span>
            </label>
          </div>
          <div className={styles.railRibbonLabel}>
            {timeline.ribbonSource === 'classroom-tasks' ? '课堂任务' : '发言分段'}
          </div>
          <div className={styles.railStudentLabels}>
            {!timeline.availability.studentHistory ? (
              <span className={styles.railMuted}>无状态日志</span>
            ) : track3Mode === 'stack' ? (
              (['answering', 'listening', 'thinking', 'practicing', 'unknown'] as const).map(
                (key) => (
                  <span key={key} style={{ color: STUDENT_STATE_META[key].color }}>
                    {STUDENT_STATE_META[key].label}
                  </span>
                ),
              )
            ) : (
              students.map((student) => (
                <span key={student.id} title={student.name}>
                  {student.name.slice(0, 4)}
                </span>
              ))
            )}
          </div>
        </div>

        <div className={styles.chartScroll}>
          <svg
            ref={svgRef}
            className={styles.threeTrackSvg}
            viewBox={`0 0 ${width} ${height}`}
            style={{ minWidth: zoom > 1 ? 560 * zoom : undefined }}
            role="group"
            aria-label="按事件时间查看课堂片段"
            onPointerDown={(event) => {
              dragging.current = true;
              seekFromPointer(event.clientX);
            }}
            onPointerMove={(event) => {
              if (dragging.current) seekFromPointer(event.clientX);
            }}
            onPointerUp={() => {
              dragging.current = false;
            }}
            onPointerLeave={() => {
              dragging.current = false;
            }}
          >
            {/* Pause bands spanning all 3 tracks */}
            {analytics.pauses.map((pause, index) => (
              <rect
                key={`pause-${index}`}
                x={xOf(pause.from)}
                y={t1Top}
                width={Math.max(2, xOf(pause.to) - xOf(pause.from))}
                height={t3Top + t3H - t1Top}
                fill="#eee8d9"
                opacity={0.75}
              >
                <title>
                  暂停 {formatDuration(Math.floor(pause.from))}—
                  {formatDuration(Math.floor(pause.to))}
                </title>
              </rect>
            ))}

            {/* Track 1 horizontal grid + right Y axis */}
            {[0, 0.25, 0.5, 0.75, 1].map((v) => (
              <g key={v}>
                <line
                  x1={padL}
                  x2={width - padR}
                  y1={yOf(v)}
                  y2={yOf(v)}
                  stroke="#e6eae2"
                  strokeWidth={0.9}
                />
                <text x={width - padR + 5} y={yOf(v) + 3} fontSize={9.5} fill="#6c7d72">
                  {v === 0 ? '0' : v === 1 ? '1' : v}
                </text>
              </g>
            ))}

            {/* Vertical time grid + labels between Track 1 and Track 2 */}
            {ticks.map((sec, idx) => (
              <g key={`${sec}-${idx}`}>
                <line
                  x1={xOf(sec)}
                  x2={xOf(sec)}
                  y1={t1Top}
                  y2={t1Top + t1H}
                  stroke="#edf0e9"
                  strokeDasharray="3 4"
                />
                <text
                  x={xOf(sec)}
                  y={t1Top + t1H + 14}
                  fontSize={9.5}
                  textAnchor={idx === 0 ? 'start' : idx === ticks.length - 1 ? 'end' : 'middle'}
                  fill="#67796d"
                >
                  {formatDuration(sec)}
                </text>
              </g>
            ))}

            {/* Track 1 Curves */}
            {consistencyPaths.map((d, i) => (
              <path
                key={`c-${i}`}
                d={d}
                fill="none"
                stroke={CURVE_COLORS.consistency}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {speechPaths.map((d, i) => (
              <path
                key={`s-${i}`}
                d={d}
                fill="none"
                stroke={CURVE_COLORS.speech}
                strokeWidth={1.7}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {activityPaths.map((d, i) => (
              <path
                key={`a-${i}`}
                d={d}
                fill="none"
                stroke={CURVE_COLORS.activity}
                strokeWidth={1.7}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {facePaths.map((d, i) => (
              <path
                key={`f-${i}`}
                d={d}
                fill="none"
                stroke={CURVE_COLORS.face}
                strokeWidth={1.5}
                strokeDasharray="4 2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {!timeline.availability.events && (
              <text
                x={padL + plotW / 2}
                y={t1Top + t1H / 2 + 4}
                textAnchor="middle"
                fontSize={12}
                fill="#7b877c"
              >
                本轮尚无可绘制的发言或板书事件
              </text>
            )}

            {/* Track 2 Seamless Task/Scene Ribbon */}
            <line x1={padL} x2={width - padR} y1={t2Y - 4} y2={t2Y - 4} stroke="#dfe4da" />
            {timeline.ribbon.map((seg) => {
              const x = xOf(seg.start);
              const w = Math.max(2, xOf(seg.end) - x);
              const isCurrent = currentSecond >= seg.start && currentSecond <= seg.end;
              return (
                <rect
                  key={seg.id}
                  x={x}
                  y={t2Y}
                  width={w + 0.5}
                  height={t2H}
                  fill={RIBBON_COLORS[seg.kind]}
                  opacity={isCurrent ? 1 : 0.88}
                  style={{ cursor: 'pointer' }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSeek(Math.round(seg.start));
                  }}
                >
                  <title>
                    {seg.label}（{formatDuration(Math.round(seg.start))}—
                    {formatDuration(Math.round(seg.end))}）：{seg.title}
                  </title>
                </rect>
              );
            })}

            {/* Clickable & keyboard-accessible event markers along Track 2 bottom */}
            {eventMarkers.map(({ row, count, label }) => {
              const isSelected = selectedRow?.id === row.id;
              const fill =
                row.type === 'student_speech'
                  ? '#367486'
                  : row.type === 'voice_interrupted'
                    ? '#a96d54'
                    : row.intent === 'question' || row.intent === 'check'
                      ? '#bd882c'
                      : '#2d644c';
              return (
                <g
                  key={`${row.id}:${label}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${formatDuration(row.seconds)} ${label}${count > 1 ? `，附近 ${count} 条记录` : ''} ${row.text.slice(0, 50)}`}
                  aria-pressed={isSelected}
                  className={styles.eventPoint}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectRow(row);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectRow(row);
                    }
                  }}
                >
                  <title>
                    {formatDuration(row.seconds)} · {label}：
                    {row.text.slice(0, 80) || '语音中断'}
                  </title>
                  <circle
                    cx={xOf(row.seconds)}
                    cy={t2Y + t2H + 4}
                    r={isSelected ? 5.5 : 3.5}
                    fill={fill}
                    stroke="#ffffff"
                    strokeWidth={1.4}
                  />
                </g>
              );
            })}

            {/* Track 3 Student State Stacked Area OR Individual Swimlanes */}
            <line x1={padL} x2={width - padR} y1={t3Top - 3} y2={t3Top - 3} stroke="#dfe4da" />
            {!timeline.availability.studentHistory ? (
              <g>
                <rect
                  x={padL}
                  y={t3Top}
                  width={plotW}
                  height={t3H}
                  rx={4}
                  fill="#f4f6f0"
                  stroke="#e3e7de"
                  strokeDasharray="4 4"
                />
                <text
                  x={padL + plotW / 2}
                  y={t3Top + t3H / 2 + 4}
                  textAnchor="middle"
                  fontSize={11.5}
                  fill="#718075"
                >
                  本轮暂无学生状态观测日志（未采集时段不伪造为听讲）
                </text>
              </g>
            ) : track3Mode === 'stack' ? (
              <g>
                {stackedPaths.map((layer) => (
                  <path key={layer.key} d={layer.d} fill={layer.color} opacity={0.86} />
                ))}
                {[0, Math.ceil(students.length / 2), students.length].map((n) => (
                  <text
                    key={n}
                    x={width - padR + 5}
                    y={t3Top + (n / Math.max(1, students.length)) * t3H + 3}
                    fontSize={9.5}
                    fill="#6c7d72"
                  >
                    {n}人
                  </text>
                ))}
              </g>
            ) : (
              <g>
                {students.map((student, rowIdx) => {
                  const rowH = t3H / Math.max(1, students.length);
                  const y = t3Top + rowIdx * rowH;
                  const segW = plotW / Math.max(1, timeline.samples.length);
                  return (
                    <g key={student.id}>
                      {timeline.samples.map((sample, colIdx) => {
                        const st = sample.studentStates[student.id] ?? 'unknown';
                        return (
                          <rect
                            key={colIdx}
                            x={padL + colIdx * segW}
                            y={y + 2}
                            width={segW + 0.6}
                            height={Math.max(4, rowH - 4)}
                            fill={STUDENT_STATE_META[st].color}
                            opacity={0.88}
                          >
                            <title>
                              {student.name} · {formatDuration(Math.round(sample.t))} ·{' '}
                              {STUDENT_STATE_META[st].label}
                            </title>
                          </rect>
                        );
                      })}
                    </g>
                  );
                })}
              </g>
            )}

            {/* Unified Amber Vertical Playhead */}
            <line
              x1={xOf(currentSecond)}
              x2={xOf(currentSecond)}
              y1={4}
              y2={t3Top + t3H + 2}
              stroke="#bd882c"
              strokeWidth={2}
            />
            <polygon
              points={`${xOf(currentSecond) - 4.5},4 ${xOf(currentSecond) + 4.5},4 ${xOf(currentSecond)},10`}
              fill="#bd882c"
            />
          </svg>
        </div>
      </div>

      <div className={styles.timelineLegend}>
        <div className={styles.legend}>
          {(['explanation', 'question', 'check', 'exercise', 'pause', 'unknown'] as const).map(
            (kind) => (
              <span key={kind}>
                <i
                  className={kind === 'pause' ? styles.pauseKey : undefined}
                  style={kind === 'pause' ? undefined : { background: RIBBON_COLORS[kind] }}
                />
                {ribbonKindLabels[kind]}
              </span>
            ),
          )}
        </div>
        <span className={styles.caption}>
          {timeline.ribbonSource === 'events-fallback'
            ? '中轨当前按发言记录自动分段（未启用或尚无后台任务识别）。'
            : '学生状态来自多智能体模拟日志，不直接等同真实注意力。'}
        </span>
      </div>
    </section>
  );
}
