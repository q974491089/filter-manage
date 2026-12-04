import { invoke } from "./ipc";
import { createAuthLifecycle } from "./authLifecycle";
import { ensureEnvReady, serverEnv, subscribeServerEnv, type ApiEnv } from "./serverEnv";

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

export interface AuthProfile {
  apiEnv: ApiEnv;
  account: AuthAccount;
  providers: string[];
  emailVerified: boolean;
  hasPassword: boolean;
  reauthenticationRequired: boolean;
}

export type AccountCodePurpose = "email_bind" | "password_set";

export interface AccountCodeResult {
  ok: boolean;
  expiresIn: number;
}

export interface BindEmailInput {
  email: string;
  code: string;
  currentPassword?: string;
}

export interface SetPasswordInput {
  password: string;
  currentPassword?: string;
  code?: string;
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
  provider?: string;
  purpose?: "login" | "link";
}

export interface AuthProvider {
  id: string;
  startUrl?: string;
}

export interface SavedLoginInfo {
  apiEnv: ApiEnv;
  email: string;
  hasPassword: boolean;
}

export interface EmailLoginOptions {
  rememberPassword?: boolean;
  useSavedPassword?: boolean;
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

export function isReauthenticationRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:^|:)reauthentication_required(?::|$)/.test(message);
}

export function accountSettingsErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/\b(?:404|405|501)\b|command\s+\w+.*(?:not found|not registered)|unknown command|^(?:unsupported|not_found|not_implemented):|暂(?:不|未)支持|尚未支持/i.test(message)) {
    return "当前客户端或服务暂不支持资料与账号安全，请更新客户端或稍后重试。";
  }
  if (isReauthenticationRequired(error)) return "为保护账号安全，请重新登录后继续操作。";
  return authErrorMessage(error) || "操作失败，请稍后重试";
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

interface AccountOperationOwner {
  apiEnv: ApiEnv;
  accountId: string;
  generation: number;
}

let profileCache: { session: AuthSession; profile: AuthProfile; cachedAt: number } | null = null;
let profileFlight: { owner: AccountOperationOwner; promise: Promise<AuthProfile> } | null = null;
let profileCacheVersion = 0;
let profileSession: AuthSession | null = null;
const profileRefreshInterval = 24 * 60 * 60_000;

type StoredAuthProfile = Omit<AuthProfile, "reauthenticationRequired">;

function profileStorageKey(value: AuthSession): string {
  return `filter-manage:account-profile:v1:${value.apiEnv}:${encodeURIComponent(value.account.id)}`;
}

function publicProfile(value: StoredAuthProfile): StoredAuthProfile {
  return {
    apiEnv: value.apiEnv,
    account: {
      id: value.account.id, displayName: value.account.displayName, email: value.account.email,
      status: value.account.status, createdAt: value.account.createdAt, updatedAt: value.account.updatedAt,
    },
    providers: [...value.providers], emailVerified: value.emailVerified, hasPassword: value.hasPassword,
  };
}

function isStoredProfile(value: unknown): value is StoredAuthProfile {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (!candidate.account || typeof candidate.account !== "object") return false;
  const account = candidate.account as Record<string, unknown>;
  return (candidate.apiEnv === "production" || candidate.apiEnv === "staging") &&
    typeof account.id === "string" && typeof account.displayName === "string" &&
    typeof account.email === "string" && account.status === "ACTIVE" &&
    typeof account.createdAt === "string" && Number.isFinite(Date.parse(account.createdAt)) &&
    typeof account.updatedAt === "string" && Number.isFinite(Date.parse(account.updatedAt)) &&
    Array.isArray(candidate.providers) && candidate.providers.every((provider) => typeof provider === "string") &&
    typeof candidate.emailVerified === "boolean" && typeof candidate.hasPassword === "boolean";
}

function removeStoredProfile(value: AuthSession): void {
  try { localStorage.removeItem(profileStorageKey(value)); } catch { return; }
}

