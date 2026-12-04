/**
 * 初中 + 高中数学 14 大核心模块与子课题分组（用于防数据泄漏的按组切分）
 * 覆盖：函数导数极限、三角反三角、数列求和、复数、向量与立体解析几何、排列组合与统计概率分布、集合逻辑等。
 */

export const STUDENT_NAMES = ['小林', '小周', '小陈', '小许', '小赵', '小吴', '小唐', '小叶'];

export const EXPRESSIONS = [
  { id: 'active', label: '积极主动，敢于发表想法和提问' },
  { id: 'responsive', label: '回答问题积极，需要引导时能跟上思路' },
  { id: 'reserved', label: '偏内向谨慎，回答简短、不确定时会犹豫确认' },
];

export const PRIOR_KNOWLEDGE_LEVELS = [
  { id: 'strong', label: '前置知识较扎实，能做推理和追问' },
  { id: 'mixed', label: '能完成基础计算，解释推导和边界条件时需要支持' },
  { id: 'support', label: '基础偏薄弱，容易在符号、条件和步骤上卡壳' },
];

export const MATH_MODULES = [
  // ==================== 初中数学（6 个模块） ====================
  {
    moduleId: 'junior_fraction_radical',
    stage: '初中数学',
    title: '分式与二次根式',
    subtopics: [
      { groupId: 'j_fr_1', topic: '分式有意义与值为零的条件', boardExamples: ['\\frac{x^2-1}{x-1}=0', '\\frac{x+2}{x^2-4}'] },
      { groupId: 'j_fr_2', topic: '分式方程去分母与增根检验', boardExamples: ['\\frac{2}{x-3}+1=\\frac{x}{x-3}', '\\frac{1}{x+1}=\\frac{2}{x^2-1}'] },
      { groupId: 'j_fr_3', topic: '二次根式的性质与化简', boardExamples: ['\\sqrt{a^2}=|a|', '\\sqrt{12}-\\sqrt{3}', '\\frac{1}{\\sqrt{2}+1}'] },
      { groupId: 'j_fr_4', topic: '负整数指数幂与科学记数法', boardExamples: ['a^{-2}=\\frac{1}{a^2} (a\\ne 0)', '2.5\\times 10^{-4}'] },
    ],
    misconceptions: [
      '忘记检查分母不能等于零，直接把分子等于零的解都当成答案',
      '把根号下 a 的平方直接写成 a，忽略 a 小于零的情况',
      '误认为根号下 a 加 b 等于根号 a 加根号 b',
    ],
  },
  {
    moduleId: 'junior_quadratic_eq',
    stage: '初中数学',
    title: '一元二次方程与根的判别式',
    subtopics: [
      { groupId: 'j_qe_1', topic: '配方法与求根公式推导', boardExamples: ['x^2-6x+5=0', 'x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}'] },
      { groupId: 'j_qe_2', topic: '根的判别式与实数根个数', boardExamples: ['\\Delta=b^2-4ac\\ge 0', 'kx^2-2x+1=0'] },
      { groupId: 'j_qe_3', topic: '一元二次方程根与系数的关系', boardExamples: ['x_1+x_2=-\\frac{b}{a}', 'x_1 x_2=\\frac{c}{a}', 'x_1^2+x_2^2=(x_1+x_2)^2-2x_1 x_2'] },
      { groupId: 'j_qe_4', topic: '因式分解法解方程', boardExamples: ['x(x-2)=x-2', '(2x-1)^2=9'] },
    ],
    misconceptions: [
      '方程两边同时除以含 x 的因式，漏掉 x 等于零或因式等于零的根',
      '讨论有两个实数根时忘记二次项系数不能等于零',
      '把两根之和记成 b 除以 a，漏了前面的负号',
    ],
  },
  {
    moduleId: 'junior_functions',
    stage: '初中数学',
    title: '一次函数、反比例函数与二次函数',
    subtopics: [
      { groupId: 'j_fn_1', topic: '一次函数斜率与截距的几何意义', boardExamples: ['y=-2x+3', 'k>0, b<0'] },
      { groupId: 'j_fn_2', topic: '反比例函数图像与增减性', boardExamples: ['y=\\frac{k}{x} (k\\ne 0)', 'x_1<x_2<0'] },
      { groupId: 'j_fn_3', topic: '二次函数顶点式与平移规律', boardExamples: ['y=2(x-1)^2-3', 'y=ax^2+bx+c'] },
      { groupId: 'j_fn_4', topic: '二次函数与 x 轴交点及最值', boardExamples: ['x=-\\frac{b}{2a}', 'y_{\\min}=\\frac{4ac-b^2}{4a}'] },
    ],
    misconceptions: [
      '二次函数向左平移时把 x 加 h 误写成 x 减 h',
      '说反比例函数 k 大于零时 y 随 x 增大而减小，忘了加“在每个象限内”',
      '把对称轴公式记成负的二 a 分之 b 时漏掉负号',
    ],
  },
  {
    moduleId: 'junior_inequality_abs',
    stage: '初中数学',
    title: '不等式、不等式组与绝对值',
    subtopics: [
      { groupId: 'j_in_1', topic: '一元一次不等式两边同乘负数变号', boardExamples: ['-3x+2\\ge 8', '\\frac{x-1}{2}-\\frac{2x+1}{3}<1'] },
      { groupId: 'j_in_2', topic: '含参一元一次不等式组的解集', boardExamples: ['x>a, x\\le 3', 'a\\ge 3'] },
      { groupId: 'j_in_3', topic: '绝对值的几何意义与分类讨论', boardExamples: ['|x-2|+|x+1|=5', '|2x-1|\\le 3'] },
    ],
    misconceptions: [
      '不等式两边同乘或同除以负数时忘记改变不等号方向',
      '含参不等式组判断端点能否取等号时把小于等于误判为小于',
      '去掉绝对值符号时直接照抄原式，不做正负分类讨论',
    ],
  },
  {
    moduleId: 'junior_geometry',
    stage: '初中数学',
    title: '三角形、勾股定理与圆',
    subtopics: [
      { groupId: 'j_geo_1', topic: '勾股定理及逆定理应用', boardExamples: ['a^2+b^2=c^2', 'AB=\\sqrt{3^2+4^2}=5'] },
      { groupId: 'j_geo_2', topic: '相似三角形的判定与面积比', boardExamples: ['\\triangle ADE \\sim \\triangle ABC', '\\frac{S_1}{S_2}=k^2'] },
      { groupId: 'j_geo_3', topic: '圆周角定理与垂径定理', boardExamples: ['\\angle ACB=\\frac{1}{2}\\angle AOB', 'r^2=d^2+(\\frac{l}{2})^2'] },
      { groupId: 'j_geo_4', topic: '弧长与扇形面积公式', boardExamples: ['l=\\frac{n\\pi r}{180}', 'S=\\frac{n\\pi r^2}{360}=\\frac{1}{2}lr'] },
    ],
    misconceptions: [
      '把相似三角形的面积比直接当成相似比，忘记平方',
      '用勾股定理时没确认哪条边是斜边，直接把两个已知数平方相加',
      '一条弦所对的圆周角忘记考虑优弧和劣弧两种互补情况',
    ],
  },
  {
    moduleId: 'junior_prob_stat',
    stage: '初中数学',
    title: '统计量与基础概率',
    subtopics: [
      { groupId: 'j_ps_1', topic: '中位数、众数与加权平均数', boardExamples: ['\\bar{x}=\\frac{x_1+x_2+\\cdots+x_n}{n}'] },
      { groupId: 'j_ps_2', topic: '方差的意义与计算', boardExamples: ['s^2=\\frac{1}{n}[(x_1-\\bar{x})^2+\\cdots+(x_n-\\bar{x})^2]'] },
      { groupId: 'j_ps_3', topic: '列举法与树状图求古典概型概率', boardExamples: ['P(A)=\\frac{m}{n}'] },
    ],
    misconceptions: [
      '求中位数前忘记先把数据从小到大排序',
      '误以为方差越大表示数据越稳定',
      '放回抽样和不放回抽样混淆，分母少减了一',
    ],
  },

  // ==================== 高中数学（8 个模块，覆盖全部高频复杂公式） ====================
  {
    moduleId: 'senior_sets_logic',
    stage: '高中数学',
    title: '集合、区间、常用逻辑与基本不等式',
    subtopics: [
      { groupId: 's_sl_1', topic: '集合交并补、空集与区间表示', boardExamples: ['A\\cap B=\\varnothing', 'B\\subseteq A', '[a,b] \\text{ 与 } (a,b)', '(-\\infty, 2]'] },
      { groupId: 's_sl_2', topic: '充要条件、逻辑联结词与量词否定', boardExamples: ['p\\Leftrightarrow q', 'p\\Rightarrow q', '\\neg p', 'p\\wedge q, p\\vee q', '\\forall x\\in R, \\exists x_0\\in R'] },
      { groupId: 's_sl_3', topic: '基本不等式一正二定三相等', boardExamples: ['a+b\\ge 2\\sqrt{ab} (a>0, b>0)', 'x+\\frac{4}{x}\\ge 4'] },
    ],
    misconceptions: [
      '讨论集合 B 包含于 A 时漏掉 B 可以是空集的情况',
      '否定全称命题时只否定了结论，忘记把任意改成存在',
      '使用基本不等式求最值时忘记验证取等号的条件能否成立',
    ],
  },
  {
    moduleId: 'senior_exp_log_inv',
    stage: '高中数学',
    title: '指数、对数与反函数',
    subtopics: [
      { groupId: 's_el_1', topic: '指数函数单调性与反函数概念', boardExamples: ['y=a^x (a>0, a\\ne 1)', 'f^{-1}(x)=\\log_a x', 'f(f^{-1}(x))=x'] },
      { groupId: 's_el_2', topic: '常用对数、自然对数与换底公式', boardExamples: ['\\log_a(MN)=\\log_a M+\\log_a N', '\\ln x', '\\lg x', '\\log_a b=\\frac{\\ln b}{\\ln a}'] },
      { groupId: 's_el_3', topic: '对数型复合函数定义域与单调性', boardExamples: ['f(x)=\\log_2(x^2-2x-3)', 'y=\\ln(1-x)'] },
    ],
    misconceptions: [
      '把反函数 f 逆 x 的含义和函数倒数混淆，以为求反函数就是取倒数',
      '求对数型复合函数单调区间时忘记先限制真数大于零',
      '底数含参数 a 时不区分 a 大于一和零到一之间两种情况',
    ],
  },
  {
    moduleId: 'senior_trig',
    stage: '高中数学',
    title: '三角函数、反三角与解三角形',
    subtopics: [
      { groupId: 's_tr_1', topic: '同角三角函数关系与诱导公式', boardExamples: ['\\sin^2 x+\\cos^2 x=1', '\\tan x=\\frac{\\sin x}{\\cos x}', '\\cos(\\frac{\\pi}{2}-x)=\\sin x'] },
      { groupId: 's_tr_2', topic: '三角函数图像变换与二倍角公式', boardExamples: ['y=A\\sin(\\omega x+\\varphi)', '\\cos 2x=2\\cos^2 x-1', '\\sin 2x=2\\sin x\\cos x'] },
      { groupId: 's_tr_3', topic: '反三角函数的值域与运算', boardExamples: ['y=\\arcsin x, x\\in[-1,1]', 'y=\\arccos x', 'y=\\arctan x'] },
      { groupId: 's_tr_4', topic: '正弦定理与余弦定理解三角形', boardExamples: ['\\frac{a}{\\sin A}=\\frac{b}{\\sin B}=2R', 'c^2=a^2+b^2-2ab\\cos C'] },
    ],
    misconceptions: [
      '已知赛恩 x 求扣赛恩 x 时不判断象限直接取正值',
      '把反正弦阿克赛恩 x 的值域和反余弦阿克扣赛恩 x 的值域记混',
      '图像平移时没有把欧米伽提出来就直接按 φ 平移',
    ],
  },
  {
    moduleId: 'senior_sequence',
    stage: '高中数学',
    title: '数列通项、前 n 项和与西格玛求和',
    subtopics: [
      { groupId: 's_sq_1', topic: '等差数列通项与前 n 项和', boardExamples: ['a_n=a_1+(n-1)d', 'S_n=\\frac{n(a_1+a_n)}{2}'] },
      { groupId: 's_sq_2', topic: '等比数列求和与公比分类讨论', boardExamples: ['a_n=a_1 q^{n-1}', 'S_n=\\frac{a_1(1-q^n)}{1-q} (q\\ne 1)'] },
      { groupId: 's_sq_3', topic: '求和符号西格玛与裂项相消', boardExamples: ['\\sum_{i=1}^n a_i', '\\sum_{i=1}^n \\frac{1}{i(i+1)}=1-\\frac{1}{n+1}'] },
      { groupId: 's_sq_4', topic: '已知 S_n 求通项 a_n', boardExamples: ['a_n=S_n-S_{n-1} (n\\ge 2)', 'a_1=S_1'] },
    ],
    misconceptions: [
      '用 S 下标 n 减 S 下标 n 减一求通项后，忘记单独检验 n 等于一',
      '等比数列求和直接套分式公式，忘记讨论公比 q 等于一的情况',
      '用西格玛求和拆项时把首尾留下的项数算错',
    ],
  },
  {
    moduleId: 'senior_complex',
    stage: '高中数学',
    title: '复数及其几何意义',
    subtopics: [
      { groupId: 's_cx_1', topic: '复数的概念与虚数单位平方', boardExamples: ['z=a+bi (a,b\\in R)', 'i^2=-1', 'z\\text{ 为纯虚数}\\Leftrightarrow a=0, b\\ne 0'] },
      { groupId: 's_cx_2', topic: '共轭复数与复数的模', boardExamples: ['\\bar{z}=a-bi', '|z|=\\sqrt{a^2+b^2}', 'z\\cdot\\bar{z}=|z|^2'] },
      { groupId: 's_cx_3', topic: '复数的除法与复平面几何意义', boardExamples: ['\\frac{1+i}{1-i}=i', '|z-z_0|=r'] },
    ],
    misconceptions: [
      '把虚部误认为带虚数单位 i 的 b i，而不是实数 b',
      '判断纯虚数时只要求实部等于零，忘了虚部不能等于零',
      '算复数 z 的模时把 b 前面的负号也带进去导致少加了平方',
    ],
  },
  {
    moduleId: 'senior_vector_geo',
    stage: '高中数学',
    title: '平面与空间向量、立体几何及圆锥曲线',
    subtopics: [
      { groupId: 's_vg_1', topic: '向量数量积、模与夹角', boardExamples: ['\\vec{a}\\cdot\\vec{b}=|\\vec{a}||\\vec{b}|\\cos\\langle\\vec{a},\\vec{b}\\rangle', '\\overrightarrow{AB}=\\overrightarrow{OB}-\\overrightarrow{OA}'] },
      { groupId: 's_vg_2', topic: '空间法向量、线面垂直与平行', boardExamples: ['\\vec{n}\\perp\\alpha', 'l\\parallel\\alpha', '\\vec{a}\\cdot\\vec{n}=0', '\\vec{a}\\times\\vec{b}'] },
      { groupId: 's_vg_3', topic: '椭圆标准方程与几何性质', boardExamples: ['\\frac{x^2}{a^2}+\\frac{y^2}{b^2}=1 (a>b>0)', 'a^2=b^2+c^2', 'e=\\frac{c}{a}'] },
      { groupId: 's_vg_4', topic: '双曲线、抛物线与直线联立判别式', boardExamples: ['\\frac{x^2}{a^2}-\\frac{y^2}{b^2}=1', 'y=\\pm\\frac{b}{a}x', '\\Delta=b^2-4ac>0'] },
    ],
    misconceptions: [
      '把两向量夹角为锐角直接等价于数量积大于零，忘了排除同向共线',
      '椭圆里 a 平方等于 b 平方加 c 平方，和双曲线的 c 平方等于 a 平方加 b 平方记反',
      '用空间法向量求二面角时直接把余弦值当成锐角二面角，没看图形判断正负',
    ],
  },
  {
    moduleId: 'senior_derivative_limit',
    stage: '高中数学',
    title: '导数、二阶导数与极限概念',
    subtopics: [
      { groupId: 's_dl_1', topic: '导数记号与基本求导法则', boardExamples: ["f'(x)", "\\frac{dy}{dx}", "(\\ln x)'=\\frac{1}{x}", "(e^x)'=e^x"] },
      { groupId: 's_dl_2', topic: '二阶导数与极值单调性判别', boardExamples: ["f''(x)", "\\frac{d^2y}{dx^2}", "f'(x_0)=0", "f(x)=x^3-3x"] },
      { groupId: 's_dl_3', topic: '导数定义与函数极限直观理解', boardExamples: ["\\lim_{x\\to x_0} f(x)", "\\lim_{x\\to\\infty} f(x)", "f'(x_0)=\\lim_{\\Delta x\\to 0}\\frac{f(x_0+\\Delta x)-f(x_0)}{\\Delta x}"] },
      { groupId: 's_dl_4', topic: '含参函数单调性与切线方程', boardExamples: ["f(x)=\\ln x-ax", "y-f(x_0)=f'(x_0)(x-x_0)"] },
    ],
    misconceptions: [
      '认为一阶导数等于零的点就一定是极值点，忘记检查左右导数是否变号',
      '求过某点的切线和在某点处的切线混淆，直接把给定点当切点',
      '看极限式子时误以为分子分母可以直接把趋近于零的数代进去算零除以零',
    ],
  },
  {
    moduleId: 'senior_prob_comb',
    stage: '高中数学',
    title: '排列组合、条件概率、分布与回归统计',
    subtopics: [
      { groupId: 's_pc_1', topic: '排列数与组合数的应用', boardExamples: ['\\mathrm{A}_n^k=\\frac{n!}{(n-k)!}', '\\mathrm{C}_n^k=\\frac{n!}{k!(n-k)!}', '\\mathrm{C}_n^k=\\mathrm{C}_n^{n-k}'] },
      { groupId: 's_pc_2', topic: '条件概率与事件独立性', boardExamples: ['P(B|A)=\\frac{P(AB)}{P(A)}', 'P(AB)=P(A)P(B)'] },
      { groupId: 's_pc_3', topic: '二项分布与正态分布', boardExamples: ['X\\sim B(n,p)', 'E(X)=np', 'X\\sim N(\\mu,\\sigma^2)'] },
      { groupId: 's_pc_4', topic: '线性回归方程、相关系数与样本方差', boardExamples: ['\\hat{y}=\\hat{b}x+\\hat{a}', '\\bar{x}, \\bar{y}', '\\rho', 's^2, \\sigma^2'] },
    ],
    misconceptions: [
      '分不清题目该用排列 A n 取 k 还是组合 C n 选 k，把无序选人算成了有序排列',
      '算条件概率 P 在 A 发生条件下 B 的概率时，分母写成了事件 B 的概率',
      '把总体方差西格玛平方和标准差西格玛混淆，或者把二项分布期望和方差公式记混',
    ],
  },
];

