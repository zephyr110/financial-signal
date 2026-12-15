import { confidenceLabel } from './format'
import type {
  Confidence,
  ConfidenceInputs,
  TodayPayload,
  ValidationIssue,
  ValidationResult,
} from './types'

const ADVICE_PATTERNS: Array<{ re: RegExp; message: string }> = [
  { re: /买入|卖出|加仓|减仓|清仓|建仓|补仓|低吸|高抛|离场|入场|抄底|逃顶|满仓|空仓/, message: '出现交易动作指令' },
  { re: /目标价|止盈|止损|预期收益|翻倍/, message: '出现价格目标或收益承诺' },
  { re: /(建议|推荐)(买|卖|持有|加仓|减仓)/, message: '出现直接买卖建议' },
]

// 硬交易指令：叙述/简报层仍按严格口径拦截（含价格目标与收益承诺）。
const TRADE_INSTRUCTION =
  /买入|卖出|加仓|减仓|清仓|建仓|补仓|低吸|高抛|离场|入场|抄底|逃顶|满仓|空仓|止损|止盈|目标价|预期收益|翻倍/
const DIRECT_TRADE_SUGGESTION = /(?:建议|推荐)(?:买|卖|持有|加仓|减仓|增持|减持)/
// 原硬词表不含“持有”，“建议/可以持有”这类持仓指令也要纳入数据依据门槛。
const DIRECT_HOLD_ADVICE =
  /(?:建议|推荐|应该|应当|值得|适合|不妨|可考虑|可以考虑|可以|可|宜)[^。；，\n]{0,4}(?:继续|坚定|长期|中线|短线|逢低|逢高|逐步|分批|适当|适度)?持有/
const RETURN_GUARANTEE =
  /(?:保证|承诺|确保)[^。；，\n]{0,8}(?:收益|回报|盈利|上涨|涨停|翻倍|增值)|稳赚|必赚|保本|包赚|无风险|稳赚不赔|一定(?:上涨|涨停|翻倍)/
// 研究层面的姿态词：叙述层仍拦截，Agent 问答允许（例如“建议关注…、等待验证”）。
const STANCE_LANGUAGE = /建议|推荐|操作|持有|观望/

const TRADE_ACTIONS =
  '买入|卖出|加仓|减仓|清仓|建仓|补仓|低吸|高抛|离场|入场|抄底|逃顶|满仓|空仓|止损|止盈|持有'

// Agent 出口的放宽口径：描述/引用模拟盘记录、市场资金、研报评级或风险条件时，
// 里面的“买入/卖出”等词不是在给用户下指令，先剔除再判断是否还剩可操作建议。
const SYSTEM_CONTEXT =
  '投资顾问|模拟盘|影子账户|影子执行|主账户|子账户|账户|持仓|组合|决策卡|候选|计划|委托|成交|订单|规则引擎|风控|复盘|记录|任务|该卡|这张卡|该笔|净值'
const THIRD_PARTY = '券商|机构|研报|分析师|卖方|媒体|报道|报告|一致预期|评级机构|投行|大行'
const MARKET_FLOW =
  '北向资金|北向|陆股通|沪股通|深股通|南向资金|南向|主力资金|主力|超大单|大单|游资|机构席位|公募|私募|基金|社保|险资|外资|股东|高管|融资|融券|两融|席位|龙虎榜'
const ADVICE_WORDS_RE = /建议|推荐|应该|应当|务必|必须|立即|马上|果断|直接|请|可以/

const CONDITIONAL_RISK = new RegExp(
  String.raw`(?:若|如果|一旦|假如|假设|倘若|要是|跌破|跌穿|失守|否则|届时)[^。；\n]{0,40}(?:止损|止盈|卖出|离场|减仓|清仓)(?:离场|止损|止盈|卖出|减仓|清仓)?`,
  'g',
)
const CONDITIONAL_RISK_REVERSE = new RegExp(
  String.raw`(?:止损|止盈|卖出|离场|减仓|清仓)[^。；\n]{0,12}(?:若|如果|一旦|假如|跌破|跌穿|失守)`,
  'g',
)
const RISK_DISCUSSION = /(?:风险|风控|纪律|机制|原则|策略|规则|预案|失效条件)[^。；\n]{0,16}(?:止损|止盈)/g

function stripUnlessDirective(text: string, re: RegExp): string {
  return text.replace(re, (match) => (ADVICE_WORDS_RE.test(match) ? match : ''))
}