function persistProfile(): void {
  if (!profileCache) return;
  try {
    localStorage.setItem(profileStorageKey(profileCache.session), JSON.stringify({
      profile: publicProfile(profileCache.profile), cachedAt: profileCache.cachedAt,
    }));
  } catch { return; }
}

function restoreProfile(value: AuthSession): typeof profileCache {
  try {
    const raw = localStorage.getItem(profileStorageKey(value));
    if (!raw) return null;
    if (raw.length > 65_536) throw new Error("invalid profile cache");
    const stored = JSON.parse(raw) as { profile?: unknown; cachedAt?: unknown } | null;
    if (!stored || !isStoredProfile(stored.profile) || stored.profile.apiEnv !== value.apiEnv ||
        stored.profile.account.id !== value.account.id || typeof stored.cachedAt !== "number" ||
        !Number.isFinite(stored.cachedAt) || stored.cachedAt < 0) throw new Error("invalid profile cache");
    return {
      session: value, cachedAt: stored.cachedAt,
      profile: { ...publicProfile(stored.profile), reauthenticationRequired: false },
    };
  } catch {
    removeStoredProfile(value);
    return null;
  }
}

function reconcileProfile(value: AuthSession): void {
  if (!profileCache) return;
  const changed = Date.parse(value.account.updatedAt) > Date.parse(profileCache.profile.account.updatedAt);
  profileCache = {
    session: value, cachedAt: changed ? 0 : profileCache.cachedAt,
    profile: {
      ...profileCache.profile, reauthenticationRequired: false,
      ...(changed ? {
        account: value.account,
        emailVerified: value.account.email === profileCache.profile.account.email && profileCache.profile.emailVerified,
      } : {}),
    },
  };
}

function clearAuthProfileCache(): void {
  profileCache = null;
  profileFlight = null;
  profileCacheVersion++;
}

export function invalidateAuthProfile(): void {
  const current = authLifecycle.current();
  if (current) removeStoredProfile(current);
  clearAuthProfileCache();
}

authLifecycle.subscribe((value) => {
  if (value === profileSession) return;
  const previous = profileSession;
  const cached = profileCache;
  profileSession = value;
  if (!value && previous && previous.apiEnv === serverEnv().apiEnv) removeStoredProfile(previous);
  clearAuthProfileCache();
  if (value && cached?.profile.apiEnv === value.apiEnv && cached.profile.account.id === value.account.id) {
    profileCache = cached;
    reconcileProfile(value);
  }
});
subscribeServerEnv(clearAuthProfileCache);

export function getCachedAuthProfile(): AuthProfile | null {
  const current = authLifecycle.current();
  if (!current || current.apiEnv !== serverEnv().apiEnv) return null;
  if (profileCache?.session !== current) {
    profileCache = restoreProfile(current);
    reconcileProfile(current);
  }
  return profileCache?.profile ?? null;
}

const accountOperations = new Map<string, AccountOperationOwner>();
const cancelledAccountOperations = new Set<string>();
const cancelledAccountMessage = "cancelled:账号操作已取消或登录状态已变化，请重新操作";

function captureAccountOwner(): AccountOperationOwner {
  const current = authLifecycle.current();
  if (!current || current.apiEnv !== serverEnv().apiEnv) throw "unauthorized:请先登录";
  if (authLifecycle.isMutationPending()) throw "cancelled:账号正在更新，请稍后重试";
  return { apiEnv: current.apiEnv, accountId: current.account.id, generation: authLifecycle.generation() };
}

function isAccountOwnerCurrent(owner: AccountOperationOwner): boolean {
  const current = authLifecycle.current();
  return owner.apiEnv === serverEnv().apiEnv && current?.apiEnv === owner.apiEnv &&
    current.account.id === owner.accountId && authLifecycle.isCurrent(owner.generation);
}

