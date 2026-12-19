import { useCallback, useEffect, useRef, useState } from "react";
import {
  accountSettingsErrorMessage, authLifecycle, bindAuthEmail, cancelAccountOperation, getAuthProfile, getCachedAuthProfile,
  isCancelledAuthError, isReauthenticationRequired, newAuthOperationId, sendAccountCode,
  setAuthPassword, updateAuthProfile, type AuthProfile, type AuthSession,
} from "../lib/auth";
import {
  accountCodeCooldown, createAccountFormGuard, prepareEmailBinding, preparePasswordChange,
  validateAccountEmail, validateDisplayName, type AccountFormScope, type AccountFormTicket,
  type PasswordVerification,
} from "../lib/accountSettings";
import { serverEnv, subscribeServerEnv } from "../lib/serverEnv";
import { debugNote } from "../lib/debug";

export type AccountEditor = "profile" | "email" | "password" | null;
type BusyAction = "save" | "send_code" | null;
type Credentials = { code: string; currentPassword: string; password: string; confirmation: string };

interface AccountSettingsOptions {
  open: boolean;
  session: AuthSession;
  onClose: () => void;
  onSessionUpdated: (session: AuthSession) => void;
  onReauthenticate: () => void;
  showToast: (type: "success" | "error", message: string) => void;
}

