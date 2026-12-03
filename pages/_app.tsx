import { SpeedInsights } from "@vercel/speed-insights/next";
import { ThemeProvider } from "next-themes";
import { useRouter } from "next/router";
import NextApp, { type AppContext, type AppProps } from "next/app";
import type { ReactElement } from "react";
import DynamicFavicon from "@/components/DynamicFavicon";
import { DesktopRefreshProvider } from "@/components/cockpit/desktop-refresh";
import {
  SidebarDefaultOpenContext,
  parseSidebarOpen,
} from "@/lib/sidebar-preference";
import "../styles/globals.css";
import "../styles/cockpit.css";

type AppOwnProps = AppProps & { sidebarDefaultOpen?: boolean };

type CustomApp = ((props: AppOwnProps) => ReactElement) & {
  getInitialProps?: (
    appContext: AppContext,
  ) => Promise<{ pageProps: unknown; sidebarDefaultOpen: boolean }>;
};

const App: CustomApp = function App({ Component, pageProps, sidebarDefaultOpen = true }) {
  const router = useRouter();
  // Speed Insights 脚本只由 Vercel 提供；自托管时请求它会固定 404。
  const vercelInsights = process.env.NEXT_PUBLIC_VERCEL_ENV;
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
      <SidebarDefaultOpenContext.Provider value={sidebarDefaultOpen}>
        <DesktopRefreshProvider>
          <DynamicFavicon />
          {/* key=asPath:客户端导航时强制 remount 页面组件。否则 /signal/1 → /signal/2
              复用同一实例,useState 保留旧 id 的 ssgData,详情页显示旧数据(串页)。 */}
          <Component key={router.asPath} {...pageProps} />
        </DesktopRefreshProvider>
      </SidebarDefaultOpenContext.Provider>
      {vercelInsights ? <SpeedInsights /> : null}
    </ThemeProvider>
  );
};

App.getInitialProps = async (appContext) => {
  const appProps = await NextApp.getInitialProps(appContext);
  // 首屏由服务端读请求 Cookie，与服务端渲染的侧栏一致（不产生水合闪烁）；
  // 客户端导航时 AppShell 会随页面重新挂载，改读 document 拿最新值。
  const cookieHeader = appContext.ctx.req
    ? appContext.ctx.req.headers.cookie
    : typeof document === "undefined"
      ? undefined
      : document.cookie;
  return { ...appProps, sidebarDefaultOpen: parseSidebarOpen(cookieHeader) };
};

export default App;
