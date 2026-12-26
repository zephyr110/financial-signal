/**
 * 场内基金代码段：沪市 5 开头（ETF/LOF/REITs），深市 15/16/18 开头。
 * 只做板别与默认涨跌幅判断，基金名称等元数据以 fund_basics 为准。
 */

export type FundCategory = '宽基指数' | '行业主题' | '债券' | '商品' | '跨境' | '货币'

export interface FundUniverseEntry {
  code: string
  name: string
  category: FundCategory
}

/**
 * 默认关注的流动性较好的场内基金；追加在股票研究池之后，不挤占 60 只股票名额。
 * 没有短期国债现券/逆回购的接入，短期国债的敞口用 0-3 年国债、短融、货币 ETF 表达。
 */
export const FUND_UNIVERSE: readonly FundUniverseEntry[] = [
  // 宽基指数
  { code: '510300.SH', name: '沪深300ETF', category: '宽基指数' },
  { code: '510500.SH', name: '中证500ETF', category: '宽基指数' },
  { code: '512100.SH', name: '中证1000ETF', category: '宽基指数' },
  { code: '510050.SH', name: '上证50ETF', category: '宽基指数' },
  { code: '588000.SH', name: '科创50ETF', category: '宽基指数' },
  { code: '159915.SZ', name: '创业板ETF', category: '宽基指数' },
  // 行业主题
  { code: '512880.SH', name: '证券ETF', category: '行业主题' },
  { code: '512480.SH', name: '半导体ETF', category: '行业主题' },
  { code: '515030.SH', name: '新能源车ETF', category: '行业主题' },
  { code: '512010.SH', name: '医药ETF', category: '行业主题' },
  { code: '512800.SH', name: '银行ETF', category: '行业主题' },
  { code: '510880.SH', name: '红利ETF', category: '行业主题' },
  // 债券：利率债（短→长）、信用债与可转债
  { code: '511010.SH', name: '国债ETF', category: '债券' },
  { code: '511580.SH', name: '短国债ETF', category: '债券' },
  { code: '511260.SH', name: '十年国债ETF', category: '债券' },
  { code: '511090.SH', name: '30年国债ETF', category: '债券' },
  { code: '511360.SH', name: '短融ETF', category: '债券' },
  { code: '511520.SH', name: '政金债ETF', category: '债券' },
  { code: '511030.SH', name: '公司债ETF', category: '债券' },
  { code: '511380.SH', name: '可转债ETF', category: '债券' },
  // 商品
  { code: '518880.SH', name: '黄金ETF', category: '商品' },
  // 跨境
  { code: '513100.SH', name: '纳指ETF', category: '跨境' },
  { code: '513180.SH', name: '恒生科技ETF', category: '跨境' },
  { code: '513500.SH', name: '标普500ETF', category: '跨境' },
  // 货币（现金管理）
  { code: '511880.SH', name: '银华日利ETF', category: '货币' },
  { code: '511990.SH', name: '华宝添益ETF', category: '货币' },
  { code: '511660.SH', name: '建信添益ETF', category: '货币' },
]

export function fundUniverseCodes(): string[] {
  return FUND_UNIVERSE.map((entry) => entry.code)
}

export function fundBoardForCode(symbolCode: string): 'fund_sh' | 'fund_sz' | null {
  const m = /^(\d{6})\.(SH|SZ)$/.exec(symbolCode)
  if (!m) return null
  const [, code, exchange] = m
  if (exchange === 'SH' && code.startsWith('5')) return 'fund_sh'
  if (exchange === 'SZ' && /^(15|16|18)/.test(code)) return 'fund_sz'
  return null
}

export function isFundCode(symbolCode: string): boolean {
  return fundBoardForCode(symbolCode) !== null
}

/**
 * 基金默认 10% 涨跌幅；跟踪创业板/科创板的 ETF 与对应指数同为 20%。
 * 名称与业绩基准都看一下，避免只靠名称漏判（如「双创 ETF」）。
 */
export function fundLimitPctBp(name: string, benchmark: string | null = null): number {
  return /创业板|科创/.test(`${name} ${benchmark ?? ''}`) ? 2000 : 1000
}
