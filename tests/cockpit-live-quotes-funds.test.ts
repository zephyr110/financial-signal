import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { fundUniverseCodes } from '../lib/cockpit/fund-codes'

/**
 * 盘中快照名额：股票按优先级截断到 60 只，基金与指数不占名额，
 * 否则默认基金池（代码排序靠后）会被挤掉，投资顾问盘中就没有快照价买卖 ETF/债券。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-live-quotes-funds-test-'))
let liveQuotes: typeof import('../lib/cockpit/sources/live-quotes')
let dbModule: typeof import('../lib/db')

describe('盘中快照的基金名额', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'live-quotes-funds.db')
    vi.resetModules()
    liveQuotes = await import('../lib/cockpit/sources/live-quotes')
    dbModule = await import('../lib/db')
    const db = await dbModule.getDb()
    const now = new Date().toISOString()
    // 65 只自选股 + 1 只不在默认基金池里的自选基金：股票超出 60 只名额，基金应全部保留。
    for (let i = 0; i < 65; i += 1) {
      const code = `600${String(i).padStart(3, '0')}.SH`
      await db.execute({
        sql: 'INSERT INTO watchlist_items (code, note, created_at) VALUES (?, NULL, ?)',
        args: [code, now],
      })
    }
    await db.execute({
      sql: 'INSERT INTO watchlist_items (code, note, created_at) VALUES (?, NULL, ?)',
      args: ['511220.SH', now],
    })
  })

  it('60 只股票名额之外仍请求默认基金池、自选基金与指数', async () => {
    const tradeEpoch = Math.floor(Date.now() / 1000) - 90
    const payload = {
      rc: 0,
      data: {
        total: 1,
        diff: [{ f2: 190, f3: 0, f12: '600000', f13: 1, f14: '浦发银行', f18: 190, f124: tradeEpoch }],
      },
    }
    const urls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const result = await liveQuotes.refreshLiveQuotes({ fetchImpl })
    expect(result.source).toBe('eastmoney')
    const joined = urls.join('|')
    // 股票正好截断在 60 只：600000–600059 在，600064 不在。
    expect(joined).toContain('1.600059')
    expect(joined).not.toContain('1.600064')
    // 默认基金池（含短国债/短融/货币 ETF）、自选基金与指数都不受 60 只限制。
    for (const code of [...fundUniverseCodes(), '511220.SH']) {
      const id = code.endsWith('.SH') ? `1.${code.slice(0, 6)}` : `0.${code.slice(0, 6)}`
      expect(joined).toContain(id)
    }
    for (const id of ['1.000001', '0.399001', '0.399006']) expect(joined).toContain(id)
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
