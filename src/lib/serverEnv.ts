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
}

const PROD_MARKET_API = "https://filter-manage-admin.xyls.us.kg";

// 未加载完成 / get_runtime_env 调用失败时的兜底：与线上行为完全一致
let current: RuntimeEnv = {
  isDev: false,
  apiEnv: "production",
  apiHosts: [],
  marketApiBase: PROD_MARKET_API,
};

/** 同步读取当前运行时环境（模块级缓存，未加载完返回线上兜底值）。 */
export function serverEnv(): RuntimeEnv {
  return current;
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
