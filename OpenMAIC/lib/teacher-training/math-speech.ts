/** Display text stays unchanged. Only this pronunciation projection goes to TTS. */
export class MathSpeechError extends Error {
  constructor() {
    super('这段公式暂不能可靠朗读，原文已保留。');
    this.name = 'MathSpeechError';
  }
}

const commands: Record<string, string> = {
  ge: '≥',
  geq: '≥',
  le: '≤',
  leq: '≤',
  ne: '≠',
  neq: '≠',
  times: '×',
  cdot: '×',
  div: '÷',
  pm: '±',
  pi: 'π',
  alpha: 'α',
  beta: 'β',
  theta: 'θ',
  infty: '∞',
  left: '',
  right: '',
  quad: ' ',
  qquad: ' ',
  '\\': ' ',
  ',': ' ',
  ';': ' ',
  '!': '',
};
const names: Record<string, string> = { π: '派', α: '阿尔法', β: '贝塔', θ: '西塔', '∞': '无穷大' };
type Expr = { speech: string; compound: boolean };

function formulaSpeech(source: string): string {
  const tokens: string[] = [];
  const input = source
    .replace(
      /[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+/g,
      (value) =>
        `^{${[...value].map((c) => (c === '⁻' ? '-' : '⁰¹²³⁴⁵⁶⁷⁸⁹'.indexOf(c))).join('')}}`,
    )
    .replace(
      /[₀₁₂₃₄₅₆₇₈₉₋]+/g,
      (value) =>
        `_{${[...value].map((c) => (c === '₋' ? '-' : '₀₁₂₃₄₅₆₇₈₉'.indexOf(c))).join('')}}`,
    );
  let offset = 0;
  while (offset < input.length) {
    const rest = input.slice(offset);
    const match =
      /^(\s+|\\[a-zA-Z]+|\\.|\d+(?:\.\d+)?|[a-zA-Z]|[\u4e00-\u9fff]+|>=|<=|!=|[{}()[\]+\-−*/^_=<>≥≤≠×÷±√παβθ∞|])/u.exec(
        rest,
      );
    if (!match) throw new MathSpeechError();
    offset += match[0].length;
    let token = match[0];
    if (/^\s+$/.test(token)) continue;
    if (token.startsWith('\\')) {
      const command = token.slice(1);
      if (['frac', 'dfrac', 'tfrac', 'sqrt', 'text', 'mathrm', 'operatorname'].includes(command))
        token = command;
      else if (Object.hasOwn(commands, command)) token = commands[command];
      else throw new MathSpeechError();
      if (!token.trim()) continue;
    }
    tokens.push(token === '−' ? '-' : token);
  }
  if (!tokens.length) throw new MathSpeechError();
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];
  const groupName = (expr: Expr) =>
    expr.compound ? `括号内${expr.speech}，括号结束` : expr.speech;
  const atom = (): Expr => {
    const token = take();
    if (!token) throw new MathSpeechError();
    if (['(', '{', '['].includes(token)) {
      const end = token === '(' ? ')' : token === '{' ? '}' : ']';
      const result = expression(0);
      if (take() !== end) throw new MathSpeechError();
      return result;
    }
    if (token === '+' || token === '-')
      return {
        speech: `${token === '-' ? '负' : '正'}${groupName(expression(4))}`,
        compound: true,
      };
    if (['frac', 'dfrac', 'tfrac'].includes(token)) {
      const numerator = atom();
      const denominator = atom();
      return { speech: `${groupName(numerator)}，除以${groupName(denominator)}`, compound: true };
    }
    if (token === 'sqrt' || token === '√') {
      if (peek() === '[') throw new MathSpeechError();
      return { speech: `根号下${groupName(atom())}，根号结束`, compound: false };
    }
    if (['text', 'mathrm', 'operatorname'].includes(token)) return atom();
    if (/^\d/.test(token)) return { speech: token, compound: false };
    if (/^[a-zA-Z]$/.test(token)) return { speech: `字母 ${token}`, compound: false };
    if (/^[\u4e00-\u9fff]+$/.test(token)) return { speech: token, compound: false };
    if (names[token]) return { speech: names[token], compound: false };
    throw new MathSpeechError();
  };
  const ops: Record<string, [number, string]> = {
    '=': [1, '等于'],
    '>': [1, '大于'],
    '<': [1, '小于'],
    '≥': [1, '大于等于'],
    '>=': [1, '大于等于'],
    '≤': [1, '小于等于'],
    '<=': [1, '小于等于'],
    '≠': [1, '不等于'],
    '!=': [1, '不等于'],
    '+': [2, '加'],
    '-': [2, '减'],
    '±': [2, '加减'],
    '*': [3, '乘以'],
    '×': [3, '乘以'],
    '/': [3, '除以'],
    '÷': [3, '除以'],
    '^': [4, '次方'],
    _: [5, '下标'],
  };
  function expression(min: number): Expr {
    let left = atom();
    while (index < tokens.length && !['}', ')', ']'].includes(peek())) {
      const token = peek();
      const implicit = !ops[token] && /^(?:[a-zA-Zπαβθ]|\d|\(|\{|sqrt|frac)/.test(token);
      const [precedence, word] = implicit ? ([3, '乘以'] as const) : (ops[token] ?? [0, '']);
      if (!precedence) throw new MathSpeechError();
      if (precedence < min) break;
      if (!implicit) take();
      const right = expression(precedence + (token === '^' ? 0 : 1));
      if (token === '^') {
        left = {
          speech: `${groupName(left)}的${right.speech === '2' ? '平方' : right.speech === '3' ? '立方' : `${groupName(right)}次方`}`,
          compound: false,
        };
      } else if (token === '_') {
        left = { speech: `${groupName(left)}下标${groupName(right)}`, compound: false };
      } else {
        const a = precedence === 3 ? groupName(left) : left.speech;
        const b = precedence >= 2 ? groupName(right) : right.speech;
        left = { speech: `${a}${word}${b}`, compound: precedence <= 3 };
      }
    }
    return left;
  }
  const result = expression(0);
  if (index !== tokens.length) throw new MathSpeechError();
  return result.speech;
}

export function mathToSpeech(text: string): string {
  let result = text
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/<\/?(?:p|div|span|br|strong|em|b|i|ul|ol|li)(?:\s[^>]*)?>/gi, ' ');
  const formulas: string[] = [];
  const save = (value: string) => {
    const index = formulas.push(formulaSpeech(value)) - 1;
    return `\uE000${index}\uE001`;
  };
  result = result.replace(
    /\$\$([\s\S]*?)\$\$|\$([^$]+)\$|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g,
    (_all, a, b, c, d) => save(a ?? b ?? c ?? d),
  );
  result = result.replace(
    /\\(?:frac|dfrac|tfrac|sqrt)\b[a-zA-Z0-9\\{}()[\]^_+\-*/=<>≥≤≠×÷. ]*/g,
    (value) => save(value.trim()),
  );
  // Only math-looking spans are parsed; ordinary Chinese and English words are preserved.
  result = result.replace(
    /[a-zA-Z0-9παβθ√(][a-zA-Z0-9παβθ∞⁰¹²³⁴⁵⁶⁷⁸⁹⁻₀₁₂₃₄₅₆₇₈₉₋\s{}()[\]^_+\-−*/=<>≥≤≠×÷±.]*[a-zA-Z0-9παβθ∞⁰¹²³⁴⁵⁶⁷⁸⁹⁻₀₁₂₃₄₅₆₇₈₉₋)}\]]/gu,
    (value) =>
      /[⁰¹²³⁴⁵⁶⁷⁸⁹⁻₀₁₂₃₄₅₆₇₈₉₋^_=<>≥≤≠×÷√]|\d\s*[+*/−-]|[a-zA-Z]\s*[+*/−-]/u.test(value)
        ? save(value.trim())
        : value,
  );
  result = result.replace(/\*\*|__|`/g, '').replace(/^\s{0,3}(?:#{1,6}\s+|[-*]\s+)/gm, '');
  result = result.replace(
    /(?<!字母 )\b([a-zA-Z])(?=的(?:平方|立方|[一二三四五六七八九十0-9]+次方)|下标)/g,
    '字母 $1',
  );
  result = result.replace(/\uE000(\d+)\uE001/g, (_all, index) => formulas[Number(index)]);
  if (/\\[a-zA-Z]+|[$^_]|[²³≥≤≠]/.test(result)) throw new MathSpeechError();
  return result.replace(/\s+/g, ' ').trim();
}

/** Retains incomplete TeX/groups across model chunks; never splits at a decimal dot. */
export class SpeechSegmenter {
  private buffer = '';
  push(chunk: string, final = false): string[] {
    this.buffer += chunk;
    if (this.buffer.length > 10000) throw new MathSpeechError();
    const out: string[] = [];
    let start = 0,
      braces = 0,
      parens = 0,
      dollars = 0,
      tex = '';
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer[i];
      const previous = this.buffer[i - 1];
      if (c === '$' && previous !== '\\') {
        if (this.buffer[i + 1] === '$') {
          dollars = dollars === 2 ? 0 : 2;
          i++;
          continue;
        }
        if (dollars !== 2) dollars = dollars === 1 ? 0 : 1;
      }
      if (previous === '\\' && (c === '(' || c === '[')) tex = c;
      if (previous === '\\' && ((c === ')' && tex === '(') || (c === ']' && tex === '['))) tex = '';
      if (c === '{') braces++;
      if (c === '}') braces--;
      if (c === '(' || c === '[') parens++;
      if (c === ')' || c === ']') parens--;
      if (braces < 0 || parens < 0) throw new MathSpeechError();
      const punctuation =
        /[。！？!?；;\n]/.test(c) ||
        (c === '.' && !/\d/.test(previous ?? '') && !/\d/.test(this.buffer[i + 1] ?? '')) ||
        (i - start > 60 && /[，,]/.test(c));
      if (!dollars && !tex && !braces && !parens && punctuation) {
        const value = this.buffer.slice(start, i + 1).trim();
        if (value) out.push(value);
        start = i + 1;
      }
    }
    if (final && (dollars || tex || braces || parens)) throw new MathSpeechError();
    if (final && this.buffer.slice(start).trim()) out.push(this.buffer.slice(start).trim());
    this.buffer = final ? '' : this.buffer.slice(start);
    return out;
  }
}