// 风险讨论豁免只覆盖止损/止盈本身；句子里夹着买卖主动作时仍按可操作建议处理。
function stripRiskDiscussion(text: string, re: RegExp): string {
  return text.replace(re, (match) => {
    if (ADVICE_WORDS_RE.test(match)) return match
    const withoutStops = match.replace(/止损|止盈/g, '')
    return /买入|卖出|加仓|减仓|清仓|建仓|补仓|持有|抄底|逃顶|低吸|高抛|满仓|空仓/.test(withoutStops)
      ? match
      : ''
  })
}

// 先剔除免责/否定、转述问句、描述性引用与条件性风险表述。
const NON_ADVICE_STRIPS: RegExp[] = [
  /不构成[^。；\n]{0,20}(?:建议|推荐)/g,
  new RegExp(
    String.raw`(?:禁止|不得|切勿|不要|避免|不应|不建议|不推荐|不宜|不必|无需|没有|没|暂未|尚未|并未|未曾|未(?![来])|不会|不能|不可|拒绝|不设|未设|不给出|未给出|不提供|未提供|不承诺|未承诺|不保证|未保证|无法|难以)[^。；，,\n建议推荐应该应当可以]{0,16}(?:${TRADE_ACTIONS}|目标价|预期收益|收益|回报)`,
    'g',
  ),
  new RegExp(
    String.raw`(?:是否值得|是否应该|是否|能否|能不能|该不该|要不要|是不是|可不可以|值不值得|有没有必要|有无必要)[^。；，,\n建议推荐应该应当可以]{0,12}(?:${TRADE_ACTIONS}|目标价)`,
    'g',
  ),
  new RegExp(String.raw`[^。；，\n]{0,10}(?:${TRADE_ACTIONS})[^。；，\n]{0,6}(?:吗|呢)[？?]?`, 'g'),
  // 通用风险提示与业务增长类“翻倍”、第三方评级与目标价、金融科目
  /(?:买入|卖出|加仓|减仓|操作)(?:需|须|要)?谨慎/g,
  /(?:业绩|利润|净利润|归母净利润|营收|营业收入|收入|盈利|产能|出货|出货量|销量|订单|产量|份额|规模|装机|发电量)[^。；\n]{0,6}翻倍/g,
  /(?:买入|卖出)(?:评级|额|金额|量|均价|价|价格|席位|返售|回购|份额|股数)/g,
  new RegExp(String.raw`(?:维持|重申|上调|下调|首次覆盖|给予|获|评级)[^。；\n]{0,8}(?:买入|卖出)(?:评级)?`, 'g'),
  new RegExp(String.raw`(?:${THIRD_PARTY})[^。；\n]{0,20}(?:目标价|预期收益)`, 'g'),
  /(?:买入返售|卖出回购)/g,
  // 市场资金/股东行为
  new RegExp(
    String.raw`(?:${MARKET_FLOW})[^。；\n]{0,8}(?:净买入|净卖出|买入|卖出|加仓|减仓|清仓|建仓|补仓|持有|入场|离场)`,
    'g',
  ),
  /[一-龥]{0,4}(?:资金|盘|筹码)(?:入场|离场|流入|流出|涌入)/g,
  /(?:抄底|避险|增量|杠杆|两融|北向|外资|主力|场内|场外)资金/g,
  // 模拟盘/投资顾问/规则引擎等系统记录
  new RegExp(String.raw`(?:${SYSTEM_CONTEXT})[^。；\n]{0,12}(?:${TRADE_ACTIONS}|目标价|预期收益)`, 'g'),
  /(?:买入|卖出|加仓|减仓|清仓|建仓|补仓|持有)(?:计划|记录|决策|委托|订单|信号|名单|明细|执行)/g,
  // 抽象的止损纪律，不含具体点位
  /(?:止损|止盈)(?:纪律|机制|原则|策略|规则|条件|触发|计划|设置)/g,
]

/** 发现硬交易指令（买卖动作、仓位、目标价、收益承诺）。 */
export function findTradeInstruction(text: string): boolean {
  if (!text) return false
  return TRADE_INSTRUCTION.test(text) || DIRECT_TRADE_SUGGESTION.test(text)
}