function acceptAccountSession(
  value: AuthSession,
  owner: AccountOperationOwner,
  changes: Partial<Pick<AuthProfile, "emailVerified" | "hasPassword">> = {},
): void {
  if (!value || value.apiEnv !== owner.apiEnv || value.account?.id !== owner.accountId ||
      value.account.status !== "ACTIVE" || !(Date.parse(value.expiresAt) > Date.now())) {
    throw "invalid_response:账号更新结果不正确，请重新打开我的信息确认";
  }
  const cached = getCachedAuthProfile() ? profileCache : null;
  if (!authLifecycle.accept(value)) throw cancelledAccountMessage;
  if (cached && authLifecycle.current() === value && value.apiEnv === serverEnv().apiEnv) {
    profileCache = {
      session: value,
      cachedAt: cached.cachedAt,
      profile: {
        ...cached.profile, ...changes, account: value.account,
        reauthenticationRequired: changes.hasPassword ? false : cached.profile.reauthenticationRequired,
        providers: changes.emailVerified || changes.hasPassword
          ? Array.from(new Set([...cached.profile.providers, "email"])) : cached.profile.providers,
      },
    };
    persistProfile();
  }
}

async function runAccountMutation<Result>(
  command: string,
  args: Record<string, unknown>,
  operationId: string,
  consume: (result: Result, owner: AccountOperationOwner) => void,
): Promise<Result> {
  const original = captureAccountOwner();
  await ensureEnvReady();
  if (cancelledAccountOperations.delete(operationId) || !isAccountOwnerCurrent(original)) throw cancelledAccountMessage;
  const owner = { ...original, generation: authLifecycle.beginMutation() };
  accountOperations.set(operationId, owner);
  try {
    const result = await invoke<Result>(command, { ...args, operationId });
    if (cancelledAccountOperations.has(operationId) || !isAccountOwnerCurrent(owner)) throw cancelledAccountMessage;
    consume(result, owner);
    return result;
  } catch (error) {
    if (cancelledAccountOperations.has(operationId) || !isAccountOwnerCurrent(owner)) throw cancelledAccountMessage;
    if (isUnauthorizedError(error)) authLifecycle.accept(null);
    if (isReauthenticationRequired(error) && profileCache) {
      profileCache.profile = { ...profileCache.profile, reauthenticationRequired: true };
    }
    throw error;
  } finally {
    accountOperations.delete(operationId);
    cancelledAccountOperations.delete(operationId);
    authLifecycle.finishMutation(owner.generation);
  }
}

export async function getAuthProfile({ force = false }: { force?: boolean } = {}): Promise<AuthProfile> {
  const owner = captureAccountOwner();
  await ensureEnvReady();
  if (!isAccountOwnerCurrent(owner)) throw cancelledAccountMessage;
  const cached = getCachedAuthProfile();
  const age = profileCache ? Date.now() - profileCache.cachedAt : Infinity;
  if (!force && cached && age >= 0 && age < profileRefreshInterval) return cached;
  if (profileFlight && isAccountOwnerCurrent(profileFlight.owner)) return profileFlight.promise;
  const requestVersion = profileCacheVersion;
  const pending = (async () => {
    try {
      const result = await invoke<AuthProfile>("auth_get_profile");
      if (!isAccountOwnerCurrent(owner) || requestVersion !== profileCacheVersion) throw cancelledAccountMessage;
      if (!result || result.apiEnv !== owner.apiEnv || result.account?.id !== owner.accountId) {
        throw "invalid_response:账号资料不正确，请重新打开我的信息";
      }
      if (!Array.isArray(result.providers) || !result.providers.every((provider) => typeof provider === "string") ||
          typeof result.emailVerified !== "boolean" || typeof result.hasPassword !== "boolean" ||
          typeof result.reauthenticationRequired !== "boolean") {
        throw "unsupported:当前服务尚未支持账号安全信息";
      }
      const profile = { ...publicProfile(result), reauthenticationRequired: result.reauthenticationRequired };
      profileCache = { session: authLifecycle.current()!, profile, cachedAt: Date.now() };
      persistProfile();
      return profile;
    } catch (error) {
      if (!isAccountOwnerCurrent(owner) || requestVersion !== profileCacheVersion) throw cancelledAccountMessage;
      if (isUnauthorizedError(error)) authLifecycle.accept(null);
      throw error;
    }
  })();
  const flight = { owner, promise: pending };
  profileFlight = flight;
  try {
    return await pending;
  } finally {
    if (profileFlight === flight) profileFlight = null;
  }
}

