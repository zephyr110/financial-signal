/**
 * 研究 Agent — 驾驶舱面板数据工具。
 *
 * 与 tools.ts 的信号/事件/投研台工具互补：把今日简报、公告原文、自选、持仓、
 * 研究论点、个股详情、单条信号与任务状态接给模型，回答"我的仓位/我的简报"类问题。
 */
import type { ToolDefinition } from './types';
import { THESIS_STATUSES, type DocumentSummary } from '../cockpit/types';
import { intArg } from './args';
import {
  getAnalysisStatsWithComparison,
  getBacktestByIndustry,
  getCompanyHeatmap,
  getDb,
  getIndustryTrend,
  getRelatedSignals,
  getSentimentBreakdown,
  getSignalById,
} from '../db';
import { getTodayMarketData } from '../market';
import { formatBacktestRows, formatEvidenceLines, publicJson } from './format';
import { sanitizeErrorMessage } from '../safe-json';
import {
  dateShanghai,
  formatCost,
  formatCny,
  formatPrice,
  formatShortDate,
  formatSignedPct,
  formatTime,
  formatTimeWithDate,
  taskStatusLabel,
  thesisStatusLabel,
  tierLabel,
} from '../cockpit/format';
import { getJournal, getPortfolio, getSourceHealth, getStockDetail, getTheses, getTodayPayload, getWatchlist } from '../cockpit/repo';
import { liveQuotesAvailable } from '../cockpit/live-mode';
import { searchSymbols } from '../cockpit/symbol-search';
import { listNotifications } from '../cockpit/notifications';
import { enqueueTask, getTask, getTaskEvents, listTasks, scheduleTaskDrain, TASK_EVENT_TYPE_LABELS, TASK_LABEL, TASK_LANE_LABELS } from '../cockpit/tasks';
import { listThesisAudits } from '../desk/thesis-audit';
import { listResearchWatches, scanResearchWatches } from '../desk/research-watch';
import { buildResearchPlan, listResearchPlays, RESEARCH_PLAY_LABELS } from '../desk/research-play';
import type { ResearchWatchView, ThesisAuditView } from '../cockpit/types';
import type { InvestigationView } from '../desk/types';
import { searchSourceDocuments } from '../search/fts';
import {
  CATEGORY_LABELS,
  DESK_CONFIDENCE_LABELS,
  DOC_TYPE_LABELS,
  HEALTH_LABELS,
  IMPACT_LABELS,
  RISK_LEVEL_LABELS,
  SENTIMENT_LABELS,
  STAGE_LABELS,
  WATCH_TRIGGER_LABELS,
  industryDisplayList,
  sourceDisplayName,
} from '../constants';
import { aggregateSentimentRows } from '../sentiment';

/** 单次工具结果的行数上限，避免把整张表塞进上下文；截断时明确说明。 */
const MAX_ROWS = 20;

const JOURNAL_ACTION_LABELS: Record<string, string> = {
  watch: '继续观察',
  buy: '记录买入',
  sell: '记录卖出',
  hold: '继续持有',
  avoid: '选择回避',
  review: '复盘旧决定',
};

const HEALTH_ORDER: Record<string, number> = { error: 0, stale: 1, demo: 2, inactive: 3, ok: 4 };

const WATCHLIST_BACKFILL_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '补齐中',
  failed: '失败',
};

const AUDIT_VERDICT_LABELS: Record<string, string> = {
  healthy: '健康',
  weakened: '走弱',
  broken: '失效',
  insufficient: '证据不足',
};

/** 巡检只读视图；采纳必须由用户在界面点确认，工具不能代替。 */
function auditLine(audit: ThesisAuditView): string {
  const patch = audit.suggestedPatch
    ? [
      audit.suggestedPatch.status ? `状态→${thesisStatusLabel(audit.suggestedPatch.status)}` : '',
      audit.suggestedPatch.confidence ? `置信度→${audit.suggestedPatch.confidence}` : '',
    ].filter(Boolean).join('，')
    : '';
  const state = audit.appliedAt ? '已采纳' : audit.stale ? '建议已过期（论点被编辑）' : '待确认';
  return [
    `- ${audit.id}｜${audit.thesisCode} ${audit.thesisTitle}｜${dateShanghai(audit.createdAt)} ${formatTime(audit.createdAt)}｜${AUDIT_VERDICT_LABELS[audit.verdict] || audit.verdict}｜${state}`,
    `  摘要：${clip(audit.summary, 160)}｜引用证据 ${audit.evidence.length} 条${patch ? `｜建议：${patch}${audit.suggestedPatch?.reason ? `（${clip(audit.suggestedPatch.reason, 80)}）` : ''}` : ''}`,
  ].join('\n');
}

function watchLine(watch: ResearchWatchView): string {
  const target = watch.codes.length
    ? `代码 ${watch.codes.join('、')}`
    : `关键词 ${watch.keywords.join('、')}`;
  const threshold = watch.triggerType === 'price' && watch.thresholdPct != null ? `｜阈值 ${watch.thresholdPct}%` : '';
  const hits = watch.recentHits.length
    ? `\n  最近命中：${watch.recentHits.slice(0, 3).map((hit) => `${dateShanghai(hit.createdAt)} ${formatTime(hit.createdAt)} ${hit.title}${hit.notifiedAt ? '（已提醒）' : ''}`).join('；')}`
    : '';
  return [
    `- ${watch.id}｜${watch.name}｜${WATCH_TRIGGER_LABELS[watch.triggerType] || watch.triggerType}｜${watch.enabled ? '启用' : '停用'}｜${target}${threshold}`,
    `  冷却 ${watch.cooldownMinutes} 分钟｜每日最多 ${watch.dailyLimit} 条${watch.lastScanAt ? `｜上次扫描 ${dateShanghai(watch.lastScanAt)} ${formatTime(watch.lastScanAt)}` : ''}${hits}`,
  ].join('\n');
}

const PLAY_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  succeeded: '已完成',
  failed: '失败',
};

