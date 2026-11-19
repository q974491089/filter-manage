import { invoke } from "./ipc";
import { createAuthLifecycle } from "./authLifecycle";
import { ensureEnvReady, serverEnv, type ApiEnv } from "./serverEnv";

/**
 * 客户端账号登录（邮箱验证码 + GitHub OAuth）。
 *
 * 服务端契约见 .docs/api/client-auth.md：market 服务签发不透明 Bearer 令牌
 * （30 天，refresh 原地轮换），令牌存 Windows 凭据管理器（Rust auth.rs 的
 * keyring），前端只持有 Session 快照用于渲染。401 = 令牌失效/被吊销（旧
 * 令牌重放会吊销整个会话），见 isUnauthorizedError——回登录态，禁止自动重试。
 */

export interface AuthAccount {
  id: string;
  displayName: string;
  email: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSession {
  apiEnv: ApiEnv;
  expiresAt: string;
  account: AuthAccount;
}

export interface AuthSessionEvent {
  apiEnv: ApiEnv;
  session: AuthSession | null;
}

export interface OAuthStart {
  attemptId: string;
  url: string;
}

export interface OAuthEvent {
  attemptId: string;
  apiEnv: ApiEnv;
  status: "success" | "error" | "timeout" | "cancelled";
  session?: AuthSession;
  message?: string;
}

export interface AuthProvider {
  id: string;
  startUrl?: string;
}

/** Rust 侧把 401 统一包成 "unauthorized:<中文消息>"，前端据此回登录态。 */
export function isUnauthorizedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : err;
  return typeof message === "string" && message.startsWith("unauthorized:");
}

export function isCancelledAuthError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : err;
  return typeof message === "string" && message.startsWith("cancelled:");
}

/** 服务端错误消息是面向用户的中文，直接可展示。 */
export function authErrorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/^[a-z_]+:/, "").trim();
}

export function isContributorConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : err;
  return typeof message === "string" && message.startsWith("conflict:");
}

export const authLifecycle = createAuthLifecycle<AuthSession>({
  read: () => invoke<AuthSession | null>("auth_get_session"),
  refresh: () => invoke<AuthSession>("auth_refresh"),
  unauthorized: isUnauthorizedError,
  online: () => typeof navigator === "undefined" || navigator.onLine !== false,
});

export async function getAuthProviders(): Promise<AuthProvider[]> {
  await ensureEnvReady();
  return invoke<AuthProvider[]>("auth_get_providers");
}

export async function sendEmailCode(email: string): Promise<{ ok: boolean; expiresIn: number }> {
  await ensureEnvReady();
  return invoke<{ ok: boolean; expiresIn: number }>("auth_send_email_code", { email });
}

export async function emailRegister(
  email: string,
  password: string,
  displayName: string,
  code: string,
  operationId = newAuthOperationId(),
): Promise<AuthSession> {
  await ensureEnvReady();
  if (cancelledEmailOperations.delete(operationId)) throw "cancelled:登录请求已取消";
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  emailMutations.set(operationId, operation);
  try {
    const session = await invoke<AuthSession>("auth_email_register", { email, password, displayName, code, operationId });
    if (!authLifecycle.isCurrent(operation)) throw "cancelled:登录请求已结束，请重新操作";
    authLifecycle.accept(session);
    return session;
  } finally { emailMutations.delete(operationId); cancelledEmailOperations.delete(operationId); authLifecycle.finishMutation(operation); }
}

export async function emailLogin(email: string, password: string, operationId = newAuthOperationId()): Promise<AuthSession> {
  await ensureEnvReady();
  if (cancelledEmailOperations.delete(operationId)) throw "cancelled:登录请求已取消";
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  emailMutations.set(operationId, operation);
  try {
    const session = await invoke<AuthSession>("auth_email_login", { email, password, operationId });
    if (!authLifecycle.isCurrent(operation)) throw "cancelled:登录请求已结束，请重新操作";
    authLifecycle.accept(session);
    return session;
  } finally { emailMutations.delete(operationId); cancelledEmailOperations.delete(operationId); authLifecycle.finishMutation(operation); }
}

const emailMutations = new Map<string, number>();
const cancelledEmailOperations = new Set<string>();
export function newAuthOperationId(): string {
  // An association ID for cancellation, never an authentication credential.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export async function cancelEmail(operationId: string): Promise<void> {
  cancelledEmailOperations.add(operationId);
  const operation = emailMutations.get(operationId);
  const cancellation = operation !== undefined && authLifecycle.isCurrent(operation) ? authLifecycle.beginMutation() : null;
  try { await invoke<void>("auth_cancel_email", { operationId }); }
  finally { if (cancellation !== null) authLifecycle.finishMutation(cancellation); }
}

