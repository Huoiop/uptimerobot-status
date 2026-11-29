// https://uptimerobot.com/api/v3/
import dayjs from "dayjs";
import type {
  MonitorsDataMeta,
  MonitorsDataResult,
  MonitorsResult,
  UptimeRobotV3Incident,
  UptimeRobotV3Monitor,
} from "~~/types/main";
import { formatSiteData } from "~/utils/format";

interface V3Page<T> {
  data?: T[];
  nextLink?: string | null;
}

interface SnapshotCache {
  data: MonitorsDataResult;
  // 上游数据抓取时间
  fetchedAt: number;
  // 上次后台刷新失败信息
  lastError?: string;
  // 失败后的重试冷却时间
  nextRevalidateAt: number;
}

// 停机事件额外向前多取几天，避免跨统计范围起点的长事件丢失
const INCIDENT_BUFFER_SECONDS = 7 * 24 * 60 * 60;
// 数据在 60 秒内视为新鲜
const SOFT_TTL_MS = 60 * 1000;
// 超过 15 分钟则必须等待一次真实刷新
const MAX_STALE_MS = 15 * 60 * 1000;
// 手动刷新的最小间隔
const REVALIDATE_COOLDOWN_MS = 30 * 1000;
// 后台刷新失败后的重试间隔
const BACKGROUND_RETRY_MS = 30 * 1000;

const getApiBase = (apiUrl: string) =>
  apiUrl.endsWith("/") ? apiUrl : `${apiUrl}/`;

/**
 * 分页请求 v3 接口
 */