export function useAccountSettings(options: AccountSettingsOptions) {
  const [profile, setProfile] = useState<AuthProfile | null>(getCachedAuthProfile);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [editor, setEditor] = useState<AccountEditor>(null);
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [credentials, setCredentials] = useState<Credentials>({ code: "", currentPassword: "", password: "", confirmation: "" });
  const [verification, setVerification] = useState<PasswordVerification>("current_password");
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [needsReauthentication, setNeedsReauthentication] = useState(false);
  const latest = useRef(options);
  latest.current = options;
  const guard = useRef(createAccountFormGuard());

  const currentScope = useCallback((): AccountFormScope | null => {
    const { open, session } = latest.current;
    const current = authLifecycle.current();
    return open && session.apiEnv === serverEnv().apiEnv && current?.apiEnv === session.apiEnv && current.account.id === session.account.id
      ? { apiEnv: session.apiEnv, accountId: session.account.id } : null;
  }, []);

  const isCurrent = useCallback((ticket: AccountFormTicket | null) => {
    const scope = currentScope();
    return Boolean(scope && ticket && guard.current.isCurrent(ticket) && scope.accountId === ticket.accountId && scope.apiEnv === ticket.apiEnv);
  }, [currentScope]);

  const cancelPending = useCallback((scope: AccountFormScope | null) => {
    const operationId = guard.current.reset(scope);
    if (operationId) void cancelAccountOperation(operationId).catch(() => debugNote("[account-settings] native cancellation unavailable"));
  }, []);

  const clearSensitive = useCallback(() => {
    setCredentials({ code: "", currentPassword: "", password: "", confirmation: "" });
  }, []);

  const loadProfile = useCallback(async (force = true) => {
    const ticket = guard.current.snapshot();
    if (!isCurrent(ticket) || guard.current.pending()) return;
    setLoading(!getCachedAuthProfile());
    setLoadError("");
    try {
      const value = await getAuthProfile({ force });
      if (!isCurrent(ticket)) return;
      setProfile(value);
      setDisplayName(value.account.displayName);
      setEmail(value.account.email);
      setNeedsReauthentication(false);
    } catch (failure) {
      if (!isCurrent(ticket)) return;
      setLoadError(isCancelledAuthError(failure) ? "账号状态正在更新，请重新加载资料。" : accountSettingsErrorMessage(failure));
      if (isReauthenticationRequired(failure)) setNeedsReauthentication(true);
    } finally {
      if (isCurrent(ticket)) setLoading(false);
    }
  }, [isCurrent]);

  useEffect(() => {
    const scope = currentScope();
    const cached = getCachedAuthProfile();
    cancelPending(scope);
    clearSensitive();
    setProfile(cached);
    setEditor(null);
    setBusyAction(null);
    setError("");
    setNotice("");
    setLoadError("");
    setLoading(false);
    setCooldown(0);
    setNeedsReauthentication(false);
    setDisplayName(cached?.account.displayName ?? latest.current.session.account.displayName);
    setEmail(cached?.account.email ?? latest.current.session.account.email);
    if (scope) void loadProfile(false);
    return () => cancelPending(null);
  }, [options.open, options.session.account.id, options.session.apiEnv, currentScope, cancelPending, clearSensitive, loadProfile]);

  useEffect(() => {
    const invalidate = () => {
      if (currentScope()) return;
      cancelPending(null);
      clearSensitive();
      setProfile(null);
      setEditor(null);
      setBusyAction(null);
      setLoading(false);
      setCooldown(0);
      setError("");
      setNotice("");
    };
    const unsubscribeAuth = authLifecycle.subscribe(invalidate);
    const unsubscribeEnv = subscribeServerEnv(invalidate);
    return () => { unsubscribeAuth(); unsubscribeEnv(); };
  }, [currentScope, cancelPending, clearSensitive]);

  const usePasswordCode = !profile?.hasPassword || verification === "email_code";
  useEffect(() => {
    if (!options.open || !profile || (editor !== "email" && !(editor === "password" && usePasswordCode))) {
      setCooldown(0);
      return;
    }
    const apiEnv = options.session.apiEnv;
    const recipient = editor === "email" ? email : profile.account.email;
    const update = () => setCooldown(accountCodeCooldown.remaining(apiEnv, recipient));
    update();
    const unsubscribe = accountCodeCooldown.subscribe(update);
    const interval = window.setInterval(update, 1000);
    return () => { unsubscribe(); window.clearInterval(interval); };
  }, [options.open, options.session.apiEnv, options.session.account.id, editor, email, profile, usePasswordCode]);

  const selectEditor = useCallback((next: AccountEditor) => {
    cancelPending(currentScope());
    clearSensitive();
    setBusyAction(null);
    setEditor(next);
    setError("");
    setNotice("");
    setNeedsReauthentication(false);
    setDisplayName(profile?.account.displayName ?? latest.current.session.account.displayName);
    setEmail(profile?.account.email ?? latest.current.session.account.email);
    setVerification(profile?.hasPassword ? "current_password" : "email_code");
  }, [cancelPending, currentScope, clearSensitive, profile]);

  const dismiss = useCallback(() => {
    cancelPending(null);
    clearSensitive();
    setEditor(null);
    setBusyAction(null);
    setError("");
    setNotice("");
    latest.current.onClose();
  }, [cancelPending, clearSensitive]);

  const reauthenticate = useCallback(() => {
    dismiss();
    latest.current.onReauthenticate();
  }, [dismiss]);

  const changeEmail = useCallback((value: string) => {
    cancelPending(currentScope());
    clearSensitive();
    setBusyAction(null);
    setEmail(value);
    setError("");
    setNotice("");
  }, [cancelPending, currentScope, clearSensitive]);

  const changeVerification = useCallback((value: PasswordVerification) => {
    cancelPending(currentScope());
    clearSensitive();
    setBusyAction(null);
    setVerification(value);
    setError("");
    setNotice("");
  }, [cancelPending, currentScope, clearSensitive]);

  const changeCredential = useCallback((field: keyof Credentials, value: string) => {
    if (guard.current.pending()) return;
    setCredentials((previous) => ({ ...previous, [field]: value }));
    setError("");
    setNotice("");
  }, []);

  const handleFailure = useCallback((failure: unknown) => {
    setError(isCancelledAuthError(failure) ? "操作已取消，请重新尝试。" : accountSettingsErrorMessage(failure));
    if (isReauthenticationRequired(failure)) setNeedsReauthentication(true);
  }, []);

  const save = useCallback(async () => {
    if (!profile || !editor || loading || guard.current.pending() || authLifecycle.isMutationPending()) return;
    let mutation: (operationId: string) => Promise<AuthSession>;
    let success: string;
    try {
      if (editor === "profile") {
        const validation = validateDisplayName(displayName);
        if (validation) throw new Error(validation);
        const name = displayName.trim();
        if (name === profile.account.displayName) return;
        mutation = (operationId) => updateAuthProfile(name, operationId);
        success = "昵称已保存";
      } else if (editor === "email") {
        const input = prepareEmailBinding(profile, { email, code: credentials.code, currentPassword: credentials.currentPassword });
        mutation = (operationId) => bindAuthEmail(input, operationId);
        success = profile.account.email && profile.account.email.toLowerCase() === input.email ? "邮箱已验证" : "邮箱已绑定并验证";
      } else {
        const input = preparePasswordChange(profile, { ...credentials, verification });
        mutation = (operationId) => setAuthPassword(input, operationId);
        success = profile.hasPassword ? "密码已修改，其他设备需要重新登录" : "密码已设置，现在可以使用邮箱和密码登录";
      }
    } catch (failure) {
      handleFailure(failure);
      return;
    }
    const ticket = guard.current.begin(newAuthOperationId());
    if (!ticket?.operationId || !isCurrent(ticket)) return;
    setBusyAction("save");
    setError("");
    setNotice("");
    try {
      const updated = await mutation(ticket.operationId);
      if (!isCurrent(ticket) || !guard.current.finish(ticket)) return;
      setBusyAction(null);
      clearSensitive();
      setEditor(null);
      setProfile(getCachedAuthProfile());
      setDisplayName(updated.account.displayName);
      setEmail(updated.account.email);
      setNotice(success);
      latest.current.onSessionUpdated(updated);
      latest.current.showToast("success", success);
      void loadProfile(false);
    } catch (failure) {
      if (isCurrent(ticket)) handleFailure(failure);
    } finally {
      if (guard.current.finish(ticket) && isCurrent(ticket)) setBusyAction(null);
    }
  }, [profile, editor, loading, displayName, email, credentials, verification, isCurrent, clearSensitive, loadProfile, handleFailure]);

  const sendCode = useCallback(async () => {
    if (!profile || loading || guard.current.pending() || authLifecycle.isMutationPending()) return;
    const purpose = editor === "email" ? "email_bind" : "password_set";
    const recipient = editor === "email" ? email.trim().toLowerCase() : profile.account.email;
    const scope = currentScope();
    if (!scope || (editor !== "email" && !(editor === "password" && usePasswordCode))) return;
    const remaining = accountCodeCooldown.remaining(scope.apiEnv, recipient);
    if (remaining > 0) {
      setCooldown(remaining);
      latest.current.showToast("error", `发送太频繁，请 ${remaining} 秒后再试`);
      return;
    }
    const validation = validateAccountEmail(recipient);
    if (validation) {
      setError(validation);
      latest.current.showToast("error", validation);
      return;
    }
    if (purpose === "password_set" && !profile.emailVerified) {
      const msg = "请先验证绑定邮箱";
      setError(msg);
      latest.current.showToast("error", msg);
      return;
    }
    if (purpose === "email_bind" && !profile.hasPassword && profile.reauthenticationRequired) {
      handleFailure(new Error("reauthentication_required:请重新登录"));
      return;
    }
    const ticket = guard.current.begin(newAuthOperationId());
    if (!ticket?.operationId || !isCurrent(ticket)) return;
    setBusyAction("send_code");
    setError("");
    setNotice("");
    try {
      const result = await sendAccountCode(purpose, purpose === "email_bind" ? recipient : undefined, ticket.operationId);
      if (!isCurrent(ticket) || !guard.current.finish(ticket)) return;
      accountCodeCooldown.start(scope.apiEnv, recipient);
      setCooldown(accountCodeCooldown.remaining(scope.apiEnv, recipient));
      setBusyAction(null);
      setCredentials((previous) => ({ ...previous, code: "" }));
      const validity = result.expiresIn >= 60 ? `${Math.floor(result.expiresIn / 60)} 分钟` : `${result.expiresIn} 秒`;
      setNotice(`验证码已发送，${validity}内有效，请查收邮箱（包括垃圾邮件）。`);
      latest.current.showToast("success", "验证码已发送，请查收邮箱");
    } catch (failure) {
      if (isCurrent(ticket)) {
        handleFailure(failure);
        if (!isCancelledAuthError(failure)) {
          latest.current.showToast("error", accountSettingsErrorMessage(failure));
        }
      }
    } finally {
      if (guard.current.finish(ticket) && isCurrent(ticket)) setBusyAction(null);
    }
  }, [profile, loading, editor, email, currentScope, usePasswordCode, isCurrent, handleFailure]);

  return {
    profile: profile?.apiEnv === options.session.apiEnv && profile.account.id === options.session.account.id ? profile : null,
    loading, loadError, editor, displayName, setDisplayName, email, changeEmail,
    credentials, changeCredential, verification, changeVerification, busyAction,
    busy: busyAction !== null || authLifecycle.isMutationPending(), cooldown, error, notice,
    needsReauthentication, usePasswordCode, selectEditor, dismiss, reauthenticate, loadProfile, save, sendCode,
  };
}
