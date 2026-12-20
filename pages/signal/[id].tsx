import { useState, useEffect } from "react";
import Head from "next/head";
import { useRouter } from "next/router";
import Link from "next/link";
import { ArrowLeft, Loader2 } from "lucide-react";
import AppShell from "../../components/app-shell";
import SignalDetailComponent from "../../components/SignalDetail";
import ErrorBanner from "../../components/ErrorBanner";
import { getSignalById, getHighScoreSignals, getRelatedSignals, getBacktestByIndustry } from "../../lib/db";
import { CONTENT_GUTTER } from "../../lib/layout-classes";
import { http, HttpError } from "@/lib/http/client";

export default function SignalPage({ data: ssgData, error: ssgError }) {
  const router = useRouter();
  const [data, setData] = useState(ssgData || null);
  const [error, setError] = useState(ssgError ?? null);
  const [loading, setLoading] = useState(false);
  // SSG 快照最多可能是一小时前的；有数据时也补拉一次，但不闪整页 loading。
  const hasInitialData = Boolean(ssgData);

  const rawId = router.query.id;
  const id = Array.isArray(rawId) ? rawId[0] : rawId;

  useEffect(() => {
    if (!id || !router.isReady) return;

    let cancelled = false;
    if (!hasInitialData) setLoading(true);
    http.get(`/api/signal/${id}`, { cache: "no-store" })
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setError(null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e instanceof HttpError && e.status === 404 ? "信号不存在" : "加载失败，请稍后重试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [id, router.isReady, hasInitialData]);

  // Loading skeleton (fallback rendering)
  if (loading) {
    return (
      <>
        <Head><title>加载中… · 财经信号</title></Head>
        <AppShell title="信号详情">
          <div className={`flex min-h-full w-full flex-col pb-page-bottom pt-page-top ${CONTENT_GUTTER}`}>
            <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
              <span className="text-sm">加载中…</span>
            </div>
          </div>
        </AppShell>
      </>
    );
  }

  // Error state
  if (error && !data) {
    return (
      <>
        <Head><title>信号详情 · 财经信号</title></Head>
        <AppShell title="信号详情">
          <div className={`w-full pb-page-bottom pt-page-top ${CONTENT_GUTTER}`}>
            <Link
              href="/analysis"
              className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mb-section"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回分析面板
            </Link>
            <ErrorBanner message={error} />
          </div>
        </AppShell>
      </>
    );
  }

  const signal = data?.signal;

  return (
    <>
      <Head>
        <title>
          {signal
            ? `${signal.summary?.slice(0, 40)} · 财经信号`
            : "信号详情 · 财经信号"}
        </title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta
          name="description"
          content={
            signal?.deep_analysis?.slice(0, 160) ||
            signal?.summary?.slice(0, 160) ||
            "已入库信号的深度分析"
          }
        />
      </Head>

      <AppShell title="信号详情">
        <div className={`w-full pb-page-bottom pt-page-top ${CONTENT_GUTTER}`}>
          {/* Back link：带上目标 id，返回后在信号时间线里定位这张小卡 */}
          <Link
            href={signal ? `/analysis?signal=${signal.id}#timeline` : "/analysis"}
            className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mb-section"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回分析面板
          </Link>

          {signal ? (
            <SignalDetailComponent
              signal={signal}
              related={data?.related || []}
              backtest={data?.backtest || []}
            />
          ) : (
            <div className="text-center py-20 text-sm text-muted-foreground">
              信号不存在或已被移除
            </div>
          )}
        </div>
      </AppShell>
    </>
  );
}

/**
 * ISR: 只预渲染近 7 天的高分信号（Top 50），其余走 blocking fallback。
 * P1.5 构建期 DB 解耦：限制构建期 DB 查询量，避免全量预渲染拖垮 build。
 */
export async function getStaticPaths() {
  try {
    const signals = await getHighScoreSignals({ daysBack: 7, minScore: 4, limit: 50 });
    return {
      paths: signals.map((s: any) => ({ params: { id: String(s.id) } })),
      fallback: 'blocking',
    };
  } catch {
    return { paths: [], fallback: 'blocking' };
  }
}

export async function getStaticProps({ params }: { params: { id: string } }) {
  const signalId = Number(params.id);

  if (!Number.isFinite(signalId) || signalId < 1) {
    return { notFound: true };
  }

  try {
    const signal = await getSignalById(signalId);

    if (!signal) {
      return { notFound: true };
    }

    // 与 /api/signal/[id] 保持一致：SSG 时并行预取相关信号与行业回测，
    // 避免 ISR 首屏出现空白区块（revalidate 期间内容会同步更新）
    const [related, backtest] = await Promise.all([
      getRelatedSignals(signalId, signal.industries || [], signal.companies || [], 5),
      getBacktestByIndustry(30),
    ]);

    const signalIndustries: string[] = signal.industries || [];
    const relevantBacktest = backtest.filter((b: any) => {
      if (!b.industry) return false;
      return signalIndustries.some(
        (ind: string) =>
          b.industry === ind || b.industry.includes(ind) || ind.includes(b.industry)
      );
    });

    return {
      props: {
        data: { signal, related: related || [], backtest: relevantBacktest },
        error: null,
      },
      revalidate: 3600,
    };
  } catch (e) {
    console.error(`[signal/${signalId}] getStaticProps error:`, e);
    return {
      props: {
        data: null,
        error: "暂时无法加载信号详情，请稍后刷新",
      },
      revalidate: 60,
    };
  }
}