export function updateAuthProfile(displayName: string, operationId = newAuthOperationId()): Promise<AuthSession> {
  return runAccountMutation<AuthSession>("auth_update_profile", { displayName }, operationId, acceptAccountSession);
}

export function sendAccountCode(
  purpose: AccountCodePurpose,
  email?: string,
  operationId = newAuthOperationId(),
): Promise<AccountCodeResult> {
  const args = purpose === "email_bind" ? { purpose, email } : { purpose };
  return runAccountMutation<AccountCodeResult>("auth_send_account_code", args, operationId, (result) => {
    if (!result || result.ok !== true || !Number.isFinite(result.expiresIn) || result.expiresIn <= 0) {
      throw "invalid_response:验证码未发送成功，请稍后重试";
    }
  });
}

export function bindAuthEmail(input: BindEmailInput, operationId = newAuthOperationId()): Promise<AuthSession> {
  const args = {
    email: input.email, code: input.code,
    ...(input.currentPassword !== undefined ? { currentPassword: input.currentPassword } : {}),
  };
  return runAccountMutation<AuthSession>("auth_bind_email", args, operationId,
    (value, owner) => acceptAccountSession(value, owner, { emailVerified: true }));
}

export function setAuthPassword(input: SetPasswordInput, operationId = newAuthOperationId()): Promise<AuthSession> {
  const args = {
    password: input.password,
    ...(input.currentPassword !== undefined ? { currentPassword: input.currentPassword } : input.code !== undefined ? { code: input.code } : {}),
  };
  return runAccountMutation<AuthSession>("auth_set_password", args, operationId,
    (value, owner) => acceptAccountSession(value, owner, { hasPassword: true }));
}

export async function cancelAccountOperation(operationId: string): Promise<void> {
  cancelledAccountOperations.add(operationId);
  const owner = accountOperations.get(operationId);
  const cancellation = owner && isAccountOwnerCurrent(owner) ? authLifecycle.beginMutation() : null;
  try {
    await invoke<void>("auth_cancel_account_operation", { operationId });
  } finally {
    if (cancellation !== null) authLifecycle.finishMutation(cancellation);
  }
}

export async function getAuthProviders(): Promise<AuthProvider[]> {
  await ensureEnvReady();
  return invoke<AuthProvider[]>("auth_get_providers");
}

export async function sendEmailCode(email: string): Promise<{ ok: boolean; expiresIn: number }> {
  await ensureEnvReady();
  return invoke<{ ok: boolean; expiresIn: number }>("auth_send_email_code", { email });
}

export async function sendPasswordResetCode(email: string): Promise<{ ok: boolean; expiresIn: number }> {
  await ensureEnvReady();
  return invoke<{ ok: boolean; expiresIn: number }>("auth_send_password_reset_code", { email });
}

export async function getSavedLogin(): Promise<SavedLoginInfo | null> {
  await ensureEnvReady();
  return invoke<SavedLoginInfo | null>("auth_get_saved_login");
}

export async function clearSavedLogin(): Promise<void> {
  await ensureEnvReady();
  await invoke<void>("auth_clear_saved_login");
}

export async function emailRegister(
  email: string,
  password: string,
  displayName: string,
  code: string,
  operationId = newAuthOperationId(),
  options?: { rememberPassword?: boolean },
): Promise<AuthSession> {
  await ensureEnvReady();
  if (cancelledEmailOperations.delete(operationId)) throw "cancelled:登录请求已取消";
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  emailMutations.set(operationId, operation);
  try {
    const args: Record<string, unknown> = { email, password, displayName, code, operationId };
    if (options?.rememberPassword !== undefined) {
      args.rememberPassword = options.rememberPassword;
    }
    const session = await invoke<AuthSession>("auth_email_register", args);
    if (!authLifecycle.isCurrent(operation)) throw "cancelled:登录请求已结束，请重新操作";
    authLifecycle.accept(session);
    return session;
  } finally { emailMutations.delete(operationId); cancelledEmailOperations.delete(operationId); authLifecycle.finishMutation(operation); }
}

