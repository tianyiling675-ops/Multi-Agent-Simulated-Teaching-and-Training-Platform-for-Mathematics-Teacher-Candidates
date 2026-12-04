import { mathToSpeech, SpeechSegmenter } from './math-speech';

export type SpeechSentence = { index: number; displayText: string; spokenText: string };

export async function* speechSentences(
  chunks: AsyncIterable<string>,
  signal: AbortSignal,
): AsyncGenerator<SpeechSentence> {
  const segmenter = new SpeechSegmenter();
  let index = 0,
    length = 0;
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    length += chunk.length;
    if (length > 6000) throw new Error('学生回答超过本轮长度限制。');
    for (const displayText of segmenter.push(chunk))
      yield { index: index++, displayText, spokenText: mathToSpeech(displayText) };
  }
  for (const displayText of segmenter.push('', true))
    yield { index: index++, displayText, spokenText: mathToSpeech(displayText) };
}

/** Prepare at most two future sentences. Consumption order is independent of completion order. */
export async function* prefetchSentences<T, R>(
  source: AsyncIterable<T>,
  prepare: (item: T, signal: AbortSignal) => Promise<R>,
  signal: AbortSignal,
): AsyncGenerator<R> {
  const local = new AbortController();
  const combined = AbortSignal.any([signal, local.signal]);
  const queue: Promise<R>[] = [];
  let done = false,
    failure: unknown;
  let wake: (() => void) | undefined, space: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const abort = () => {
    notify();
    space?.();
    space = undefined;
  };
  combined.addEventListener('abort', abort, { once: true });
  const producer = (async () => {
    try {
      for await (const item of source) {
        while (queue.length >= 2 && !combined.aborted)
          await new Promise<void>((resolve) => {
            space = resolve;
          });
        combined.throwIfAborted();
        const task = prepare(item, combined);
        void task.catch(() => {});
        queue.push(task);
        notify();
      }
    } catch (error) {
      failure = error;
    } finally {
      done = true;
      notify();
    }
  })();
  void producer.catch(() => {});
  try {
    while (true) {
      combined.throwIfAborted();
      if (queue.length) {
        const task = queue[0];
        const value = await new Promise<R>((resolve, reject) => {
          const aborted = () => reject(combined.reason);
          combined.addEventListener('abort', aborted, { once: true });
          void task
            .then(resolve, reject)
            .finally(() => combined.removeEventListener('abort', aborted));
          if (combined.aborted) aborted();
        });
        combined.throwIfAborted();
        queue.shift();
        space?.();
        space = undefined;
        yield value;
      } else if (done) {
        if (failure) throw failure;
        break;
      } else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
  } finally {
    local.abort();
    combined.removeEventListener('abort', abort);
  }
}