/** Rust 管理监听、票据兑换与安全存储，前端只打开授权 URL。 */
let oauthMutation: { attemptId: string; operation: number } | null = null;
export async function githubStart(): Promise<OAuthStart> {
  await ensureEnvReady();
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  try {
    const started = await invoke<OAuthStart>("auth_github_start");
    if (!authLifecycle.isCurrent(operation)) {
      await invoke<void>("auth_cancel_oauth", { attemptId: started.attemptId });
      throw "cancelled:授权请求已结束，请重新操作";
    }
    oauthMutation = { attemptId: started.attemptId, operation };
    return started;
  } catch (error) { authLifecycle.finishMutation(operation); throw error; }
}

export async function cancelOAuth(attemptId: string): Promise<void> {
  const operation = oauthMutation?.attemptId === attemptId ? oauthMutation.operation : null;
  const cancellation = operation !== null && authLifecycle.isCurrent(operation) ? authLifecycle.beginMutation() : null;
  try { await invoke<void>("auth_cancel_oauth", { attemptId }); }
  finally {
    if (cancellation !== null) authLifecycle.finishMutation(cancellation);
    if (oauthMutation?.attemptId === attemptId) oauthMutation = null;
  }
}

export function finishOAuth(attemptId: string) {
  if (oauthMutation?.attemptId !== attemptId || !authLifecycle.isCurrent(oauthMutation.operation)) return false;
  authLifecycle.finishMutation(oauthMutation.operation);
  oauthMutation = null;
  return true;
}

/** 启动时校验；离线时返回缓存的上次已知会话。 */
export function getAuthSession(): Promise<AuthSession | null> {
  return invoke<AuthSession | null>("auth_get_session");
}

export async function refreshAuth(): Promise<AuthSession | null> {
  await ensureEnvReady();
  return authLifecycle.refresh(serverEnv().apiEnv);
}

let logoutFlight: { apiEnv: ApiEnv; promise: Promise<void> } | null = null;
export function authLogout(): Promise<void> {
  const env = serverEnv().apiEnv;
  if (logoutFlight?.apiEnv === env) return logoutFlight.promise;
  authLifecycle.selectEnvironment(env);
  const operation = authLifecycle.beginMutation();
  const pending = Promise.resolve().then(async () => {
    try {
      await ensureEnvReady();
      if (env !== serverEnv().apiEnv || !authLifecycle.isCurrent(operation)) throw "cancelled:登录操作已变化，请重新操作";
      await invoke<void>("auth_logout");
      if (env === serverEnv().apiEnv && authLifecycle.isCurrent(operation)) authLifecycle.accept(null);
    } finally { authLifecycle.finishMutation(operation); }
  }).finally(() => { if (logoutFlight?.promise === pending) logoutFlight = null; });
  logoutFlight = { apiEnv: env, promise: pending };
  return pending;
}

export function isAuthLogoutPending() { return logoutFlight?.apiEnv === serverEnv().apiEnv; }

/** 把本地投稿匿名身份（contributor UUID）绑到当前账号，登录成功后调一次。 */
export function bindContributor(contributorId: string, nickname: string): Promise<void> {
  return invoke<void>("auth_bind_contributor", { contributorId, nickname });
}

/** Rust keeps account Bearer tokens away from the WebView. */
export async function authMarketRequest<T>(method: "GET" | "POST", path: string, body?: unknown, authenticated?: boolean): Promise<T> {
  await ensureEnvReady();
  const environment = serverEnv().apiEnv;
  const generation = authLifecycle.generation();
  const account = authLifecycle.current()?.account.id;
  const current = () => environment === serverEnv().apiEnv && authLifecycle.isCurrent(generation) && account === authLifecycle.current()?.account.id;
  try {
    const result = await invoke<T>("auth_market_request", { method, path, body, authenticated });
    if (!current()) throw "cancelled:账号或接口环境已变化，请重新操作";
    return result;
  } catch (error) {
    if (!current()) throw "cancelled:账号或接口环境已变化，请重新操作";
    throw error;
  }
}

/** Read/confirmation scopes include the current login intent, never a credential. */
export function authOwner(): string | null {
  const session = authLifecycle.current();
  if (!session || session.apiEnv !== serverEnv().apiEnv || authLifecycle.isMutationPending()) return null;
  return `${session.apiEnv}:${session.account.id}:${authLifecycle.generation()}`;
}
