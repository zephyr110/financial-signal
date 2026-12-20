import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { CONTENT_GUTTER } from '@/lib/layout-classes'

/**
 * 间距 / 圆角 token 守卫：
 *  - 角色档只在 globals.css @theme static 定义（JSX 走命名工具类，cockpit.css 走 var()）
 *  - cockpit.css 不再有裸数值圆角与旧 --ck-* 间距/圆角变量
 *  - JSX 不再使用旧圆角档位与重复的响应式间距写法；任意值只留给几何对齐 / 安全区
 */

const globalsCss = fs.readFileSync(path.join(process.cwd(), 'styles/globals.css'), 'utf8')
const cockpitCss = fs.readFileSync(path.join(process.cwd(), 'styles/cockpit.css'), 'utf8')

function collect(dir: string, exts: string[]): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = []
  const walk = (abs: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (exts.includes(path.extname(entry.name))) {
        out.push({ rel: path.relative(process.cwd(), full), text: fs.readFileSync(full, 'utf8') })
      }
    }
  }
  walk(path.join(process.cwd(), dir))
  return out
}

const jsxFiles = [...collect('components', ['.tsx', '.ts', '.jsx', '.js']), ...collect('pages', ['.tsx', '.ts', '.jsx', '.js'])]

describe('间距 / 圆角 token 守卫', () => {
  it('globals.css 在 @theme static 定义间距与圆角角色 token', () => {
    const theme = globalsCss.match(/@theme static\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    for (const name of ['gutter', 'page-top', 'page-bottom', 'section', 'panel', 'hero', 'head']) {
      expect(theme).toMatch(new RegExp(`--spacing-${name}:\\s*\\d+px`))
    }
    expect(theme).toMatch(/--radius-xs:\s*2px/)
    expect(theme).toMatch(/--radius-sm:\s*4px/)
    expect(theme).toMatch(/--radius-md:\s*6px/)
    expect(theme).toMatch(/--radius-lg:\s*8px/)
    expect(theme).toMatch(/--radius-xl:\s*12px/)
    expect(theme).toMatch(/--radius-2xl:\s*16px/)
    expect(theme).toMatch(/--radius-3xl:\s*24px/)
    expect(theme).toMatch(/--radius-4xl:\s*32px/)
    expect(theme).toMatch(/--radius-pill:\s*999px/)
    for (const role of ['chip', 'item', 'control', 'card', 'hero']) {
      expect(theme).toMatch(new RegExp(`--radius-${role}:\\s*var\\(--radius-[a-z0-9]+\\)`))
    }
    // 旧的单一 --radius 桥接变量已移除
    expect(globalsCss).not.toMatch(/--radius:\s/)
  })

  it('cockpit.css 的 border-radius 只用 token / 50% / 0 / inherit，且无旧 --ck-* 变量', () => {
    const values = [...cockpitCss.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1].trim())
    expect(values.length).toBeGreaterThan(0)
    for (const value of values) {
      expect(value, `cockpit.css border-radius: ${value}`).toMatch(/^(var\(--radius-[a-z0-9]+\)|50%|0|inherit)$/)
    }
    for (const legacy of ['--ck-radius', '--ck-panel-pad', '--ck-hero-pad', '--ck-panel-head-y', '--ck-section-gap']) {
      expect(cockpitCss, `legacy ${legacy}`).not.toContain(legacy)
    }
  })

  it('JSX 不再使用旧圆角档位与重复的响应式留白写法', () => {
    const bad: string[] = []
    const patterns: [string, RegExp][] = [
      ['legacy radius', /(?<![A-Za-z0-9-])rounded-(sm|md|lg|xl|2xl|3xl|4xl)(?![A-Za-z0-9-])/],
      ['card padding pair', /p-4 sm:p-5(?![0-9])/],
      ['gutter pair', /px-4 sm:px-6(?![0-9])/],
    ]
    for (const { rel, text } of jsxFiles) {
      for (const [label, pattern] of patterns) {
        const match = text.match(pattern)
        if (match) bad.push(`${rel}: ${label} (${match[0]})`)
      }
    }
    expect(bad).toEqual([])
    expect(CONTENT_GUTTER).toBe('px-gutter')
  })

  it('任意值间距只留给几何对齐 / 安全区', () => {
    const allowed = new Set([
      'pb-[env(safe-area-inset-bottom)]',
      'pb-[calc(3.5rem+env(safe-area-inset-bottom))]',
      'ml-[calc(--spacing(2)-1px)]',
      'p-[3px]',
      'pr-[calc(var(--spacing-gutter)+6px)]',
    ])
    const rx = /(?<![A-Za-z0-9-])-?(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr)-\[[^\]]+\]/g
    const bad: string[] = []
    for (const { rel, text } of jsxFiles) {
      for (const match of text.matchAll(rx)) {
        if (!allowed.has(match[0])) bad.push(`${rel}: ${match[0]}`)
      }
    }
    expect(bad).toEqual([])
  })
})
