import { looksLikeJson, parseJsonLike, repairJson, type NativeToolCall } from './format'

function asToolCall(value: unknown): NativeToolCall | null {
  if (!value || typeof value !== 'object') return null
  const tool = (value as { tool?: unknown }).tool
  if (typeof tool !== 'string') return null
  const args = (value as { args?: unknown }).args
  return {
    tool,
    args: args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
  }
}

/** 从模型文本里识别工具调用；散文中的行内 JSON 不执行。 */
function parseToolCallCandidate(text: string): NativeToolCall | null {
  const trimmed = (text || '').trim()
  const direct = asToolCall(parseJsonLike(trimmed))
  if (direct) return direct
  if (!looksLikeJson(trimmed)) return null
  const repaired = repairJson(trimmed)
  if (repaired !== null && repaired !== trimmed) {
    try {
      return asToolCall(JSON.parse(repaired))
    } catch {
      // 放弃
    }
  }
  return null
}

function fencedBody(text: string): string | null {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  return match ? match[1].trim() : null
}

/**
 * 按顶层括号切分连续 JSON 值。只有每个值都完整闭合才返回结果：
 * 第二个调用被截断时必须整体交回模型纠错，不能只执行第一个。
 */
function splitTopLevelJsonValues(text: string): string[] | null {
  const values: string[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) i++
    if (i >= text.length) break
    if (text[i] !== '{' && text[i] !== '[') return null

    const start = i
    const stack: string[] = []
    let inStr = false
    let esc = false
    let complete = false
    for (; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{' || ch === '[') stack.push(ch)
      else if (ch === '}' || ch === ']') {
        const open = stack.pop()
        if (!open || (open === '{' && ch !== '}') || (open === '[' && ch !== ']')) return null
        if (stack.length === 0) {
          i++
          complete = true
          break
        }
      }
    }
    if (!complete) return null
    values.push(text.slice(start, i).trim())
  }
  return values.length > 0 ? values : null
}

/**
 * 模型会把多个调用拼成连续对象或 JSON 数组；旧解析按“第一个完整 JSON”修复，
 * 后面的调用被静默丢弃，模型反复重发直到触顶。这里一次取出整批。
 */
export function tryParseToolCalls(content: string): NativeToolCall[] {
  const trimmed = (content || '').trim()
  if (!trimmed) return []

  const parsed = parseJsonLike(trimmed)
  if (Array.isArray(parsed)) {
    const calls = parsed.map(asToolCall)
    return calls.length > 0 && calls.every((call): call is NativeToolCall => call !== null)
      ? calls
      : []
  }
  if (parsed && typeof parsed === 'object') {
    const single = asToolCall(parsed)
    return single ? [single] : []
  }

  if (looksLikeJson(trimmed)) {
    const target = fencedBody(trimmed) ?? trimmed
    const chunks = splitTopLevelJsonValues(target)
    if (!chunks) {
      // 批量中途截断：不退回单调用解析，否则又会只执行第一个
      if ((target.match(/"tool"\s*:/g) ?? []).length > 1) return []
    } else {
      const calls: NativeToolCall[] = []
      for (const chunk of chunks) {
        const call = parseToolCallCandidate(chunk)
        if (!call?.tool) return []
        calls.push(call)
      }
      if (calls.length > 0) return calls
    }
  }

  const single = tryParseToolCall(trimmed)
  return single?.tool ? [{ tool: single.tool, args: single.args ?? {} }] : []
}

export function tryParseToolCall(content: string): { tool?: string; args?: Record<string, unknown> } | null {
  const trimmed = (content || '').trim()
  const direct = parseToolCallCandidate(trimmed)
  if (direct?.tool) return direct

  // 说明文字 + 独立末行工具 JSON（常见误输出；行内引用 JSON 仍不解析）
  const lines = trimmed.split('\n')
  if (lines.length > 1) {
    const lastLine = lines[lines.length - 1].trim()
    const tail = parseToolCallCandidate(lastLine)
    if (tail?.tool) return tail
  }

  const fenceMatch = trimmed.match(/\n```(?:json)?\s*\n([\s\S]*?)\n```\s*$/)
  if (fenceMatch) {
    const tail = parseToolCallCandidate(`\`\`\`json\n${fenceMatch[1]}\n\`\`\``)
    if (tail?.tool) return tail
  }

  return null
}
