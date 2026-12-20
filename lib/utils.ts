import { clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// 自定义字号类必须登记，否则 tailwind-merge 会把 text-body-sm 之类当成文字颜色，
// 与后面的 text-muted-foreground 合并时把字号整个丢掉。名称与 globals.css 的 @theme --text-* 对应。
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: [
        "micro",
        "caption",
        "body-sm",
        "body",
        "title-sm",
        "title",
        "heading",
        "display-sm",
        "display",
        "display-lg",
        "price",
        "hero",
        "metric",
        "metric-sm",
        "index",
      ],
    },
  },
});

export function cn(...inputs: Parameters<typeof clsx>) {
  return twMerge(clsx(inputs));
}

export function safeParse(str) {
  if (!str || typeof str !== 'string') return [];
  try { return JSON.parse(str); } catch { return []; }
}

/** 旧版 SW 可能把登录态页面留在 Cache Storage；退出或重登前清空本 origin 的缓存。 */
export async function clearClientCaches() {
  try {
    if (typeof caches === "undefined") return;
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  } catch {
    /* 清理失败不阻塞退出 */
  }
}
