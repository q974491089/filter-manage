import type { AuthProfile, BindEmailInput, SetPasswordInput } from "./auth";

export type PasswordVerification = "current_password" | "email_code";

type SecurityProfile = Pick<AuthProfile, "emailVerified" | "hasPassword" | "reauthenticationRequired"> & {
  account: { email: string };
};

export interface AccountFormScope {
  apiEnv: string;
  accountId: string;
}

export interface AccountFormTicket extends AccountFormScope {
  generation: number;
  operationId?: string;
}

export function validateDisplayName(value: string): string | null {
  const name = value.trim();
  if (!name) return "请输入昵称";
  if (Array.from(name).length > 50) return "昵称最多 50 个字符";
  return null;
}

export function validateAccountEmail(value: string): string | null {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? null : "请输入有效的邮箱地址";
}

function verifiedEmail(profile: SecurityProfile): boolean {
  return Boolean(profile.account.email.trim()) && profile.emailVerified;
}

function validCode(value: string | undefined): string {
  const code = value?.trim() ?? "";
  if (!/^\d{6}$/.test(code)) throw new Error("请输入邮箱收到的 6 位数字验证码");
  return code;
}

export function prepareEmailBinding(profile: SecurityProfile, input: BindEmailInput): BindEmailInput {
  const emailError = validateAccountEmail(input.email);
  if (emailError) throw new Error(emailError);
  if (!profile.hasPassword && profile.reauthenticationRequired) {
    throw new Error("reauthentication_required:请重新登录后绑定或验证邮箱");
  }
  if (profile.hasPassword && !input.currentPassword) throw new Error("请输入当前密码以确认邮箱操作");
  return {
    email: input.email.trim().toLowerCase(), code: validCode(input.code),
    ...(profile.hasPassword ? { currentPassword: input.currentPassword } : {}),
  };
}

export function preparePasswordChange(
  profile: SecurityProfile,
  input: { password: string; confirmation: string; verification: PasswordVerification; currentPassword?: string; code?: string },
): SetPasswordInput {
  const useCode = !profile.hasPassword || input.verification === "email_code";
  if (useCode && !verifiedEmail(profile)) throw new Error("请先绑定并验证邮箱，再使用邮箱验证码设置密码");
  if (Array.from(input.password).length < 8) throw new Error("新密码至少需要 8 个字符");
  const byteLength = new TextEncoder().encode(input.password).byteLength;
  if (byteLength > 72) throw new Error("新密码过长，请缩短后重试");
  if (input.password !== input.confirmation) throw new Error("两次输入的密码不一致");
  if (useCode) return { password: input.password, code: validCode(input.code) };
  if (!input.currentPassword) throw new Error("请输入当前密码");
  return { password: input.password, currentPassword: input.currentPassword };
}

export function createAccountFormGuard() {
  let generation = 0;
  let scope: AccountFormScope | null = null;
  let operationId: string | null = null;
  const isCurrent = (ticket: AccountFormTicket | null) => Boolean(ticket && scope &&
    ticket.generation === generation && ticket.accountId === scope.accountId && ticket.apiEnv === scope.apiEnv);
  return {
    reset(nextScope: AccountFormScope | null) {
      generation++;
      scope = nextScope ? { ...nextScope } : null;
      const cancelled = operationId;
      operationId = null;
      return cancelled;
    },
    snapshot(): AccountFormTicket | null { return scope ? { ...scope, generation } : null; },
    begin(id: string): AccountFormTicket | null {
      if (!scope || operationId) return null;
      generation++;
      operationId = id;
      return { ...scope, generation, operationId: id };
    },
    isCurrent,
    finish(ticket: AccountFormTicket | null) {
      if (!isCurrent(ticket) || ticket?.operationId !== operationId) return false;
      operationId = null;
      return true;
    },
    pending: () => operationId !== null,
  };
}

export function createAccountCodeCooldown(now: () => number = Date.now) {
  const deadlines = new Map<string, number>();
  const listeners = new Set<() => void>();
  const key = (apiEnv: string, email: string) => `${apiEnv}:${email.trim().toLowerCase()}`;
  return {
    start(apiEnv: string, email: string) {
      deadlines.set(key(apiEnv, email), now() + 60_000);
      for (const listener of listeners) listener();
    },
    remaining(apiEnv: string, email: string) {
      const identity = key(apiEnv, email);
      const seconds = Math.max(0, Math.ceil(((deadlines.get(identity) ?? 0) - now()) / 1000));
      if (seconds === 0) deadlines.delete(identity);
      return seconds;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const accountCodeCooldown = createAccountCodeCooldown();

export function createAccountReauthenticationGuard() {
  let environment: string | null = null;
  return {
    begin(apiEnv: string) { environment = apiEnv; },
    cancel() { environment = null; },
    pending: () => environment !== null,
    complete(value: { apiEnv: string; account: { id: string } }): AccountFormScope | null {
      const expected = environment;
      environment = null;
      return expected === value.apiEnv ? { apiEnv: value.apiEnv, accountId: value.account.id } : null;
    },
  };
}
