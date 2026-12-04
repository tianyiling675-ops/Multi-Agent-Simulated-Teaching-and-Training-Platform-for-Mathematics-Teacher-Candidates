'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { trainingApi } from '@/lib/teacher-training/client';
import type { ReviewReport, ReviewReportView } from '@/lib/teacher-training/report-contracts';

export function useReviewReport(sessionId: string) {
  const [view, setView] = useState<ReviewReportView>({
    report: null,
    generating: false,
    stale: false,
  });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const pending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const reload = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await trainingApi<ReviewReportView>(
          `sessions/${sessionId}/report`,
          undefined,
          { signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        setView(next);
        setError(next.error ?? '');
        if (next.generating) timer = setTimeout(() => void read(), 3000);
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    reload.current = read;
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
      reload.current = null;
    };
  }, [sessionId]);
  const generate = useCallback(async () => {
    if (pending.current || controller.current?.signal.aborted) return;
    pending.current = true;
    setError('');
    setView((previous) => ({ ...previous, generating: true }));
    try {
      const report = await trainingApi<ReviewReport>(
        `sessions/${sessionId}/report`,
        { clientRequestId: crypto.randomUUID() },
        {
          model: true,
          signal: controller.current?.signal,
          timeoutMs: 250_000,
        },
      );
      if (!controller.current?.signal.aborted) setView({ report, generating: false, stale: false });
    } catch (cause) {
      if (!controller.current?.signal.aborted) {
        setError((cause as Error).message);
        setView((previous) => ({ ...previous, generating: false }));
        // Recover a saved response after a dropped connection, or follow another tab's job.
        await reload.current?.();
      }
    } finally {
      pending.current = false;
    }
  }, [sessionId]);
  return {
    ...view,
    loading,
    error,
    generate,
    refresh: async () => {
      await reload.current?.();
    },
  };
}