const fetchPages = async <T>(
  apiBase: string,
  apiKey: string,
  path: string,
  params: Record<string, string>,
): Promise<T[]> => {
  const items: T[] = [];
  const query = new URLSearchParams(params);
  let url = `${apiBase}${path}?${query.toString()}`;
  // 分页上限，避免接口异常时死循环
  for (let page = 0; page < 20; page++) {
    const result = await $fetch<V3Page<T>>(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (result?.data?.length) items.push(...result.data);
    if (!result?.nextLink) break;
    // 沿用当前 API 地址，兼容反向代理
    const cursor = new URL(result.nextLink).searchParams.get("cursor");
    if (!cursor) break;
    query.set("cursor", cursor);
    url = `${apiBase}${path}?${query.toString()}`;
  }
  return items;
};

const getRanges = ():
  | {
      dates: dayjs.Dayjs[];
      start: number;
      end: number;
    }
  | undefined => {
  try {
    const dates = [];
    const config = useRuntimeConfig();
    const days = config.public.countDays;
    const today = dayjs(new Date().setHours(0, 0, 0, 0));
    // 生成日期范围数组
    for (let d = 0; d < days; d++) dates.push(today.subtract(d, "day"));
    const start = dates[dates.length - 1]?.unix() ?? 0;
    const end = dates[0]?.add(1, "day").unix() ?? 0;
    return { dates, start, end };
  } catch (error) {
    console.error(error);
    return undefined;
  }
};

/**
 * 从 UptimeRobot 拉取一份新的完整快照
 */
const fetchSnapshot = async (): Promise<MonitorsDataResult> => {
  const config = useRuntimeConfig();
  const { apiUrl, apiKey } = config;
  if (!apiUrl || !apiKey) {
    throw new Error("Missing API url or API key");
  }
  const rangesData = getRanges();
  if (!rangesData) throw new Error("Missing date ranges");
  const { dates, start, end } = rangesData;
  const apiBase = getApiBase(apiUrl);
  // 同时获取监控项与停机事件
  const [monitors, incidents] = await Promise.all([
    fetchPages<UptimeRobotV3Monitor>(apiBase, apiKey, "monitors", {
      limit: "200",
    }),
    fetchPages<UptimeRobotV3Incident>(apiBase, apiKey, "incidents", {
      limit: "200",
      started_after: dayjs
        .unix(Math.max(1, start - INCIDENT_BUFFER_SECONDS))
        .toISOString(),
      started_before: dayjs.unix(end).toISOString(),
    }),
  ]);
  const data = formatSiteData(monitors, incidents, dates);
  if (!data) throw new Error("Error to format site data");
  return data;
};

// 单实例内存快照 + 并发请求合并
let cache: SnapshotCache | null = null;
let inFlight: Promise<MonitorsDataResult> | null = null;

/**
 * 刷新快照；并发调用共享同一个上游请求
 */
const refreshSnapshot = (): Promise<MonitorsDataResult> => {
  if (inFlight) return inFlight;
  const promise = (async () => {
    const data = await fetchSnapshot();
    cache = {
      data,
      fetchedAt: data.timestamp,
      nextRevalidateAt: 0,
    };
    return data;
  })();
  inFlight = promise;
  promise
    .catch((error) => {
      console.error("UptimeRobot refresh failed", error);
      if (cache) {
        cache = {
          ...cache,
          lastError:
            error instanceof Error ? error.message : "Unknown refresh error",
          nextRevalidateAt: Date.now() + BACKGROUND_RETRY_MS,
        };
      }
    })
    .finally(() => {
      if (inFlight === promise) inFlight = null;
    });
  return promise;
};

const buildMeta = (
  data: MonitorsDataResult,
  options: {
    stale?: boolean;
    refreshing?: boolean;
    revalidated?: boolean;
    error?: string;
  } = {},
): MonitorsDataMeta => ({
  fetchedAt: data.timestamp,
  age: Math.max(0, Math.floor((Date.now() - data.timestamp) / 1000)),
  stale: options.stale ?? false,
  refreshing: options.refreshing ?? false,
  revalidated: options.revalidated,
  error: options.error,
});

/**
 * 获取站点数据
 */
export default defineEventHandler(async (event): Promise<MonitorsResult> => {
  // 数据接口不参与浏览器 / CDN 缓存
  setResponseHeaders(event, {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    Pragma: "no-cache",
    Expires: "0",
  });
  try {
    const config = useRuntimeConfig();
    const { apiUrl, apiKey, sitePassword, siteSecretKey } = config;
    if (!apiUrl || !apiKey) {
      throw new Error("Missing API url or API key");
    }
    // 若登录-验证 token
    if (sitePassword && siteSecretKey) {
      const token = getCookie(event, "authToken");
      if (!token) throw new Error("Please log in first");
      // 验证 Token
      const isLogin = await verifyJwt(token);
      if (!isLogin) throw new Error("Invalid or expired token");
    }
    const query = getQuery(event);
    const revalidate =
      String(query.revalidate ?? query.fresh ?? "") === "1";

    // 没有任何缓存时，必须等待一次真实拉取
    if (!cache) {
      const data = await refreshSnapshot();
      return {
        code: 200,
        message: "success",
        source: "api",
        data,
        meta: buildMeta(data, { revalidated: revalidate }),
      };
    }

    const cached = cache;
    const age = Date.now() - cached.fetchedAt;

    // 手动刷新：30 秒内不重复请求上游
    if (revalidate) {
      if (age < REVALIDATE_COOLDOWN_MS) {
        return {
          code: 200,
          message: "success",
          source: "cache",
          data: cached.data,
          meta: buildMeta(cached.data, {
            stale: age > SOFT_TTL_MS,
            revalidated: false,
            error: cached.lastError,
          }),
        };
      }
      try {
        const data = await refreshSnapshot();
        return {
          code: 200,
          message: "success",
          source: "api",
          data,
          meta: buildMeta(data, { revalidated: true }),
        };
      } catch (error) {
        return {
          code: 200,
          message: "stale",
          source: "stale",
          data: cache?.data ?? cached.data,
          meta: buildMeta(cache?.data ?? cached.data, {
            stale: true,
            refreshing: Boolean(inFlight),
            revalidated: false,
            error:
              error instanceof Error ? error.message : "Refresh failed",
          }),
        };
      }
    }

    // 新鲜数据直接返回
    if (age <= SOFT_TTL_MS) {
      return {
        code: 200,
        message: "success",
        source: "cache",
        data: cached.data,
        meta: buildMeta(cached.data),
      };
    }

    // 过期但在可容忍范围内：先返回旧数据，后台刷新
    if (age <= MAX_STALE_MS) {
      const shouldRefresh =
        !inFlight && Date.now() >= cached.nextRevalidateAt;
      if (shouldRefresh) {
        const background = refreshSnapshot().catch(() => {});
        const waitUntil = (
          event as unknown as {
            waitUntil?: (promise: Promise<unknown>) => void;
          }
        ).waitUntil;
        if (typeof waitUntil === "function") {
          waitUntil.call(event, background);
        }
      }
      const refreshing = shouldRefresh || Boolean(inFlight);
      return {
        code: 200,
        message: "stale",
        source: "stale",
        data: cached.data,
        meta: buildMeta(cached.data, {
          stale: true,
          refreshing,
          error: refreshing ? undefined : cached.lastError,
        }),
      };
    }

    // 超过最大可容忍时间，等待一次真实刷新
    try {
      const data = await refreshSnapshot();
      return {
        code: 200,
        message: "success",
        source: "api",
        data,
        meta: buildMeta(data),
      };
    } catch (error) {
      return {
        code: 200,
        message: "stale",
        source: "stale",
        data: cache?.data ?? cached.data,
        meta: buildMeta(cache?.data ?? cached.data, {
          stale: true,
          refreshing: Boolean(inFlight),
          error: error instanceof Error ? error.message : "Refresh failed",
        }),
      };
    }
  } catch (error) {
    setResponseStatus(event, 500);
    return {
      code: 500,
      message: error instanceof Error ? error.message : "Unknown error",
      source: "api",
      data: undefined,
    };
  }
});
