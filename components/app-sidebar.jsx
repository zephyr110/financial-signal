import { Fragment, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "./ui/sidebar";
import BrandLogo from "./BrandLogo";
import AvatarMenu from "./avatar-menu";
import SettingsDialog from "./settings-dialog";
import { cn } from "@/lib/utils";
import { http } from "@/lib/http/client";
import { SIDEBAR_GROUPS } from "@/lib/nav";
import {
  SIDEBAR_FOOTER_ICON_ITEM,
  SIDEBAR_ICON_RAIL_MENU,
} from "@/lib/sidebar-footer-classes";

/**
 * 全局侧栏（sidebar-07 折叠分区模式）：
 * Header 品牌 → 导航分组 → 页面专属分组（sidebarExtra）→ Footer
 * （Footer 只有头像菜单：设置/GitHub/退出；主题切换在设置弹窗「外观」）。
 * 用户信息(username)在此统一拉取,设置弹窗与头像菜单共用。
 */
export default function AppSidebar({ sidebarExtra = null, ...props }) {
  const router = useRouter();
  const { setOpenMobile } = useSidebar();
  const closeOnMobile = () => setOpenMobile(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [username, setUsername] = useState("");

  // 打开设置顺带收起移动端侧栏；弹窗挂在 Sidebar 外，不会被 Sheet 卸载
  const openSettings = () => {
    closeOnMobile();
    setSettingsOpen(true);
  };

  useEffect(() => {
    http.get("/api/auth/me")
      .then((d) => {
        if (d?.username) setUsername(d.username);
      })
      .catch(() => {});
  }, []);

  return (
    <>
      <Sidebar collapsible="icon" {...props}>
        {/* 高度与顶栏 h-14 一致并垂直居中，品牌块与右侧标题同一水平线 */}
        <SidebarHeader className="h-14 shrink-0 justify-center px-2 py-0 group-data-[collapsible=icon]:p-0">
          <SidebarMenu className={SIDEBAR_ICON_RAIL_MENU}>
            <SidebarMenuItem className={SIDEBAR_FOOTER_ICON_ITEM}>
              <SidebarMenuButton
                size="lg"
                tooltip="财经信号"
                className="h-auto min-h-12 gap-2.5 rounded-lg px-2 py-1.5 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:gap-0 group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:items-center"
                render={<Link href="/today" aria-label="财经信号" className="no-underline" />}
              >
                <BrandLogo className="size-7 group-data-[collapsible=icon]:size-6" />
                <span className="flex min-w-0 flex-col group-data-[collapsible=icon]:hidden">
                  <span className="truncate text-[15px] font-semibold leading-5 tracking-tight text-sidebar-foreground">
                    财经信号
                  </span>
                  <span className="truncate text-[10px] font-medium uppercase leading-3 tracking-[0.16em] text-sidebar-foreground/45">
                    Financial Signal
                  </span>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent className="gap-0">
          {SIDEBAR_GROUPS.map((group, index) => (
            <Fragment key={group.label}>
              {/* 收起态组标题隐藏，靠细分隔线区分 日常/研究/系统；两端内缩对齐图标轴。
                  mb 比 mt 多 2px：组标题 -mt-8 上溢 2px，抵消后线上下各留 12px */}
              {index > 0 && (
                <div
                  aria-hidden="true"
                  className="mx-3 mt-2 mb-3.5 hidden h-px shrink-0 bg-sidebar-border group-data-[collapsible=icon]:block"
                />
              )}
              <SidebarGroup
                className={cn(
                  "gap-1 px-2 pb-1 pt-3 first:pt-1",
                  // 只有线下方的组需要归零上内边距（否则第一组图标上移被内容区裁切）
                  index > 0 && "group-data-[collapsible=icon]:pt-0!",
                )}
              >
                <SidebarGroupLabel className="mb-0.5 h-6 px-2 text-[11px] font-medium tracking-wide text-sidebar-foreground/55">
                  {group.label}
                </SidebarGroupLabel>
                <SidebarMenu className="gap-0.5">
                  {group.items.map((item) => {
                    const active = item.match(router.pathname);
                    // 只有 href 就是当前路径时才说“当前页”；子页面只标记所属分区。
                    const current = router.pathname === item.href;
                    return (
                      <SidebarMenuItem key={item.href}>
                        <SidebarMenuButton
                          render={
                            <Link
                              href={item.href}
                              aria-current={active ? (current ? "page" : "true") : undefined}
                              className="no-underline"
                            />
                          }
                          isActive={active}
                          tooltip={item.label}
                          onClick={closeOnMobile}
                          className="h-9 gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors duration-150 hover:bg-sidebar-accent/70 data-active:!bg-sidebar-primary/10 data-active:!text-sidebar-primary"
                        >
                          <item.icon />
                          <span>{item.label}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            </Fragment>
          ))}

          {sidebarExtra}
        </SidebarContent>

        <SidebarFooter className="gap-0 border-t-0 p-0">
          <SidebarMenu className={cn("gap-1 px-2 pb-3 pt-2", SIDEBAR_ICON_RAIL_MENU, "group-data-[collapsible=icon]:gap-1")}>
            <AvatarMenu username={username} onOpenSettings={openSettings} />
          </SidebarMenu>
        </SidebarFooter>

        <SidebarRail />
      </Sidebar>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        username={username}
        onAccountChanged={setUsername}
      />
    </>
  );
}
