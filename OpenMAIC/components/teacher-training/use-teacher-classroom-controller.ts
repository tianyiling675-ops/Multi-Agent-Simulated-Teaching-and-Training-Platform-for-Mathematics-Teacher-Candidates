'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionDetail, ClassroomEvent } from '@/lib/teacher-training/contracts';
import { trainingApi, trainingSentenceStream } from '@/lib/teacher-training/client';
import { useSettingsStore } from '@/lib/store/settings';
import type { SettingsSection } from '@/lib/types/settings';
import { prefetchSentences } from '@/lib/teacher-training/sentence-pipeline';
import {
  createStudentSpeechPlayer,
  studentSpeechOptions,
} from '@/lib/teacher-training/student-speech';
import {
  openTeacherVoice,
  type VoiceStatus,
  type VoiceTicket,
} from '@/lib/teacher-training/voice-client';
import { stepCount, type DisplayState } from '@/lib/teacher-training/playback';
import {
  hasUnpaintedSlideDisplay,
  shouldAllowUnconfirmedVoiceEnd,
} from '@/lib/teacher-training/classroom-guards';

type DisplayWrite = { id: string; payload: Record<string, unknown>; display: DisplayState };

export function useTeacherClassroomController(sessionId: string) {
  const [detail, setDetail] = useState<SessionDetail>();
  const [localDisplay, setLocalDisplay] = useState<DisplayState>();
  const [displayPending, setDisplayPending] = useState(0);
  const [displayError, setDisplayError] = useState('');
  const displayWrites = useRef<DisplayWrite[]>([]);
  const displayFlush = useRef<Promise<void> | null>(null);
  const displayToken = useRef(0);
  const paintedToken = useRef(-1);
  const [paintedTokenState, setPaintedTokenState] = useState(-1);
  const journalLoaded = useRef(false);
  const current = useRef<SessionDetail | undefined>(undefined);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [speech, setSpeech] = useState('');
  const allowLeave = useRef(false);
  const [intent, updateIntent] = useState<'explain' | 'question' | 'check'>('explain');
  const [intentSource, setIntentSource] = useState<'default' | 'teacher'>('default');
  const setIntent = (value: 'explain' | 'question' | 'check') => {
    updateIntent(value);
    setIntentSource('teacher');
  };
  const [saving, setSaving] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [recover, setRecover] = useState(false);
  const [settings, setSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('providers');
  const [ending, setEnding] = useState(false);
  const [boardDirty, setBoardDirty] = useState(false);
  const [audioEnabled, updateAudioEnabled] = useState(false);
  const audioEnabledRef = useRef(false);
  const [audioBusy, setAudioBusy] = useState(false);
  const [speechPlayer] = useState(createStudentSpeechPlayer);
  const setAudioEnabled = (enabled: boolean) => {
    if (enabled) {
      try {
        studentSpeechOptions(useSettingsStore.getState());
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : '请先配置语音合成。');
        setSettingsSection('tts');
        setSettings(true);
        return;
      }
    }
    audioEnabledRef.current = enabled;
    updateAudioEnabled(enabled);
    if (!enabled) {
      speechPlayer.cancel();
      setAudioBusy(false);
    }
  };
  const [retryTrigger, setRetryTrigger] = useState<string>();
  const [activeSpeaker, setActiveSpeaker] = useState<string>();
  const [voiceConfigured, setVoiceConfigured] = useState(false);
  const [voiceStatusLoaded, setVoiceStatusLoaded] = useState(false);
  const voiceStartWanted = useRef(false);
  const controlBusy = useRef(false);
  const [voiceCall, setVoiceCall] = useState<VoiceStatus | null>(null);
  const [voiceUnconfirmed, setVoiceUnconfirmed] = useState(false);
  const voiceConnection = useRef<ReturnType<typeof openTeacherVoice> | null>(null);
  const voiceDrain = useRef(Promise.resolve(true));
  const generation = useRef<AbortController | null>(null);
  const publication = useRef(0);
  const reactionRequests = useRef(new Map<string, string>());
  const mounted = useRef(true);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<string, { id: string; payload: Record<string, unknown> }>());
  const messages = useRef<HTMLDivElement>(null);
  const canWrite = !!detail && detail.session.status === 'running' && !recover;
  const isBoardOpen = () => !localDisplay && !!current.current?.classroom.boardOpen;
  const hasUnpaintedDisplay = () =>
    hasUnpaintedSlideDisplay({
      hasPages: !!current.current?.material.content.pages?.length,
      boardOpen: isBoardOpen(),
      displayToken: displayToken.current,
      paintedToken: paintedToken.current,
    });
  const load = useCallback(
    async (initial = false, timeoutMs?: number) => {
      const previous = current.current;
      const next: SessionDetail =
        initial || !previous
          ? await trainingApi<SessionDetail>(`sessions/${sessionId}`, undefined, { timeoutMs })
          : {
              ...previous,
              ...(await trainingApi<Pick<SessionDetail, 'session' | 'events' | 'classroom'>>(
                `sessions/${sessionId}/runtime`,
                undefined,
                { timeoutMs },
              )),
            };
      if (current.current && next.session.revision < current.current.session.revision)
        return current.current;
      if (!mounted.current) return next;
      current.current = next;
      setDetail(next);
      if (!journalLoaded.current) {
        journalLoaded.current = true;
        try {
          const saved = JSON.parse(localStorage.getItem(`training-display:${sessionId}`) ?? '[]');
          if (Array.isArray(saved)) displayWrites.current = saved;
          if (displayWrites.current.length) {
            setLocalDisplay(displayWrites.current.at(-1)!.display);
            setDisplayPending(displayWrites.current.length);
          }
        } catch {
          setDisplayError('本机待同步放映记录无法读取，请先核对课堂记录。');
        }
      }
      if (initial)
        setRecover(next.session.status === 'running' || next.session.status === 'interrupted');
      return next;
    },
    [sessionId],
  );
  const stopLocal = useCallback(() => {
    publication.current++;
    generation.current?.abort();
    generation.current = null;
    speechPlayer.cancel();
    setAudioBusy(false);
    setThinking(false);
    setActiveSpeaker(undefined);
  }, [speechPlayer]);
  const stopVoice = useCallback(
    (options?: { allowUnconfirmed?: boolean }) => {
      const connection = voiceConnection.current;
      if (connection) {
        voiceConnection.current = null;
        voiceDrain.current = connection
          .stop()
          .then(async () => {
            if (mounted.current) {
              setVoiceUnconfirmed(false);
              await load(false, 3_000).catch(() => {});
            }
            return true;
          })
          .catch((cause) => {
            if (mounted.current) {
              setVoiceUnconfirmed(true);
              setError(cause instanceof Error ? cause.message : '通话记录未确认保存。');
            }
            return false;
          });
        if (mounted.current) setVoiceCall(null);
      }
      return voiceDrain.current.then((saved) => {
        if (saved) return true;
        if (options?.allowUnconfirmed) return true;
        if (mounted.current)
          setError(
            (previous) => previous || '上一课堂通话记录尚未确认保存，请先检查记录后再操作。',
          );
        return false;
      });
    },
    [load],
  );
  const clearVoiceUnconfirmed = useCallback(async () => {
    if (voiceConnection.current) return;
    await load(false, 5_000).catch(() => {});
    if (!mounted.current) return;
    voiceDrain.current = Promise.resolve(true);
    setVoiceUnconfirmed(false);
    setError('');
  }, [load]);
  useEffect(() => {
    mounted.current = true;
    void load(true).catch((e) => setError(e.message));
    const status = new AbortController();
    void trainingApi<{ configured: boolean }>('voice-status', undefined, {
      signal: status.signal,
      timeoutMs: 5000,
    })
      .then((result) => {
        if (!status.signal.aborted) setVoiceConfigured(result.configured);
      })
      .catch(() => {})
      .finally(() => {
        if (!status.signal.aborted) setVoiceStatusLoaded(true);
      });
    const publicationRef = publication;
    return () => {
      mounted.current = false;
      status.abort();
      void stopVoice();
      generation.current?.abort();
      publicationRef.current++;
      speechPlayer.cancel();
    };
  }, [load, speechPlayer, stopVoice]);
  const follow = useRef(true);
  const [newMessages, setNewMessages] = useState(false);
  const onTranscriptScroll = () => {
    const el = messages.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (follow.current) setNewMessages(false);
  };
  const scrollToLatest = useCallback(() => {
    follow.current = true;
    messages.current?.scrollTo({ top: messages.current.scrollHeight, behavior: 'smooth' });
    setNewMessages(false);
  }, []);
  const attachTranscript = useCallback((node: HTMLDivElement | null) => {
    messages.current = node;
    if (node && follow.current) node.scrollTop = node.scrollHeight;
  }, []);
  useEffect(() => {
    if (follow.current)
      messages.current?.scrollTo({ top: messages.current.scrollHeight, behavior: 'smooth' });
    else setNewMessages(true);
  }, [detail?.events.length]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (!allowLeave.current && (speech.trim() || boardDirty || saving || displayPending)) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [speech, boardDirty, saving, displayPending]);

  function persistDisplayJournal() {
    setDisplayPending(displayWrites.current.length);
    localStorage.setItem(`training-display:${sessionId}`, JSON.stringify(displayWrites.current));
  }
  function flushDisplayWrites(): Promise<void> {
    if (displayFlush.current) return displayFlush.current;
    const task = (async () => {
      while (displayWrites.current.length) {
        const entry = displayWrites.current[0];
        const response = await trainingApi<Pick<SessionDetail, 'session' | 'events' | 'classroom'>>(
          `sessions/${sessionId}/events`,
          { ...entry.payload, clientEventId: entry.id },
        );
        if (current.current && response.session.revision >= current.current.session.revision) {
          current.current = { ...current.current, ...response };
          setDetail(current.current);
        }
        displayWrites.current.shift();
        persistDisplayJournal();
      }
      setDisplayError('');
      // A newer click may still be waiting for the slide to finish painting.
      if (paintedToken.current === displayToken.current)
        voiceConnection.current?.setDisplayPending(false);
      voiceConnection.current?.refresh();
    })();
    displayFlush.current = task;
    void task
      .catch((cause) =>
        setDisplayError(cause instanceof Error ? cause.message : '放映记录尚未同步'),
      )
      .finally(() => {
        displayFlush.current = null;
      });
    return task;
  }
  function showDisplay(display: DisplayState) {
    if (!canWrite) return;
    displayToken.current++;
    stopLocal();
    const previous = localDisplay ?? current.current?.classroom.display;
    const additive =
      previous?.pageId === display.pageId &&
      !previous.full &&
      (display.full || display.step >= previous.step);
    voiceConnection.current?.setDisplayPending(true, !!additive);
    setLocalDisplay(display);
    setDetail((previous) =>
      previous ? { ...previous, classroom: { ...previous.classroom, boardOpen: false } } : previous,
    );
    setDisplayError('');
  }
  function displayPainted(display: DisplayState, token: number) {
    if (!canWrite || token !== displayToken.current || paintedToken.current === token) return;
    paintedToken.current = token;
    setPaintedTokenState(token);
    const seq =
      Math.max(
        current.current?.classroom.display?.seq ?? 0,
        ...displayWrites.current.map((w) => Number(w.payload.displaySeq)),
      ) + 1;
    displayWrites.current.push({
      id: crypto.randomUUID(),
      display,
      payload: {
        type: 'page_exposure',
        pageId: display.pageId,
        step: display.step,
        ...(display.full !== undefined ? { full: display.full } : {}),
        displaySeq: seq,
        expectedRevision: current.current?.session.revision ?? 0,
        displayedAt: new Date().toISOString(),
      },
    });
    try {
      persistDisplayJournal();
    } catch {
      setDisplayError('本机存储不可用，请保持页面打开直至同步完成。');
    }
    void flushDisplayWrites().catch(() => {});
  }
  useEffect(() => {
    const retry = () => {
      if (current.current?.session.status === 'running' && displayWrites.current.length)
        void flushDisplayWrites().catch(() => {});
    };
    window.addEventListener('online', retry);
    const timer = setInterval(retry, 4000);
    return () => {
      window.removeEventListener('online', retry);
      clearInterval(timer);
    };
  }, [sessionId]);

  // Serialize short writes, never hold this queue while a model is thinking.
  function mutate(path: 'commands' | 'events', body: Record<string, unknown>) {
    const action = async () => {
      if (!current.current) throw new Error('课堂尚未加载');
      setSaving(true);
      setError('');
      const signature = JSON.stringify({ path, body });
      let operation = pending.current.get(signature);
      if (!operation) {
        operation = {
          id: crypto.randomUUID(),
          payload: { ...body, expectedRevision: current.current.session.revision },
        };
        pending.current.set(signature, operation);
      }
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await trainingApi<
              { event: ClassroomEvent } & Partial<
                Pick<SessionDetail, 'session' | 'events' | 'classroom'>
              >
            >(`sessions/${sessionId}/${path}`, {
              ...operation.payload,
              clientEventId: operation.id,
            });
            pending.current.delete(signature);
            // The write is committed. A failed read must not turn it into a retryable write.
            if (response.session && response.events && response.classroom && current.current) {
              const next: SessionDetail = {
                ...current.current,
                session: response.session,
                events: response.events,
                classroom: response.classroom,
              };
              if (next.session.revision >= current.current.session.revision) {
                current.current = next;
                setDetail(next);
              }
            } else
              await load().catch(() => {
                setNotice('操作已保存，课堂显示暂未刷新；请刷新页面查看最新记录。');
              });
            return response.event;
          } catch (e) {
            const err = e as Error & { code?: string };
            if (err.code !== 'VERSION_CONFLICT') throw e;
            pending.current.delete(signature);
            const latest = await load();
            if ((path !== 'commands' && !voiceConnection.current) || attempt === 2) throw e;
            operation = {
              id: crypto.randomUUID(),
              payload: { ...body, expectedRevision: latest.session.revision },
            };
            pending.current.set(signature, operation);
          }
        }
        throw new Error('课堂状态持续更新，请重试控制操作。');
      } catch (e) {
        setError(e instanceof Error ? e.message : '操作失败');
        throw e;
      } finally {
        setSaving(false);
      }
    };
    const task = queue.current.catch(() => {}).then(action);
    queue.current = task;
    return task;
  }

  async function react(triggerId: string) {
    generation.current?.abort();
    const controller = new AbortController();
    generation.current = controller;
    const token = ++publication.current;
    setThinking(true);
    setRetryTrigger(undefined);
    setError('');
    let requestId = reactionRequests.current.get(triggerId);
    if (!requestId) {
      requestId = crypto.randomUUID();
      reactionRequests.current.set(triggerId, requestId);
    }
    try {
      const packets = trainingSentenceStream(
        `sessions/${sessionId}/react-stream`,
        { triggerId, clientRequestId: requestId },
        controller.signal,
      );
      async function* sentences() {
        for await (const packet of packets) {
          if (token !== publication.current) return;
          if (packet.type === 'turn' && !packet.studentId) {
            await load();
            setNotice(
              packet.hands?.length
                ? '有学生举手。点击学生邀请发言。'
                : '暂时没有学生举手，可以继续讲解或点名。',
            );
          }
          if (packet.type === 'sentence' && packet.displayText && packet.studentId) {
            void load().catch(() => {});
            yield { text: packet.displayText, studentId: packet.studentId };
          }
        }
      }
      const prepared = prefetchSentences(
        sentences(),
        async (sentence, signal) => ({
          ...sentence,
          audio: audioEnabledRef.current
            ? await speechPlayer.prepare(
                sentence.text,
                studentSpeechOptions(useSettingsStore.getState()),
                signal,
              )
            : null,
        }),
        controller.signal,
      );
      for await (const sentence of prepared) {
        if (token !== publication.current || controller.signal.aborted) return;
        setThinking(false);
        if (sentence.audio && audioEnabledRef.current) {
          setActiveSpeaker(sentence.studentId);
          setAudioBusy(true);
          try {
            await speechPlayer.play(sentence.audio, controller.signal);
          } finally {
            if (token === publication.current) {
              setAudioBusy(false);
              setActiveSpeaker(undefined);
            }
          }
        }
      }
      await load();
    } catch (e) {
      if (!controller.signal.aborted && token === publication.current) {
        if (
          ['STUDENT_GENERATION_FAILED', 'MODEL_OUTPUT_INVALID', 'TURN_FAILED'].includes(
            (e as { code?: string }).code ?? '',
          )
        )
          reactionRequests.current.delete(triggerId);
        setError(e instanceof Error ? e.message : '学生回应失败');
        setRetryTrigger(triggerId);
      }
    } finally {
      if (token === publication.current) setThinking(false);
    }
  }
  async function control(command: string, studentId?: string) {
    if (command === 'interrupt' && voiceConnection.current) {
      voiceConnection.current.interrupt();
      setNotice('已收回学生发言，课堂连接保持。');
      return;
    }
    if (controlBusy.current) return;
    controlBusy.current = true;
    setSaving(true);
    voiceStartWanted.current = command === 'start' || command === 'resume';
    stopLocal();
    const allowUnconfirmed = shouldAllowUnconfirmedVoiceEnd(command, !!voiceConnection.current);
    if (!(await stopVoice({ allowUnconfirmed }))) {
      controlBusy.current = false;
      setSaving(false);
      return;
    }
    if (
      command === 'end' &&
      current.current?.session.status === 'running' &&
      displayWrites.current.length
    ) {
      await flushDisplayWrites().catch(() => {});
    }
    let acceptStart: (() => void) | undefined;
    let rejectStart: ((error: Error) => void) | undefined;
    if (voiceStartWanted.current && voiceConfigured) {
      const running = new Promise<void>((resolve, reject) => {
        acceptStart = resolve;
        rejectStart = reject;
      });
      // Ask for media in the start/resume gesture, before awaiting the server write.
      startClassVoice(running);
    }
    try {
      const event = await mutate('commands', {
        command,
        ...(studentId ? { studentId } : {}),
        ...(command === 'end' ? { confirmed: true } : {}),
      });
      if (command === 'end' || command === 'recover') {
        voiceDrain.current = Promise.resolve(true);
        setVoiceUnconfirmed(false);
      }
      if (command === 'end') {
        displayWrites.current = [];
        setDisplayPending(0);
        setDisplayError('');
        try {
          localStorage.removeItem(`training-display:${sessionId}`);
        } catch {
          /* ignore storage cleanup errors */
        }
      }
      setRecover(false);
      setEnding(false);
      setNotice('');
      setRetryTrigger(undefined);
      acceptStart?.();
      if (command === 'call_on') void react(event.id);
    } catch (cause) {
      voiceStartWanted.current = false;
      rejectStart?.(cause instanceof Error ? cause : new Error('课堂未能开始。'));
      /* mutate displays the actionable error */
    } finally {
      controlBusy.current = false;
      setSaving(false);
    }
  }

  function startClassVoice(running?: Promise<void>) {
    if ((!running && (!canWrite || saving)) || voiceConnection.current) return;
    voiceStartWanted.current = false;
    // Observe rejection even if microphone authorization itself fails first.
    if (running) void running.catch(() => {});
    const draining = voiceDrain.current;
    stopLocal();
    setError('');
    setNotice('');
    setRetryTrigger(undefined);
    const roomId = crypto.randomUUID();
    const release = async () => {
      await trainingApi(
        `sessions/${sessionId}/classroom-voice-release`,
        { roomId },
        { timeoutMs: 4000 },
      ).catch(() => {});
    };
    try {
      const connection = openTeacherVoice(
        async (signal) => {
          if (running) await running;
          if (!(await draining))
            throw new Error('上一课堂连接未确认保存，请先检查记录并恢复课堂。');
          signal.throwIfAborted();
          const ticket = await trainingApi<VoiceTicket>(
            `sessions/${sessionId}/classroom-voice-ticket`,
            { clientRequestId: roomId, participation: 'proactive' },
            { signal, timeoutMs: 10000 },
          );
          if (signal.aborted) {
            await release();
            signal.throwIfAborted();
          }
          return ticket;
        },
        {
          update: (status) => {
            if (voiceConnection.current !== connection) return;
            setVoiceCall((previous) => previous && { ...previous, ...status });
          },
          saved: () => {
            void load().catch(() => {});
          },
          notice: setNotice,
          closed: (message, result) => {
            const confirmed = result !== 'unconfirmed';
            const released = confirmed ? release() : Promise.resolve();
            if (voiceConnection.current !== connection) return;
            voiceDrain.current = Promise.resolve(confirmed);
            voiceConnection.current = null;
            setVoiceCall(null);
            setVoiceUnconfirmed(!confirmed);
            if (message) setError(message);
            void released.then(() => load()).catch(() => {});
          },
        },
        { protocol: 'classroom-v2' },
      );
      voiceConnection.current = connection;
      setVoiceCall({
        phase: 'connecting',
        teacherCaption: '',
        studentCaption: '',
        students: {},
        microphoneMuted: false,
        understanding: 'checking',
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开启全班语音。');
    }
  }

  // Capabilities may finish loading after the teacher presses Start.
  useEffect(() => {
    if (voiceStartWanted.current && canWrite && voiceConfigured && !voiceConnection.current)
      startClassVoice();
  });

  function callStudent(studentId: string) {
    if (!canWrite || saving || displayPending || displayError || hasUnpaintedDisplay()) return;
    if (voiceConnection.current) voiceConnection.current.callStudent(studentId);
    else void control('call_on', studentId);
  }

  async function submit() {
    if (
      !speech.trim() ||
      !canWrite ||
      saving ||
      displayPending ||
      displayError ||
      hasUnpaintedDisplay()
    )
      return;
    const text = speech;
    stopLocal();
    const connection = voiceConnection.current;
    if (connection) {
      const signature = JSON.stringify({ text, intent, intentSource });
      let operation = pending.current.get(signature);
      if (!operation) {
        operation = { id: crypto.randomUUID(), payload: { text, intent } };
        pending.current.set(signature, operation);
      }
      setSaving(true);
      setError('');
      try {
        await connection.submitText(text, intent, operation.id, intentSource);
        pending.current.delete(signature);
        setSpeech((value) => (value === text ? '' : value));
        await load().catch(() => {});
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '补充文字未能保存，请保留文字重试。');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!(await stopVoice())) return;
    try {
      const event = await mutate('events', {
        type: 'teacher_text',
        text,
        intent,
        intentSource,
        input: 'text',
      });
      setSpeech((value) => (value === text ? '' : value));
      void react(event.id);
    } catch {
      /* Keep teacher input intact. */
    }
  }
  async function event(body: Record<string, unknown>) {
    if (
      body.type === 'board_visibility' &&
      (displayWrites.current.length || hasUnpaintedDisplay())
    ) {
      setNotice('请先等待当前展示步骤同步完成，再切换白板。');
      return;
    }
    if (body.type === 'board_visibility') setLocalDisplay(undefined);
    stopLocal();
    setRetryTrigger(undefined);
    voiceConnection.current?.interrupt();
    await mutate('events', body);
    voiceConnection.current?.refresh();
  }
  const leave = () => {
    if (saving || displayPending) {
      setNotice('正在保存课堂，请保存完成后返回。');
      return;
    }
    if (
      (speech.trim() || boardDirty) &&
      !window.confirm('还有未提交的发言或板书，确定放弃并返回？已保存的课堂不会结束。')
    )
      return;
    const allowUnconfirmed = !voiceConnection.current && voiceUnconfirmed;
    if (
      allowUnconfirmed &&
      !window.confirm('上一段实时语音记录尚未确认完整保存，确定仍要返回？已保存的课堂不会结束。')
    )
      return;
    allowLeave.current = true;
    voiceStartWanted.current = false;
    stopLocal();
    void stopVoice({ allowUnconfirmed }).then((saved) => {
      if (saved) window.location.assign('/teacher-training');
    });
  };
  return {
    detail:
      detail && localDisplay
        ? { ...detail, classroom: { ...detail.classroom, boardOpen: false } }
        : detail,
    display:
      localDisplay ??
      detail?.classroom.display ??
      (detail?.classroom.pageId
        ? {
            pageId: detail.classroom.pageId,
            step: stepCount(
              detail.material.content.pages?.find((p) => p.id === detail.classroom.pageId)
                ?.canvas ?? ({ elements: [] } as never),
            ),
            full: true,
          }
        : undefined),
    displayToken: displayToken.current,
    displayPainting:
      canWrite &&
      hasUnpaintedSlideDisplay({
        hasPages: !!detail?.material.content.pages?.length,
        boardOpen: !localDisplay && !!detail?.classroom.boardOpen,
        displayToken: displayToken.current,
        paintedToken: paintedTokenState,
      }),
    displayPending,
    displayError,
    showDisplay,
    displayPainted,
    retryDisplay: () => void flushDisplayWrites().catch(() => {}),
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
    voiceUnconfirmed,
    clearVoiceUnconfirmed,
    callStudent,
    startClassVoice,
    stopClassVoice: stopVoice,
    retryVoiceStudent: (studentId: string) => voiceConnection.current?.retryStudent(studentId),
    interruptVoice: () => voiceConnection.current?.interrupt(),
    toggleMicrophone: () =>
      voiceConnection.current?.setMicrophoneMuted(!voiceCall?.microphoneMuted),
    react,
    control,
    submit,
    event,
    leave,
    attachTranscript,
    onTranscriptScroll,
    scrollToLatest,
    newMessages,
  };
}
