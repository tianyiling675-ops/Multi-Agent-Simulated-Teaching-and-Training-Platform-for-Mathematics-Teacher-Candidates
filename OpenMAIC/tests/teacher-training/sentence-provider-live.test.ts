import { it, expect } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { studentTextStream } from '@/lib/teacher-training/model';
import { generateTTS } from '@/lib/audio/tts-providers';
import { speechSentences, prefetchSentences } from '@/lib/teacher-training/sentence-pipeline';
import { speechWavToPCM } from '@/lib/teacher-training/speech-pcm';

it.skipIf(process.env.TEACHER_REAL_SPEECH_PROBE !== '1')(
  'runs real model text through real per-sentence synthesis and PCM decoding',
  async () => {
    const output = '.local-logs/sentence-speech-20261128/provider-integration';
    await mkdir(output, { recursive: true });
    const signal = AbortSignal.timeout(90000);
    const source = studentTextStream(
      new Request('https://localhost'),
      '你是数学课堂中的高中学生。',
      String.raw`请用两句短话解释 $a^2+b^2\geq2ab$ 和 $\frac{a+b}{2}$。在回答中保留这两个公式。`,
      signal,
    );
    const report = [];
    for await (const sentence of prefetchSentences(
      speechSentences(source, signal),
      async (sentence, signal) => {
        const audio = await generateTTS(
          {
            providerId: 'qwen-tts',
            modelId: 'qwen3-tts-flash',
            voice: 'Cherry',
            speed: 1,
            apiKey: process.env.QWEN_API_KEY,
            signal,
          },
          sentence.spokenText,
        );
        return { ...sentence, audio: audio.audio, pcm: speechWavToPCM(audio.audio) };
      },
      signal,
    )) {
      expect(sentence.pcm.length).toBeGreaterThan(1000);
      const item = {
        index: sentence.index,
        displayText: sentence.displayText,
        spokenText: sentence.spokenText,
        pcmBytes: sentence.pcm.length,
        durationMs: sentence.pcm.length / 48,
      };
      report.push(item);
      await writeFile(`${output}/sentence-${sentence.index}.wav`, sentence.audio);
      console.log(JSON.stringify(item));
    }
    expect(report.length).toBeGreaterThan(0);
    await writeFile(
      `${output}/report.json`,
      JSON.stringify({ passed: true, sentences: report }, null, 2),
    );
  },
  120000,
);
