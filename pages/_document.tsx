import { Html, Head, Main, NextScript } from "next/document";

export default function Document() {
  return (
    <Html lang="zh-CN" suppressHydrationWarning>
      <Head>
        {/* 与 zlog 一致：浅色系统配深底标、深色系统配浅底标；媒体条件项在前，.ico 兜底。 */}
        <link rel="icon" type="image/png" href="/favicon-dark.png" media="(prefers-color-scheme: light)" />
        <link rel="icon" type="image/png" href="/favicon-light.png" media="(prefers-color-scheme: dark)" />
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="manifest" href="/manifest.webmanifest" />
        <meta name="application-name" content="财经信号" />
        <meta name="apple-mobile-web-app-title" content="财经信号" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        {/* 浏览器按树序取第一个 media 匹配项，通用兜底必须放最后。 */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafafa" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0a0a0a" />
        <meta name="theme-color" content="#2563eb" />
        {/* 主题预置脚本(防 FOUC):首帧渲染前按 localStorage/system 偏好给 <html> 加 class,
            与 next-themes(attribute="class", storage key "theme")行为一致。 */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var s=localStorage.getItem('theme');var t=(s==='dark'||s==='light')?s:(window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.classList.add(t);}catch(e){}})();`,
          }}
        />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