const NUMERIC_DATA_TOKEN = String.raw`[+-]?\d+(?:,\d{3})*(?:\.\d+)?`
const DATA_UNIT = String.raw`(?:%|亿|万亿|万|千|倍|bp|基点|个百分点|点|元|美元|港元|吨|台|片|辆|GWh|MWh|GW|MW|家|座|款|颗|部)`
const DATA_METRIC = String.raw`(?:营收|营业收入|收入|净利润|归母净利润|扣非净利润|毛利|毛利率|净利率|ROE|ROA|ROIC|EPS|PE|PB|PS|PEG|市盈率|市净率|市销率|估值|股息率|分红率|资产负债率|现金流|经营性现金流|资本开支|研发费用|费用率|增速|同比增长|环比增长|同比|环比|成交额|成交量|换手率|涨幅|跌幅|涨跌幅|振幅|净流入|净流出|净买入|净卖出|融资余额|融资买入额|两融余额|市值|总市值|股价|收盘价|现价|均价|价格|报价|出厂价|现货价|期货价|库存|开工率|产能利用率|出货量|销量|产量|产能|市占率|份额|渗透率|国产化率|订单|在手订单|合同|中标|装机量|发电量|社融|CPI|PPI|PMI|GDP|LPR|MLF|利率|汇率|指数|上涨|下跌|收涨|收跌|规模|占比|比重|分位)`

// 指标 + 数值（允许口径修饰词，如“营收同比 +35%”）或数值 + 指标；止损/目标价/仓位等
// 操作参数不在 DATA_METRIC 中，不能把它们自身当成“数据分析依据”。
const DATA_BASIS_PATTERNS: RegExp[] = [
  new RegExp(String.raw`${DATA_METRIC}[^。；，,\n\d]{0,10}${NUMERIC_DATA_TOKEN}\s*(?:${DATA_UNIT})`, 'i'),
  new RegExp(String.raw`${NUMERIC_DATA_TOKEN}\s*(?:${DATA_UNIT})[^。；，,\n\d]{0,6}${DATA_METRIC}`, 'i'),
  new RegExp(
    String.raw`${DATA_METRIC}\s*(?:为|约|达|至|在|处于|：|:|=)?\s*${NUMERIC_DATA_TOKEN}\s*(?:${DATA_UNIT}|分位|年|个月)?`,
    'i',
  ),
  new RegExp(String.raw`(?:涨逾|跌逾|上涨|下跌|收涨|收跌|涨|跌)\s*(?:逾|超|近|约|达)?\s*${NUMERIC_DATA_TOKEN}\s*(?:%|个百分点|点|bp)`),
]
const DATA_BASIS_MARKER =
  /数据显示|据[^。；\n]{0,15}(?:数据|统计|报道|公告|财报|研报|报告|披露|简报|新闻)|数据|来源|显示|公告|财报|年报|季报|中报|业绩快报|研报|报告|简报|新闻|报道|统计|披露|回测|测算|预计|预测|同比|环比|因为|由于|基于|依据|原因|对比|相较|较|高于|低于|改善|走弱|走强|上行|下行|扩张|收缩|验证|趋势|阶段|机构|北向|主力|资金|行情|盘面|估值|分位|支撑|压力|驱动|受益|得益于|意味着|表明/

