import { describe, expect, it, vi } from 'vitest';
import { mathToSpeech, SpeechSegmenter } from '@/lib/teacher-training/math-speech';
import { speechSentences, prefetchSentences } from '@/lib/teacher-training/sentence-pipeline';
import { speechWavToPCM } from '@/lib/teacher-training/speech-pcm';

describe('mathematical pronunciation', () => {
  it.each([
    ['a²', '字母 a的平方'],
    ['a^2', '字母 a的平方'],
    ['a₁', '字母 a下标1'],
    ['a²+b²≥2ab', '字母 a的平方加字母 b的平方大于等于'],
    ['(a+b)/2', '括号内字母 a加字母 b，括号结束除以2'],
    [String.raw`$\frac{a+b}{2}$`, '括号内字母 a加字母 b，括号结束，除以2'],
    [String.raw`$\sqrt{ab}$`, '根号下'],
    ['x^(-2)', '字母 x的括号内负2，括号结束次方'],
    ['a₁₂', '字母 a下标12'],
    ['a¹⁰', '字母 a的10次方'],
    [String.raw`$-a^2$`, '负字母 a的平方'],
    [String.raw`$(-a)^2$`, '括号内负字母 a，括号结束的平方'],
  ])('verbalizes %s without changing the expression', (text, expected) => {
    expect(mathToSpeech(text)).toContain(expected);
  });
  it('preserves Chinese, names, and the students mathematically incorrect relation', () => {
    expect(mathToSpeech('老师，**长方形**的两条对角线重合吗？')).toBe(
      '老师，长方形的两条对角线重合吗？',
    );
    expect(mathToSpeech('a²+b²<2ab')).toContain('小于');
    expect(mathToSpeech('OpenAI 和小林')).toBe('OpenAI 和小林');
  });
  it('fails explicitly for unsupported formula commands', () =>
    expect(() => mathToSpeech(String.raw`$\unknown{a}$`)).toThrow('不能可靠朗读'));
});

it('retains display math and escaped brackets across chunks without splitting punctuation inside', () => {
  const parser = new SpeechSegmenter();
  expect(parser.push('先看$$a^2+')).toEqual([]);
  expect(parser.push('b^2$$。再看\\(a+b')).toEqual(['先看$$a^2+b^2$$。']);
  expect(parser.push('\\)。')).toEqual(['再看\\(a+b\\)。']);
  expect(mathToSpeech('$$a^2+b^2$$')).toContain('字母 a的平方加字母 b的平方');
  expect(mathToSpeech(String.raw`\frac{a+b}{2}`)).toContain('除以2');
});

it('buffers a fraction across model chunks and keeps decimals intact', () => {
  const parser = new SpeechSegmenter();
  expect(parser.push(String.raw`老师，$\frac{a+`)).toEqual([]);
  expect(parser.push(String.raw`b}{2}$ 是平均值。接下来是3.`)).toEqual([
    String.raw`老师，$\frac{a+b}{2}$ 是平均值。`,
  ]);
  expect(parser.push('14，不是314。')).toEqual(['接下来是3.14，不是314。']);
  expect(parser.push('', true)).toEqual([]);
});

it('does not read an unfinished formula at the end of the model stream', async () => {
  async function* chunks() {
    yield '老师，$a^';
  }
  const collect = async () => {
    for await (const _sentence of speechSentences(chunks(), new AbortController().signal)) {
      void _sentence;
    }
  };
  await expect(collect()).rejects.toThrow('不能可靠朗读');
});

it('prepares the first sentence before the model finishes and prefetches while it plays', async () => {
  let release!: () => void;
  let modelDone = false;
  async function* chunks() {
    yield '第一句。';
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    yield '第二句。第三句。';
    modelDone = true;
  }
  const controller = new AbortController();
  const prepared: number[] = [];
  const stream = prefetchSentences(
    speechSentences(chunks(), controller.signal),
    async (sentence) => {
      prepared.push(sentence.index);
      return sentence;
    },
    controller.signal,
  );
  expect((await stream.next()).value?.displayText).toBe('第一句。');
  expect(modelDone).toBe(false);
  release();
  await vi.waitFor(() => expect(prepared).toContain(1));
  expect((await stream.next()).value?.index).toBe(1);
  expect((await stream.next()).value?.index).toBe(2);
  expect((await stream.next()).done).toBe(true);
});

it('preserves sentence order with out-of-order synthesis and bounds concurrency', async () => {
  let first!: () => void;
  let active = 0,
    max = 0;
  async function* items() {
    yield 0;
    yield 1;
    yield 2;
    yield 3;
  }
  const stream = prefetchSentences(
    items(),
    async (item) => {
      max = Math.max(max, ++active);
      if (item === 0)
        await new Promise<void>((resolve) => {
          first = resolve;
        });
      active--;
      return item;
    },
    new AbortController().signal,
  );
  const initial = stream.next();
  await vi.waitFor(() => expect(max).toBe(2));
  first();
  expect((await initial).value).toBe(0);
  const rest: number[] = [];
  for await (const item of stream) rest.push(item);
  expect(rest).toEqual([1, 2, 3]);
  expect(max).toBeLessThanOrEqual(2);
});

it('discards late synthesis after teacher cancellation', async () => {
  const controller = new AbortController();
  let release!: () => void;
  async function* items() {
    yield 0;
    yield 1;
  }
  const stream = prefetchSentences(
    items(),
    async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return 'late';
    },
    controller.signal,
  );
  const result = stream.next();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort();
  release();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
});

function wav(rate: number, channels = 1) {
  const samples = rate / 10,
    bytes = new Uint8Array(44 + samples * channels * 2),
    view = new DataView(bytes.buffer);
  const put = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  put(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  put(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, bytes.length - 44, true);
  for (let at = 44; at < bytes.length; at += 2) view.setInt16(at, 1200, true);
  return bytes;
}
it.each([16000, 24000, 48000])(
  'decodes %s Hz WAV to real mono 24 kHz PCM, excluding RIFF headers',
  (rate) => {
    const pcm = speechWavToPCM(wav(rate, 2));
    expect(pcm.length).toBe(4800);
    expect(new DataView(pcm.buffer).getInt16(0, true)).toBe(1200);
  },
);
it('rejects malformed or truncated audio', () => {
  expect(() => speechWavToPCM(wav(24000).slice(0, -3))).toThrow('不完整');
  expect(() => speechWavToPCM(new Uint8Array(44))).toThrow('PCM16 WAV');
});

it('decodes the paired unknown-length header captured from real Qwen TTS without accepting finite truncation', () => {
  const bytes = wav(24000);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 0x7fffffbf, true);
  view.setUint32(40, 0x7fffff9b, true);
  expect(speechWavToPCM(bytes).length).toBe(4800);
  expect(() => speechWavToPCM(bytes.slice(0, -1))).toThrow('参数无效');
  view.setUint32(4, bytes.length - 8, true);
  expect(() => speechWavToPCM(bytes)).toThrow('不完整');
});
