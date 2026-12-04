/**
 * 为 train/val/test 中各 30% 的样本合成教师提问音频（Qwen TTS），
 * 输出供 Qwen2.5-Omni + ms-swift 训练的混合模态文件：
 *   finetune/data/train_omni.jsonl
 *   finetune/data/val_omni.jsonl
 *   finetune/data/test_omni.jsonl
 *
 * 用法：
 *   node finetune/synthesize-audio.mjs --ratio 0.3
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { teacherTextToSpoken } from './quality-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const AUDIO_DIR = path.join(DATA_DIR, 'audios');

const TEACHER_VOICES = ['Cherry', 'Ethan', 'Serena', 'Chelsie'];

function parseArgs(argv) {
  const args = { ratio: 0.3, concurrency: 2, model: 'qwen3-tts-flash' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ratio') args.ratio = Number(argv[++i]);
    else if (a === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (a === '--model') args.model = argv[++i];
  }
  return args;
}

function loadProjectEnv() {
  const env = { ...process.env };
  const candidates = [
    path.join(ROOT_DIR, 'OpenMAIC', '.env.local'),
    path.join(ROOT_DIR, 'OpenMAIC', '.env.production'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      let val = line.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!env[key]) env[key] = val;
    }
  }
  return env;
}

async function synthesizeQwenWav(apiKey, baseUrl, model, voice, text) {
  const res = await fetch(`${baseUrl}/services/aigc/multimodal-generation/generation`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      model,
      input: {
        text,
        voice,
        language_type: 'Chinese',
      },
      parameters: { rate: 0 },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Qwen TTS 失败 (${res.status}): ${errText.slice(0, 240)}`);
  }
  const data = await res.json();
  const audioUrl = data?.output?.audio?.url;
  if (!audioUrl) throw new Error('Qwen TTS 未返回 audio.url');
  const audioRes = await fetch(audioUrl);
  if (!audioRes.ok) throw new Error(`下载音频失败 (${audioRes.status})`);
  return Buffer.from(await audioRes.arrayBuffer());
}

async function processSplit(splitName, { apiKey, baseUrl, model, ratio, concurrency }) {
  const metaFile = path.join(DATA_DIR, `${splitName}_meta.jsonl`);
  if (!fs.existsSync(metaFile)) return;
  const items = fs
    .readFileSync(metaFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const targetAudioCount = Math.round(items.length * ratio);
  const step = targetAudioCount > 0 ? Math.max(1, Math.floor(items.length / targetAudioCount)) : 0;
  const selectedIndices = new Set();
  if (step > 0) {
    for (let i = 0; i < items.length && selectedIndices.size < targetAudioCount; i += step) {
      selectedIndices.add(i);
    }
  }

  const results = new Array(items.length);
  const queue = [...selectedIndices];
  let doneAudio = 0;
  let failedAudio = 0;

  // 先填好纯文本样本
  for (let i = 0; i < items.length; i++) {
    if (!selectedIndices.has(i)) {
      results[i] = { messages: items[i].messages };
    }
  }

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const idx = queue[cursor++];
      const item = items[idx];
      const id = item.meta?.id || `${splitName}_${idx}`;
      const relPath = `audios/${id}.wav`;
      const absPath = path.join(DATA_DIR, relPath);
      const userText = item.messages.find((m) => m.role === 'user')?.content ?? '';
      const spokenTeacher = teacherTextToSpoken(userText);
      const voice = TEACHER_VOICES[idx % TEACHER_VOICES.length];

      try {
        if (!fs.existsSync(absPath)) {
          const wav = await synthesizeQwenWav(apiKey, baseUrl, model, voice, spokenTeacher);
          fs.writeFileSync(absPath, wav);
        }
        const sysMsg = item.messages.find((m) => m.role === 'system');
        const asstMsg = item.messages.find((m) => m.role === 'assistant');
        results[idx] = {
          messages: [
            sysMsg,
            { role: 'user', content: '<audio>' },
            asstMsg,
          ],
          audios: [relPath],
        };
        doneAudio++;
        if (doneAudio % 10 === 0 || doneAudio === queue.length) {
          console.log(`[${splitName}] 音频合成进度: ${doneAudio}/${queue.length}`);
        }
      } catch (err) {
        failedAudio++;
        console.error(`[${splitName}] ${id} 合成失败，回退为纯文本:`, err.message);
        results[idx] = { messages: item.messages };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, () => worker()));

  const outFile = path.join(DATA_DIR, `${splitName}_omni.jsonl`);
  fs.writeFileSync(outFile, results.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  console.log(`[${splitName}] 已写出 ${outFile}（总计 ${results.length} 条，含音频 ${doneAudio} 条，失败回退 ${failedAudio} 条）`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = loadProjectEnv();
  const apiKey = env.TTS_QWEN_API_KEY || env.TEACHER_VOICE_QWEN_API_KEY || env.QWEN_API_KEY;
  if (!apiKey) {
    throw new Error('未找到百炼 Qwen TTS API Key（TTS_QWEN_API_KEY / TEACHER_VOICE_QWEN_API_KEY / QWEN_API_KEY）');
  }
  const baseUrl = (env.TTS_QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/api/v1').replace(/\/+$/, '');
  fs.mkdirSync(AUDIO_DIR, { recursive: true });

  for (const split of ['train', 'val', 'test']) {
    await processSplit(split, { apiKey, baseUrl, model: args.model, ratio: args.ratio, concurrency: args.concurrency });
  }
}

main().catch((err) => {
  console.error('音频合成失败:', err.message);
  process.exit(1);
});
