import { describe, it, expect } from 'vitest'
import { newsPipelineKey, NEWS_PIPELINE_BUCKET_MS } from '../lib/cockpit/news-pipeline'

describe('newsPipelineKey', () => {
  it('同一 30 分钟窗口共用一个桶键', () => {
    const a = newsPipelineKey(new Date('2026-12-09T05:00:00.000Z'))
    const b = newsPipelineKey(new Date('2026-12-09T05:29:59.999Z'))
    expect(NEWS_PIPELINE_BUCKET_MS).toBe(30 * 60_000)
    expect(a).toBe(b)
    expect(a).toBe('live-news:2026-12-09T05:00:00.000Z')
  })

  it('跨桶键不同', () => {
    expect(newsPipelineKey(new Date('2026-12-09T05:29:59.999Z')))
      .not.toBe(newsPipelineKey(new Date('2026-12-09T05:30:00.000Z')))
  })

  it('手动抓取用独立键，不占用自动桶', () => {
    const at = new Date('2026-12-09T05:10:00.000Z')
    const manual = newsPipelineKey(at, { force: true })
    expect(manual).toBe('manual-news:2026-12-09T05:10:00.000Z')
    expect(manual).not.toBe(newsPipelineKey(at))
  })
})
