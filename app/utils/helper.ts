import type { MonitorsResult } from "~~/types/main";

/**
 * Jump to a link.
 * @param url The link to jump to. Empty values are ignored.
 */
export const jumpLink = (url?: string) => {
  if (url) window.open(url, "_blank");
};

/**
 * Format a number.
 * @param num The number to format.
 * @returns The formatted number.
 */
export const formatNumber = (num: number) => Math.floor(num * 100) / 100;

/**
 * Sleep for a certain amount of time.
 * @param ms The amount of time to sleep in milliseconds.
 */
export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

// 合并并发请求，避免首次加载、聚焦和手动刷新同时触发
let pendingRequest: Promise<MonitorsResult | undefined> | null = null;
// 服务端后台刷新期间，客户端短暂轮询等待新快照
let staleRetryTimer: ReturnType<typeof setTimeout> | undefined;
let staleRetries = 0;

const clearStaleRetry = () => {
  if (staleRetryTimer) {
    clearTimeout(staleRetryTimer);
    staleRetryTimer = undefined;
  }
  staleRetries = 0;
};

const scheduleStaleRetry = () => {
  if (staleRetryTimer || staleRetries >= 4) return;
  const delay = Math.min(2000 * (staleRetries + 1), 8000);
  staleRetryTimer = setTimeout(() => {
    staleRetryTimer = undefined;
    staleRetries += 1;
    void getSiteData();
  }, delay);
};

/**
 * Get site data.
 * @param options.revalidate Force a server-side revalidation (manual refresh).
 */
export const getSiteData = async (
  options: { revalidate?: boolean } = {},
): Promise<MonitorsResult | undefined> => {
  if (pendingRequest) return pendingRequest;
  pendingRequest = (async () => {
    const statusStore = useStatusStore();
    try {
      // 已有数据时不切换 loading，避免刷新导致页面闪烁
      if (!statusStore.siteData) statusStore.siteStatus = "loading";
      const url = options.revalidate
        ? "/api/getMonitors?revalidate=1"
        : "/api/getMonitors";
      const result = await $fetch<MonitorsResult>(url, {
        method: "POST",
        cache: "no-store",
      });
      if (result.code !== 200 || !result.data) {
        throw new Error("Error to get site data");
      }
      // 更改数据
      const { status } = result.data;
      statusStore.$patch({
        siteData: result.data,
        siteDataMeta: result.meta,
        siteStatus:
          status.error > 0
            ? status.ok > 0
              ? "warn"
              : "error"
            : status.ok > 0
              ? "normal"
              : "unknown",
      });
      // 后台正在更新时，短轮询直到拿到新数据或重试上限
      if (result.meta?.stale && result.meta?.refreshing) {
        scheduleStaleRetry();
      } else {
        clearStaleRetry();
      }
      return result;
    } catch (error) {
      console.error("error to get site data", error);
      if (!statusStore.siteData) statusStore.siteStatus = "unknown";
      window.$message.error("站点数据获取失败，请重试");
      return undefined;
    }
  })();
  try {
    return await pendingRequest;
  } finally {
    pendingRequest = null;
  }
};
