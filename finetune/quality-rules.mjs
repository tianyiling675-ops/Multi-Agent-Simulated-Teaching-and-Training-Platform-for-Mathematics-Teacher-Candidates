/**
 * 数据集自动质检与防泄漏切分规则
 * 目标：确保 assistant 输出 100% 为自然中文口语，零 LaTeX/数学符号残留。
 */

const FORBIDDEN_PATTERNS = [
  { code: 'latex_dollar', regex: /\$/, desc: '包含 LaTeX 定界符 $' },
  { code: 'latex_backslash', regex: /\\/, desc: '包含反斜杠 / LaTeX 命令' },
  { code: 'caret_power', regex: /\^/, desc: '包含幂符号 ^' },
  { code: 'underscore_sub', regex: /_/, desc: '包含下标符号 _' },
  { code: 'braces_or_brackets', regex: /[{}[\]]/, desc: '包含花括号或方括号' },
  {
    code: 'math_unicode_op',
    regex: /[≥≤≠×÷±√∞∈∉⊆⊂∪∩∀∃△∠⊥∥∑∫∏→⇒⇔≈≡·¬∧∨∼~⟨⟩∅]/,
    desc: '包含 Unicode 数学/逻辑符号',
  },
  {
    code: 'greek_letter',
    regex: /[παβγθλμσωρΔΩφ]/,
    desc: '包含希腊字母符号（应写中文读音如“派/西格玛/德尔塔/缪/柔”）',
  },
  { code: 'ascii_comparison', regex: /[<>]=?|[=]/, desc: '包含 ASCII 比较或等号' },
  { code: 'ascii_operator', regex: /[+*|]/, desc: '包含 + / * / | 符号' },
  {
    code: 'raw_fraction_or_div',
    regex: /\d+\s*\/\s*\d+|[a-zA-Z]\s*\/\s*[a-zA-Z0-9]/,
    desc: '包含裸斜杠分数或除法',
  },
  {
    code: 'raw_negative_or_minus',
    regex: /(?:^|[\s，。？！、])-[\da-zA-Z]|[\da-zA-Z]-[\da-zA-Z]/,
    desc: '包含裸负号或减号',
  },
  {
    code: 'trig_log_ascii',
    regex: /\b(?:arcsin|arccos|arctan|sin|cos|tan|cot|sec|csc|log|ln|lg|lim|max|min)\b/i,
    desc: '包含英文函数缩写（应写“赛恩/扣赛恩/坦金特/罗恩/正弦/自然对数”等中文读音）',
  },
  {
    code: 'superscript_subscript_unicode',
    regex: /[⁰¹²³⁴⁵⁶⁷⁸⁹⁻₀₁₂₃₄₅₆₇₈₉₋]/,
    desc: '包含上下标字符',
  },
  { code: 'prime_ascii', regex: /[a-zA-Z]'/, desc: '包含英文撇号导数记号（应写“f 撇 x / f 两撇 x”）' },
  {
    code: 'written_exam_style',
    regex: /(?:^|\n)\s*(?:解：|答：|证明：|综上所述|由题意得|步骤[一二三123])/,
    desc: '包含书面解题腔',
  },
  { code: 'markdown_format', regex: /(?:\*\*|##|```|^\s*[-*]\s)/m, desc: '包含 Markdown 格式标记' },
  {
    code: 'meta_leak',
    regex: /(?:作为虚拟学生|我的常见误解是|根据我的画像|口语化表达)/,
    desc: '泄露了系统设定或元信息',
  },
];

export function validateSample(item) {
  const reasons = [];
  if (!item || !Array.isArray(item.messages) || item.messages.length < 3) {
    return { ok: false, reasons: ['invalid_messages_structure'] };
  }
  const sys = item.messages.find((m) => m.role === 'system')?.content ?? '';
  const user = item.messages.find((m) => m.role === 'user')?.content ?? '';
  const assistant = item.messages.find((m) => m.role === 'assistant')?.content ?? '';

  if (typeof sys !== 'string' || sys.trim().length < 20) reasons.push('system_too_short');
  if (typeof user !== 'string' || user.trim().length < 6) reasons.push('user_too_short');
  if (typeof assistant !== 'string' || assistant.trim().length < 8) {
    reasons.push('assistant_too_short');
    return { ok: false, reasons };
  }

  const trimmed = assistant.trim();
  if (trimmed.length < 10) reasons.push('assistant_under_10_chars');
  if (trimmed.length > 135) reasons.push('assistant_over_135_chars');
  if (trimmed.includes('\n')) reasons.push('assistant_has_newline');

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(trimmed)) {
      reasons.push(rule.code);
    }
  }

  if (/\d+\.\d+/.test(trimmed)) reasons.push('raw_decimal_number');
  if (/[()（）]/.test(trimmed)) reasons.push('parentheses_in_speech');

  return { ok: reasons.length === 0, reasons };
}

export function sampleFingerprint(item) {
  const user = (item.messages?.find((m) => m.role === 'user')?.content ?? '').replace(/\s+/g, '');
  const assistant = (item.messages?.find((m) => m.role === 'assistant')?.content ?? '').replace(/\s+/g, '');
  return `${user.slice(0, 60)}||${assistant.slice(0, 60)}`;
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function splitByGroup(items, { valRatio = 0.1, testRatio = 0.1 } = {}) {
  const groups = new Map();
  for (const item of items) {
    const gid = item.meta?.groupId || `ungrouped_${hashString(sampleFingerprint(item)) % 20}`;
    if (!groups.has(gid)) groups.set(gid, []);
    groups.get(gid).push(item);
  }

  const sortedGroups = [...groups.entries()].sort(
    ([a], [b]) => hashString(`split_v1:${a}`) - hashString(`split_v1:${b}`),
  );

  const total = items.length;
  const targetTest = Math.max(1, Math.round(total * testRatio));
  const targetVal = Math.max(1, Math.round(total * valRatio));

  const test = [];
  const val = [];
  const train = [];
  const groupAssignments = {};

  for (const [gid, groupItems] of sortedGroups) {
    if (test.length < targetTest && sortedGroups.length >= 3) {
      test.push(...groupItems);
      groupAssignments[gid] = 'test';
    } else if (val.length < targetVal && sortedGroups.length >= 3) {
      val.push(...groupItems);
      groupAssignments[gid] = 'val';
    } else {
      train.push(...groupItems);
      groupAssignments[gid] = 'train';
    }
  }

  return { train, val, test, groupAssignments };
}

/**
 * 将含常见初高中数学符号的教师文本转成中文口语，供 Qwen TTS 合成老师音频使用
 */
export function teacherTextToSpoken(text) {
  return String(text)
    .replace(/\$/g, '')
    .replace(/\\displaystyle\s*/g, '')
    .replace(/\\sum_\{([^{}]+)\}\^\{?([^{}\s]+)\}?/g, '西格玛从$1到$2求和')
    .replace(/\\lim_\{([^{}]+)\\to\s*([^{}]+)\}/g, '$1趋向于$2时的极限')
    .replace(/\\d?frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1除以$2')
    .replace(/\\sqrt\[([^\]]+)\]\{([^{}]+)\}/g, '$1次根号下$2')
    .replace(/\\sqrt\{([^{}]+)\}/g, '根号下$1')
    .replace(/\\overrightarrow\{([^{}]+)\}/g, '向量$1')
    .replace(/\\vec\{([^{}]+)\}/g, '向量$1')
    .replace(/\\boldsymbol\{([^{}]+)\}/g, '向量$1')
    .replace(/\\mathrm\{A\}_\{?([^{}\s]+)\}?\^\{?([^{}\s]+)\}?/g, 'A $1取$2')
    .replace(/\\mathrm\{C\}_\{?([^{}\s]+)\}?\^\{?([^{}\s]+)\}?/g, 'C $1选$2')
    .replace(/\\bar\{x\}/g, 'x拔')
    .replace(/\\bar\{y\}/g, 'y拔')
    .replace(/\\bar\{z\}/g, 'z杠')
    .replace(/\\hat\{y\}/g, 'y帽')
    .replace(/\\triangle\s*/g, '三角形')
    .replace(/\\angle\s*/g, '角')
    .replace(/\\perp|⊥/g, '垂直于')
    .replace(/\\parallel|∥/g, '平行于')
    .replace(/\\sim/g, '服从')
    .replace(/\\cdot/g, '点乘')
    .replace(/\\times/g, '乘以')
    .replace(/\\div/g, '除以')
    .replace(/\\pm/g, '正负')
    .replace(/\\ge|\\geq|≥/g, '大于等于')
    .replace(/\\le|\\leq|≤/g, '小于等于')
    .replace(/\\ne|\\neq|≠/g, '不等于')
    .replace(/\\Leftrightarrow|⇔/g, '等价于')
    .replace(/\\Rightarrow|⇒/g, '推出')
    .replace(/\\neg|¬/g, '非')
    .replace(/\\wedge|∧/g, '且')
    .replace(/\\vee|∨/g, '或')
    .replace(/\\pi|π/g, '派')
    .replace(/\\alpha|α/g, '阿尔法')
    .replace(/\\beta|β/g, '贝塔')
    .replace(/\\theta|θ/g, '西塔')
    .replace(/\\omega|ω/g, '欧米伽')
    .replace(/\\varphi|φ/g, 'fai')
    .replace(/\\sigma|σ/g, '西格玛')
    .replace(/\\mu|μ/g, '缪')
    .replace(/\\rho|ρ/g, '柔')
    .replace(/\\Delta|Δ/g, '德尔塔')
    .replace(/\\infty|∞/g, '无穷大')
    .replace(/\\in|∈/g, '属于')
    .replace(/\\subseteq|⊆/g, '包含于')
    .replace(/\\cap|∩/g, '交')
    .replace(/\\cup|∪/g, '并')
    .replace(/\\varnothing|∅/g, '空集')
    .replace(/\\forall|∀/g, '对任意')
    .replace(/\\exists|∃/g, '存在')
    .replace(/\\arcsin/g, '阿克赛恩')
    .replace(/\\arccos/g, '阿克扣赛恩')
    .replace(/\\arctan/g, '阿克坦金特')
    .replace(/\\sin/g, '赛恩')
    .replace(/\\cos/g, '扣赛恩')
    .replace(/\\tan/g, '坦金特')
    .replace(/\\ln/g, '罗恩')
    .replace(/\\lg/g, '以十为底的对数')
    .replace(/\\log_([a-zA-Z0-9]+)/g, '以$1为底的对数')
    .replace(/f''\(x\)/g, 'f两撇x')
    .replace(/f'\(x\)/g, 'f撇x')
    .replace(/f\^\{-1\}\(x\)/g, 'f逆x')
    .replace(/\^2\b|\^\{2\}/g, '的平方')
    .replace(/\^3\b|\^\{3\}/g, '的立方')
    .replace(/\^\{([^{}]+)\}/g, '的$1次方')
    .replace(/\^([a-zA-Z0-9])/g, '的$1次方')
    .replace(/_\{([^{}]+)\}/g, '下标$1')
    .replace(/_([a-zA-Z0-9])/g, '下标$1')
    .replace(/=/g, '等于')
    .replace(/>/g, '大于')
    .replace(/</g, '小于')
    .replace(/\+/g, '加')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
