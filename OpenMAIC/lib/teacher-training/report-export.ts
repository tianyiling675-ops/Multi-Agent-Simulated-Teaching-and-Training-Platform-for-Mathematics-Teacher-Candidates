'use client';

import type { SessionDetail } from './contracts';
import type { FaceWindow } from './face-evidence';
import type { ReviewReport } from './report-contracts';
import { dimensionNames, reportStatusNames } from './report-contracts';
import { buildReviewAnalytics, reviewFacts } from './review-analytics';
import {
  buildQuestionAnalysis,
  buildSTAnalysis,
  buildTaskCrossSummary,
  buildThreeTrackTimeline,
  followUpLabels,
  questionLevelLabels,
  stPatternLabels,
  type ClassroomTaskReviewSnapshot,
  type RibbonKind,
  type StudentRuntimeReviewSnapshot,
  type TrackStudentState,
} from './review-insights';
import { formatDuration } from './review-model';

export interface ReviewExportOptions {
  taskReview?: ClassroomTaskReviewSnapshot | null;
  studentHistory?: StudentRuntimeReviewSnapshot | null;
  faceWindows?: FaceWindow[];
}

const RIBBON_COLORS: Record<RibbonKind, string> = {
  explanation: '#2d644c',
  question: '#bd882c',
  check: '#367486',
  exercise: '#5b6ea3',
  pause: '#e5e0cf',
  unknown: '#c5cbc1',
};

const STUDENT_COLORS: Record<TrackStudentState, string> = {
  answering: '#3b8c66',
  listening: '#d49a3a',
  thinking: '#46849c',
  practicing: '#6b7cb2',
  waiting: '#9ab3a2',
  unknown: '#c4cac1',
};