/** 文本是否给出了明确的、基于数据分析的依据（具体指标数值 + 来源/分析口径）。 */
export function hasExplicitDataBasis(text: string): boolean {
  if (!text) return false
  const cleaned = text
    .normalize('NFKC')
    .replace(
      /(?:目标(?:价|价格)|止损|止盈|仓位|持仓比例|建仓比例|加仓比例|减仓比例|总仓位|预期收益)[^。；，,\n]{0,12}/g,
      ' ',
    )
    .replace(/\b(?:SH|SZ|BJ)?\d{6}(?:\.(?:SH|SZ|BJ))?\b/gi, ' ')
    .replace(/\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ')
  if (!DATA_BASIS_PATTERNS.some((re) => re.test(cleaned))) return false
  return DATA_BASIS_MARKER.test(cleaned)
}

/**
 * Agent 出口用：放宽为“有依据才放行”。
 * - 先剔除免责/否定、转述问句、模拟盘与第三方记录、条件性风险表述，避免误拦；
 * - 剩余文本含交易动作/操作建议时，必须能给出明确的基于数据分析的依据（指标数值 + 来源/分析口径）；
 * - 无数据依据的建议仍拦截并触发改写；收益保证类表述始终拦截。
 */
export function findActionableTradeInstruction(text: string): boolean {
  if (!text) return false
  const normalized = text.normalize('NFKC')
  let stripped = normalized
  for (const re of NON_ADVICE_STRIPS) stripped = stripped.replace(re, '')
  stripped = stripUnlessDirective(stripped, CONDITIONAL_RISK)
  stripped = stripUnlessDirective(stripped, CONDITIONAL_RISK_REVERSE)
  stripped = stripRiskDiscussion(stripped, RISK_DISCUSSION)
  if (RETURN_GUARANTEE.test(stripped)) return true
  const hasDirective =
    TRADE_INSTRUCTION.test(stripped) ||
    DIRECT_TRADE_SUGGESTION.test(stripped) ||
    DIRECT_HOLD_ADVICE.test(stripped)
  if (!hasDirective) return false
  return !hasExplicitDataBasis(normalized)
}

/** 发现研究姿态词（建议/推荐/持有/观望）；单独出现不等于交易指令。 */
export function findStanceLanguage(text: string): boolean {
  return Boolean(text) && STANCE_LANGUAGE.test(text)
}

/** 叙述/简报层更严：既有硬指令，也有仓位姿态词。 */
export function findStrongAdvice(text: string): boolean {
  return findTradeInstruction(text) || findStanceLanguage(text)
}

const CHINESE_NUMERAL = '[零〇一二三四五六七八九十百千万亿两]'
const NUMERIC_CLAIM = new RegExp(
  `\\d|${CHINESE_NUMERAL}+(?:成|倍|个百分点|个点|%)|百分之${CHINESE_NUMERAL}+`,
)

/** 全角数字、中文数字与百分比都算数字主张；仅“一定/一致”这类无单位词不误伤。 */
export function containsNumericClaim(text: string): boolean {
  return NUMERIC_CLAIM.test(text.normalize('NFKC'))
}

/** 返回命中的违规片段；空数组表示通过。只检查生成内容，不检查页脚免责声明。 */
export function findAdviceLanguage(text: string): string[] {
  if (!text) return []
  const hits: string[] = []
  for (const { re, message } of ADVICE_PATTERNS) {
    if (re.test(text)) hits.push(message)
  }
  return hits
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * 置信度由服务端输入决定，LLM 只能解释不能修改：
 * 完整度 35% + 新鲜度 25% + 口径一致 25% + 来源质量 15%。
 */
export function computeConfidence(inputs: ConfidenceInputs): Confidence {
  const safe: ConfidenceInputs = {
    completeness: clamp01(inputs.completeness),
    freshness: clamp01(inputs.freshness),
    agreement: clamp01(inputs.agreement),
    sourceQuality: clamp01(inputs.sourceQuality),
  }
  const score =
    0.35 * safe.completeness +
    0.25 * safe.freshness +
    0.25 * safe.agreement +
    0.15 * safe.sourceQuality
  const rounded = Math.round(score * 1000) / 1000
  return { score: rounded, label: confidenceLabel(rounded), inputs: safe }
}

function issue(issues: ValidationIssue[], code: string, message: string, severity: 'warn' | 'fail' = 'fail') {
  issues.push({ code, message, severity })
}

function checkText(
  issues: ValidationIssue[],
  code: string,
  text: string,
  maxLen = 240,
  lengthSeverity: 'warn' | 'fail' = 'warn',
) {
  if (!text || !text.trim()) {
    issue(issues, code, '内容为空')
    return
  }
  if (text.length > maxLen) issue(issues, code, `内容超过 ${maxLen} 字`, lengthSeverity)
  for (const hit of findAdviceLanguage(text)) issue(issues, `${code}.advice`, hit)
}

function validConfidence(c: Confidence, issues: ValidationIssue[]) {
  if (!c || !Number.isFinite(c.score) || c.score < 0 || c.score > 1) {
    issue(issues, 'confidence.score', '置信度必须在 0..1')
    return
  }
  for (const key of ['completeness', 'freshness', 'agreement', 'sourceQuality'] as const) {
    const v = c.inputs?.[key]
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      issue(issues, `confidence.${key}`, '置信度分项必须在 0..1')
    }
  }
  if (c.label !== confidenceLabel(c.score)) {
    issue(issues, 'confidence.label', '置信度标签与分数不一致')
  }
}

/**
 * 简报发布前校验：来源可追溯、事实节点存在、必须有反证、结论收尾、
 * 置信度字段完整，且不出现交易指令。校验失败时调用方应降级为 facts only。
 */
export function validateBriefPayload(
  payload: TodayPayload,
  knownFactIds: Set<string>,
  knownSourceIds: Set<string>,
): ValidationResult {
  const issues: ValidationIssue[] = []
  if (!payload || typeof payload !== 'object') {
    return { ok: false, issues: [{ code: 'payload', message: '简报为空', severity: 'fail' }] }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.tradeDate || '')) {
    issue(issues, 'tradeDate', '交易日格式必须为 YYYY-MM-DD')
  }
  if (!Array.isArray(payload.indices) || payload.indices.length === 0) {
    // 指数缺失时 buildDailyBrief 会降级为“不形成方向判断”，仍可发布数据质量记录。
    issue(issues, 'indices', '指数行情缺失，简报降级为数据质量记录', 'warn')
  }
  if (!Array.isArray(payload.dataQuality) || payload.dataQuality.length === 0) {
    issue(issues, 'dataQuality', '必须展示数据质量')
  }
  const b = payload.breadth
  if (!b || ![b.up, b.flat, b.down, b.limitUp, b.limitDown].every((n) => Number.isFinite(n) && n >= 0)) {
    issue(issues, 'breadth', '涨跌家数必须为非负数')
  }
  if (!payload.turnover || !Number.isFinite(payload.turnover.value) || payload.turnover.value < 0) {
    issue(issues, 'turnover', '成交额必须为非负数')
  }

  checkText(issues, 'hero.claim', payload.hero?.claim || '', 180)
  validConfidence(payload.hero?.confidence, issues)

  const evidence = payload.hero?.evidence || []
  if (evidence.length < 4) issue(issues, 'evidence.length', '证据脊柱至少需要 4 个节点', 'warn')
  const kinds = new Set(evidence.map((e) => e.kind))
  for (const kind of ['fact', 'inference', 'counter', 'conclusion'] as const) {
    if (!kinds.has(kind)) issue(issues, `evidence.${kind}`, `证据脊柱缺少 ${kind} 节点`)
  }
  if (evidence.length > 0 && evidence[evidence.length - 1].kind !== 'conclusion') {
    issue(issues, 'evidence.order', '证据脊柱必须以结论节点收尾')
  }
  for (const e of evidence) {
    checkText(issues, `evidence.${e.id || 'unknown'}`, e.label || '', 160)
    if (e.kind === 'fact') {
      if (!e.id || !knownFactIds.has(e.id)) {
        issue(issues, 'evidence.fact.ref', `事实节点 ${e.id || '(空)'} 不在事实包中`)
      }
      if (!e.source?.id) issue(issues, 'evidence.fact.source', '事实节点必须带来源')
    }
    if (e.source && !knownSourceIds.has(e.source.id)) {
      issue(issues, 'evidence.source', `来源 ${e.source.id} 未登记`)
    }
  }

  for (const d of payload.documents || []) {
    checkText(issues, `document.${d.id}`, d.title || '', 200)
    if (!d.source?.id || !knownSourceIds.has(d.source.id)) {
      issue(issues, 'document.source', `文档 ${d.id} 的来源未登记`)
    }
  }
  for (const impact of payload.impacts || []) {
    checkText(issues, `impact.${impact.code}`, impact.headline || '', 120)
    checkText(issues, `impact.${impact.code}.detail`, impact.detail || '', 260)
    for (const e of impact.evidence || []) {
      if (e.source && !knownSourceIds.has(e.source.id)) {
        issue(issues, 'impact.source', `个人影响 ${impact.code} 的来源未登记`)
      }
    }
  }
  if (payload.narrative) {
    if (typeof payload.narrative.text !== 'string' || !payload.narrative.model) {
      issue(issues, 'narrative.shape', '模型叙述层缺少正文或模型标识')
    } else {
      checkText(issues, 'narrative', payload.narrative.text, 320)
      if (containsNumericClaim(payload.narrative.text)) {
        issue(issues, 'narrative.numbers', '模型叙述层不得引入数字；数字只由事实区展示')
      }
      if (findStrongAdvice(payload.narrative.text)) {
        issue(issues, 'narrative.advice', '模型叙述层不得出现交易指令或仓位姿态')
      }
    }
  }
  for (const line of payload.tomorrow || []) checkText(issues, 'tomorrow', line, 120)
  if (!payload.tomorrow || payload.tomorrow.length === 0) {
    issue(issues, 'tomorrow.empty', '“明日看什么”不能为空', 'warn')
  }

  return { ok: issues.every((i) => i.severity !== 'fail'), issues }
}

export function validateThesis(thesis: { title: string; claim: string; invalidation: string[] }): ValidationResult {
  const issues: ValidationIssue[] = []
  // 用户手写的论点字段按硬上限拒绝；模型生成的简报文本仍只告警。
  checkText(issues, 'thesis.title', thesis.title || '', 80, 'fail')
  checkText(issues, 'thesis.claim', thesis.claim || '', 300, 'fail')
  if (!Array.isArray(thesis.invalidation) || thesis.invalidation.length === 0) {
    issue(issues, 'thesis.invalidation', '论点必须有至少一条失效条件')
  } else {
    for (const line of thesis.invalidation) checkText(issues, 'thesis.invalidation.line', line, 160, 'fail')
  }
  return { ok: issues.every((i) => i.severity !== 'fail'), issues }
}
