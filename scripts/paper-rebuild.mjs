#!/usr/bin/env node
// paper-rebuild：从只追加流水重建现金/持仓/可用数量并与物化表比对；不一致时置 LEDGER_MISMATCH 停机（退出码 1）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = { json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--db') out.db = argv[++i]
    else if (arg === '--trade-date') out.tradeDate = argv[++i]
    else throw new Error(`未知参数: ${arg}`)
  }
  return out
}

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (err) {
  console.error(err.message)
  process.exit(2)
}

if (args.help) {
  console.log(`用法: node scripts/paper-rebuild.mjs [--db <sqlite 文件>] [--trade-date YYYY-MM-DD] [--json]

不带 --db 时沿用应用自身的库解析（NEWS_DB_PATH / db-config.json / 默认 ./news_archive.db）。
有偏差的账户会被置 LEDGER_MISMATCH 停机；退出码 0=一致，1=有偏差，2=执行失败。`)
  process.exit(0)
}
if (args.db) {
  process.env.NEWS_DB_PATH = path.resolve(args.db)
  process.env.DB_BACKEND = 'local'
}

// Node 24 自带类型擦除；这里只补 Next 风格的无扩展名相对导入与 @/ 别名。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(ROOT, specifier.slice(2))
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { url: pathToFileURL(cand).href, shortCircuit: true }
        }
      }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
      if (!fs.existsSync(base) || fs.statSync(base).isDirectory()) {
        for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return { url: pathToFileURL(cand).href, shortCircuit: true }
          }
        }
      }
    }
    return nextResolve(specifier, context)
  },
})

let exitCode = 2
let db = null
const out = console.log.bind(console)
if (args.json) {
  // 首次建库的迁移日志走 stderr，避免污染 --json 的 stdout。
  console.log = (...a) => console.error(...a)
}
try {
  const rebuild = await import(pathToFileURL(path.join(ROOT, 'lib/ops/rebuild.ts')).href)
  const dbMod = await import(pathToFileURL(path.join(ROOT, 'lib/db.ts')).href)
  const result = await rebuild.verifyPaperLedgerRebuild({ tradeDate: args.tradeDate })
  exitCode = result.ok ? 0 : 1
  if (args.json) {
    out(JSON.stringify(result, null, 2))
  } else {
    console.log(`paper-rebuild ${result.checkedAt} · 交易日 ${result.tradeDate}`)
    if (result.ok) {
      console.log(`账本重建与物化表一致：${result.accounts} 个账户`)
    } else {
      for (const drift of result.driftAccounts) {
        console.log(`[偏差] ${drift.kind} ${drift.accountId}`)
        for (const diff of drift.diffs) console.log(`  - ${diff}`)
      }
      console.log(`已置 LEDGER_MISMATCH 停机：${result.killSwitched.join(', ') || '（无）'}`)
    }
  }
  try {
    const client = await dbMod.getDb()
    await client.close?.()
  } catch { /* 关库失败不影响退出码 */ }
} catch (err) {
  console.error(err instanceof Error ? err.stack || err.message : String(err))
  exitCode = 2
}
process.exit(exitCode)
