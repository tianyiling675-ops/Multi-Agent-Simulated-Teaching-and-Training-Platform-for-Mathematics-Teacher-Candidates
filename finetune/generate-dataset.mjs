/**
 * 批量合成数学模拟课堂虚拟学生微调样本（兼容 ms-swift）
 *
 * 用法：
 *   node finetune/generate-dataset.mjs --limit 30 --stage 高中数学 --out finetune/data/preview_senior.jsonl --reset
 *   node finetune/generate-dataset.mjs --limit 1500 --reset
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BEHAVIOR_TYPES,
  EXPRESSIONS,
  MATH_MODULES,
  PRIOR_KNOWLEDGE_LEVELS,
  STUDENT_NAMES,
} from './topics.mjs';
import { validateSample } from './quality-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');

function parseArgs(argv) {
  const args = {
    limit: 30,
    batchSize: 5,
    concurrency: 5,
    reset: false,
    stage: null,
    provider: 'auto',
    out: path.join(DATA_DIR, 'raw.jsonl'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--batch-size') args.batchSize = Number(argv[++i]);
    else if (a === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--stage') args.stage = argv[++i];
    else if (a === '--provider') args.provider = argv[++i];
    else if (a === '--reset') args.reset = true;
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

function resolveLLMConfig(env, preferred = 'auto') {
  const qwenConfig = () => {
    const models = (env.QWEN_MODELS || 'qwen-plus').split(',').map((s) => s.trim()).filter(Boolean);
    const model = models.find((m) => m.includes('plus') || m.includes('max')) || models[0] || 'qwen-plus';
    return {
      provider: 'qwen',
      apiKey: env.QWEN_API_KEY,
      baseUrl: (env.QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
      model,
    };
  };
  const deepseekConfig = () => {
    const models = (env.DEEPSEEK_MODELS || 'deepseek-chat').split(',').map((s) => s.trim()).filter(Boolean);
    const model =
      models.find((m) => m.includes('chat')) ||
      models.find((m) => m.includes('flash')) ||
      models[0] ||
      'deepseek-chat';
    return {
      provider: 'deepseek',
      apiKey: env.DEEPSEEK_API_KEY,
      baseUrl: (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      model,
    };
  };
  if (preferred === 'qwen' && env.QWEN_API_KEY) return qwenConfig();
  if (preferred === 'deepseek' && env.DEEPSEEK_API_KEY) return deepseekConfig();
  if (env.QWEN_API_KEY) return qwenConfig();
  if (env.DEEPSEEK_API_KEY) return deepseekConfig();
  throw new Error('未在 OpenMAIC/.env.local 或 .env.production 中找到 QWEN_API_KEY 或 DEEPSEEK_API_KEY');
}

function pickBehavior(index) {
  const mod = index % 10;
  if (mod < 4) return BEHAVIOR_TYPES[0];
  if (mod < 7) return BEHAVIOR_TYPES[1];
  if (mod < 9) return BEHAVIOR_TYPES[2];
  return BEHAVIOR_TYPES[3];
}

function buildBatchTasks(modules, totalNeeded, startIndex, batchSize) {
  const tasks = [];
  let cursor = startIndex;
  while (cursor < startIndex + totalNeeded) {
    const count = Math.min(batchSize, startIndex + totalNeeded - cursor);
    const mod = modules[Math.floor(cursor / batchSize) % modules.length];
    const subtopic = mod.subtopics[Math.floor(cursor / (batchSize * modules.length)) % mod.subtopics.length];
    const specs = [];
    for (let k = 0; k < count; k++) {
      const idx = cursor + k;
      specs.push({
        idx,
        studentName: STUDENT_NAMES[idx % STUDENT_NAMES.length],
        prior: PRIOR_KNOWLEDGE_LEVELS[idx % PRIOR_KNOWLEDGE_LEVELS.length],
        expression: EXPRESSIONS[(idx >> 1) % EXPRESSIONS.length],
        misconception: mod.misconceptions[idx % mod.misconceptions.length],
        behavior: pickBehavior(idx),
      });
    }
    tasks.push({ mod, subtopic, specs });
    cursor += count;
  }
  return tasks;
}

const SYSTEM_PROMPT = `你是中国中学数学教研专家与语音数据集构建专家。
你要为「面向数学师范生的多智能体模拟课堂系统」批量构造高质量、逼真、可直接用于端到端语音模型（Qwen2.5-Omni）微调的课堂对话样本。

你必须严格遵守以下硬性规则：
1. 只输出一个合法的 JSON 对象：{"samples": [ ... ]}，不要输出任何额外解释。
2. 每条样本必须包含字段：
   - board: 当前黑板/课件展示的数学式或简短板书（可以包含标准 LaTeX）
   - teacher_utterance: 真人教师在课堂上口头说的一句话（像真实中学老师讲课/提问，15~65字）
   - student_reply: 虚拟学生的口头回答或主动提问（15~95字，一行文本，无换行）
3. 【最高优先级】student_reply 是要直接被语音模型念出来的，必须满足“绝对纯中文口语”且“数学公式读音 100% 准确（绝不故意读错符号）”：
   - 严禁出现任何 $、\\、^、_、{、}、[、]、(、)、（、）、≥、≤、≠、×、÷、±、√、∞、π、α、β、θ、σ、μ、ρ、Δ、=、<、>、+、*、/、|、负号-、撇号'、¬、∧、∨、⇒、⇔、∈、⊆、∅ 等符号！
   - 严禁出现 sin、cos、tan、arcsin、arccos、arctan、log、ln、lg、lim 等英文函数缩写！
   - 严禁出现阿拉伯小数（如 2.5 写成“二点五”），严禁书面解题腔（“解：”“综上所述”），严禁自我暴露“我的误解是…”。
4. 【请自然混用以下中国高中生真实口语读法与标准中文术语】（日常口语优先前者，严谨推导或基础好学生可偶尔用标准术语）：
   - 导数与函数：f'(x) → “f 撇 x / f 一撇 x / f 导数 x”；f''(x) → “f 两撇 x / 二阶导数”；f^{-1}(x) → 必须准确读作“f 逆 x / 反函数”（绝不读成负一次方）；dy/dx → “y 对 x 的导数 / d y 比 d x / d y 除以 d x”；d^2y/dx^2 → “y 对 x 的二阶导数 / d 平方 y 比 d x 平方”；极限 → “x 趋向于 x 零时 f x 的极限 / x 趋向无穷大时 f x 的极限”
   - 对数：log_a x → “以 a 为底 x 的对数”；ln x → “罗恩 x”或“自然对数 x”；lg x → “以十为底 x 的对数”
   - 三角与反三角：sin x → “赛恩 x”或“正弦 x”；cos x → “扣赛恩 x”或“余弦 x”；tan x → “坦金特 x / 坦 x”或“正切 x”；arcsin x → “阿克赛恩 x”或“反正弦 x”；arccos x → “阿克扣赛恩 x”；arctan x → “阿克坦金特 x”
   - 数列与求和：Σ_{i=1}^n a_i → “西格玛，i 从一到 n，a 下标 i 求和”；a_n → “a 下标 n”或“a n”；S_n → “S 下标 n”或“前 n 项和”
   - 复数：z = a + bi → “z 等于 a 加 b i”；z̄ → “z 杠 / z 的共轭复数”；|z| → “复数 z 的模”；i^2 = -1 → “虚数单位 i 的平方等于负一”
   - 向量与几何：向量 a、向量 A B、向量 a 点乘向量 b、向量 a 的模、法向量 n、向量 a 与向量 b 的夹角；垂直、平行；判别式 Δ → “德尔塔等于 b 平方减四 a c”；椭圆/双曲线分式习惯用“谁除以谁”，如“x 平方除以 a 平方加上 y 平方除以 b 平方等于一”
   - 排列组合与统计概率：A_n^k → “A n 取 k / A 下标 n 上标 k”；C_n^k → “C n 选 k / C 下标 n 上标 k”；x̄ → “x 拔 / x 平均值”；ŷ → “y 帽 / y 估计值”；σ^2 → “西格玛平方 / 总体方差”；ρ → “相关系数柔”；P(B|A) → “在 A 发生条件下 B 的概率”；X~B(n,p) → “X 服从参数为 n 和 p 的二项分布”；X~N(μ,σ^2) → “X 服从均值缪、方差西格玛平方的正态分布”
   - 逻辑与集合：⇔ → “等价于 / 可以互推”；⇒ → “推出”；¬p → “非 p”；p∧q → “p 且 q”；p∨q → “p 或 q”；闭区间 a 到 b、开区间 a 到 b、空集、属于、包含于、对任意、存在、无穷大。`;

function buildUserPrompt({ mod, subtopic, specs }) {
  const lines = [
    `学段与模块：${mod.stage} - ${mod.title}`,
    `子课题：${subtopic.topic}`,
    `参考板书样例（请在此主题下变化出不同具体题目，不要照抄）：${subtopic.boardExamples.join('；')}`,
    `请一次性生成 ${specs.length} 条互不重复的课堂对话样本，分别对应以下要求：`,
  ];
  specs.forEach((s, i) => {
    lines.push(
      `${i + 1}. 学生「${s.studentName}」｜基础：${s.prior.label}｜表达：${s.expression.label}｜潜在数学思路误解：${s.misconception}｜本条目标：${s.behavior.label}（${s.behavior.guidance}）`,
    );
  });
  return lines.join('\n');
}

function buildStudentSystemPrompt(mod, subtopic, spec, board) {
  const parts = [
    `你是${mod.stage}模拟课堂中的虚拟学生「${spec.studentName}」。`,
    `你的基础：${spec.prior.label}。`,
    `表达特点：${spec.expression.label}。`,
  ];
  if (spec.behavior.id === 'misconception_math' || spec.behavior.id === 'proactive_question') {
    parts.push(`常见误解：${spec.misconception}。`);
  }
  parts.push(`当前课题：${mod.title}（${subtopic.topic}）。`);
  if (board) parts.push(`当前课件与板书：${board}。`);
  parts.push(
    '请像真实中学生一样用简短自然的中文口语直接回应老师；严禁输出任何LaTeX或数学符号，所有数学公式必须直接用准确自然的中文口语读法表达。',
  );
  return parts.join('');
}

async function callLLM(cfg, userPrompt) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const payload = {
        model: cfg.model,
        temperature: 0.85,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      };
      if (cfg.provider === 'qwen') {
        payload.enable_thinking = false;
      }
      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`LLM 请求失败 (${res.status}): ${errText.slice(0, 300)}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content ?? '';
      const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed.samples)) {
        throw new Error('LLM 返回 JSON 缺少 samples 数组');
      }
      return parsed.samples;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw lastErr;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const modules = args.stage
    ? MATH_MODULES.filter((m) => m.stage === args.stage)
    : MATH_MODULES;
  if (!modules.length) {
    throw new Error(`未找到学段为「${args.stage}」的模块`);
  }

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  if (args.reset && fs.existsSync(args.out)) {
    fs.unlinkSync(args.out);
  }

  let existingCount = 0;
  if (fs.existsSync(args.out)) {
    const lines = fs.readFileSync(args.out, 'utf8').split(/\r?\n/).filter(Boolean);
    existingCount = lines.length;
  }

  const remaining = args.limit - existingCount;
  if (remaining <= 0) {
    console.log(`已有 ${existingCount} 条样本，已达到目标 --limit ${args.limit}，无需继续生成。`);
    return;
  }

  const env = loadProjectEnv();
  const cfg = resolveLLMConfig(env, args.provider);
  console.log(
    `使用模型: ${cfg.provider}/${cfg.model} | 学段范围: ${args.stage || '初中+高中全量'} (${modules.length} 个模块) | 已有: ${existingCount} | 本次目标新增: ${remaining} 条`,
  );

  const tasks = buildBatchTasks(modules, remaining, existingCount, args.batchSize);
  let written = 0;
  let passedPreview = 0;
  let failedBatches = 0;

  let nextTask = 0;
  async function worker() {
    while (nextTask < tasks.length) {
      const taskIndex = nextTask++;
      const task = tasks[taskIndex];
      try {
        const samples = await callLLM(cfg, buildUserPrompt(task));
        const linesToAppend = [];
        const limitLen = Math.min(samples.length, task.specs.length);
        for (let i = 0; i < limitLen; i++) {
          const raw = samples[i];
          const spec = task.specs[i];
          if (!raw?.teacher_utterance || !raw?.student_reply) continue;
          const board = String(raw.board ?? '').trim();
          const record = {
            messages: [
              { role: 'system', content: buildStudentSystemPrompt(task.mod, task.subtopic, spec, board) },
              { role: 'user', content: String(raw.teacher_utterance).trim() },
              { role: 'assistant', content: String(raw.student_reply).trim() },
            ],
            meta: {
              id: `math_${String(spec.idx + 1).padStart(5, '0')}`,
              stage: task.mod.stage,
              moduleId: task.mod.moduleId,
              moduleTitle: task.mod.title,
              groupId: task.subtopic.groupId,
              subtopic: task.subtopic.topic,
              behavior: spec.behavior.id,
              studentName: spec.studentName,
              board,
              model: `${cfg.provider}:${cfg.model}`,
            },
          };
          const check = validateSample(record);
          if (check.ok) passedPreview++;
          linesToAppend.push(JSON.stringify(record));
        }
        if (linesToAppend.length) {
          fs.appendFileSync(args.out, linesToAppend.join('\n') + '\n', 'utf8');
          written += linesToAppend.length;
          console.log(
            `[进度 ${existingCount + written}/${args.limit}] 批次 ${taskIndex + 1}/${tasks.length} (${task.mod.title}) 写入 ${linesToAppend.length} 条 | 即时质检通过: ${passedPreview}/${written}`,
          );
        }
      } catch (err) {
        failedBatches++;
        console.error(`[警告] 批次 ${taskIndex + 1} (${task.mod.title}) 失败:`, err.message);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(args.concurrency, tasks.length) }, () => worker()));
  console.log(`\n完成！本次新增 ${written} 条（失败批次 ${failedBatches}），即时质检通过 ${passedPreview}/${written}。`);
  console.log(`输出文件：${args.out}`);
}

main().catch((err) => {
  console.error('运行失败:', err.message);
  process.exit(1);
});
