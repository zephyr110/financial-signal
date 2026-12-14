import { useCallback } from 'react'
import Head from 'next/head'
import Link from 'next/link'
import { useRouter } from 'next/router'
import type { GetServerSideProps } from 'next'
import { Bot } from 'lucide-react'
import type { SourceHealth } from '@/lib/cockpit/types'
import { getSourceHealth } from '@/lib/cockpit/repo'
import { formatCny } from '@/lib/cockpit/format'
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
  /** ?onboard=1：已有实验时以只读模式重看四步引导。 */
  onboard?: boolean
}

export const getServerSideProps: GetServerSideProps<PaperPageProps> = async (context) => {
  const onboardQuery = context.query.onboard
  const onboard = onboardQuery === '1' || (Array.isArray(onboardQuery) && onboardQuery.includes('1'))
  let sourceHealth: SourceHealth[] = []
  try {
    sourceHealth = await getSourceHealth()
  } catch {
    // 来源状态只作页脚参考，失败不该挡住模拟盘本体。
  }
  try {
    const livePricing = await liveQuotesAvailable()
    const summary = await buildPaperSummary({ live: livePricing })
    return { props: serializable({ summary, sourceHealth, livePricing, onboard }) }
  } catch (err) {
    console.error('[paper]', err instanceof Error ? err.message : err)
    return {
      props: {
        summary: null,
        sourceHealth,
        loadError: '模拟盘数据暂时不可用，请稍后刷新。',
        onboard,
      },
    }
  }
}

export default function PaperPage({ summary, sourceHealth, livePricing = false, loadError, onboard = false }: PaperPageProps) {
  const router = useRouter()
  const refresh = useCallback(async () => {
    // 引导页刷新会停留在 ?onboard=1；没有实验时创建成功必须回到干净地址，否则会落进只读引导。
    await router.replace(onboard ? '/paper' : router.asPath, undefined, { scroll: false })
  }, [onboard, router])
  // 本金由用户在实验创建或重置时设定，文案跟随当前实验，而不是写死档位。
  const principal = summary?.experiment ? formatCny(summary.experiment.initialCashCents) : null
  const description = principal
    ? `投资经理：${principal} 虚拟资金全权交给 agent 自主决策，对照上证指数验证稳健增值能力`
    : '投资经理：用你设定的虚拟资金全权交给 agent 自主决策，对照上证指数验证稳健增值能力'
  const subtitle = principal
    ? `${principal} 虚拟资金全权交给投资经理自主交易，你只看它能否稳健增值。`
    : '用你设定的虚拟资金，全权交给投资经理自主交易，你只看它能否稳健增值。'

  return (
    <>
      <Head>
        <title>投资经理 · 财经信号</title>
        <meta name="description" content={description} />
      </Head>
      <CockpitShell
        title="投资经理"
        eyebrow="模拟盘 · 虚拟资金"
        subtitle={subtitle}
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
        ) : onboard ? (
          <PaperSetup
            review
            initial={{
              name: summary.experiment.name,
              initialCashCents: summary.experiment.initialCashCents,
              riskTier: summary.experiment.riskTier,
            }}
            onChanged={refresh}
          />
        ) : (
          <PaperOverview summary={summary} onChanged={refresh} livePricing={livePricing} />
        )}
      </CockpitShell>
    </>
  )
}
