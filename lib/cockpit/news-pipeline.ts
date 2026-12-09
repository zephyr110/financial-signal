import { enqueueTask, scheduleTaskDrain } from './tasks'

/** 30 分钟一个幂等桶：dev 内置调度器与桌面 cron 端点共用同一键，避免重复入队。 */
export const NEWS_PIPELINE_BUCKET_MS = 30 * 60_000

/** 桶键：同一 30 分钟窗口内的自动调度只对应一个 news_pipeline 任务。 */
export function newsPipelineKey(at: Date, { force = false } = {}): string {
  // 手动抓取独立成键：即使当前桶已跑过也能补一轮，不与自动调度互相吞并。
  if (force) return `manual-news:${at.toISOString()}`
  const bucket = new Date(Math.floor(at.getTime() / NEWS_PIPELINE_BUCKET_MS) * NEWS_PIPELINE_BUCKET_MS)
  return `live-news:${bucket.toISOString()}`
}

/**
 * 新闻管线唯一入口：抓取→分析→深挖→事件线索由任务队列串行执行。
 * dev 与桌面端都走这里，保证同一套处理逻辑和 30 分钟节奏。
 */
export async function enqueueNewsPipeline(at = new Date(), { force = false } = {}) {
  const task = await enqueueTask({
    type: 'news_pipeline',
    params: {},
    idempotencyKey: newsPipelineKey(at, { force }),
  })
  if (task.status === 'queued' || task.status === 'running') scheduleTaskDrain()
  return task
}
