export const FILTER_KEYWORDS = [
  '比特币', '以太坊', '莱特币', '疫苗', '疫情', '蓬佩奥',
];

// --- Category & Sentiment Labels (shared across analysis components) ---

export const CATEGORY_LABELS = {
  policy: '政策',
  geopolitics: '地缘',
  industry: '行业',
  company: '公司',
  macro: '宏观',
  market_rumor: '传闻',
};

/** 单条信号的多空标签；图表里的「看多/看空」是统计口径，勿混用。 */
export const SENTIMENT_LABELS: Record<string, string> = {
  positive: '利好',
  negative: '利空',
  neutral: '中性',
  mixed: '混合',
};

export const CATEGORY_COLORS = {
  policy: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  geopolitics: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  industry: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  company: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  macro: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  market_rumor: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
};

export const SCORE_COLORS = {
  5: 'bg-red-600 text-white',
  4: 'bg-orange-500 text-white',
  3: 'bg-yellow-500 text-white',
  2: 'bg-gray-400 text-white',
  1: 'bg-gray-300 text-gray-600',
};

// 分数等级中文标签（全站统一词表，与 SCORE_TO_IMPACT 一一对应）
export const SCORE_LABELS = {
  5: '重大',
  4: '重要',
  3: '关注',
  2: '一般',
  1: '噪声',
};

export const SCORE_TO_IMPACT = {
  5: 'critical',
  4: 'significant',
  3: 'moderate',
  2: 'minor',
  1: 'noise',
};

// 影响等级的中文标签（与 SCORE_LABELS 同词表，按 impact_level 枚举取）
export const IMPACT_LABELS: Record<string, string> = {
  critical: '重大',
  significant: '重要',
  moderate: '关注',
  minor: '一般',
  noise: '噪声',
};

// ── 行业名展示归一 ──
// LLM 输出的行业名与行情板块名不一致时,统一到板块名展示(与回测/板块对照行同一词汇)。
// 与 lib/market.ts 的行情映射同源;idempotent:板块名本身不在 key 中,重复调用不变。
export const INDUSTRY_ALIASES: Record<string, string> = {
  '半导体': '半导体材料',
  '光模块': '光通信模块',
};

// 事件线索 related_industries 偶尔被模型写成英文 slug（常见于照抄打分 prompt 的
// category 词表 policy / geopolitics / industry / macro 或自造英文词）。展示与匹配前翻回中文。
export const INDUSTRY_SLUG_LABELS: Record<string, string> = {
  policy: '政策',
  geopolitics: '地缘政治',
  industry: '行业',
  company: '公司',
  macro: '宏观',
  market_rumor: '市场传闻',
  market: '市场',
  tech: '科技',
  technology: '科技',
  ai: '人工智能',
  data_infrastructure: '数据基础设施',
  telecom: '通信',
  finance: '金融',
  energy: '能源',
  shipping: '航运',
  trade: '贸易',
  real_estate: '房地产',
  semiconductor: '半导体',
  semiconductors: '半导体',
  defense: '国防军工',
  military: '军工',
  consumer: '消费',
  retail: '零售',
  healthcare: '医药生物',
  pharma: '医药生物',
  biotech: '生物医药',
  automotive: '汽车',
  auto: '汽车',
  new_energy: '新能源',
  power: '电力',
  utilities: '电力',
  chemicals: '化工',
  steel: '钢铁',
  nonferrous: '有色金属',
  coal: '煤炭',
  agriculture: '农业',
  banking: '银行',
  securities: '证券',
  insurance: '保险',
  internet: '互联网',
  media: '传媒',
  software: '软件',
  hardware: '硬件',
  cloud: '云计算',
  robotics: '机器人',
  machinery: '机械设备',
  construction: '建筑',
  infrastructure: '基建',
  transportation: '交通运输',
  logistics: '物流',
  aviation: '航空',
  aerospace: '航空航天',
  oil: '石油石化',
  oil_gas: '石油石化',
  gas: '天然气',
  natural_gas: '天然气',
  gold: '贵金属',
  precious_metals: '贵金属',
  mining: '矿业',
  copper: '铜',
  environment: '环保',
  tourism: '旅游',
  gaming: '游戏',
};

