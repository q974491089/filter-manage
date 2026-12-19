import { invoke } from "./ipc";

/**
 * 接口环境（线上 / 预发）运行时状态。
 *
 * Rust 端（src-tauri/src/server_env.rs）按 cfg!(debug_assertions) 判定开发
 * 构建：只有开发构建（tauri dev）才允许切到预发；正式版 isDev 恒为 false、
 * 强制走线上，设置页不显示开发设置区块。
 */
export type ApiEnv = "production" | "staging";

export interface RuntimeEnv {
  isDev: boolean;
  apiEnv: ApiEnv;
  apiHosts: string[];
  marketApiBase: string;
  marketApiHosts?: string[];
}

const PROD_MARKET_API = "https://filter-manage-admin.xyls.us.kg";
const PROD_MARKET_BACKUP_API = "https://filter-manage-admin.6ya.kdns.fr";
const PROD_MARKET_HOSTS = [PROD_MARKET_API, PROD_MARKET_BACKUP_API];

// 未加载完成 / get_runtime_env 调用失败时的兜底：与线上行为完全一致
let current: RuntimeEnv = {
  isDev: false,
  apiEnv: "production",
  apiHosts: [],
  marketApiBase: PROD_MARKET_API,
  marketApiHosts: [...PROD_MARKET_HOSTS],
};

let preferredProdMarketHost = PROD_MARKET_API;

/** 同步读取当前运行时环境（模块级缓存，未加载完返回线上兜底值）。 */
export function serverEnv(): RuntimeEnv {
  return current;
}

/** 当前环境可用市场域名列表（按进程粘性首选排序：线上主备双域名，预发单域名）。 */
export function marketApiHosts(env: RuntimeEnv = current): string[] {
  const raw =
    env.marketApiHosts && env.marketApiHosts.length > 0
      ? env.marketApiHosts
      : env.apiEnv === "staging"
        ? [env.marketApiBase]
        : PROD_MARKET_HOSTS;
  const cleaned = raw.map((host) => host.replace(/\/+$/, "")).filter(Boolean);
  if (cleaned.length <= 1 || env.apiEnv !== "production") return cleaned;
  const idx = cleaned.indexOf(preferredProdMarketHost);
  if (idx <= 0) return cleaned;
  return [cleaned[idx], ...cleaned.filter((_, i) => i !== idx)];
}

const IDEMPOTENT_CF_FAILOVER_STATUSES = new Set([520, 521, 522, 523, 524, 525, 526, 530]);
const MUTATION_CF_FAILOVER_STATUSES = new Set([522, 523, 525, 526, 530]);

/**
 * 市场接口带主备切换的 fetch：
 * - GET/HEAD 在网络错误或 Cloudflare 边缘不可达（520..526/530）时自动切备；
 * - POST 等写请求仅在连接层失败（TypeError）或 CF 源站建连失败（522/523/525/526/530）时切备，
 *   不对 524/500/502/503/4xx 重试，避免重复写入。
 */
export async function fetchMarket(
  path: string,
  init?: RequestInit,
  env: RuntimeEnv = current,
): Promise<Response> {
  const hosts = marketApiHosts(env);
  const method = (init?.method ?? "GET").toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const failoverStatuses = isIdempotent
    ? IDEMPOTENT_CF_FAILOVER_STATUSES
    : MUTATION_CF_FAILOVER_STATUSES;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;

  let lastError: unknown;
  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i];
    const hasNext = i + 1 < hosts.length;
    try {
      const res = await fetch(`${host}${normalizedPath}`, init);
      if (hasNext && failoverStatuses.has(res.status)) {
        continue;
      }
      if (env.apiEnv === "production") {
        preferredProdMarketHost = host;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (hasNext && !(err instanceof DOMException && err.name === "AbortError")) {
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("市场接口请求失败");
}

let initPromise: Promise<RuntimeEnv> | null = null;
let requestVersion = 0;
const listeners = new Set<(value: RuntimeEnv) => void>();

function updateCurrent(value: RuntimeEnv) {
  const changed = current.apiEnv !== value.apiEnv || current.isDev !== value.isDev;
  current = value;
  if (changed) for (const listener of listeners) listener(current);
}

export function subscribeServerEnv(listener: (value: RuntimeEnv) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 确保运行时环境已加载完成。
 *
 * 页面刷新后 initServerEnv 是异步 IPC，未完成前 serverEnv() 返回线上兜底值；
 * 任何在启动早期就要发请求的消费方（剪贴板检测、导入查询）必须先 await
 * 这个，否则会出现「明明切了预发却请求了线上」的竞态。
 */
export function ensureEnvReady(): Promise<RuntimeEnv> {
  if (!initPromise) initPromise = initServerEnv();
  return initPromise.then(() => current);
}

/** 启动时调用一次；之后切换环境由 switchApiEnv 更新缓存。 */
export async function initServerEnv(): Promise<RuntimeEnv> {
  const request = ++requestVersion;
  try {
    const result = await invoke<RuntimeEnv>("get_runtime_env");
    if (request === requestVersion) updateCurrent(result);
  } catch (e) {
    console.error("[ServerEnv] load failed:", e);
    // 静默：保持线上兜底值
  }
  return current;
}

/**
 * 切换接口环境（仅开发构建，正式版 Rust 端会拒绝）。
 * 成功后更新本地缓存并返回新环境；功能开关 / 市场请求即刻走新环境，
 * 公告与更新检查在下次启动生效。
 */
export async function switchApiEnv(env: ApiEnv): Promise<RuntimeEnv> {
  const request = ++requestVersion;
  const result = await invoke<RuntimeEnv>("set_api_env", { env });
  if (request === requestVersion) updateCurrent(result);
  return current;
}
