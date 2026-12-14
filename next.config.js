/** @type {import('next').NextConfig} */
const nextConfig = {
  // ISR 配合 Vercel 自动处理，无需额外配置
  // workspace root：显式指向项目根，避免误检 /Users/zephyr/pnpm-workspace.yaml（多个 workspace 文件时 Next 推断错误）
  turbopack: {
    root: __dirname,
  },
  // 桌面端:产出自包含服务器(electron 主进程拉起 .next/standalone/server.js)
  output: 'standalone',
  // dist/ 里的旧打包产物同样含 auth.db,追踪会逐层递归进 standalone 并嵌套 .app,
  // 最终 codesign 失败;构建产物目录一律不追踪。
  outputFileTracingExcludes: {
    '/*': ['./dist/**'],
  },
  // dev 模式:Electron 窗口从 http://127.0.0.1:3010 加载,放行 HMR/字体等 dev 资源
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  // 构建期不跑 eslint:接入 eslint 后 next build 会开始检查并可能因历史存量问题
  // 阻塞部署;lint 由独立 `pnpm lint`(警告渐进清零)把关,部署稳定性优先
  eslint: {
    ignoreDuringBuilds: true,
  },
  // 导航 9→5 删掉的旧入口（收藏、通知 deep_link 仍可能指向旧地址）。
  async redirects() {
    return [
      { source: '/analysis', destination: '/today', permanent: false },
      { source: '/analytics/value', destination: '/today', permanent: false },
      { source: '/signal/:id', destination: '/today', permanent: false },
      { source: '/thread/:id', destination: '/today', permanent: false },
    ];
  },
};

module.exports = nextConfig;
