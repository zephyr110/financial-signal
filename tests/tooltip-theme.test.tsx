import fs from 'fs'
import path from 'path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Hint } from '@/components/ui/hint'

/**
 * 全局 Tooltip 深色主题适配：
 *  - 弹层与箭头引用 --tooltip / --tooltip-foreground，而不是 bg-foreground/text-background
 *    （后者在深色主题会反转成近白底）
 *  - globals.css 分别为浅色与深色定义 tooltip 底色/文字色，且深色浮层高于卡片一档
 *  - 两套主题文字对比度均需达到 WCAG AA（≥ 4.5）
 */

const globalsCss = fs.readFileSync(path.join(process.cwd(), 'styles/globals.css'), 'utf8')

function cssBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = globalsCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  if (!match) throw new Error(`missing css block ${selector}`)
  return match[1]
}

function hexToken(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`))
  if (!match) throw new Error(`missing color token ${name}`)
  return match[1]
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('全局 Tooltip 深色主题', () => {
  it('弹层与箭头使用 tooltip 语义 token，不再使用前景/背景反转', async () => {
    render(
      <Hint content="说明文字">
        <button type="button">触发</button>
      </Hint>,
    )
    fireEvent.focus(screen.getByRole('button', { name: '触发' }))
    const content = await screen.findByText('说明文字')

    expect(content).toHaveAttribute('data-slot', 'tooltip-content')
    // type-tooltip 角色类同时给出字号/行高/字重与 color: var(--tooltip-foreground)
    expect(content).toHaveClass('bg-tooltip', 'type-tooltip', 'shadow-md', 'ring-1')
    expect(content).not.toHaveClass('bg-foreground')
    expect(content).not.toHaveClass('text-background')

    const arrow = content.querySelector('[class*="rotate-45"]')
    expect(arrow).not.toBeNull()
    expect(arrow).toHaveClass('bg-tooltip', 'fill-tooltip')
    expect(arrow).not.toHaveClass('bg-foreground')
    expect(arrow).not.toHaveClass('fill-foreground')
  })

  it('globals.css 为浅色与深色分别定义 tooltip token，深色浮层高于卡片且对比度达 AA', () => {
    const root = cssBlock(':root')
    const dark = cssBlock('.dark')

    expect(root).toMatch(/--tooltip:\s*#[0-9a-fA-F]{6}/)
    expect(root).toMatch(/--tooltip-foreground:\s*#[0-9a-fA-F]{6}/)
    expect(dark).toMatch(/--tooltip:\s*#[0-9a-fA-F]{6}/)
    expect(dark).toMatch(/--tooltip-foreground:\s*#[0-9a-fA-F]{6}/)
    expect(globalsCss).toContain('--color-tooltip: var(--tooltip);')
    expect(globalsCss).toContain('--color-tooltip-foreground: var(--tooltip-foreground);')

    const lightBg = hexToken(root, '--tooltip')
    const lightFg = hexToken(root, '--tooltip-foreground')
    const darkBg = hexToken(dark, '--tooltip')
    const darkFg = hexToken(dark, '--tooltip-foreground')

    expect(contrast(lightBg, lightFg)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(darkBg, darkFg)).toBeGreaterThanOrEqual(4.5)
    // 深色下要是"深色浮层"：明显暗于浅色主题的反转白底，且比卡片亮一档以免融在一起
    expect(luminance(darkBg)).toBeLessThan(0.1)
    expect(luminance(darkBg)).toBeGreaterThan(luminance(hexToken(dark, '--card')))
    expect(darkBg).not.toBe(lightBg)
  })
})
