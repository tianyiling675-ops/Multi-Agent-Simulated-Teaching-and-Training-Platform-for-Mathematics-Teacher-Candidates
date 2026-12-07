'use client';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Presentation,
  PencilLine,
  Hand,
  Pause,
  Play,
  Square,
  Mic,
  MicOff,
  Phone,
  Send,
  Settings,
  Loader2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { BoardOperation } from '@/lib/teacher-training/classroom-contracts';
import { recordsHref } from '@/lib/teacher-training/client';
import { TrainingSettings } from './settings-panel';
import { useTeacherClassroomController } from './use-teacher-classroom-controller';
import { ClassroomClock, ClassroomLimitNotice } from './classroom-clock';
import { ClassroomTranscript } from './classroom-transcript';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { TrainingSlide } from './slide-surface';
import { TeachingBoard } from './teaching-board';
import { FaceCaptureControl } from './face-capture-control';
import { AssistantXiaojuPanel } from './assistant-xiaoju-panel';
import { StudentAvatar } from './student-avatar';
import styles from './classroom.module.css';
import { stepCount, playbackPlan, type DisplayState } from '@/lib/teacher-training/playback';
import { canConfirmEndSession } from '@/lib/teacher-training/classroom-guards';

const statusLabels = {
  ready: '待开始',
  running: '进行中',
  paused: '已暂停',
  interrupted: '已中断',
  ended: '已结束',
};
const voicePhases = {
  connecting: '正在连接',
  ready: '麦克风已开启，请说话',
  listening: '正在听你说话',
  thinking: '学生正在思考',
  speaking: '学生正在回答',
  holding: '正在听老师介入，回答已暂缓',
  closing: '麦克风已关闭，正在保存通话记录',
};
const studentVoicePhases = {
  connecting: '正在加入',
  listening: '实时听讲',
  thinking: '正在组织回答…',
  speaking: '实时听讲',
  error: '连接中断',
};
export function TeacherClassroom({ sessionId }: { sessionId: string }) {
  const controller = useTeacherClassroomController(sessionId);
  const {
    detail,
    error,
    notice,
    setNotice,
    speech,
    setSpeech,
    intent,
    setIntent,
    canWrite,
    saving,
    thinking,
    recover,
    settings,
    settingsSection,
    setSettings,
    ending,
    setEnding,
    boardDirty,
    setBoardDirty,
    audioEnabled,
    audioBusy,
    setAudioEnabled,
    retryTrigger,
    activeSpeaker,
    voiceConfigured,
    voiceStatusLoaded,
    voiceCall,
    callStudent,
    startClassVoice,
    retryVoiceStudent,
    toggleMicrophone,
    react,
    control,
    submit,
    event,
    leave,
  } = controller;
  const [compact, setCompact] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [textOpen, setTextOpen] = useState(false);
  const studentRowRef = useRef<HTMLDivElement>(null);
  const navigationRef = useRef<(direction: number) => void>(() => {});
  const { scrollToLatest } = controller;
  useEffect(() => {
    const query = window.matchMedia('(max-width: 900px)');
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!chatOpen) return;
    const frame = requestAnimationFrame(scrollToLatest);
    return () => cancelAnimationFrame(frame);
  }, [chatOpen, scrollToLatest]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      const target = event.target as HTMLElement;
      if (target.closest('input,textarea,select,[contenteditable="true"],[role="dialog"]')) return;
      if (['ArrowRight',' ','ArrowLeft'].includes(event.key)) {
        event.preventDefault(); navigationRef.current(event.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown',key);
    return () => window.removeEventListener('keydown',key);
  }, []);
  useEffect(() => {
    const pages = detail?.material.content.pages ?? [];
    const index = pages.findIndex((p) => p.id === controller.display?.pageId);
    const images = pages.slice(Math.max(0,index-1),index+2).flatMap((p) => p.canvas.elements.flatMap((e) => e.type === 'image' ? [e.src] : []));
    for (const src of images) { const image = new Image(); image.src = src; void image.decode().catch(() => {}); }
  }, [detail?.material,controller.display?.pageId]);
  if (!detail)
    return (
      <main className={styles.classroom}>
        <div className={styles.empty}>
          <Presentation size={38} />
          <h2>{error ? '课堂暂时无法打开' : '正在打开课堂'}</h2>
          <p>{error || '读取本轮材料和已保存记录…'}</p>
          <button onClick={leave}>返回备课与历史</button>
        </div>
      </main>
    );
  const { session, classroom, classConfig, material } = detail;
  const questionHands = new Set(voiceCall?.questionHands);
  const studentHands = voiceCall
    ? (voiceCall.questionHands ?? voiceCall.hands ?? [])
    : classroom.hands;
  const pages = material.content.pages ?? [];
  const index = pages.findIndex((p) => p.id === (controller.display?.pageId ?? classroom.pageId));
  const page = pages[index >= 0 ? index : 0];
  const display: DisplayState | undefined = controller.display ?? (page ? { pageId: page.id, step: 0 } : undefined);
  const steps = page ? stepCount(page.canvas) : 0;
  const responseBlocked = !!controller.displayPending || !!controller.displayError || controller.displayPainting;
  const lastTeacherActivitySeq =
    detail.events.findLast((e) => e.type === 'teacher_text' || e.type === 'board_operation')?.seq ??
    0;
  const modeLabel = session.rehearsal
    ? '片段重练'
    : session.trainingConfig.assistance === 'coached'
      ? '辅导练习'
      : '独立试讲';
  const lastStudent = detail.events.findLast((e) => e.type === 'student_speech');
  const lastStudentText = lastStudent?.payload.turnId
    ? detail.events
        .filter(
          (event) =>
            event.type === 'student_speech' && event.payload.turnId === lastStudent.payload.turnId,
        )
        .map((event) => event.payload.text ?? '')
        .join('')
    : lastStudent?.payload.text;
  const changePage = (pageId: string) => {
    if (boardDirty && !window.confirm('有未保存板书，确定放弃并切换页面？')) return;
    setBoardDirty(false);
    controller.showDisplay({ pageId, step: 0 });
  };
  const navigate = (direction: number) => {
    if (!canWrite || !page || classroom.boardOpen) return;
    if (controller.displayPainting) {
      window.dispatchEvent(new CustomEvent('training-finish-step',{detail:{token:controller.displayToken}}));
      return;
    }
    const step = display?.step ?? 0;
    if (direction > 0) {
      if (!display?.full && step < steps) controller.showDisplay({ pageId: page.id, step: step+1 });
      else if (index < pages.length-1) changePage(pages[index+1].id);
    } else if (display?.full || step > 0)
      controller.showDisplay({ pageId: page.id, step: Math.max(0,step-1) });
    else if (index > 0) {
      const previous = pages[index-1];
      controller.showDisplay({ pageId: previous.id, step: stepCount(previous.canvas) });
    }
  };
  navigationRef.current = navigate;
  return (
    <main className={styles.classroom}>
      <header className={styles.topbar}>
        <button title="返回备课与历史" disabled={saving} onClick={leave}>
          <ArrowLeft size={17} />
          <span>返回</span>
        </button>
        <div className={styles.topbarTitle}>
          <h1>{page?.title || '教师模拟课堂'}</h1>
          <p>
            材料 V{material.number} · {modeLabel} · 你是本堂课的教师
          </p>
        </div>
        <span className={styles.status}>{recover ? '等待恢复' : statusLabels[session.status]}</span>
        <ClassroomClock
          events={detail.events}
          plannedMinutes={session.trainingConfig.plannedMinutes}
        />
        {compact && (
          <button onClick={() => setChatOpen(true)}>
            课堂对话{controller.newMessages ? ' · 新消息' : ''}
          </button>
        )}
        <button aria-label="模型与语音设置" onClick={() => setSettings(true)}>
          <Settings size={17} />
        </button>
      </header>
      {session.rehearsal && session.status === 'ready' && (
        <div className={styles.notice}>
          <p>
            {session.rehearsal.kind === 'response'
              ? '开课时会展示这条原学生回答。请练习如何回应或追问。'
              : '请围绕原提问重新组织措辞，并留出作答机会。'}
          </p>
          <blockquote>{session.rehearsal.prompt}</blockquote>
        </div>
      )}
      {(error || (controller.voiceUnconfirmed && !voiceCall)) && (
        <div className={styles.notice} role="alert">
          {error || '上一课堂通话记录尚未确认完整保存，请先核对课堂记录。'}
          {controller.voiceUnconfirmed && !voiceCall && (
            <button onClick={() => void controller.clearVoiceUnconfirmed()}>
              已核对记录，继续操作
            </button>
          )}
          {retryTrigger && <button onClick={() => void react(retryTrigger)}>重试学生回应</button>}
          <button onClick={() => setSettings(true)}>模型设置</button>
        </div>
      )}
      {notice && (
        <div className={styles.notice} role="status">
          {notice}
          <button aria-label="关闭提示" onClick={() => setNotice('')}>
            ×
          </button>
        </div>
      )}
      {session.status !== 'ended' && (
        <ClassroomLimitNotice
          events={detail.events}
          plannedMinutes={session.trainingConfig.plannedMinutes}
        />
      )}
      <div className={styles.body}>
        <aside className={styles.rail} aria-label="课堂课件导航">
          <h2>本轮课件 · {pages.length} 页</h2>
          {pages.map((p, i) => (
            <button
              key={p.id}
              disabled={!canWrite || saving}
              aria-pressed={p.id === page?.id}
              onClick={() => changePage(p.id)}
            >
              <div className={styles.railPreview}>
                <TrainingSlide slide={p.canvas} />
              </div>
              <div className={styles.railLabel}>
                <span>{String(i + 1).padStart(2, '0')}</span>
                {p.title}
              </div>
            </button>
          ))}
          {!pages.length && (
            <p style={{ fontSize: 12, color: '#728077' }}>
              本轮使用白板试讲。教案与备注不会自动展示给学生。
            </p>
          )}
        </aside>
        <section className={styles.main} aria-label="课堂舞台">
          <div className={styles.stageToolbar}>
            <div className={styles.switcher}>
              <button
                disabled={!canWrite || saving || responseBlocked || !pages.length}
                aria-pressed={!classroom.boardOpen}
                onClick={() => {
                  if (boardDirty && !window.confirm('有未保存板书，确定放弃并切换课件？')) return;
                  setBoardDirty(false);
                  void event({ type: 'board_visibility', open: false }).catch(() => {});
                }}
              >
                <Presentation size={16} />
                课件
              </button>
              <button
                disabled={!canWrite || saving || responseBlocked}
                aria-pressed={classroom.boardOpen}
                onClick={() => void event({ type: 'board_visibility', open: true }).catch(() => {})}
              >
                <PencilLine size={16} />
                白板
              </button>
            </div>
            <div className={styles.toolrow}>
              <button
                aria-label="上一步"
                title="上一步（左方向键）"
                disabled={!canWrite || (index <= 0 && !display?.full && !(display?.step ?? 0))}
                onClick={() => navigate(-1)}
              >
                <ChevronLeft size={17} />
              </button>
              <small>
                {pages.length ? `第 ${Math.max(index, 0) + 1}/${pages.length} 页${steps ? ` · ${display?.full ? '完整显示' : `第 ${display?.step ?? 0}/${steps} 步`}` : ''}` : '白板课堂'}
              </small>
              <button
                aria-label="下一步"
                title="下一步（空格或右方向键）"
                disabled={!canWrite || (index >= pages.length - 1 && (display?.full || (display?.step ?? 0) >= steps))}
                onClick={() => navigate(1)}
              >
                <ChevronRight size={17} />
              </button>
              {steps > 0 && <button type="button" disabled={!canWrite} onClick={() => controller.showDisplay({ pageId: page.id, step: display?.step ?? 0, full: !display?.full })}>
                {display?.full ? '返回分步' : '完整显示'}
              </button>}
            </div>
          </div>
          {(controller.displayPending > 0 || controller.displayError) && <p role="status" className={styles.studentHint}>
            {controller.displayError ? `放映记录待同步：${controller.displayError}` : '正在同步展示内容，学生稍后即可回答…'}
            {controller.displayError && <button onClick={controller.retryDisplay}>重试同步</button>}
          </p>}
          {!!(page && playbackPlan(page.canvas)?.warnings.length) && <p className={styles.studentHint}>
            部分动画效果使用淡入展示，点击顺序保留。{playbackPlan(page.canvas)?.warnings.join('；')}
          </p>}
          <div className={styles.stageContent} data-camera="true">
            <div className={styles.canvas}>
              {classroom.boardOpen ? (
                <TeachingBoard
                  onDirtyChange={setBoardDirty}
                  board={classroom.board}
                  disabled={!canWrite || saving}
                  onOperation={(operation: BoardOperation) =>
                    event({ type: 'board_operation', operation })
                  }
                />
              ) : page ? (
                <TrainingSlide slide={page.canvas} display={display} token={controller.displayToken} onShown={controller.displayPainted} active={canWrite} />
              ) : (
                <div className={styles.empty}>
                  <PencilLine size={44} />
                  <h2>从你的第一笔开始</h2>
                  <p>开课后打开白板，写下概念、公式或画出示意图。</p>
                </div>
              )}
            </div>
            <div className={styles.stageSide}>
              {session.status !== 'ended' && (
                <FaceCaptureControl key={sessionId} sessionId={sessionId} running={canWrite} />
              )}
              <AssistantXiaojuPanel
                sessionId={sessionId}
                status={session.status}
                assistance={session.trainingConfig.assistance}
                teacherActivitySeq={lastTeacherActivitySeq}
                onOpenRecords={
                  session.status === 'ended'
                    ? () => window.location.assign(recordsHref(session.projectId, sessionId))
                    : undefined
                }
              />
            </div>
          </div>
          <section className={styles.students} aria-label="虚拟学生">
            {lastStudent && (
              <div className={styles.studentBubble}>
                <strong>
                  {classConfig.students.find((s) => s.id === lastStudent.payload.studentId)?.name}：
                </strong>
                {lastStudentText}
              </div>
            )}
            <div className={styles.participantLayout}>
              <div className={styles.studentGroup}>
                <div className={styles.studentsTitle}>
                  <span>虚拟班级 · {classConfig.students.length} 位学生</span>
                  {classConfig.students.length > 3 && (
                    <div
                      className={styles.studentScrollControls}
                      role="group"
                      aria-label="切换可见学生"
                    >
                      <span>滑动查看更多</span>
                      {([-1, 1] as const).map((direction) => (
                        <button
                          key={direction}
                          type="button"
                          aria-label={direction === -1 ? '向左查看学生' : '向右查看学生'}
                          onClick={() => {
                            const row = studentRowRef.current;
                            row?.scrollBy({
                              left: direction * row.clientWidth,
                              behavior: window.matchMedia('(prefers-reduced-motion: reduce)')
                                .matches
                                ? 'instant'
                                : 'smooth',
                            });
                          }}
                        >
                          {direction === -1 ? (
                            <ChevronLeft size={14} />
                          ) : (
                            <ChevronRight size={14} />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div
                  ref={studentRowRef}
                  className={styles.studentRow}
                  role="region"
                  aria-label="虚拟学生列表"
                  tabIndex={0}
                >
                  {classConfig.students.map((student) => {
                    const raised = studentHands.includes(student.id);
                    const hasQuestion = questionHands.has(student.id);
                    const playback =
                      voiceCall?.playback?.studentId === student.id
                        ? voiceCall.playback.phase
                        : undefined;
                    const rosterPhase = voiceCall?.students?.[student.id];
                    const speaking = playback === 'playing';
                    let label = voiceCall
                      ? studentVoicePhases[rosterPhase ?? 'connecting']
                      : '在听你讲课';
                    if (speaking) label = '正在发言';
                    else if (playback === 'holding') label = '正在听老师说…';
                    else if (playback === 'preparing' || rosterPhase === 'thinking')
                      label = '正在组织回答…';
                    else if (voiceCall?.callingStudentId === student.id)
                      label = '已点名，正在准备…';
                    else if (!voiceCall && activeSpeaker === student.id) label = '正在作答';
                    else if (raised) label = hasQuestion ? '举手 · 有疑问' : '举手 · 想说说看';
                    return (
                      <button
                        key={student.id}
                        className={styles.student}
                        disabled={
                          !canWrite ||
                          responseBlocked ||
                          saving ||
                          voiceCall?.phase === 'connecting' ||
                          voiceCall?.phase === 'closing'
                        }
                        aria-label={`点名${student.name}`}
                        aria-describedby={`student-status-${student.id}`}
                        aria-busy={
                          voiceCall?.callingStudentId === student.id ||
                          rosterPhase === 'thinking' ||
                          playback === 'preparing'
                        }
                        data-hand={raised}
                        data-speaking={speaking}
                        onClick={() => callStudent(student.id)}
                      >
                        <span className={styles.studentAvatarSlot}>
                          <StudentAvatar student={student} className={styles.studentAvatar} />
                          {hasQuestion && (
                            <span
                              className={styles.questionBadge}
                              title="有疑问"
                              aria-hidden="true"
                            >
                              ?
                            </span>
                          )}
                        </span>
                        <strong>{student.name}</strong>
                        <small id={`student-status-${student.id}`}>
                          {label}
                          {hasQuestion && label !== '举手 · 有疑问' && ' · 有疑问'}
                          {speaking && (
                            <span className={styles.speechWave} aria-hidden="true">
                              <i />
                              <i />
                              <i />
                            </span>
                          )}
                        </small>
                        {raised && <Hand size={20} className={styles.hand} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            <p className={styles.studentHint}>
              {thinking ? '学生正在思考…' : '点击学生点名 · 教师随时可收回发言'}
            </p>
          </section>
        </section>
        {!compact && <ClassroomTranscript detail={detail} controller={controller} />}
      </div>
      <footer className={styles.footer}>
        {voiceCall && (
          <section className={styles.voiceCall} aria-label="全班实时通话">
            <div className={styles.voiceCallHeader}>
              <Phone size={16} />
              <strong>
                全班实时通话 ·{' '}
                {
                  Object.values(voiceCall.students ?? {}).filter(
                    (phase) => phase !== 'connecting' && phase !== 'error',
                  ).length
                }
                /{classConfig.students.length} 人在线
              </strong>
              <span role="status">
                {voiceCall.microphoneMuted && voiceCall.phase !== 'closing' && '麦克风已静音 · '}
                {voiceCall.microphoneMuted && ['ready', 'listening'].includes(voiceCall.phase)
                  ? '全班保持连接'
                  : voicePhases[voiceCall.phase]}
                {voiceCall.closeReason && `：${voiceCall.closeReason}`}
              </span>
              <small className={styles.participationStatus} data-state={voiceCall.understanding}>
                {voiceCall.understanding === 'unavailable'
                  ? '主动提问判断暂不可用，仍可点名'
                  : voiceCall.understanding === 'ready'
                    ? '学生可主动提问'
                    : '正在准备学生主动提问'}
              </small>
            </div>
            {classConfig.students
              .filter((student) => voiceCall.students?.[student.id] === 'error')
              .map((student) => (
                <button
                  type="button"
                  key={student.id}
                  onClick={() => retryVoiceStudent(student.id)}
                >
                  重连{student.name}
                </button>
              ))}
            {voiceCall.teacherCaption && <p>教师 · {voiceCall.teacherCaption}</p>}
            {voiceCall.studentCaption && (
              <p>
                {classConfig.students.find((student) => student.id === voiceCall.studentId)?.name ??
                  '学生'}{' '}
                · {voiceCall.studentCaption}
              </p>
            )}
          </section>
        )}
        <div
          className={styles.composer}
          data-live={!!voiceCall}
          id="classroom-text-supplement"
          hidden={voiceConfigured && !textOpen && !speech.trim()}
        >
          <textarea
            aria-label="教师课堂发言"
            value={speech}
            disabled={!canWrite}
            maxLength={10000}
            placeholder={
              voiceCall
                ? '补充讲解或问题，发送后保持全班通话。Ctrl + Enter 发送。'
                : '输入讲解或问题。Ctrl + Enter 发送。'
            }
            onChange={(e) => setSpeech(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey))
                void submit();
            }}
          />
          <div className={styles.composerActions}>
            <div className={styles.intentTabs} role="group" aria-label="发言方式">
              {(
                [
                  ['explain', '讲解'],
                  ['question', '全班提问'],
                  ['check', '理解检查'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  disabled={!canWrite || saving}
                  aria-pressed={intent === value}
                  onClick={() => setIntent(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {!voiceCall && (
              <button
                aria-pressed={audioEnabled}
                onClick={() => setAudioEnabled(!audioEnabled)}
                title="只控制文字回答的朗读，不影响实时通话声音"
              >
                {audioEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}文字回答朗读
                {audioEnabled ? '开' : '关'}
              </button>
            )}
            <button
              className={styles.primary}
              disabled={
                !canWrite ||
                responseBlocked ||
                saving ||
                !speech.trim() ||
                voiceCall?.phase === 'connecting' ||
                voiceCall?.phase === 'closing'
              }
              onClick={() => void submit()}
            >
              <Send size={16} />
              发送
            </button>
          </div>
        </div>
        <div className={styles.footerActions}>
          <small>
            {session.status === 'ready' && voiceConfigured
              ? '开始后自动开启麦克风并连接全班，语音发送至百炼。学生有疑问可主动提问。'
              : voiceCall
                ? '点头像邀请学生发言 · 学生有疑问可在停顿时主动提问'
                : audioBusy
                  ? '正在准备或播放学生语音；教师控制仍可使用'
                  : thinking
                    ? '正在生成学生反应；教师控制仍可使用'
                    : 'Ctrl + Enter 发送 · 文字与语音转写使用同一轮课堂'}
          </small>
          {voiceCall && (
            <button
              type="button"
              aria-pressed={voiceCall.microphoneMuted ?? false}
              disabled={voiceCall.phase === 'connecting' || voiceCall.phase === 'closing' || saving}
              onClick={toggleMicrophone}
            >
              {voiceCall.microphoneMuted ? <MicOff size={16} /> : <Mic size={16} />}
              {voiceCall.microphoneMuted ? '开启麦克风' : '静音麦克风'}
            </button>
          )}
          {voiceConfigured && canWrite && !voiceCall && (
            <button type="button" disabled={!canWrite || saving} onClick={() => startClassVoice()}>
              <Phone size={16} /> 重连语音
            </button>
          )}
          {voiceConfigured && session.status !== 'ended' && (
            <button
              type="button"
              aria-expanded={textOpen || !!speech.trim()}
              aria-controls="classroom-text-supplement"
              onClick={() => setTextOpen((open) => !open)}
            >
              补充文字
            </button>
          )}
          {session.status === 'ready' && (
            <button
              className={styles.primary}
              disabled={saving || !voiceStatusLoaded}
              onClick={() => void control('start')}
            >
              <Play size={16} />
              开始课堂
            </button>
          )}

          {!recover && session.status === 'running' && (
            <>
              <button
                disabled={
                  saving ||
                  (voiceCall
                    ? !['thinking', 'speaking', 'holding'].includes(voiceCall.phase)
                    : !thinking && !activeSpeaker)
                }
                onClick={() => void control('interrupt')}
              >
                <Hand size={16} />
                收回发言
              </button>
              <button disabled={saving} onClick={() => void control('pause')}>
                <Pause size={16} />
                暂停
              </button>
            </>
          )}
          {session.status === 'paused' && (
            <button
              className={styles.primary}
              disabled={saving || !voiceStatusLoaded}
              onClick={() => void control('resume')}
            >
              <Play size={16} />
              继续课堂
            </button>
          )}
          {session.status !== 'ended' && session.status !== 'ready' && (
            <button className={styles.danger} disabled={saving} onClick={() => setEnding(true)}>
              <Square size={15} />
              结束课堂
            </button>
          )}
          {session.status === 'ended' && (
            <button
              className={styles.primary}
              onClick={() => window.location.assign(recordsHref(session.projectId, sessionId))}
            >
              查看本轮记录
            </button>
          )}
        </div>
      </footer>
      {recover && (
        <div className={styles.overlay}>
          <div className={styles.dialog} role="dialog" aria-label="恢复课堂">
            <h2>恢复已保存课堂</h2>
            <p>
              这一轮保留了材料、板书和对话。先恢复到暂停，再由你决定何时继续。不会自动补讲或生成学生回答。
            </p>
            <div className={styles.dialogActions}>
              <button onClick={leave}>返回</button>
              <button
                className={styles.primary}
                disabled={saving}
                onClick={() => void control('recover')}
              >
                恢复至暂停
              </button>
            </div>
          </div>
        </div>
      )}
      {ending && (
        <div className={styles.overlay}>
          <div className={styles.dialog} role="dialog" aria-label="结束本轮课堂">
            <h2>结束这一轮试讲？</h2>
            <p>
              已发生的课堂记录将封存。返回页面不需要结束课堂；结束后可查看记录并开启新轮次。
              {speech.trim() ? '当前还有未提交的讲解，请先返回课堂提交或清空。' : ''}
            </p>
            {controller.voiceUnconfirmed && (
              <p className={styles.dialogAlert} role="alert">
                上一段实时语音记录可能未完整保存；继续点击「确认结束」将封存当前已保存的课堂记录。
              </p>
            )}
            {controller.displayPending > 0 && !controller.displayError && (
              <p className={styles.dialogAlert} role="status">
                当前有 {controller.displayPending} 条放映记录正在同步，结束前会尝试保存。
              </p>
            )}
            {controller.displayError && (
              <p className={styles.dialogAlert} role="alert">
                放映记录暂未同步（{controller.displayError}）；仍可点击「确认结束」封存已保存记录，或返回课堂重试同步。
              </p>
            )}
            {error && (
              <p className={styles.dialogAlert} role="alert">
                {error}
              </p>
            )}
            <div className={styles.dialogActions}>
              <button onClick={() => setEnding(false)}>继续课堂</button>
              <button
                className={styles.danger}
                disabled={!canConfirmEndSession({ saving, speech })}
                onClick={() => void control('end')}
              >
                {saving ? '正在结束…' : '确认结束'}
              </button>
            </div>
          </div>
        </div>
      )}
      {thinking && (
        <span aria-live="polite" className="sr-only">
          <Loader2 />
          学生正在思考
        </span>
      )}
      <Dialog open={compact && chatOpen} onOpenChange={setChatOpen}>
        <DialogContent className={styles.transcriptDialog}>
          <DialogTitle>课堂对话</DialogTitle>
          <DialogDescription>查看已公开的课堂记录，关闭后继续授课。</DialogDescription>
          <ClassroomTranscript detail={detail} controller={controller} />
        </DialogContent>
      </Dialog>
      <TrainingSettings
        open={settings}
        onOpenChange={setSettings}
        initialSection={settingsSection}
      />
    </main>
  );
}
