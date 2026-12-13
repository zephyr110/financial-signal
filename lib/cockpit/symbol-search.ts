import { getDb } from '../db'
import { normalizeCode } from './codes'

export interface SymbolMatch {
  code: string
  name: string
  industry?: string
}

/**
 * 名称/代码检索：精确匹配优先，其次代码前缀、名称包含。
 * symbols 只有几千行，直接扫描即可，不引入额外索引。
 */
export async function searchSymbols(query: string, limit = 8): Promise<SymbolMatch[]> {
  const q = query.trim()
  if (!q) return []
  const normalized = normalizeCode(q)
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT code, name, industry_l1 FROM symbols
          WHERE code = ? OR name = ? OR code LIKE ? OR name LIKE ?
          ORDER BY CASE WHEN code = ? OR name = ? THEN 0
                        WHEN name LIKE ? THEN 1 ELSE 2 END, code
          LIMIT ?`,
    args: [
      normalized || '',
      q,
      `${q.slice(0, 6)}%`,
      `%${q}%`,
      normalized || '',
      q,
      `${q.slice(0, 6)}%`,
      Math.max(1, Math.min(20, Math.floor(limit))),
    ],
  })
  return (res.rows as unknown as Array<Record<string, unknown>>)
    .map((row) => ({
      code: row.code == null ? '' : String(row.code),
      name: row.name == null ? '' : String(row.name),
      industry: row.industry_l1 == null ? undefined : String(row.industry_l1),
    }))
    .filter((row) => row.code && row.name)
}

export async function lookupSymbolName(code: string): Promise<string | undefined> {
  const db = await getDb()
  const res = await db.execute({ sql: 'SELECT name FROM symbols WHERE code = ?', args: [code] })
  const name = res.rows[0]?.name
  return name == null ? undefined : String(name)
}

/**
 * 把用户口语中的名称解析为代码。精确同名优先；模糊命中多只时返回候选，
 * 由调用方报错并让用户确认，绝不替用户挑一个。
 */
export async function resolveSymbolName(input: string): Promise<SymbolMatch[] | SymbolMatch | null> {
  const name = input.trim()
  if (!name) return null
  const matches = await searchSymbols(name, 8)
  const exact = matches.filter((item) => item.name === name)
  const pool = exact.length > 0 ? exact : matches
  if (pool.length === 1) return pool[0]
  if (pool.length === 0) return null
  return pool
}
