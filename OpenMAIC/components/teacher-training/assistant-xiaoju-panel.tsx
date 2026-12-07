'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, Check, ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import type { AssistanceMode, SessionStatus } from '@/lib/teacher-training/contracts';
import {
  assistantCategoryLabels,
  type AssistantHint,
  type AssistantHintsView,
} from '@/lib/teacher-training/assistant-coach-contracts';
import { trainingApi } from '@/lib/teacher-training/client';
import styles from './classroom.module.css';

const EMPTY_VIEW: AssistantHintsView = {
  revision: 0,
  processedSeq: 0,
  desiredSeq: 0,
  pending: false,
  analyzing: false,
  failed: false,
  hints: [],
};

export function AssistantXiaojuPanel({
  sessionId,
  status,
  assistance,
  teacherActivitySeq,
  onOpenRecords,
}: {
  sessionId: string;
  status: SessionStatus;
  assistance: AssistanceMode;
  teacherActivitySeq: number;
  onOpenRecords?: () => void;
}) {
  const [view, setView] = useState<AssistantHintsView>(EMPTY_VIEW);
  const [muted, setMuted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [popping, setPopping] = useState(false);
  const [dismissingId, setDismissingId] = useState('');
  const latestHintIdRef = useRef('');
  const triggeringRef = useRef(false);
  const mountedRef = useRef(true);

  const loadHints = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await trainingApi<AssistantHintsView>(
          `sessions/${sessionId}/assistant-hints`,
          undefined,
          { signal, timeoutMs: 10_000 },
        );
        if (!mountedRef.current || signal?.aborted) return null;
        setView(next);
        return next;
      } catch {
        return null;
      }
    },
    [sessionId],
  );

  const triggerCheck = useCallback(async () => {
    if (triggeringRef.current || status !== 'running') return;
    triggeringRef.current = true;
    try {
      const next = await trainingApi<AssistantHintsView>(
        `sessions/${sessionId}/assistant-hints`,
        {},
        { method: 'POST', model: true, timeoutMs: 20_000 },
      );
      if (mountedRef.current) setView(next);
    } catch {
      // Silent fallback: never interrupt live teaching when model credentials are absent.
    } finally {
      triggeringRef.current = false;
    }
  }, [sessionId, status]);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadHints(controller.signal);
    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [loadHints, teacherActivitySeq, status]);

  // Light 2-second polling only while running and awaiting assistant check results.
  const needsPoll =
    status === 'running' &&
    (view.pending || view.analyzing || teacherActivitySeq > view.processedSeq);

  useEffect(() => {
    if (!needsPoll) return;
    let active = true;
    const kick = window.setTimeout(() => {
      if (active && !view.analyzing && (view.pending || teacherActivitySeq > view.processedSeq)) {
        void triggerCheck();
      }
    }, 1200);
    const poll = window.setInterval(() => {
      if (active) void loadHints();
    }, 2000);
    return () => {
      active = false;
      window.clearTimeout(kick);
      window.clearInterval(poll);
    };
  }, [
    needsPoll,
    view.analyzing,
    view.pending,
    view.processedSeq,
    teacherActivitySeq,
    loadHints,
    triggerCheck,
  ]);

  const unreadHints = useMemo(
    () => view.hints.filter((hint) => !hint.dismissedAt),
    [view.hints],
  );
  const latestUnread = unreadHints.at(-1);
  const liveBubblesEnabled = assistance === 'coached' && !muted && status !== 'ended';

  useEffect(() => {
    const id = latestUnread?.id ?? '';
    if (id && id !== latestHintIdRef.current && liveBubblesEnabled) {
      latestHintIdRef.current = id;
      setPopping(true);
      const timer = window.setTimeout(() => setPopping(false), 520);
      return () => window.clearTimeout(timer);
    }
    if (!id) latestHintIdRef.current = '';
  }, [latestUnread?.id, liveBubblesEnabled]);

  async function dismissHint(hint: AssistantHint) {
    setDismissingId(hint.id);
    setView((previous) => ({
      ...previous,
      hints: previous.hints.map((entry) =>
        entry.id === hint.id ? { ...entry, dismissedAt: new Date().toISOString() } : entry,
      ),
    }));
    try {
      const next = await trainingApi<AssistantHintsView>(
        `sessions/${sessionId}/assistant-hints`,
        { hintId: hint.id },
        { method: 'PATCH', timeoutMs: 10_000 },
      );
      if (mountedRef.current) setView(next);
    } catch {
      // Keep local dismissal for current view even on transient error.
    } finally {
      if (mountedRef.current) setDismissingId('');
    }
  }

  let statusText = '正在旁听';
  if (status === 'ready') statusText = '准备旁听';
  else if (status === 'paused' || status === 'interrupted') statusText = '已暂停记录';
  else if (status === 'ended')
    statusText = view.hints.length ? `已记 ${view.hints.length} 条 · 可复盘` : '本轮旁听完成';
  else if (assistance === 'independent' || muted) statusText = '正在旁听 · 课中静默';
  else if (latestUnread) statusText = `发现 ${unreadHints.length} 条核对提醒`;
  else if (view.analyzing || (view.pending && !view.failed)) statusText = '正在核对…';

  const cardTone =
    liveBubblesEnabled && latestUnread ? latestUnread.category : 'idle';
  const showHistoryButton =
    view.hints.length > 0 && (assistance === 'coached' || status === 'ended');

  return (
    <aside className={styles.assistantPanel} aria-label="AI 助教小矩">
      <div className={styles.assistantHeader}>
        <span className={styles.assistantTitle}>AI 助教</span>
        <div className={styles.assistantHeaderActions}>
          {showHistoryButton && (
            <button
              type="button"
              className={styles.assistantChipBtn}
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((open) => !open)}
            >
              提醒 · {view.hints.length}
              {historyOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          {assistance === 'coached' && status !== 'ended' && (
            <button
              type="button"
              className={styles.assistantIconBtn}
              aria-pressed={muted}
              aria-label={muted ? '恢复小矩课中提醒' : '暂停小矩课中提醒'}
              title={muted ? '恢复小矩课中提醒' : '暂停小矩课中提醒'}
              onClick={() => setMuted((value) => !value)}
            >
              {muted ? <BellOff size={13} /> : <Bell size={13} />}
            </button>
          )}
        </div>
      </div>

      <div
        className={styles.assistantCard}
        data-tone={cardTone}
        data-listening={status === 'running'}
        data-has-bubble={Boolean(liveBubblesEnabled && latestUnread && !historyOpen)}
      >
        <div
          className={styles.assistantAvatarWrap}
          data-listening={status === 'running'}
          data-pop={popping}
        >
          <img
            src="/avatars/assistant-xiaoju.png"
            alt="AI 助教小矩"
            width={92}
            height={110}
            className={styles.assistantAvatar}
          />
        </div>
        <div className={styles.assistantMeta}>
          <strong>AI 助教 · 小矩</strong>
          <small>
            <i
              className={styles.assistantDot}
              data-active={status === 'running'}
              data-tone={cardTone}
              aria-hidden="true"
            />
            {statusText}
          </small>
          {status === 'running' && assistance === 'coached' && !muted && !latestUnread && (
            <span className={styles.assistantSubHint}>实时留意口误与思路引导</span>
          )}
        </div>
      </div>

      {liveBubblesEnabled && latestUnread && !historyOpen && (
        <div
          className={styles.assistantBubble}
          data-category={latestUnread.category}
          role="status"
          aria-live="polite"
        >
          <div className={styles.assistantBubbleTop}>
            <span className={styles.assistantBadge} data-category={latestUnread.category}>
              <Sparkles size={11} aria-hidden="true" />
              {assistantCategoryLabels[latestUnread.category]}
            </span>
            <button
              type="button"
              className={styles.assistantDismissBtn}
              disabled={dismissingId === latestUnread.id}
              onClick={() => void dismissHint(latestUnread)}
            >
              <Check size={12} />
              知道了
            </button>
          </div>
          <strong className={styles.assistantBubbleTitle}>{latestUnread.title}</strong>
          <p className={styles.assistantBubbleDetail}>{latestUnread.detail}</p>
          <p className={styles.assistantBubbleSuggestion}>建议：{latestUnread.suggestion}</p>
        </div>
      )}

      {historyOpen && view.hints.length > 0 && (
        <div className={styles.assistantHistory} aria-label="小矩提醒记录">
          {[...view.hints].reverse().map((hint) => (
            <article
              key={hint.id}
              className={styles.assistantHistoryItem}
              data-category={hint.category}
              data-dismissed={Boolean(hint.dismissedAt)}
            >
              <div className={styles.assistantBubbleTop}>
                <span className={styles.assistantBadge} data-category={hint.category}>
                  {assistantCategoryLabels[hint.category]}
                </span>
                {!hint.dismissedAt && status !== 'ended' && (
                  <button
                    type="button"
                    className={styles.assistantDismissBtn}
                    disabled={dismissingId === hint.id}
                    onClick={() => void dismissHint(hint)}
                  >
                    知道了
                  </button>
                )}
              </div>
              <strong className={styles.assistantBubbleTitle}>{hint.title}</strong>
              <p className={styles.assistantBubbleDetail}>{hint.detail}</p>
              <p className={styles.assistantBubbleSuggestion}>建议：{hint.suggestion}</p>
            </article>
          ))}
        </div>
      )}

      {status === 'ended' && onOpenRecords && (
        <button
          type="button"
          className={styles.assistantReviewLink}
          onClick={onOpenRecords}
        >
          前往复盘查看完整记录
        </button>
      )}
    </aside>
  );
}
