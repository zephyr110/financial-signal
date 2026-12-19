import type { SourceHealth } from '@/lib/cockpit/types'
import { sourceHealthHint } from '@/lib/cockpit/format'
import { SectionHeader, SourceHealthRail } from './bits'

/** 任务中心的数据源状态模块：全站唯一的完整数据源健康入口。 */
export function SourceHealthSection({ sources }: { sources: SourceHealth[] }) {
  const detail = sources.length === 0
    ? '各来源最近一次同步的结果；异常与滞后排在最前。'
    : `各来源最近一次同步的结果；异常与滞后排在最前 · ${sourceHealthHint(sources)}`
  return (
    <section id="source-health" className="ck-section scroll-mt-24" aria-labelledby="source-health-title">
      <SectionHeader id="source-health-title" title="数据源状态" detail={detail} />
      <div className="ck-card ck-card-pad">
        <SourceHealthRail sources={sources} />
      </div>
    </section>
  )
}