/** 英文 slug（大小写、空格、连字符不敏感）→ 中文行业名；中文原名原样返回。 */
export function localizeIndustrySlug(name: string): string {
  const key = String(name ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return INDUSTRY_SLUG_LABELS[key] ?? name;
}

export function industryDisplayName(name: string): string {
  const localized = localizeIndustrySlug(name);
  return INDUSTRY_ALIASES[localized] ?? localized;
}

/** 行业列表的展示态：逐项归一为中文并按展示名去重（保序）。 */
export function industryDisplayList(names?: readonly (string | null | undefined)[] | null): string[] {
  if (!Array.isArray(names)) return [];
  return Array.from(new Set(names.map((name) => industryDisplayName(String(name ?? ''))).filter(Boolean)));
}

/** 研究值守触发方式（research watch triggerType）。 */
export const WATCH_TRIGGER_LABELS: Record<string, string> = {
  news: '新闻关键词',
  price: '价格波动',
  alert: '预警事件',
};

// --- 新闻信源展示名（DB/API 存 id，前端统一映射） ---

export const SOURCE_LABELS: Record<string, string> = {
  sina: '新浪',
  '10jqka': '同花顺',
  wallstreetcn: '华尔街见闻',
  eastmoney: '东方财富',
  cls: '财联社',
  // 与 lib/cockpit/sources/registry.ts 的 source id 对齐，漏一个就会在深挖摘要里露出英文 id。
  sse: '上海证券交易所',
  cninfo: '巨潮资讯',
  csrc: '中国证监会',
  tushare: 'Tushare Pro',
  tencent: '腾讯财经',
  akshare: 'AKShare',
  cboe: 'CBOE 延迟行情',
  realtime: '实时行情',
};

export function sourceDisplayName(source: string | null | undefined): string {
  if (!source) return '未知';
  return SOURCE_LABELS[source] ?? source;
}

// --- 证据类型展示名（落库为英文 kind） ---

export const EVIDENCE_KIND_LABELS: Record<string, string> = {
  fact: '事实',
  inference: '推断',
  counter: '反证',
  conclusion: '结论',
  breadth: '广度',
  return: '涨跌',
  momentum: '动量',
  document: '事件',
  turnover: '成交',
  index: '指数',
  overseas: '外盘',
};

export function evidenceKindLabel(kind: string | null | undefined): string {
  if (!kind) return '';
  return EVIDENCE_KIND_LABELS[kind] ?? kind;
}

// --- 投研台 / 驾驶舱枚举展示名（接口与落库为英文，展示层与 Agent 工具统一转中文） ---

export const STAGE_LABELS: Record<string, string> = {
  early: '早期',
  brewing: '发酵中',
  spreading: '全面扩散',
  priced_in: '成熟定价',
};

export const STANCE_LABELS: Record<string, string> = {
  bullish: '看多',
  bearish: '看空',
  neutral: '中性',
};

/** 投研台判断置信度（high/medium/low）。 */
export const DESK_CONFIDENCE_LABELS: Record<string, string> = {
  high: '高置信',
  medium: '中置信',
  low: '低置信',
};

/** 投研台预警严重度（与 SeverityBadge 同词表）。 */
export const SEVERITY_LABELS: Record<string, string> = {
  info: '提示',
  watch: '关注',
  important: '重要',
  critical: '关键',
};

export const JUDGMENT_STATUS_LABELS: Record<string, string> = {
  open: '有效',
  expired: '已过期',
  superseded: '已被替代',
};

export const ALERT_CATEGORY_LABELS: Record<string, string> = {
  market_breadth: '市场广度',
  industry_move: '行业异动',
  document: '政策公告',
  policy: '政策',
  announcement: '公告',
  market: '市场',
};

export const INVESTIGATION_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '深挖中',
  succeeded: '已完成',
  failed: '失败',
};

export const INVESTIGATION_STEP_KIND_LABELS: Record<string, string> = {
  plan: '研究计划',
  tool: '工具',
  evidence: '初始证据',
  counter: '反方核查',
  conclusion: '结论',
  reason: '推理',
  fallback: '降级',
  budget: '预算',
};

export const EVIDENCE_STRENGTH_LABELS: Record<string, string> = {
  thin: '证据偏薄',
  moderate: '证据适中',
  strong: '证据较强',
};

export const DOC_TYPE_LABELS: Record<string, string> = {
  policy: '政策',
  announcement: '公告',
  news: '新闻',
};

/** 组合风险与站内通知的级别（info/warn/critical，与 RiskCard 同词表）。 */
export const RISK_LEVEL_LABELS: Record<string, string> = {
  info: '提示',
  warn: '注意',
  critical: '严重',
};

export const HEALTH_LABELS: Record<string, string> = {
  ok: '正常',
  stale: '延迟',
  error: '异常',
  demo: '示例',
  inactive: '未接入',
};
