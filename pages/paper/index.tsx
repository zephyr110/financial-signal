import { useCallback } from 'react'
import Head from 'next/head'
import Link from 'next/link'
import { useRouter } from 'next/router'
import type { GetServerSideProps } from 'next'
import { Bot } from 'lucide-react'
import type { SourceHealth } from '@/lib/cockpit/types'
import { getSourceHealth } from '@/lib/cockpit/repo'
import { serializable } from '@/lib/cockpit/page-data'
import { buildPaperSummary, type PaperSummary } from '@/lib/paper/summary'
import { liveQuotesAvailable } from '@/lib/cockpit/live-mode'
import { CockpitShell } from '@/components/cockpit/cockpit-shell'
import { PaperSetup } from '@/components/paper/paper-setup'
import { PaperOverview } from '@/components/paper/paper-overview'
import { buttonVariants } from '@/components/ui/button'

interface PaperPageProps {
  summary: PaperSummary | null
  sourceHealth: SourceHealth[]
  /** 估值是否用了盘中快照；视图据此选择权益分母与文案。 */
  livePricing?: boolean
  loadError?: string
}

export const getServerSideProps: GetServerSideProps<PaperPageProps> = async () => {
  let sourceHealth: SourceHealth[] = []
  try {
    sourceHealth = await getSourceHealth()
  } catch {
    // 来源状态只作页脚参考，失败不该挡住模拟盘本体。
  }
  try {
    const livePricing = await liveQuotesAvailable()
    const summary = await buildPaperSummary({ live: livePricing })
    return { props: serializable({ summary, sourceHealth, livePricing }) }
  } catch (err) {
    console.error('[paper]', err instanceof Error ? err.message : err)
    return {
      props: {
        summary: null,
        sourceHealth,
        loadError: '模拟盘数据暂时不可用，请稍后刷新。',
      },
    }
  }
}

export default function PaperPage({ summary, sourceHealth, livePricing = false, loadError }: PaperPageProps) {
  const router = useRouter()
  const refresh = useCallback(async () => {
    await router.replace(router.asPath, undefined, { scroll: false })
  }, [router])

  return (
    <>
      <Head>
        <title>模拟盘 · 财经信号</title>
        <meta name="description" content="投资经理实验：50 万虚拟本金全权交给 agent 自主决策，对照上证指数验证稳健增值能力" />
      </Head>
      <CockpitShell
        title="模拟盘"
        eyebrow="投资经理实验"
        subtitle="50 万虚拟本金全权交给投资经理 agent 自主决策与成交，你不需要操作。这里只回答一件事：它能否稳健增值。"
        asOf={summary?.generatedAt}
        sourceHealth={sourceHealth}
        headerAction={
          <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/paper/agent">
            <Bot /> 投资经理战绩
          </Link>
        }
      >
        {loadError && <div className="ck-error-banner">{loadError}</div>}
        {!summary ? (
          !loadError && <div className="ck-error-banner">模拟盘数据为空，请稍后刷新。</div>
        ) : summary.setupRequired || !summary.experiment ? (
          <PaperSetup onChanged={refresh} />
        ) : (
          <PaperOverview summary={summary} onChanged={refresh} livePricing={livePricing} />
        )}
      </CockpitShell>
    </>
  )
}