function playLine(play: InvestigationView): string {
  const title = play.plan?.title || play.question;
  const kind = play.plan ? RESEARCH_PLAY_LABELS[play.plan.template] : '研究任务';
  const meta = [
    kind,
    PLAY_STATUS_LABELS[play.status] || play.status,
    `进度 ${Math.round(play.progress)}%`,
    `${play.stepsUsed} 步`,
    `${dateShanghai(play.createdAt)} ${formatTime(play.createdAt)}`,
  ].join('｜');
  const conclusion = play.conclusion ? `\n  结论：${clip(play.conclusion, 400)}` : '';
  const error = play.errorMessage ? `\n  错误：${sanitizeErrorMessage(play.errorMessage)}` : '';
  return `- ${play.id}｜${title}｜${meta}${conclusion}${error}`;
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : formatSignedPct(value);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

function dateOnly(value: unknown): string {
  return dateShanghai(value as string) || String(value ?? '').slice(0, 10);
}

/** 公告行对齐 DocumentList：机构、文号、标的、生效日期、状态与原文链接都要在。 */
function documentLine(doc: DocumentSummary): string {
  const meta = [
    doc.issuer,
    doc.documentNo,
    doc.subjectCode ? `标的 ${doc.subjectCode}` : '',
  ].filter(Boolean).join(' · ');
  const effective = doc.effectiveAt ? `，生效 ${dateOnly(doc.effectiveAt)}` : '';
  const status = doc.status ? `｜状态 ${doc.status}` : '';
  const url = doc.url ? `\n  ${doc.url}` : '';
  return `- #${doc.id} ${dateOnly(doc.publishedAt)}${effective} [${doc.source.name}] ${doc.title}` +
    `${meta ? `（${meta}）` : ''}${status}${url}`;
}

/** 页面按方向样本数分层展示回测；这里沿用同一规则并过滤到信号/事件相关行业。 */
function relevantBacktestRows(
  rows: Array<Record<string, unknown>>,
  industries: string[] | undefined,
): Array<Record<string, unknown>> {
  const names = (industries || []).map((name) => String(name || '').trim()).filter(Boolean);
  if (names.length === 0) return [];
  return rows.filter((row) => {
    const industry = String(row.industry ?? '');
    return industry !== '' && names.some(
      (name) => industry === name || industry.includes(name) || name.includes(industry),
    );
  });
}

export const COCKPIT_TOOLS: ToolDefinition[] = [
  {
    name: 'get_today_brief',
    description:
      '读取已发布的收盘简报（今日或指定交易日）：收盘判断与置信度、指数与涨跌广度、成交额、' +
      '对自选/持仓的影响、明日验证条件、政策公告与数据质量。用于回答"今天简报怎么说""明天要验证什么"类问题。',
    parameters: {
      type: 'object',
      properties: {
        tradeDate: { type: 'string', description: '交易日 YYYY-MM-DD，不填取最新已发布' },
      },
    },
    async execute(args) {
      const payload = await getTodayPayload(args.tradeDate ? String(args.tradeDate) : undefined);
      if (!payload) return '还没有已发布的收盘简报。可用 get_tasks 查看 daily_brief 任务状态。';

      const breadth = payload.breadth.limitUpDownAvailable === false
        ? `涨${payload.breadth.up} 平${payload.breadth.flat} 跌${payload.breadth.down}（涨跌停统计不可用）`
        : `涨${payload.breadth.up} 平${payload.breadth.flat} 跌${payload.breadth.down} 涨停${payload.breadth.limitUp} 跌停${payload.breadth.limitDown}`;
      const indices = payload.indices
        .map((i) => `${i.name} ${i.close.toFixed(2)}（${pct(i.changePct)}）`)
        .join('；');
      const confidence = payload.hero.confidence;
      const confidenceInputs = [
        ['数据完整度', confidence.inputs.completeness],
        ['时效性', confidence.inputs.freshness],
        ['指标一致性', confidence.inputs.agreement],
        ['来源质量', confidence.inputs.sourceQuality],
      ].map(([label, value]) => `${label} ${Math.round(Number(value) * 100)}`).join('｜');
      const heroEvidence = formatEvidenceLines(payload.hero.evidence, 8);
      const impacts = payload.impacts.slice(0, 8).map((impact) => {
        const thesis = impact.thesisStatus ? `（论点：${thesisStatusLabel(impact.thesisStatus)}）` : '';
        const evidence = formatEvidenceLines(impact.evidence, 4, '    ');
        return `- ${impact.code} ${impact.name}：${impact.headline}${thesis}` +
          `\n  说明：${impact.detail}` +
          (evidence ? `\n  证据：\n${evidence}` : '');
      });
      const documents = payload.documents.slice(0, 8).map(documentLine);
      const quality = payload.dataQuality
        .filter((q) => q.status !== 'ok')
        .map((q) => `- ${q.name}：${HEALTH_LABELS[q.status] || q.status}${q.message ? `，${q.message}` : ''}`);

      return [
        `交易日 ${payload.tradeDate}｜第 ${payload.issueNo} 期｜生成于 ${dateShanghai(payload.generatedAt)} ${formatTime(payload.generatedAt)}${payload.isDemo ? '（示例数据）' : ''}`,
        `收盘判断：${payload.hero.claim}（置信度 ${confidence.label}·${Math.round(confidence.score * 100)}）`,
        `置信度构成：${confidenceInputs}（0-100，服务端规则计算）`,
        heroEvidence ? `判断依据：\n${heroEvidence}` : '判断依据：暂无证据条目',
        indices ? `指数：${indices}` : '',
        `涨跌广度：${breadth}`,
        `成交额：${formatCny(payload.turnover.value, true)}（${pct(payload.turnover.changePct)}）`,
        impacts.length ? `对你的影响：\n${impacts.join('\n')}` : '对你的影响：当前持仓与自选没有需要单独说明的变化',
        payload.tomorrow.length
          ? `明日验证：\n${payload.tomorrow.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
          : '明日验证：无',
        documents.length
          ? `政策与公告（共${payload.documents.length}条，显示前${documents.length}条）：\n${documents.join('\n')}`
          : '政策与公告：无',
        quality.length ? `数据质量提示：\n${quality.join('\n')}` : '',
        payload.narrative?.text ? `AI 叙述：${payload.narrative.text}` : '',
        '（引用时标注交易日与来源）',
      ].filter(Boolean).join('\n');
    },
  },
  {
    name: 'search_documents',
    description:
      '全文检索已入库的官方公告与政策原文（source_documents），返回文档 id、发布日期、类型、标题、发布机构与原文链接。' +
      '用于回答"有没有相关政策/公告原文"类问题。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词（至少2字）' },
        days: { type: 'number', description: '回溯天数，默认90，最大730' },
        limit: { type: 'number', description: '返回条数，默认10，最大30' },
      },
      required: ['query'],
    },
    async execute(args) {
      const query = String(args.query || '').trim();
      if (query.length < 2) return 'query 至少 2 个字符。';
      const days = intArg(args.days, 90, 1, 730);
      const limit = intArg(args.limit, 10, 1, 30);
      const db = await getDb();
      const rows = await searchSourceDocuments(db, query, { days, limit });
      if (rows.length === 0) return `近${days}天没有检索到匹配的公告或政策文档。`;

      // 检索结果只有标题级字段；补类型/机构/链接，便于模型给出可核对的引用。
      const ids = rows.map((r) => r.id);
      const meta = new Map<string, Record<string, unknown>>();
      if (ids.length > 0) {
        const placeholders = ids.map(() => '?').join(',');
        const res = await db.execute({
          sql: `SELECT id, doc_type, issuer, url FROM source_documents WHERE id IN (${placeholders})`,
          args: ids,
        });
        for (const row of res.rows as unknown as Record<string, unknown>[]) {
          meta.set(String(row.id), row);
        }
      }
      const lines = rows.map((r) => {
        const m = meta.get(String(r.id));
        const docType = m?.doc_type ? String(m.doc_type) : '';
        const kind = docType ? `[${DOC_TYPE_LABELS[docType] || docType}] ` : '';
        const issuer = m?.issuer ? `（${m.issuer}）` : '';
        const url = m?.url ? `\n  ${m.url}` : '';
        return `- #${r.id} ${dateOnly(r.published_at)} ${kind}${r.title}${issuer}${url}`;
      });
      return [
        `近${days}天匹配 ${rows.length} 条（显示前${rows.length}条）：`,
        ...lines,
        '（引用时标注来源与发布日期）',
      ].join('\n');
    },
  },
  {
    name: 'search_symbols',
    description:
      '按名称或代码检索股票/指数。把用户提到的名称解析为代码时先用本工具，' +
      '名称有歧义时会返回多个候选，必须让用户确认后再提议写入动作。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '股票名称或代码片段，如"宁德时代""300750"' },
        limit: { type: 'number', description: '返回条数，默认8，最大20' },
      },
      required: ['query'],
    },
    async execute(args) {
      const query = String(args.query || '').trim();
      if (!query) return '请提供股票名称或代码。';
      const rows = await searchSymbols(query, intArg(args.limit, 8, 1, 20));
      if (rows.length === 0) return `没有找到与“${query}”匹配的标的。`;
      return rows
        .map((row) => `- ${row.code} ${row.name}${row.industry ? `（${row.industry}）` : ''}`)
        .join('\n');
    },
  },
  {
    name: 'get_watchlist',
    description:
      '读取用户自选股：代码、名称、行业板块、最新价与涨跌幅、备注、研究论点状态与行情补库状态。' +
      '用于回答"我的自选表现如何""自选里有哪些标的"类问题。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const items = await getWatchlist({ live: await liveQuotesAvailable() });
      if (items.length === 0) return '自选为空。';
      const shown = items.slice(0, MAX_ROWS);
      return [
        `自选 ${items.length} 只${items.length > shown.length ? `（显示前${shown.length}只）` : ''}：`,
        ...shown.map((it) => {
          // 价格是快照还是收盘要说明，否则隔夜旧价会被当成今日行情
          const stamp = it.priceAt
            ? `｜行情 ${formatTimeWithDate(it.priceAt)}`
            : it.priceDate ? `｜收盘 ${formatShortDate(it.priceDate)}` : '';
          const industry = it.industry ? `｜行业：${it.industry}` : '';
          const note = it.note ? `｜备注：${it.note}` : '';
          const thesis = it.thesisStatus ? `｜论点：${thesisStatusLabel(it.thesisStatus)}` : '';
          const nextEvent = it.nextEvent ? `｜事件：${it.nextEvent}` : '';
          const backfill = it.backfill ? `｜行情补库：${WATCHLIST_BACKFILL_LABELS[it.backfill] || it.backfill}` : '';
          const source = it.source?.name ? `｜来源 ${it.source.name}` : '';
          return `- ${it.code} ${it.name}：${formatPrice(it.price)}（${pct(it.changePct)}）${stamp}${industry}${note}${thesis}${nextEvent}${backfill}${source}`;
        }),
      ].join('\n');
    },
  },
  {
    name: 'get_portfolio',
    description:
      '读取用户持仓与风险：总市值/盈亏、逐仓成本与权重、行业暴露、集中度与风险提示。' +
      '用于回答"我的持仓怎么样""哪些行业暴露高"类问题。金额为整数分，展示已格式化。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const portfolio = await getPortfolio({ live: await liveQuotesAvailable() });
      if (portfolio.positions.length === 0) return '当前没有持仓记录。';
      const shown = portfolio.positions.slice(0, MAX_ROWS);
      const exposure = portfolio.exposure
        .slice(0, 8)
        .map((e) => `${e.industry} ${e.weight.toFixed(1)}%`)
        .join('、');
      const risks = portfolio.risks.map((r) => `- [${RISK_LEVEL_LABELS[r.level] || r.level}] ${r.title}：${r.detail}`);
      return [
        `持仓 ${portfolio.positions.length} 只${portfolio.isDemo ? '（示例数据）' : ''}｜总市值 ${formatCny(portfolio.totalValue, true)}` +
          `｜持仓成本 ${formatCny(portfolio.costBasis, true)}｜总盈亏 ${formatCny(portfolio.totalPnl, true)}（${pct(portfolio.totalPnlPct)}）` +
          `｜集中度 ${portfolio.concentration.toFixed(1)}%`,
        ...shown.map((p) => {
          const stamp = p.priceAt
            ? `｜行情 ${formatTimeWithDate(p.priceAt)}`
            : p.priceDate ? `｜收盘 ${formatShortDate(p.priceDate)}` : '';
          return `- ${p.code} ${p.name} ${p.shares}股｜现价 ${formatPrice(p.price)}${stamp}｜成本 ${formatPrice(p.avgCost)}` +
            `｜市值 ${formatCny(p.marketValue, true)}｜盈亏 ${formatCny(p.pnl, true)}（${pct(p.pnlPct)}）` +
            `｜权重 ${p.weight.toFixed(1)}%｜${p.industry}${p.source?.name ? `｜来源 ${p.source.name}` : ''}`;
        }),
        exposure ? `行业暴露：${exposure}` : '',
        risks.length ? `风险提示：\n${risks.join('\n')}` : '',
      ].filter(Boolean).join('\n');
    },
  },
  {
    name: 'get_theses',
    description:
      '读取研究论点台账：主张、期限、状态、置信度、失效条件、支撑/反驳证据数量与最近复评时间。' +
      '可按股票代码或状态过滤。用于回答"我的研究论点""某标的的论点是否失效"类问题。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '可选：股票代码精确匹配' },
        status: { type: 'string', description: `可选：${THESIS_STATUSES.join('|')}` },
        limit: { type: 'number', description: '返回条数，默认10，最大30' },
      },
    },
    async execute(args) {
      const all = await getTheses();
      const code = args.code ? String(args.code).trim() : '';
      const status = args.status ? String(args.status).trim() : '';
      const filtered = all.filter((t) => (!code || t.code === code) && (!status || t.status === status));
      if (filtered.length === 0) {
        return code || status ? '没有匹配的研究论点。' : '还没有建立研究论点。';
      }
      const limit = intArg(args.limit, 10, 1, 30);
      const shown = filtered.slice(0, limit);
      return [
        `研究论点 ${filtered.length} 条${filtered.length > shown.length ? `（显示前${shown.length}条）` : ''}：`,
        ...shown.map((t) =>
          `#${t.id} ${t.code} ${t.name}｜${t.title}\n` +
          `状态 ${thesisStatusLabel(t.status)}｜置信度 ${t.confidence}｜期限 ${t.horizon}｜` +
          `证据 支撑${t.supportCount}/反驳${t.opposeCount}${t.lastReviewedAt ? `｜复评 ${dateOnly(t.lastReviewedAt)}` : ''}\n` +
          `主张：${t.claim}\n失效条件：${t.invalidation.join('；') || '未设置'}`,
        ),
      ].join('\n');
    },
  },
  {
    name: 'get_stock_detail',
    description:
      '读取单个标的详情：名称/行业、最新价与涨跌幅、近60日区间与近10日价格表、证据链、' +
      '相关公告（含文号与原文链接）与现有研究论点（含失效条件、证据计数）。' +
      '用于回答"某只股票最近走势/公告/论点"类问题。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '股票代码，如 600519' } },
      required: ['code'],
    },
    async execute(args) {
      const code = String(args.code || '').trim();
      if (!code) return 'code 不能为空。';
      const detail = await getStockDetail(code, { live: await liveQuotesAvailable() });
      if (!detail) return `未找到标的 ${code}（可能尚未入库）。`;

      const closes = detail.bars.map((b) => b.close);
      const changeOver = (days: number): string => {
        if (closes.length <= days) return '—';
        const prev = closes[closes.length - 1 - days];
        const last = closes[closes.length - 1];
        return prev > 0 ? `${(((last - prev) / prev) * 100).toFixed(2)}%` : '—';
      };
      const first = detail.bars[0];
      const last = detail.bars[detail.bars.length - 1];
      const low = closes.length > 0 ? Math.min(...closes) : null;
      const high = closes.length > 0 ? Math.max(...closes) : null;
      const recentBars = detail.bars.slice(-10).reverse()
        .map((bar) => `${bar.date} ${formatPrice(bar.close)}`)
        .join('；');
      const evidence = formatEvidenceLines(detail.evidence, 8);
      const documents = detail.documents.slice(0, 10).map(documentLine);
      const thesis = detail.thesis
        ? [
          `研究论点：${detail.thesis.title}｜${thesisStatusLabel(detail.thesis.status)}` +
            `｜置信度 ${detail.thesis.confidence}｜期限 ${detail.thesis.horizon}`,
          `主张：${detail.thesis.claim}`,
          `失效条件：${detail.thesis.invalidation.join('；') || '未设置'}`,
          `证据：支持 ${detail.thesis.supportCount} / 反证 ${detail.thesis.opposeCount}` +
            `｜${detail.thesis.lastReviewedAt ? `复核于 ${dateShanghai(detail.thesis.lastReviewedAt)} ${formatTime(detail.thesis.lastReviewedAt)}` : '尚未复核'}`,
        ].join('\n')
        : '研究论点：暂无';

      return [
        `${detail.code} ${detail.name}（${detail.exchange}/${detail.industry}）${detail.isDemo ? '（示例数据）' : ''}`,
        `现价 ${formatPrice(detail.price)}（${pct(detail.changePct)}）｜近5个交易日 ${changeOver(5)}｜近20个交易日 ${changeOver(20)}` +
          `｜数据截至 ${detail.priceSource ? `${formatTimeWithDate(detail.asOf)} 盘中快照` : detail.asOf || '—'}`,
        detail.bars.length > 0
          ? `日线 ${detail.bars.length} 条：${first?.date} ~ ${last?.date}｜区间 ${formatPrice(low)} ~ ${formatPrice(high)}`
          : '日线：暂无',
        recentBars ? `近10个交易日（新→旧）：${recentBars}` : '',
        evidence ? `证据链：\n${evidence}` : '证据链：暂无',
        documents.length ? `相关公告（共${detail.documents.length}条，显示前${documents.length}条）：\n${documents.join('\n')}` : '相关公告：暂无',
        thesis,
      ].filter(Boolean).join('\n');
    },
  },
  {
    name: 'get_signal_detail',
    description:
      '读取单条信号的完整分析：评分、行业/公司、情绪、摘要、深度分析、所属事件线索与相关信号。' +
      'search_news 只返回摘要；需要深挖某条信号时用本工具。',
    parameters: {
      type: 'object',
      properties: { signalId: { type: 'number', description: '信号 id（来自 search_news）' } },
      required: ['signalId'],
    },
    async execute(args) {
      const id = Number(args.signalId);
      if (!Number.isFinite(id) || id <= 0) return 'signalId 必须是大于 0 的数字。';
      const signal = await getSignalById(id);
      if (!signal) return `信号 ${id} 不存在。`;

      const industries = industryDisplayList(signal.industries).join('/') || '无';
      const companies = (signal.companies || []).join('/') || '无';
      const tags = (signal.tags || []).join('/');
      let related: Awaited<ReturnType<typeof getRelatedSignals>> = [];
      try {
        related = await getRelatedSignals(id, signal.industries || [], signal.companies || [], 5, 90);
      } catch {
        related = [];
      }
      let backtestRows: Array<Record<string, unknown>> = [];
      try {
        backtestRows = relevantBacktestRows(await getBacktestByIndustry(30), signal.industries as string[] | undefined);
      } catch {
        backtestRows = [];
      }
      const deep = signal.deep_analysis
        ? `深度分析：${clip(String(signal.deep_analysis), 1500)}`
        : '深度分析：暂无（可能仍在生成）';
      const content = signal.content ? `原文摘录：${clip(String(signal.content), 1200)}` : '原文摘录：暂无';
      const rawDocurl = (signal as { docurl?: unknown }).docurl;
      const docurl = rawDocurl ? `原文链接：${String(rawDocurl)}` : '';
      const category = CATEGORY_LABELS[String(signal.category) as keyof typeof CATEGORY_LABELS] || signal.category;
      const sentiment = SENTIMENT_LABELS[String(signal.sentiment) as keyof typeof SENTIMENT_LABELS] || signal.sentiment;
      const impact = IMPACT_LABELS[String(signal.impact_level)] || signal.impact_level;
      const threadStage = String(signal.event_thread?.stage ?? '');
      const threadConfidence = String(signal.event_thread?.confidence ?? '');

      return [
        `#${signal.id} ${signal.signal_score}分/${category}/${impact}/${sentiment}｜${signal.published_at}｜${sourceDisplayName(signal.source as string | null)}`,
        `行业：${industries}｜公司：${companies}${tags ? `｜标签：${tags}` : ''}`,
        `摘要：${signal.summary}`,
        deep,
        content,
        docurl,
        backtestRows.length > 0
          ? `相关行业回测（近30天）：\n${formatBacktestRows(backtestRows, 8)}`
          : '相关行业回测：暂无匹配行业数据',
        signal.event_thread
          ? `事件线索：#${signal.event_thread.id} ${signal.event_thread.title}（${STAGE_LABELS[threadStage] || '未知阶段'}/${DESK_CONFIDENCE_LABELS[threadConfidence] || threadConfidence || '—'}）`
          : '',
        related.length > 0
          ? `相关信号：\n${related.map((r) =>
              `- ${dateOnly(r.published_at)} #${r.id} ${r.signal_score}分 ${r.summary}`).join('\n')}`
          : '',
      ].filter(Boolean).join('\n');
    },
  },
  {
    name: 'get_journal',
    description:
      '读取研究日志（用户自己记录的决定、理由与复盘）：记录 id、日期、动作、标的、理由、复盘备注。' +
      '可按股票代码过滤。用于回答"我之前怎么决定的""当时的理由/复盘是什么"类问题；' +
      '更新复盘备注前先用本工具取得记录 id。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '可选：股票代码精确匹配' },
        limit: { type: 'number', description: '返回条数，默认10，最大50' },
      },
    },
    async execute(args) {
      const limit = intArg(args.limit, 10, 1, 50);
      const code = args.code ? String(args.code).trim() : '';
      const all = await getJournal(100);
      const filtered = code ? all.filter((e) => e.code === code) : all;
      if (filtered.length === 0) {
        return code ? `没有代码为 ${code} 的研究日志。` : '还没有研究日志（只记录用户写下的决定，系统不代写）。';
      }
      const shown = filtered.slice(0, limit);
      return [
        `研究日志 ${filtered.length} 条${filtered.length > shown.length ? `（显示前${shown.length}条）` : ''}：`,
        ...shown.map((e) => {
          const action = JOURNAL_ACTION_LABELS[e.action] || e.action;
          const created = e.createdAt ? `｜录入 ${dateShanghai(e.createdAt)} ${formatTime(e.createdAt)}` : '';
          const outcome = e.outcomeNote ? `\n  复盘：${clip(e.outcomeNote, 300)}` : '';
          return `- #${e.id} ${e.entryDate} [${action}]${e.code ? ` ${e.code}` : ''}${created}\n  理由：${clip(e.reason, 500)}${outcome}`;
        }),
      ].join('\n');
    },
  },
  {
    name: 'get_source_health',
    description:
      '读取数据源注册表与实时健康状态：来源名称、层级、状态、最近成功时间与错误信息。' +
      '用于回答"数据源正常吗""为什么行情/公告没更新"类问题。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const sources = await getSourceHealth();
      if (sources.length === 0) return '数据源注册表为空。';
      const counts = new Map<string, number>();
      for (const source of sources) counts.set(source.status, (counts.get(source.status) || 0) + 1);
      const summary = [...counts.entries()]
        .sort((a, b) => (HEALTH_ORDER[a[0]] ?? 9) - (HEALTH_ORDER[b[0]] ?? 9))
        .map(([status, n]) => `${HEALTH_LABELS[status] || status}${n}`)
        .join(' / ');
      const sorted = [...sources].sort(
        (a, b) => (HEALTH_ORDER[a.status] ?? 9) - (HEALTH_ORDER[b.status] ?? 9),
      );
      return [
        `数据源 ${sources.length} 个：${summary}`,
        ...sorted.map((s) => {
          const last = s.lastSuccessAt ? `｜最近成功 ${dateShanghai(s.lastSuccessAt)} ${formatTime(s.lastSuccessAt)}` : '';
          const message = s.message ? `｜${s.message}` : '';
          return `- [${HEALTH_LABELS[s.status] || s.status}] ${s.name}（${tierLabel(s.tier)}）${last}${message}`;
        }),
      ].join('\n');
    },
  },
  {
    name: 'get_market_analytics',
    description:
      '读取信号分析看板的聚合数据：概览统计与环比（信号数/高分数量/平均分）、行业趋势（按时段信号量）、' +
      '公司热力（被提及最多的公司）、情绪分布（利好/利空/中性）与板块行情（最近交易日行业/概念板块涨跌）。' +
      'view 可选 stats|industry_trend|company_heatmap|sentiment|sectors，默认 all；可按行业过滤聚合统计。' +
      '用于回答"最近信号多吗""哪些行业在升温""哪些公司被频繁提及""情绪偏多还是偏空""板块涨跌如何"类问题。',
    parameters: {
      type: 'object',
      properties: {
        view: { type: 'string', description: 'stats|industry_trend|company_heatmap|sentiment|sectors，默认 all' },
        hoursBack: { type: 'number', description: '回溯小时数，默认24，最大720' },
        industry: { type: 'string', description: '可选：行业名过滤（sectors 为全市场精选板块，不受此过滤）' },
      },
    },
    async execute(args) {
      const view = String(args.view || 'all').trim();
      const allowed = ['stats', 'industry_trend', 'company_heatmap', 'sentiment', 'sectors'];
      if (view !== 'all' && !allowed.includes(view)) {
        return `view 仅支持 ${allowed.join('|')}（或 all）。`;
      }
      const hoursBack = intArg(args.hoursBack, 24, 1, 720);
      const industry = args.industry ? String(args.industry).trim() : '';
      const industries = industry ? [industry] : null;
      const wanted = view === 'all' ? allowed : [view];

      const [stats, trend, companies, sentimentRows, sectors] = await Promise.all([
        wanted.includes('stats') ? getAnalysisStatsWithComparison(hoursBack, hoursBack, industries) : null,
        wanted.includes('industry_trend') ? getIndustryTrend(hoursBack, industries) : null,
        wanted.includes('company_heatmap') ? getCompanyHeatmap(hoursBack, industries) : null,
        wanted.includes('sentiment') ? getSentimentBreakdown(hoursBack, industries) : null,
        // 行情数据未入库时不影响信号聚合的返回。
        wanted.includes('sectors') ? getTodayMarketData(8).catch(() => []) : null,
      ]);

      const sections: string[] = [];
      const scope = industry ? `，行业=${industry}` : '';

      if (stats) {
        const current = stats.current as Record<string, unknown>;
        const previous = stats.previous as Record<string, unknown> | null;
        const value = (row: Record<string, unknown> | null, key: string): number => Number(row?.[key]) || 0;
        const delta = (key: string): string => previous == null
          ? '—'
          : `${value(current, key) - value(previous, key) >= 0 ? '+' : ''}${value(current, key) - value(previous, key)}`;
        // SUM 为空时 SQL 的 COALESCE 会给出 0，空窗口必须显示占位而不是「平均 0.0 分」。
        const avgScore = value(current, 'total_signals') === 0 || current.avg_score == null
          ? '—'
          : Number(current.avg_score).toFixed(1);
        sections.push(
          `概览（近${hoursBack}h${scope}，对比前${hoursBack}h）：信号 ${value(current, 'total_signals')} 条（较前 ${delta('total_signals')}）` +
            `｜5分 ${value(current, 'critical_count')}（${delta('critical_count')}）` +
            `｜4分 ${value(current, 'significant_count')}（${delta('significant_count')}）` +
            `｜最高分 ${value(current, 'max_score')}（${delta('max_score')}）｜平均分 ${avgScore}`,
        );
      }

      if (trend) {
        if (trend.length === 0) {
          sections.push('行业趋势：该时间窗内没有数据。');
        } else {
          const totals = new Map<string, number>();
          for (const row of trend) {
            for (const [key, value] of Object.entries(row)) {
              if (key === 'time') continue;
              totals.set(key, (totals.get(key) || 0) + Number(value || 0));
            }
          }
          const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
          const buckets = trend.slice(-8);
          const lines = top.map(([name]) => {
            const series = buckets.map((row) => `${row.time} ${Number(row[name] || 0)}`).join(' → ');
            return `- ${name}：${series}`;
          });
          sections.push(
            `行业趋势（近${hoursBack}h${scope}，信号量前${lines.length}行业，最近${buckets.length}个时段）：\n${lines.join('\n')}`,
          );
        }
      }

      if (companies) {
        if (companies.length === 0) {
          sections.push('公司热力：该时间窗内没有数据。');
        } else {
          const lines = companies.map((c) => `- ${String(c.company)}：${c.signalCount}条，平均分${c.avgScore}`);
          sections.push(`公司热力（近${hoursBack}h${scope}，前${lines.length}）：\n${lines.join('\n')}`);
        }
      }

      if (sentimentRows) {
        const breakdown = aggregateSentimentRows(sentimentRows);
        if (breakdown.length === 0) {
          sections.push('情绪分布：该时间窗内没有数据。');
        } else {
          const totals = { positive: 0, negative: 0, neutral: 0, mixed: 0 };
          for (const row of breakdown) {
            totals.positive += row.positive;
            totals.negative += row.negative;
            totals.neutral += row.neutral;
            totals.mixed += row.mixed;
          }
          const overall = (['positive', 'negative', 'neutral', 'mixed'] as const)
            .map((key) => `${SENTIMENT_LABELS[key]} ${totals[key]}`)
            .join(' / ');
          const lines = breakdown.map((row) =>
            `- ${CATEGORY_LABELS[row.category] || row.category}：${SENTIMENT_LABELS.positive}${row.positive} ` +
            `${SENTIMENT_LABELS.negative}${row.negative} ${SENTIMENT_LABELS.neutral}${row.neutral}` +
            `${row.mixed ? ` ${SENTIMENT_LABELS.mixed}${row.mixed}` : ''}`,
          );
          sections.push(`情绪分布（近${hoursBack}h${scope}）：${overall}\n${lines.join('\n')}`);
        }
      }

      if (sectors) {
        if (sectors.length === 0) {
          sections.push('板块行情：暂无最近交易日板块数据（行情可能尚未入库）。');
        } else {
          const lines = sectors.map((row) => {
            const name = String(row.name ?? '未知板块');
            const close = Number(row.close);
            const change = Number(row.change_pct);
            return `- ${name} ${Number.isFinite(close) ? close.toFixed(2) : '—'}（${pct(Number.isFinite(change) ? change : null)}）`;
          });
          sections.push(`板块行情（最近交易日收盘，按绝对涨跌幅前${lines.length}）：\n${lines.join('\n')}`);
        }
      }

      return sections.length > 0 ? sections.join('\n\n') : '没有可返回的分析数据。';
    },
  },
  {
    name: 'get_notifications',
    description:
      '读取站内通知（任务完成/失败、行情补库等）：严重级别、标题、正文、时间、已读状态与跳转链接。' +
      '用于回答"有什么提醒/通知""哪些还没看"类问题。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数，默认10，最大50' },
        unreadOnly: { type: 'boolean', description: '只看未读，默认 false' },
      },
    },
    async execute(args) {
      const limit = intArg(args.limit, 10, 1, 50);
      const { items, unread } = await listNotifications(100);
      const filtered = args.unreadOnly === true ? items.filter((n) => !n.readAt) : items;
      if (filtered.length === 0) {
        return args.unreadOnly === true ? '没有未读通知。' : '暂无站内通知。';
      }
      const shown = filtered.slice(0, limit);
      return [
        `站内通知（未读 ${unread} / 显示 ${shown.length} 条）：`,
        ...shown.map((n) => {
          const body = n.body ? `\n  ${clip(n.body, 200)}` : '';
          const link = n.deepLink ? `\n  链接：${n.deepLink}` : '';
          return `- [${RISK_LEVEL_LABELS[n.severity] || n.severity}] ${n.title}｜${dateShanghai(n.createdAt)} ${formatTime(n.createdAt)}｜${n.readAt ? '已读' : '未读'}${body}${link}`;
        }),
      ].join('\n');
    },
  },
  {
    name: 'get_tasks',
    description:
      '读取任务中心的最近任务：类型、状态、进度、当前步骤、失败原因与时间。' +
      '传 taskId 可读单个任务的参数、结果与最近事件日志。' +
      '用于回答"收盘简报为什么没生成""任务跑到哪了"类问题。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选：任务 id，读取单个任务详情与事件' },
        status: { type: 'string', description: '可选：queued|running|succeeded|failed|canceled' },
        limit: { type: 'number', description: '返回条数，默认10，最大30' },
      },
    },
    async execute(args) {
      const taskId = args.taskId ? String(args.taskId).trim() : '';
      if (taskId) {
        const task = await getTask(taskId);
        if (!task) return `任务 ${taskId} 不存在。`;
        const events = await getTaskEvents(taskId);
        const shownEvents = events.slice(-20);
        const span = task.finishedAt
          ? `${task.createdAt} ~ ${task.finishedAt}`
          : task.startedAt
            ? `${task.createdAt} ~ 进行中`
            : task.createdAt;
        const parameterText = clip(publicJson(task.params ?? {}), 500);
        const resultText = task.result ? clip(publicJson(task.result), 800) : '无';
        return [
          `${task.id} ${TASK_LABEL[task.type] ?? task.type} [${taskStatusLabel(task.status)}] ${Math.round(task.progress)}%｜${TASK_LANE_LABELS[task.lane] || task.lane}｜尝试 ${task.attempts} 次｜成本 ${formatCost(task.costMicros)}｜${span}`,
          task.step ? `当前步骤：${task.step}` : '',
          `参数：${parameterText}`,
          `结果：${resultText}`,
          task.error ? `错误：${sanitizeErrorMessage(task.error)}` : '',
          shownEvents.length > 0
            ? `最近事件（${shownEvents.length}/${events.length} 条）：\n${shownEvents.map((e) => {
                const payload = e.payload ? ` ${clip(publicJson(e.payload), 200)}` : '';
                return `- #${e.seq} ${TASK_EVENT_TYPE_LABELS[e.type] || e.type} ${formatTime(e.createdAt)}${payload}`;
              }).join('\n')}`
            : '任务事件：无',
        ].filter(Boolean).join('\n');
      }

      const status = args.status ? String(args.status).trim() : '';
      const limit = intArg(args.limit, 10, 1, 30);
      const all = await listTasks(50);
      const filtered = status ? all.filter((t) => t.status === status) : all;
      if (filtered.length === 0) return status ? `没有状态为 ${taskStatusLabel(status)} 的任务。` : '任务中心暂无任务。';
      const shown = filtered.slice(0, limit);
      return [
        `最近任务 ${filtered.length} 条${filtered.length > shown.length ? `（显示前${shown.length}条）` : ''}：`,
        ...shown.map((t) => {
          const step = t.step ? `｜${t.step}` : '';
          const error = t.error ? `｜错误：${sanitizeErrorMessage(t.error)}` : '';
          const span = t.finishedAt ? `${t.createdAt} ~ ${t.finishedAt}` : t.createdAt;
          return `- ${t.id} ${TASK_LABEL[t.type] ?? t.type} [${taskStatusLabel(t.status)}] ${Math.round(t.progress)}%${step}${error}｜${span}`;
        }),
      ].join('\n');
    },
  },
  {
    name: 'get_thesis_audits',
    description:
      '读取论点巡检结果：结论（健康/走弱/失效/证据不足）、摘要、引用证据、建议修改的状态与置信度、是否已采纳或已过期。' +
      '只读。采纳建议必须由用户在界面确认，工具不能代替；建议过期（论点被编辑）时不能采纳。',
    parameters: {
      type: 'object',
      properties: {
        thesisId: { type: 'string', description: '可选：只读某条论点的巡检' },
        code: { type: 'string', description: '可选：按股票代码过滤，如 600519' },
        limit: { type: 'number', description: '返回条数，默认5，最大20' },
      },
    },
    async execute(args) {
      const limit = intArg(args.limit, 5, 1, 20);
      const thesisId = args.thesisId ? String(args.thesisId).trim() : '';
      const code = args.code ? String(args.code).trim().toUpperCase() : '';
      let audits: ThesisAuditView[];
      if (thesisId) {
        audits = await listThesisAudits({ thesisId, limit });
      } else if (code) {
        const matched = (await getTheses()).filter((thesis) => thesis.code.toUpperCase().startsWith(code));
        const groups = await Promise.all(matched.slice(0, 5).map((thesis) => listThesisAudits({ thesisId: thesis.id, limit })));
        audits = groups.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
      } else {
        audits = await listThesisAudits({ limit });
      }
      if (audits.length === 0) {
        return '暂无巡检结果。用户明确要求巡检时，可调用 run_thesis_audit 排队；不要声称已经巡检完成。';
      }
      return [
        `论点巡检（显示 ${audits.length} 条）：`,
        ...audits.map(auditLine),
      ].join('\n');
    },
  },
  {
    name: 'run_thesis_audit',
    description:
      '把论点巡检排入后台任务（不立即返回结论）。仅在用户明确要求“巡检/重新检查论点”时调用；' +
      '结果稍后用 get_thesis_audits 读取。工具调用后必须告诉用户“已排队”，不得声称已完成。',
    parameters: {
      type: 'object',
      properties: {
        thesisId: { type: 'string', description: '可选：只巡检某条论点 id' },
        code: { type: 'string', description: '可选：只巡检某只股票的全部论点' },
        limit: { type: 'number', description: '本次最多巡检几条，默认2，最大3；每日有总上限' },
      },
    },
    async execute(args) {
      const limit = intArg(args.limit, 2, 1, 3);
      const thesisId = args.thesisId ? String(args.thesisId).trim() : '';
      const code = args.code ? String(args.code).trim() : '';
      const task = await enqueueTask({
        type: 'thesis_audit',
        params: {
          ...(thesisId ? { thesisIds: [thesisId] } : {}),
          ...(code ? { code } : {}),
          limit,
          notify: false,
        },
      });
      if (task.status === 'queued' || task.status === 'running') scheduleTaskDrain();
      return `已排队论点巡检任务 ${task.id}（最多 ${limit} 条，后台执行）。请告诉用户稍后查看巡检结果，不要声称已经完成。`;
    },
  },
  {
    name: 'get_research_watches',
    description:
      '读取研究值守规则：触发方式（新闻关键词/价格波动/预警事件）、监控代码或关键词、阈值、冷却与每日提醒上限、最近命中。只读。',
    parameters: {
      type: 'object',
      properties: {
        includeHits: { type: 'boolean', description: '是否包含最近命中，默认true' },
        limit: { type: 'number', description: '返回条数，默认10，最大30' },
      },
    },
    async execute(args, context) {
      const watches = await listResearchWatches({
        userId: context?.userId ?? null,
        includeHits: args.includeHits !== false,
        limit: intArg(args.limit, 10, 1, 30),
      });
      if (watches.length === 0) {
        return '暂无研究值守规则。只有用户明确要求“盯住/监控”某新闻、价格或预警时才提议 research_watch_add。';
      }
      return [`研究值守（${watches.length} 条）：`, ...watches.map(watchLine)].join('\n');
    },
  },
  {
    name: 'plan_research',
    description:
      '生成结构化研究计划（研究任务 Playbook）：问题清单、数据来源与预算。只读，不写库、不执行、不调用模型。' +
      '用户要求“做一次研究/跟踪某只股票或行业”时先用本工具，把计划展示给用户确认；' +
      '确认后再提议 research_play_add。工具返回的计划尚未执行，不得声称研究已完成。',
    parameters: {
      type: 'object',
      properties: {
        template: { type: 'string', description: 'symbol_track（个股季度跟踪）或 industry_event（行业事件追踪）' },
        code: { type: 'string', description: '股票代码，symbol_track 必填，如 600519 或 600519.SH' },
        industry: { type: 'string', description: '行业名称，industry_event 必填，如 白酒' },
        focus: { type: 'string', description: '可选：用户补充关注的问题，最多 120 字' },
      },
      required: ['template'],
    },
    async execute(args) {
      const template = String(args.template || '').trim();
      if (template !== 'symbol_track' && template !== 'industry_event') {
        return 'template 仅支持 symbol_track（个股季度跟踪）或 industry_event（行业事件追踪）。';
      }
      try {
        const plan = await buildResearchPlan({
          template,
          code: args.code,
          industry: args.industry,
          focus: args.focus,
        });
        return [
          `研究计划：${plan.title}`,
          `模板：${RESEARCH_PLAY_LABELS[plan.template]}`,
          `问题清单：\n${plan.questions.map((question, index) => `${index + 1}. ${question}`).join('\n')}`,
          `数据来源：${plan.sources.join('；')}`,
          `预算：${plan.estimate.note}`,
          '（这是只读预览，尚未创建或执行研究任务。把计划展示给用户；用户确认后再提议 research_play_add。）',
        ].join('\n');
      } catch (err) {
        return `无法生成研究计划：${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}`;
      }
    },
  },
  {
    name: 'get_research_plays',
    description:
      '读取最近的研究任务（Playbook）：计划标题、状态、进度、步数与结论摘要、失败原因。只读。' +
      '用于回答“研究任务跑到哪了/结论是什么”类问题；要发起新研究先用 plan_research。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '可选：queued|running|succeeded|failed' },
        limit: { type: 'number', description: '返回条数，默认5，最大20' },
      },
    },
    async execute(args) {
      const limit = intArg(args.limit, 5, 1, 20);
      const status = args.status ? String(args.status).trim() : '';
      const all = await listResearchPlays(50);
      const filtered = status ? all.filter((play) => play.status === status) : all;
      if (filtered.length === 0) {
        return status
          ? `没有状态为 ${PLAY_STATUS_LABELS[status] || status} 的研究任务。`
          : '还没有研究任务。用户要求做研究或跟踪时，先用 plan_research 生成计划并让用户确认。';
      }
      const shown = filtered.slice(0, limit);
      return [
        `研究任务 ${filtered.length} 条${filtered.length > shown.length ? `（显示前${shown.length}条）` : ''}：`,
        ...shown.map(playLine),
      ].join('\n');
    },
  },
  {
    name: 'scan_research_watches',
    description:
      '立即扫描研究值守规则，返回本次新命中的新闻/价格/预警。扫描是确定性的，不调用模型，也不会发送通知；' +
      '定时任务会按冷却与每日上限另行提醒。用户要求“现在看看有没有命中”时使用。',
    parameters: {
      type: 'object',
      properties: {
        watchId: { type: 'string', description: '可选：只扫描某条规则；不传则扫描全部启用的规则' },
      },
    },
    async execute(args, context) {
      const userId = context?.userId ?? null;
      const watchId = args.watchId ? String(args.watchId).trim() : '';
      const result = await scanResearchWatches({ id: watchId || undefined, userId });
      if (result.scanned === 0) {
        const reasons = result.skipped.map((item) => `${item.watchId}：${item.reason}`).join('；');
        return reasons ? `没有可扫描的启用规则（${reasons}）。` : '没有可扫描的启用规则。';
      }
      if (result.hits.length === 0) {
        return `已扫描 ${result.scanned} 条规则，本次没有新命中。`;
      }
      const watches = await listResearchWatches({ userId, includeHits: false, limit: 100 });
      const names = new Map(watches.map((watch) => [watch.id, watch.name]));
      return [
        `已扫描 ${result.scanned} 条规则，新命中 ${result.hits.length} 条（工具扫描不发送通知）：`,
        ...result.hits.slice(0, 20).map((hit) => (
          `- ${names.get(hit.watchId) || hit.watchId}｜${WATCH_TRIGGER_LABELS[hit.triggerKind] || hit.triggerKind}｜${dateShanghai(hit.createdAt)} ${formatTime(hit.createdAt)}｜${hit.title}\n  ${clip(hit.detail, 200)}`
        )),
        result.hits.length > 20 ? `…另有 ${result.hits.length - 20} 条未显示。` : '',
      ].filter(Boolean).join('\n');
    },
  },
];