/** 行为分布：40% 正常作答，30% 带误解作答，20% 主动提问，10% 通用课堂简短对话 */
export const BEHAVIOR_TYPES = [
  {
    id: 'correct_math',
    weight: 0.4,
    label: '正确口语作答（含数学公式口语化）',
    guidance:
      '学生准确或基本准确地回答老师的问题，回答中必须自然包含至少1个本课题相关的数学公式或表达式，且公式读法 100% 准确并全部用纯中文口语说出。',
  },
  {
    id: 'misconception_math',
    weight: 0.3,
    label: '带典型数学思路误解的口语作答（公式读音仍须准确）',
    guidance:
      '学生按自己的常见数学思路误解给出不完整或推理/条件有误的回答，但公式本身的读音必须完全正确（绝不故意读错符号），不要自我点破“我的误解是…”。',
  },
  {
    id: 'proactive_question',
    weight: 0.2,
    label: '主动提出含公式的具体疑问',
    guidance:
      '学生在听老师讲解或看黑板时，主动举手提出一个具体的、带数学公式或边界条件的困惑或追问，公式读音完全正确且全部用纯中文口语表达。',
  },
  {
    id: 'general_classroom',
    weight: 0.1,
    label: '通用课堂简短交互（防过拟合）',
    guidance:
      '自然的课堂短互动（如确认听懂了、请求老师再讲一遍刚才那步、回答概念性问题等），保持真实中学生口吻。',
  },
];