export function reportExportSections(
  detail: SessionDetail,
  report: ReviewReport | null,
  options: ReviewExportOptions = {},
) {
  const analytics = buildReviewAnalytics(detail, report?.analysis.classifications);
  const facts = report?.facts ?? reviewFacts(analytics);
  const st = buildSTAnalysis(detail, analytics);
  const questions = buildQuestionAnalysis(
    detail,
    analytics,
    options.taskReview,
    report?.analysis.questionLevels,
  );
  const taskCross = buildTaskCrossSummary(detail, analytics, options.taskReview);

  const sections: { title: string; lines: string[] }[] = [
    {
      title: '本轮概览',
      lines: [
        `材料 V${detail.material.number} · ${detail.classConfig.students.length} 位虚拟学生`,
        `有效试讲时长 ${formatDuration(facts.activeSeconds)}；开课经过时间 ${formatDuration(facts.elapsedSeconds)}`,
        `全班提问：明确标记 ${facts.questions.confirmed} 次，AI识别 ${facts.questions.inferred} 次`,
        `理解检查：明确标记 ${facts.checks.confirmed} 次，AI识别 ${facts.checks.inferred} 次；未分类教师发言 ${facts.unclassified} 条`,
        `学生回答 ${facts.answers} 轮；参与 ${facts.participants}／${facts.students.length} 人；语音中断 ${facts.interruptions} 次`,
        '计时扣除暂停，离线时段尚未单独校准；语音定位可能为估算。次数不代表教学质量；总分与等级暂缓发布。',
      ],
    },
    {
      title: 'S-T 教学结构分析',
      lines: st.available
        ? [
            `教师占有率 Rₜ：${st.rt !== null ? `${Math.round(st.rt * 100)}%` : '—'}；师生转换率 Cₕ：${st.ch !== null ? st.ch.toFixed(2) : '—'}；课型判定：${stPatternLabels[st.pattern]}`,
            `估算教师行为 ${formatDuration(st.teacherSeconds)}、学生公开回应 ${formatDuration(st.studentSeconds)}；共检测 ${st.transitions} 次 T↔S 行为切换（${st.sampleCount} 个等距有效时段样本）。`,
            `时间口径：${st.timingBasis === 'voice-mixed' ? '语音优先使用已保存时长，其余按相邻事件间隔估算' : '按相邻有效事件间隔估算'}，已扣除暂停与重练固定开场。`,
          ]
        : ['当前有效行为样本不足，未输出 S-T 课型判定。'],
    },
    {
      title: '提问、候答与 IRF 追问链',
      lines: [
        `全班提问 ${questions.totalQuestions} 次、理解检查 ${questions.totalChecks} 次；获公开回答 ${questions.answeredCount} 次；追问跟进率 ${questions.followUpRate !== null ? `${Math.round(questions.followUpRate * 100)}%` : '—'}；平均估算候答 ${questions.avgWaitSeconds !== null ? `${questions.avgWaitSeconds} 秒` : '—'}。`,
        ...(questions.hasCognitiveLevels
          ? [
              `AI 提问认知层次分布：${(['remember', 'understand', 'analyze', 'transfer'] as const).map((level) => `${questionLevelLabels[level]} ${questions.cognitiveCounts[level]} 次`).join('、')}。`,
            ]
          : []),
        ...questions.chains.map(
          (chain, index) =>
            `问答链 #${index + 1}（${formatDuration(chain.question.seconds)}）· ${followUpLabels[chain.followUpKind]}${chain.cognitiveLevel ? ` · ${questionLevelLabels[chain.cognitiveLevel]}` : ''}${chain.waitSeconds !== null ? ` · 候答≈${chain.waitSeconds}s` : ''}：${chain.question.text.slice(0, 120)}`,
        ),
      ],
    },
    {
      title: '学生参与分布',
      lines: facts.students.map((student) => `${student.name}：${student.answers} 轮回答`),
    },
  ];

  if (taskCross.available) {
    sections.push({
      title: '课堂任务结构交叉统计',
      lines: [
        `共识别 ${taskCross.totalTasks} 项任务（有效时长 ${formatDuration(taskCross.totalSeconds)}）。`,
        ...taskCross.byKind.map(
          (row) =>
            `${row.label}：${row.count} 次 · ${formatDuration(row.seconds)} · 模拟一致率 ${row.simulatedRate !== null ? `${Math.round(row.simulatedRate * 100)}%` : '—'} · 公开回应覆盖 ${row.publicRate !== null ? `${Math.round(row.publicRate * 100)}%` : '—'}`,
        ),
      ],
    });
  }

  if (!report)
    sections.push({ title: '评价状态', lines: ['尚未生成 AI 分析，本报告仅包含本轮事实统计。'] });
  if (report) {
    if (report.taskFacts)
      sections.push({
        title: '课堂任务与响应',
        lines: [
          ...report.taskFacts.tasks.map(
            (task) =>
              `任务 ${task.number}：${task.instruction}；明确对象 ${task.assignedStudents.length} 人，模拟响应 ${task.simulatedStudents.length} 人，公开回应 ${task.publicStudents.length} 人，模拟情况待确认 ${task.unknownStudents.length} 人。`,
          ),
          '任务识别及模拟响应供复盘参考；未知不作为未参与，公开回应与学习效果分别解释。',
        ],
      });
    sections.push({
      title: '本轮分析',
      lines: [
        report.analysis.summary,
        `生成时间 ${report.generatedAt}；模型 ${report.model}；报告 ${report.id}`,
        `已分析 ${report.coverage.analyzed}／${report.coverage.total} 条发言；${report.coverage.excerpted} 条长发言节选；${report.coverage.materialExcerpted ? '材料已节选' : '材料文本未节选'}`,
        ...(report.coverage.taskTotal !== undefined
          ? [
              `任务分析 ${report.coverage.taskAnalyzed ?? 0}／${report.coverage.taskTotal} 项${report.coverage.taskPartial ? '，部分任务或回应已节选' : ''}`,
            ]
          : []),
        report.coverage.partial
          ? '本次为部分记录分析，结论仅适用于已覆盖内容。'
          : '本次覆盖全部发言文本。',
      ],
    });
    for (const dimension of report.analysis.dimensions)
      sections.push({
        title: `${dimensionNames[dimension.id]} · ${reportStatusNames[dimension.status]}`,
        lines: [dimension.note, `证据：${dimension.eventIds.join('、') || '不足'}`],
      });
    for (const finding of report.analysis.findings)
      sections.push({
        title: `${finding.kind === 'strength' ? '亮点' : '优先改进'}：${finding.title}`,
        lines: [
          finding.note,
          ...(finding.practice ? [`练习：${finding.practice}`] : []),
          ...finding.eventIds.map((id) => {
            const event = detail.events.find((entry) => entry.id === id);
            return `证据 ${id}：${event?.payload.text ?? '课堂操作'}${event?.payload.voice ? '（语音记录，定位可能为估算）' : ''}`;
          }),
        ],
      });
  }
  sections.push({
    title: '课堂互动时间线',
    lines: [
      ...facts.pauses.map(
        (pause) =>
          `暂停 ${formatDuration(Math.floor(pause.from))}—${formatDuration(Math.floor(pause.to))}`,
      ),
      ...analytics.rows
        .filter((row) => row.text || row.type === 'voice_interrupted')
        .map(
          (row) =>
            `${formatDuration(row.seconds)} · ${row.studentId ? (detail.classConfig.students.find((student) => student.id === row.studentId)?.name ?? '学生') : '教师'} · ${row.title}${row.timing === 'estimated-playback' ? '（语音估算）' : ''}${row.rehearsalSeed ? '（重练固定开场）' : ''}：${row.text || `中断前约播放 ${(row.voice?.playedMs ?? 0) / 1000} 秒`}`,
        ),
    ],
  });
  return sections;
}