export async function emailLogin(
  email: string,
  password: string,
  operationId = newAuthOperationId(),
  options?: EmailLoginOptions,
): Promise<AuthSession> {
  await ensureEnvReady();
  if (cancelledEmailOperations.delete(operationId)) throw "cancelled:登录请求已取消";
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  emailMutations.set(operationId, operation);
  try {
    const args: Record<string, unknown> = {
      email,
      password: options?.useSavedPassword ? null : password,
      operationId,
    };
    if (options?.rememberPassword !== undefined) {
      args.rememberPassword = options.rememberPassword;
    }
    if (options?.useSavedPassword !== undefined) {
      args.useSavedPassword = options.useSavedPassword;
    }
    const session = await invoke<AuthSession>("auth_email_login", args);
    if (!authLifecycle.isCurrent(operation)) throw "cancelled:登录请求已结束，请重新操作";
    authLifecycle.accept(session);
    return session;
  } finally { emailMutations.delete(operationId); cancelledEmailOperations.delete(operationId); authLifecycle.finishMutation(operation); }
}

export async function resetEmailPassword(
  email: string,
  code: string,
  password: string,
  operationId = newAuthOperationId(),
  options?: { rememberPassword?: boolean },
): Promise<AuthSession> {
  await ensureEnvReady();
  if (cancelledEmailOperations.delete(operationId)) throw "cancelled:重置密码请求已取消";
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  emailMutations.set(operationId, operation);
  try {
    const args: Record<string, unknown> = { email, code, password, operationId };
    if (options?.rememberPassword !== undefined) {
      args.rememberPassword = options.rememberPassword;
    }
    const session = await invoke<AuthSession>("auth_reset_email_password", args);
    if (!authLifecycle.isCurrent(operation)) throw "cancelled:重置密码请求已结束，请重新操作";
    authLifecycle.accept(session);
    return session;
  } finally {
    emailMutations.delete(operationId);
    cancelledEmailOperations.delete(operationId);
    authLifecycle.finishMutation(operation);
  }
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
  return startOAuthRequest("auth_github_start", {});
}

export type OAuthProviderId = "github" | "linuxdo" | "linuxsb";

export const oauthProviderOptions: ReadonlyArray<{ id: OAuthProviderId; name: string }> = [
  { id: "github", name: "GitHub" },
  { id: "linuxdo", name: "Linux DO" },
  { id: "linuxsb", name: "Linux SB" },
];

export async function oauthStart(provider: OAuthProviderId): Promise<OAuthStart> {
  if (!oauthProviderOptions.some((entry) => entry.id === provider)) throw new Error("暂不支持该登录方式");
  return provider === "github" ? githubStart() : startOAuthRequest("auth_oauth_start", { provider });
}

export async function oauthLinkStart(provider: OAuthProviderId, currentPassword?: string): Promise<OAuthStart> {
  const owner = captureAccountOwner();
  if (!oauthProviderOptions.some((entry) => entry.id === provider)) throw new Error("暂不支持该登录方式");
  return startOAuthRequest("auth_oauth_link_start", { provider, ...(currentPassword ? { currentPassword } : {}) }, owner);
}

async function startOAuthRequest(command: string, args: Record<string, unknown>, owner?: AccountOperationOwner): Promise<OAuthStart> {
  await ensureEnvReady();
  if (owner && !isAccountOwnerCurrent(owner)) throw cancelledAccountMessage;
  authLifecycle.selectEnvironment(serverEnv().apiEnv);
  const operation = authLifecycle.beginMutation();
  try {
    const started = await invoke<OAuthStart>(command, args);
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
