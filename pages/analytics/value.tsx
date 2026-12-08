import { useCallback, useEffect, useState } from "react";
import Head from "next/head";
import Link from "next/link";
import {
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import AppShell from "../../components/app-shell";
import ErrorBanner from "../../components/ErrorBanner";
import { cn } from "@/lib/utils";
import { VERDICT_LABELS } from "@/lib/value";
import { http } from "@/lib/http/client";
import { CONTENT_GUTTER } from "@/lib/layout-classes";

function checkValue(c: any): string {
  return c.key === "backtest_feedback" ? "—" : `${(c.value * 100).toFixed(1)}%`;
}

function checkThreshold(c: any): string {
  return c.key === "backtest_feedback" ? "—" : `≥ ${(c.threshold * 100).toFixed(0)}%`;
}

function CheckStatus({ pass }: { pass: boolean | null }) {
  if (pass === null) {
    return <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">待观察</span>;
  }
  return pass ? (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-emerald-600 dark:text-emerald-400">
      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> 通过
    </span>
  ) : (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-red-600 dark:text-red-400">
      <XCircle className="h-3.5 w-3.5" aria-hidden="true" /> 未达
    </span>
  );
}

/**
 * P2.5 价值验证报告：5 项指标 vs M2 阈值 → go/no-go 结论。
 * 数据来自 /api/analytics/value（getEventMetrics + evaluateValue）。
 */
export default function ValueReportPage() {
  const [report, setReport] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    http.get("/api/analytics/value")
      .then((d) => {
        if (!cancelled) {
          setReport(d);
          setError(null);
        }
      })
      .catch(() => {
        if (!cancelled) setError("加载失败，请稍后重试");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  // 手动重新计算：保留旧报告可见，只在按钮上反馈加载态，避免整页闪回骨架屏。
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const d = await http.get("/api/analytics/value");
      setReport(d);
      setError(null);
    } catch {
      setError("加载失败，请稍后重试");
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, []);

  const verdict = report?.verdict;
  const uniqueSessions = report?.metrics?.uniqueSessions || 0;

  return (
    <>
      <Head>
        <title>价值验证报告 · 财经信号</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
      </Head>

      <AppShell title="价值验证报告">
        <div className={`w-full pb-12 pt-6 ${CONTENT_GUTTER}`}>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <Link
              href="/analysis"
              className="flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回分析面板
            </Link>
            <div className="flex items-center gap-3">
              <span className="text-xs text-muted-foreground">数据窗口：最近 7 天</span>
              <button
                type="button"
                onClick={refresh}
                disabled={loading || refreshing}
                aria-label="重新计算价值验证报告"
                className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden="true" />
                {refreshing ? "计算中…" : "重新计算"}
              </button>
            </div>
          </div>

          {loading ? (
            <div className="flex min-h-[240px] items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
              <span className="text-sm">计算中…</span>
            </div>
          ) : error && !report ? (
            <div className="space-y-3">
              <ErrorBanner message={error} />
              <button
                type="button"
                onClick={refresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden="true" />
                重试
              </button>
            </div>
          ) : !report ? (
            <ErrorBanner message="暂无数据" />
          ) : (
            <>
              {error && <ErrorBanner message={error} />}

              {/* ── 判定横幅 ── */}
              <div
                className={cn(
                  "mb-6 flex items-start gap-3 rounded-xl border p-4 sm:p-5",
                  verdict === "go" && "border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-900/20",
                  verdict === "no-go" && "border-destructive/20 bg-destructive/5 dark:border-destructive/30 dark:bg-destructive/10",
                  verdict === "insufficient-data" && "border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20"
                )}
              >
                {verdict === "go" ? (
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                ) : verdict === "no-go" ? (
                  <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
                ) : (
                  <Clock className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">
                    当前结论：{VERDICT_LABELS[verdict] || verdict}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    独立访问 {uniqueSessions} 人次
                    {verdict === "insufficient-data" && " · 样本量不足（建议每周 100 人次），延长观察期后再判定"}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
                {/* ── 5 项指标 ── */}
                <div className="rounded-xl border bg-card p-4 sm:p-5 xl:col-span-2">
                  <h2 className="mb-3 flex items-center gap-1.5 text-[15px] font-semibold text-foreground">
                    <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                    指标与阈值对照
                  </h2>
                  {/* lg 以下用堆叠卡：侧栏占位 + 三栏网格下，4 列表格会被挤到折行/滚动 */}
                  <div className="lg:hidden">
                    {report.checks.map((c: any) => (
                      <div key={c.key} className="border-b py-3 first:pt-0 last:border-0 last:pb-0">
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-foreground">{c.label}</p>
                          <CheckStatus pass={c.pass} />
                        </div>
                        {c.note && (
                          <p className="mt-1 text-xs leading-5 text-muted-foreground">{c.note}</p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                          <span>
                            实际{" "}
                            <b className="font-medium tabular-nums text-foreground">{checkValue(c)}</b>
                          </span>
                          <span>
                            阈值{" "}
                            <b className="font-normal tabular-nums text-foreground">{checkThreshold(c)}</b>
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="hidden overflow-x-auto lg:block">
                    <table className="w-full text-xs">
                      <caption className="sr-only">价值验证指标的实际值、阈值与结论对照</caption>
                      <thead>
                        <tr className="border-b text-muted-foreground">
                          <th scope="col" className="py-2 pr-4 text-left font-medium">指标</th>
                          <th scope="col" className="px-2 py-2 text-right font-medium">实际值</th>
                          <th scope="col" className="px-2 py-2 text-right font-medium">阈值</th>
                          <th scope="col" className="py-2 pl-4 text-left font-medium">结论</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.checks.map((c: any) => (
                          <tr key={c.key} className="border-b last:border-0">
                            <td className="py-2.5 pr-4 text-foreground">
                              {c.label}
                              {c.note && (
                                <p className="mt-0.5 text-xs text-muted-foreground">{c.note}</p>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-2 py-2.5 text-right font-medium tabular-nums">
                              {checkValue(c)}
                            </td>
                            <td className="whitespace-nowrap px-2 py-2.5 text-right tabular-nums text-muted-foreground">
                              {checkThreshold(c)}
                            </td>
                            <td className="py-2.5 pl-4 text-left">
                              <CheckStatus pass={c.pass} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* ── 参考指标 ── */}
                <div className="rounded-xl border bg-card p-4 sm:p-5">
                  <h2 className="flex items-center gap-1.5 text-[15px] font-semibold text-foreground">
                    <BarChart3 className="h-4 w-4 text-primary" aria-hidden="true" />
                    参考指标
                  </h2>
                  <p className="mb-3 mt-1 text-xs text-muted-foreground">无阈值，仅观察</p>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-2">
                    {[
                      { label: "信号点击率", value: report.rates.signal_click },
                      { label: "线索展开率", value: report.rates.thread_expand },
                      { label: "搜索使用率", value: report.rates.search_query },
                      { label: "行业钻取率", value: report.rates.industry_drill },
                    ].map((r) => (
                      <div key={r.label} className="rounded-lg border bg-background p-3">
                        <p className="text-xs text-muted-foreground">{r.label}</p>
                        <p className="mt-1 text-sm font-semibold tabular-nums text-foreground">
                          {(r.value * 100).toFixed(1)}%
                        </p>
                      </div>
                    ))}
                  </div>
                  <dl className="mt-4 space-y-1.5 border-t pt-3 text-xs text-muted-foreground">
                    <div className="flex items-baseline justify-between gap-3">
                      <dt>周回访率</dt>
                      <dd className="tabular-nums text-foreground">
                        {report.weeklyReturnRate === null
                          ? "无数据"
                          : `${(report.weeklyReturnRate * 100).toFixed(1)}%`}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt>生成于</dt>
                      <dd className="text-right text-foreground">
                        {new Date(report.generatedAt).toLocaleString("zh-CN")}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>
            </>
          )}
        </div>
      </AppShell>
    </>
  );
}