function canvasToBytes(canvas: HTMLCanvasElement) {
  return Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (character) =>
    character.charCodeAt(0),
  );
}

function renderThreeTrackCanvas(
  detail: SessionDetail,
  report: ReviewReport | null,
  options: ReviewExportOptions,
) {
  const analytics = buildReviewAnalytics(detail, report?.analysis.classifications);
  const timeline = buildThreeTrackTimeline(
    detail,
    analytics,
    options.taskReview,
    options.studentHistory,
    options.faceWindows ?? [],
  );
  const canvas = document.createElement('canvas');
  canvas.width = 1320;
  canvas.height = 600;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const duration = timeline.duration;
  const padL = 135;
  const padR = 55;
  const plotW = canvas.width - padL - padR;
  const xOf = (sec: number) => padL + (Math.max(0, Math.min(duration, sec)) / duration) * plotW;

  ctx.fillStyle = '#fcfcf8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = '#213d32';
  ctx.font = 'bold 24px "Microsoft YaHei", sans-serif';
  ctx.fillText('三轨联动时序图（滑动窗课堂指标 · 任务色带 · 学生模拟状态）', 24, 38);

  const t1Top = 70;
  const t1H = 190;
  const t2Y = 296;
  const t2H = 40;
  const t3Top = 356;
  const t3H = 186;
  const yOf = (v: number) => t1Top + t1H - Math.max(0, Math.min(1, v)) * t1H;

  // Pause bands
  for (const pause of analytics.pauses) {
    ctx.fillStyle = '#eee8d9';
    ctx.fillRect(
      xOf(pause.from),
      t1Top,
      Math.max(2, xOf(pause.to) - xOf(pause.from)),
      t3Top + t3H - t1Top,
    );
  }

  // Track 1 Grid & labels
  ctx.font = '15px "Microsoft YaHei", sans-serif';
  [0, 0.25, 0.5, 0.75, 1].forEach((v) => {
    const y = yOf(v);
    ctx.strokeStyle = '#e3e8df';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(canvas.width - padR, y);
    ctx.stroke();
    ctx.fillStyle = '#627469';
    ctx.fillText(String(v), canvas.width - padR + 8, y + 5);
  });

  // Left track titles
  ctx.fillStyle = '#29483b';
  ctx.font = 'bold 17px "Microsoft YaHei", sans-serif';
  ctx.fillText('课堂指标', 24, t1Top + 30);
  ctx.fillText(timeline.ribbonSource === 'classroom-tasks' ? '课堂任务' : '发言分段', 24, t2Y + 26);
  ctx.fillText('学生状态', 24, t3Top + 32);

  // Curve legend under left label
  const drawSeries = (
    pick: (s: (typeof timeline.samples)[number]) => number | null,
    color: string,
    lw: number,
  ) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    let penDown = false;
    for (const sample of timeline.samples) {
      const val = pick(sample);
      if (val === null) {
        penDown = false;
        continue;
      }
      const x = xOf(sample.t);
      const y = yOf(val);
      if (!penDown) {
        ctx.moveTo(x, y);
        penDown = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  };

  if (timeline.availability.tasks && timeline.availability.studentHistory) {
    drawSeries((s) => s.taskConsistency, '#2d644c', 3);
  }
  if (timeline.availability.events) {
    drawSeries((s) => s.speechDensity, '#367486', 2.4);
    drawSeries((s) => s.interactionActivity, '#bd882c', 2.4);
  }
  if (timeline.availability.face) {
    drawSeries((s) => s.faceActivityRate, '#508f62', 2);
  }

  // Time labels
  ctx.font = '15px "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#627469';
  for (let i = 0; i <= 4; i++) {
    const sec = Math.round((duration * i) / 4);
    ctx.fillText(formatDuration(sec), xOf(sec) - (i === 4 ? 42 : i === 0 ? 0 : 20), t1Top + t1H + 24);
  }

  // Track 2 Ribbon
  for (const seg of timeline.ribbon) {
    const x = xOf(seg.start);
    const w = Math.max(2, xOf(seg.end) - x);
    ctx.fillStyle = RIBBON_COLORS[seg.kind];
    ctx.fillRect(x, t2Y, w + 0.5, t2H);
  }

  // Track 3 Stacked Area or Honest Empty Notice
  if (timeline.availability.studentHistory && timeline.samples.length > 1) {
    const order: TrackStudentState[] = [
      'answering',
      'listening',
      'thinking',
      'practicing',
      'waiting',
      'unknown',
    ];
    const cum = timeline.samples.map(() => 0);
    for (const key of order) {
      const topPts: [number, number][] = [];
      const botPts: [number, number][] = [];
      timeline.samples.forEach((sample, idx) => {
        const x = xOf(sample.t);
        const yTop = t3Top + cum[idx] * t3H;
        const nextCum = Math.min(1, cum[idx] + sample.stacked[key]);
        const yBot = t3Top + nextCum * t3H;
        topPts.push([x, yTop]);
        botPts.push([x, yBot]);
        cum[idx] = nextCum;
      });
      ctx.fillStyle = STUDENT_COLORS[key];
      ctx.beginPath();
      ctx.moveTo(topPts[0][0], topPts[0][1]);
      for (let i = 1; i < topPts.length; i++) ctx.lineTo(topPts[i][0], topPts[i][1]);
      for (let i = botPts.length - 1; i >= 0; i--) ctx.lineTo(botPts[i][0], botPts[i][1]);
      ctx.closePath();
      ctx.fill();
    }
  } else {
    ctx.fillStyle = '#f2f4ee';
    ctx.fillRect(padL, t3Top, plotW, t3H);
    ctx.strokeStyle = '#dce2d7';
    ctx.strokeRect(padL, t3Top, plotW, t3H);
    ctx.fillStyle = '#6c7c71';
    ctx.font = '18px "Microsoft YaHei", sans-serif';
    ctx.fillText('本轮暂无学生状态观测日志（未采集时段不伪造为听讲）', padL + 260, t3Top + 98);
  }

  // Legend footer
  ctx.font = '15px "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#5a6d61';
  ctx.fillText(
    '曲线：深绿=任务一致度  青蓝=语流板书密度  琥珀=互动活跃度  苔绿=表情动作率（仅开启摄像头时绘制）  |  暂停区间以浅米色标示',
    24,
    578,
  );

  return canvasToBytes(canvas);
}

function renderSummaryChartsCanvas(
  detail: SessionDetail,
  report: ReviewReport | null,
  options: ReviewExportOptions,
) {
  const analytics = buildReviewAnalytics(detail, report?.analysis.classifications);
  const st = buildSTAnalysis(detail, analytics);
  const taskCross = buildTaskCrossSummary(detail, analytics, options.taskReview);

  const canvas = document.createElement('canvas');
  canvas.width = 1320;
  canvas.height = 460;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#fcfcf8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Left half: Rt-Ch Quadrant
  ctx.fillStyle = '#213d32';
  ctx.font = 'bold 22px "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `S-T 课型诊断（${stPatternLabels[st.pattern]} · Rₜ=${st.rt !== null ? `${Math.round(st.rt * 100)}%` : '—'} · Cₕ=${st.ch !== null ? st.ch.toFixed(2) : '—'}）`,
    28,
    38,
  );

  const qL = 70;
  const qW = 480;
  const qB = 385;
  const qH = 300;
  const qx = (r: number) => qL + r * qW;
  const qy = (c: number) => qB - c * qH;

  ctx.fillStyle = '#eef3ea';
  ctx.strokeStyle = '#b9c6b4';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(qx(0), qy(0));
  ctx.lineTo(qx(0.5), qy(1));
  ctx.lineTo(qx(1), qy(0));
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.setLineDash([6, 6]);
  ctx.strokeStyle = '#c4cfc0';
  ctx.beginPath();
  ctx.moveTo(qx(0.3), qy(0));
  ctx.lineTo(qx(0.3), qy(0.6));
  ctx.moveTo(qx(0.7), qy(0));
  ctx.lineTo(qx(0.7), qy(0.6));
  ctx.moveTo(qx(0.2), qy(0.4));
  ctx.lineTo(qx(0.8), qy(0.4));
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.font = '16px "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#5e7064';
  ctx.fillText('练习型', qx(0.14), qy(0.1));
  ctx.fillText('对话型', qx(0.45), qy(0.62));
  ctx.fillText('混合型', qx(0.45), qy(0.16));
  ctx.fillText('讲授型', qx(0.78), qy(0.1));
  ctx.fillText('Rₜ (0.0 → 1.0)', qx(0.42), 420);

  if (st.rt !== null && st.ch !== null) {
    ctx.fillStyle = '#bd882c';
    ctx.beginPath();
    ctx.arc(qx(st.rt), qy(st.ch), 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#213d32';
    ctx.font = 'bold 16px "Microsoft YaHei", sans-serif';
    ctx.fillText('本轮', qx(st.rt) + 14, qy(st.ch) - 6);
  }

  // Right half: Student Participation & Task Breakdown
  ctx.fillStyle = '#213d32';
  ctx.font = 'bold 22px "Microsoft YaHei", sans-serif';
  ctx.fillText('学生公开参与分布', 650, 38);
  const maxAns = Math.max(1, ...analytics.students.map((entry) => entry.answers));
  analytics.students.forEach((student, index) => {
    const y = 86 + index * 38;
    ctx.font = '17px "Microsoft YaHei", sans-serif';
    ctx.fillStyle = '#29483b';
    ctx.fillText(student.name.slice(0, 6), 650, y);
    ctx.fillStyle = '#eaece6';
    ctx.fillRect(770, y - 16, 440, 18);
    ctx.fillStyle = '#4e7e67';
    ctx.fillRect(770, y - 16, (student.answers / maxAns) * 440, 18);
    ctx.fillStyle = '#213d32';
    ctx.fillText(`${student.answers} 轮`, 1226, y);
  });

  if (taskCross.available) {
    const baseY = 408;
    ctx.font = '15px "Microsoft YaHei", sans-serif';
    ctx.fillStyle = '#4f6457';
    ctx.fillText(
      `任务分布：${taskCross.byKind.map((row) => `${row.label} ${formatDuration(row.seconds)}(${row.count})`).join(' · ')}`,
      650,
      baseY,
    );
  }

  return canvasToBytes(canvas);
}

export async function downloadReviewReport(
  detail: SessionDetail,
  report: ReviewReport | null,
  title: string,
  options: ReviewExportOptions = {},
) {
  const { Document, Paragraph, HeadingLevel, Packer, TextRun, ImageRun } = await import('docx');
  const children = [
    new Paragraph({ text: `本次试讲报告 · ${title}`, heading: HeadingLevel.TITLE }),
  ];

  const timelineBytes = renderThreeTrackCanvas(detail, report, options);
  if (timelineBytes) {
    children.push(
      new Paragraph({
        children: [
          new ImageRun({
            type: 'png',
            data: timelineBytes,
            transformation: { width: 650, height: 295 },
          }),
        ],
      }),
    );
  }

  const summaryBytes = renderSummaryChartsCanvas(detail, report, options);
  if (summaryBytes) {
    children.push(
      new Paragraph({
        children: [
          new ImageRun({
            type: 'png',
            data: summaryBytes,
            transformation: { width: 650, height: 226 },
          }),
        ],
      }),
    );
  }

  for (const section of reportExportSections(detail, report, options)) {
    children.push(new Paragraph({ text: section.title, heading: HeadingLevel.HEADING_1 }));
    for (const line of section.lines)
      children.push(
        new Paragraph({
          children: [new TextRun({ text: line, font: 'Microsoft YaHei', size: 22 })],
          spacing: { after: 120 },
        }),
      );
  }

  const blob = await Packer.toBlob(new Document({ sections: [{ children }] }));
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '') || '试讲'}-本轮报告.docx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
