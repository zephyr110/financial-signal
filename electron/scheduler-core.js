'use strict';

// news-pipeline 在服务端串行执行 fetch→analyze→deep-analyze→event-threads,
// 与 dev 内置调度器是同一个任务(见 lib/cockpit/news-pipeline.ts),不再逐阶段发 HTTP。
const PIPELINE_JOBS = ['news-pipeline', 'fetch-market'];

/** 财经信号每日链路。路由自身按交易日、报告是否已发布和任务幂等键节流。 */
const COCKPIT_DAILY_JOB = 'cockpit-daily';

// 调度间隔的唯一来源：scheduler/main/ipc 都从这里取，避免默认值和下限各自漂移。
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const MIN_INTERVAL_MS = 5 * 60 * 1000;

/** 未配 LLM key 时也抓新闻;news_pipeline 任务自己会在分析阶段短路。 */
function buildJobSequence({ llmConfigured }) {
  return llmConfigured ? [...PIPELINE_JOBS] : ['news-pipeline'];
}

/** 是否已配置 LLM:app_settings 的 llm_api_key 非空,或环境变量(与 lib/llm/config.ts 一致)。 */
function isLlmConfigured(settings) {
  return Boolean(
    (settings && settings.llm_api_key) ||
      process.env.LLM_API_KEY ||
      process.env.DEEPSEEK_API_KEY
  );
}

module.exports = {
  PIPELINE_JOBS,
  COCKPIT_DAILY_JOB,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  buildJobSequence,
  isLlmConfigured,
};
