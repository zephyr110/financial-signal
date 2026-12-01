#!/usr/bin/env node
/**
 * standalone 产物补齐:Next standalone 不包含 public/ 与 .next/static,
 * 需拷入 .next/standalone 供打包(server 以 standalone 目录为 cwd 提供静态资源)。
 */
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const standalone = path.join(root, '.next', 'standalone');

for (const [from, to] of [
  [path.join(root, 'public'), path.join(standalone, 'public')],
  [path.join(root, '.next', 'static'), path.join(standalone, '.next', 'static')],
]) {
  if (!fs.existsSync(from)) continue;
  fs.cpSync(from, to, { recursive: true });
  console.log(`[copy-standalone] ✓ ${path.relative(root, from)} → ${path.relative(root, to)}`);
}

// 防御:上一轮打包产物落在 dist/,其中的 auth.db 会被 Next 追踪进 standalone,
// 每构建一次多嵌一层 .app → codesign 失败。config 已排除 dist,这里再兜底清一次。
const strayDist = path.join(standalone, 'dist');
if (fs.existsSync(strayDist)) {
  fs.rmSync(strayDist, { recursive: true, force: true });
  console.log('[copy-standalone] ✗ removed stray dist from standalone');
}

// 防御:根目录 news_archive.db 会被 Next 追踪进 standalone,打包产物绝不能携带
// 开发机/CI 的真实数据。用户数据运行时由主进程经 NEWS_DB_PATH 指向 userData。
const strayDbs = ['news_archive.db', 'news_archive.db-wal', 'news_archive.db-shm'];
for (const name of strayDbs) {
  const p = path.join(standalone, name);
  if (fs.existsSync(p)) {
    fs.rmSync(p);
    console.log(`[copy-standalone] ✗ removed stray ${name} from standalone`);
  }
}

// 桌面产物必须由 webpack 构建:Next 16 Turbopack 的 standalone 追踪会漏掉
// next 服务端运行时与 @vercel/speed-insights/dist,装机后 API 全部 500。
// 缺失即失败,别静默产出坏包(本脚本只被 build:desktop / dist:dir 调用)。
const pnpmDir = path.join(standalone, 'node_modules', '.pnpm');
const hasNextRuntime = fs.existsSync(pnpmDir) && fs.readdirSync(pnpmDir).some((name) => {
  if (!name.startsWith('next@')) return false;
  return fs.existsSync(path.join(
    pnpmDir, name, 'node_modules', 'next', 'dist', 'compiled', 'next-server', 'pages-api.runtime.prod.js',
  ));
});
if (!hasNextRuntime) {
  console.error('[copy-standalone] ✗ standalone 缺少 next 服务端运行时:请用 webpack 构建(pnpm build --webpack)');
  process.exit(1);
}
