import { useCallback, useEffect, useId, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ensureEnvReady, serverEnv, subscribeServerEnv } from "../lib/serverEnv";
import {
  authErrorMessage,
  clearSavedLogin,
  emailLogin,
  emailRegister,
  authLifecycle,
  cancelOAuth,
  cancelEmail,
  newAuthOperationId,
  finishOAuth,
  isCancelledAuthError,
  getAuthProviders,
  getSavedLogin,
  oauthStart,
  oauthProviderOptions,
  resetEmailPassword,
  sendEmailCode,
  sendPasswordResetCode,
  type AuthProvider,
  type AuthSession,
  type OAuthEvent,
  type OAuthProviderId,
} from "../lib/auth";
import { Icon } from "./Icon";
import { useModalAccessibility } from "../hooks/useModalAccessibility";
import { createOAuthAttemptGuard } from "../lib/authLifecycle";
import { accountCodeCooldown } from "../lib/accountSettings";
import { debugNote } from "../lib/debug";

interface AuthModalProps {
  open: boolean;
  initialEmailMode?: EmailMode;
  reauthenticate?: boolean;
  onClose: () => void;
  showToast: (type: "success" | "error", text: string) => void;
  /** 登录/注册成功（已拿到 Session 并存好令牌）：App 更新会话状态 */
  onLoggedIn: (session: AuthSession) => void;
}

type Tab = "email" | OAuthProviderId;
type EmailMode = "register" | "login" | "reset";

const inputClass =
  "w-full h-8 px-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface transition-colors";
const primaryBtnClass =
  "w-full h-9 rounded-md bg-primary text-on-primary text-body-md font-medium hover:bg-primary/90 disabled:opacity-50 disabled:pointer-events-none transition-colors";
const tabBtnClass = (active: boolean) =>
  `flex-1 h-8 rounded-md text-body-md font-medium transition-colors ${
    active
      ? "bg-primary/10 text-primary"
      : "text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface"
  }`;

const REMEMBER_EMAIL_PREFIX = "fm_remembered_email:";
const AUTO_LOGIN_PREF_KEY = "fm_auto_login_pref";
const providersCache = new Map<string, AuthProvider[]>();

function readAutoLoginPref(): boolean {
  try {
    return window.localStorage.getItem(AUTO_LOGIN_PREF_KEY) !== "0";
  } catch {
    return true;
  }
}

function writeAutoLoginPref(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_LOGIN_PREF_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function readRememberedEmail(apiEnv: string): string {
  try {
    return (window.localStorage.getItem(`${REMEMBER_EMAIL_PREFIX}${apiEnv}`) ?? "").trim();
  } catch {
    return "";
  }
}

function writeRememberedEmail(apiEnv: string, address: string): void {
  try {
    const clean = address.trim();
    if (clean) {
      window.localStorage.setItem(`${REMEMBER_EMAIL_PREFIX}${apiEnv}`, clean);
    } else {
      window.localStorage.removeItem(`${REMEMBER_EMAIL_PREFIX}${apiEnv}`);
    }
  } catch {
    // ignore storage errors
  }
}

/** 未选任何登录方式时的默认路径：邮箱登录。 */
export default function AuthModal({ open, initialEmailMode = "login", reauthenticate = false, onClose, showToast, onLoggedIn }: AuthModalProps) {
  const [tab, setTab] = useState<Tab>("email");
  const [emailMode, setEmailMode] = useState<EmailMode>(initialEmailMode);
  const [email, setEmail] = useState("");
  const [autoLogin, setAutoLogin] = useState<boolean>(() => readAutoLoginPref());
  const [usingSavedPassword, setUsingSavedPassword] = useState(false);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [providers, setProviders] = useState<AuthProvider[] | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [error, setError] = useState("");
  const openRef = useRef(open);
  openRef.current = open;
  const emailTouchedRef = useRef(false);
  const passwordTouchedRef = useRef(false);
  const savedEmailRef = useRef("");
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const codeInputId = useId();
  const formGeneration = useRef(0);
  const submitPending = useRef(false);
  const emailOperation = useRef<string | null>(null);
  const codePending = useRef(false);
  const oauth = useRef(createOAuthAttemptGuard());
  const oauthUnlisten = useRef<(() => void) | null>(null);

  const cancelPendingAuth = useCallback(() => {
    formGeneration.current++;
    const emailId = emailOperation.current;
    emailOperation.current = null;
    submitPending.current = false;
    if (emailId) void cancelEmail(emailId).catch((err) => debugNote(`Email cancel: ${authErrorMessage(err)}`));
    oauthUnlisten.current?.();
    oauthUnlisten.current = null;
    const attemptId = oauth.current.cancel();
    if (attemptId) void cancelOAuth(attemptId).catch((err) => debugNote(`OAuth cancel: ${authErrorMessage(err)}`));
  }, []);
  const dismiss = useCallback(() => { cancelPendingAuth(); onClose(); }, [cancelPendingAuth, onClose]);
  const modalRef = useModalAccessibility(open, dismiss);

  const isRegister = emailMode === "register";
  const isReset = emailMode === "reset";
  const oauthProviders = oauthProviderOptions.filter((entry) => providers?.some((provider) => provider.id === entry.id));
  const selectedProvider = oauthProviderOptions.find((entry) => entry.id === tab);

  // 打开时重置表单并拉取可用登录方式（决定 GitHub 按钮显隐）与本机加密保存的登录状态。
  useEffect(() => {
    cancelPendingAuth();
    if (!open) { setPassword(""); setConfirmPassword(""); setCode(""); setUsingSavedPassword(false); return; }
    const generation = formGeneration.current;
    const pref = readAutoLoginPref();
    emailTouchedRef.current = false;
    passwordTouchedRef.current = false;
    savedEmailRef.current = "";
    setTab("email");
    setEmailMode(initialEmailMode);
    setAutoLogin(pref);
    setUsingSavedPassword(false);
    setEmail(pref && initialEmailMode === "login" ? readRememberedEmail(serverEnv().apiEnv) : "");
    setCode("");
    setPassword("");
    setConfirmPassword("");
    setDisplayName("");
    setError("");
    setSubmitting(false);
    setSendingCode(codePending.current);
    setProviders(providersCache.get(serverEnv().apiEnv) ?? null);
    void ensureEnvReady()
      .then(() => {
        if (!openRef.current || generation !== formGeneration.current) return;
        const currentEnv = serverEnv().apiEnv;
        if (pref && initialEmailMode === "login" && !emailTouchedRef.current) {
          setEmail(readRememberedEmail(currentEnv));
        }
        const cachedProviders = providersCache.get(currentEnv);
        if (cachedProviders) {
          setProviders(cachedProviders);
        }
        // 本地凭据读取与远端登录方式拉取完全解耦：本地毫秒级回填，绝不等待网络接口
        void getSavedLogin()
          .then((saved) => {
            if (!openRef.current || generation !== formGeneration.current || currentEnv !== serverEnv().apiEnv) {
              return;
            }
            if (saved && saved.apiEnv === currentEnv && saved.hasPassword && saved.email) {
              savedEmailRef.current = saved.email;
              if (initialEmailMode === "login" && !emailTouchedRef.current && !passwordTouchedRef.current) {
                setEmail(saved.email);
                setUsingSavedPassword(true);
                setAutoLogin(true);
                writeAutoLoginPref(true);
              }
            }
          })
          .catch(() => {});
        void getAuthProviders()
          .then((value) => {
            providersCache.set(currentEnv, value);
            if (openRef.current && generation === formGeneration.current && currentEnv === serverEnv().apiEnv) {
              setProviders(value);
            }
          })
          .catch((err) => {
            if (openRef.current && generation === formGeneration.current) setError(authErrorMessage(err));
          });
      })
      .catch((err) => {
        if (openRef.current && generation === formGeneration.current) setError(authErrorMessage(err));
      });
    return cancelPendingAuth;
  }, [open, initialEmailMode, cancelPendingAuth]);

  useEffect(() => subscribeServerEnv(() => {
    cancelPendingAuth();
    if (openRef.current) { setSubmitting(false); setProviders(null); setError("接口环境已切换，请重新打开登录窗口"); }
  }), [cancelPendingAuth]);

  useEffect(() => {
    if (!open) { setCooldown(0); return; }
    const update = () => setCooldown(accountCodeCooldown.remaining(serverEnv().apiEnv, email));
    update();
    const unsubscribe = accountCodeCooldown.subscribe(update);
    const unsubscribeEnv = subscribeServerEnv(update);
    const interval = window.setInterval(update, 1000);
    return () => { unsubscribe(); unsubscribeEnv(); window.clearInterval(interval); };
  }, [open, email]);

  /** Subscribe before starting; Rust completes exchange and secure storage. */
  const startProvider = useCallback(async () => {
    if (!selectedProvider) return;
    cancelPendingAuth();
    const formOperation = formGeneration.current;
    await ensureEnvReady();
    if (!openRef.current || formOperation !== formGeneration.current) return;
    const env = serverEnv().apiEnv;
    const generation = oauth.current.begin(env);
    setError("");
    setSubmitting(true);
    try {
      const unlisten = await listen<OAuthEvent>("auth://oauth", ({ payload }) => {
        if (!openRef.current || payload.apiEnv !== serverEnv().apiEnv || !oauth.current.accepts(payload)) return;
        oauthUnlisten.current?.();
        oauthUnlisten.current = null;
        oauth.current.cancel();
        if (!finishOAuth(payload.attemptId)) { setSubmitting(false); return; }
        setSubmitting(false);
        if (payload.status === "success" && payload.session) {
          if (!authLifecycle.accept(payload.session)) return;
          onLoggedIn(payload.session);
          showToast("success", "登录成功");
        } else if (payload.status !== "cancelled") {
          setError(payload.message || (payload.status === "timeout" ? "授权已超时，请重新登录" : "授权失败，请重试"));
        }
      });
      if (!openRef.current || !oauth.current.isCurrent(generation)) { unlisten(); return; }
      oauthUnlisten.current = unlisten;
      const started = await oauthStart(selectedProvider.id);
      if (!openRef.current || env !== serverEnv().apiEnv || !oauth.current.bind(generation, started.attemptId)) {
        unlisten();
        await cancelOAuth(started.attemptId);
        return;
      }
      await openUrl(started.url);
      if (oauth.current.isCurrent(generation)) showToast("success", `已在浏览器打开 ${selectedProvider.name} 授权页面`);
    } catch (err) {
      if (oauth.current.isCurrent(generation)) {
        cancelPendingAuth();
        setSubmitting(false);
        if (!isCancelledAuthError(err)) setError(authErrorMessage(err));
      }
    }
  }, [cancelPendingAuth, onLoggedIn, showToast, selectedProvider]);

  const handleSendCode = useCallback(async () => {
    if (codePending.current || submitPending.current) return;
    const address = email.trim();
    if (!address) {
      const msg = "请先输入邮箱地址（支持 QQ 邮箱、Gmail）";
      setError(msg);
      showToast("error", msg);
      emailInputRef.current?.focus();
      return;
    }
    codePending.current = true;
    setSendingCode(true);
    const generation = formGeneration.current;
    setError("");
    try {
      await ensureEnvReady();
      if (!openRef.current || generation !== formGeneration.current) return;
      const env = serverEnv().apiEnv;
      const remaining = accountCodeCooldown.remaining(env, address);
      if (remaining > 0) {
        setCooldown(remaining);
        showToast("error", `发送太频繁，请 ${remaining} 秒后再试`);
        return;
      }
      if (isReset) {
        await sendPasswordResetCode(address);
      } else {
        await sendEmailCode(address);
      }
      accountCodeCooldown.start(env, address);
      if (openRef.current && generation === formGeneration.current) {
        setCooldown(accountCodeCooldown.remaining(env, address));
        showToast(
          "success",
          isReset
            ? "若该邮箱已注册，验证码已发送至邮箱（注意垃圾邮件）"
            : "验证码已发送，请查收邮箱（注意垃圾邮件）",
        );
      }
    } catch (err) {
      if (openRef.current && generation === formGeneration.current && !isCancelledAuthError(err)) {
        const msg = authErrorMessage(err);
        setError(msg);
        showToast("error", msg);
      }
    } finally {
      codePending.current = false;
      if (openRef.current) setSendingCode(false);
    }
  }, [email, isReset, showToast]);

  const hasSavedPasswordForCurrentEmail =
    autoLogin &&
    savedEmailRef.current !== "" &&
    email.trim().toLowerCase() === savedEmailRef.current.trim().toLowerCase();

  const handleSubmit = useCallback(async () => {
    if (submitting || submitPending.current || codePending.current) return;
    if (isReset) {
      if (password !== confirmPassword) {
        setError("两次输入的新密码不一致");
        return;
      }
      if (new TextEncoder().encode(password).length > 72) {
        setError("密码不能超过 72 字节");
        return;
      }
    }
    submitPending.current = true;
    const operationId = newAuthOperationId();
    emailOperation.current = operationId;
    const generation = formGeneration.current;
    const submittedUsingSaved =
      !isRegister && !isReset && (usingSavedPassword || (password.length === 0 && hasSavedPasswordForCurrentEmail));
    setError("");
    setSubmitting(true);
    try {
      const session = isReset
        ? await resetEmailPassword(email.trim(), code.trim(), password, operationId, {
            rememberPassword: autoLogin,
          })
        : isRegister
          ? await emailRegister(email.trim(), password, displayName.trim(), code.trim(), operationId, {
              rememberPassword: autoLogin,
            })
          : await emailLogin(email.trim(), password, operationId, {
              rememberPassword: autoLogin,
              useSavedPassword: submittedUsingSaved,
            });
      if (openRef.current && generation === formGeneration.current && session.apiEnv === serverEnv().apiEnv) {
        if (autoLogin) {
          writeRememberedEmail(session.apiEnv, session.account.email || email.trim());
        } else {
          writeRememberedEmail(session.apiEnv, "");
        }
        onLoggedIn(session);
        showToast(
          "success",
          isReset ? "密码已重置并自动登录" : isRegister ? "注册成功，已登录" : "登录成功",
        );
      }
    } catch (err) {
      if (openRef.current && generation === formGeneration.current && !isCancelledAuthError(err)) {
        const msg = authErrorMessage(err);
        if (submittedUsingSaved && !msg.includes("网络")) {
          setUsingSavedPassword(false);
          savedEmailRef.current = "";
        }
        setError(msg);
      }
    } finally {
      if (emailOperation.current === operationId) {
        emailOperation.current = null;
        submitPending.current = false;
        if (openRef.current && generation === formGeneration.current) setSubmitting(false);
      }
    }
  }, [submitting, isRegister, isReset, email, autoLogin, usingSavedPassword, hasSavedPasswordForCurrentEmail, password, confirmPassword, displayName, code, onLoggedIn, showToast]);

  if (!open) return null;

  const canSubmit =
    !submitting && !sendingCode &&
    email.trim() !== "" &&
    (isReset
      ? password.length >= 8 && confirmPassword.length >= 8 && /^\d{6}$/.test(code.trim())
      : isRegister
        ? password.length >= 8 && /^\d{6}$/.test(code.trim())
        : usingSavedPassword || password.length >= 1 || hasSavedPasswordForCurrentEmail);

  return (
    <div data-component="AuthModal" data-name="auth-modal" className="fixed inset-0 z-modal-backdrop flex items-center justify-center bg-black/60 p-3 sm:p-5">
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
        tabIndex={-1}
        className="relative z-modal-panel bg-surface-container rounded-xl border border-outline-variant/25 w-[420px] max-w-[94vw] max-h-[90vh] flex flex-col overflow-hidden animate-[slide-fade-up_0.28s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-28"
          style={{
            backgroundImage:
              "radial-gradient(120% 120% at 50% 0%, rgb(var(--color-primary) / 0.07), transparent 62%)",
          }}
        />
        {/* Header */}
        <div className="relative flex items-start justify-between gap-md px-lg pt-lg pb-md shrink-0 border-b border-outline-variant/15">
          <div>
            <h2 id="auth-modal-title" className="font-headline-sm text-headline-sm text-on-surface">
              {tab === "email" && isReset ? "找回密码" : reauthenticate ? "重新登录" : "登录 Filter Manage"}
            </h2>
            <p className="mt-xs text-body-sm text-on-surface-variant">
              {tab === "email" && isReset
                ? "验证绑定邮箱后重置密码，其他设备会话将自动失效"
                : reauthenticate
                  ? "完成登录后返回我的信息"
                  : "使用邮箱登录，或注册一个新账号"}
            </p>
          </div>
          <button
            onClick={dismiss}
            aria-label="关闭"
            className="p-xs rounded-md text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Tabs：邮箱是默认路径 */}
        <div className="relative px-lg pt-md flex gap-xs shrink-0">
          <button type="button" disabled={sendingCode || (submitting && tab === "email")} className={tabBtnClass(tab === "email")} onClick={() => { cancelPendingAuth(); setSubmitting(false); setError(""); setTab("email"); }}>
            邮箱
          </button>
          {oauthProviders.map((provider) => (
            <button key={provider.id} type="button" disabled={sendingCode || (submitting && tab === "email")} className={tabBtnClass(tab === provider.id)} onClick={() => { cancelPendingAuth(); setSubmitting(false); setError(""); setTab(provider.id); }}>
              {provider.name}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="relative px-lg pb-lg pt-md overflow-y-auto custom-scrollbar">
          {tab === "email" ? (
            <form
              className="flex flex-col gap-sm"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmit();
              }}
            >
              <label className="flex flex-col gap-xs">
                <span className="text-label-md text-on-surface-variant">邮箱</span>
                <input
                  ref={emailInputRef}
                  className={inputClass}
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="支持 QQ 邮箱、Gmail"
                  value={email}
                  onChange={(e) => {
                    const nextEmail = e.target.value;
                    emailTouchedRef.current = true;
                    setEmail(nextEmail);
                    if (
                      usingSavedPassword &&
                      savedEmailRef.current &&
                      nextEmail.trim().toLowerCase() !== savedEmailRef.current.trim().toLowerCase()
                    ) {
                      setUsingSavedPassword(false);
                    }
                  }}
                  disabled={submitting || sendingCode}
                />
              </label>

              {isRegister || isReset ? (
                <div className="flex flex-col gap-xs">
                  <label htmlFor={codeInputId} className="text-label-md text-on-surface-variant">验证码</label>
                  <div className="flex gap-xs">
                    <input
                      id={codeInputId}
                      className={inputClass}
                      inputMode="numeric"
                      maxLength={6}
                      required
                      pattern="[0-9]{6}"
                      placeholder="6 位数字"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                      disabled={submitting}
                    />
                    <button
                      type="button"
                      onClick={() => void handleSendCode()}
                      disabled={cooldown > 0 || submitting || sendingCode}
                      className="shrink-0 h-8 px-sm rounded-md border border-outline-variant/45 text-label-md text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface disabled:opacity-50 disabled:pointer-events-none transition-colors"
                    >
                      {sendingCode ? "发送中…" : cooldown > 0 ? `${cooldown}s 后重发` : "发送验证码"}
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="flex flex-col gap-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-label-md text-on-surface-variant">
                    {isReset ? "新密码" : "密码"}
                  </span>
                  {!isRegister && !isReset ? (
                    <button
                      type="button"
                      disabled={submitting || sendingCode}
                      onClick={() => {
                        setEmailMode("reset");
                        setError("");
                        setCode("");
                        setPassword("");
                        setConfirmPassword("");
                        setUsingSavedPassword(false);
                        formGeneration.current++;
                      }}
                      className="text-[12px] text-on-surface-variant hover:text-primary disabled:opacity-50 transition-colors"
                    >
                      忘记密码？
                    </button>
                  ) : null}
                </div>
                {!isRegister && !isReset && usingSavedPassword ? (
                  <div
                    role="button"
                    tabIndex={submitting ? -1 : 0}
                    aria-label="已使用本机加密保存的密码，点击或按键盘重新输入"
                    onClick={() => {
                      if (submitting) return;
                      passwordTouchedRef.current = true;
                      setUsingSavedPassword(false);
                      setPassword("");
                      window.requestAnimationFrame(() => passwordInputRef.current?.focus());
                    }}
                    onKeyDown={(e) => {
                      if (submitting) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSubmit();
                        return;
                      }
                      if (e.key === "Backspace" || e.key === "Delete" || e.key === " ") {
                        e.preventDefault();
                        passwordTouchedRef.current = true;
                        setUsingSavedPassword(false);
                        setPassword("");
                        window.requestAnimationFrame(() => passwordInputRef.current?.focus());
                      }
                    }}
                    className={`${inputClass} flex items-center justify-between gap-2 cursor-text select-none`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Icon name="lock" className="text-[14px] text-primary shrink-0" />
                      <span className="tracking-widest text-on-surface/80 text-xs">••••••••••••</span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-primary/10 text-primary shrink-0">
                        本机已记住
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={(e) => {
                        e.stopPropagation();
                        passwordTouchedRef.current = true;
                        setUsingSavedPassword(false);
                        setPassword("");
                        window.requestAnimationFrame(() => passwordInputRef.current?.focus());
                      }}
                      className="text-[11px] text-on-surface-variant hover:text-primary shrink-0 transition-colors"
                    >
                      重填
                    </button>
                  </div>
                ) : (
                  <input
                    ref={passwordInputRef}
                    className={inputClass}
                    type="password"
                    required={isRegister || isReset || !hasSavedPasswordForCurrentEmail}
                    minLength={isRegister || isReset ? 8 : undefined}
                    autoComplete={isRegister || isReset ? "new-password" : "current-password"}
                    placeholder={
                      isRegister || isReset
                        ? "至少 8 个字符"
                        : hasSavedPasswordForCurrentEmail
                          ? "输入新密码（留空失焦则保留已记住密码）"
                          : ""
                    }
                    value={password}
                    onChange={(e) => {
                      passwordTouchedRef.current = true;
                      setPassword(e.target.value);
                    }}
                    onBlur={() => {
                      if (!isRegister && !isReset && password === "" && hasSavedPasswordForCurrentEmail) {
                        setUsingSavedPassword(true);
                      }
                    }}
                    disabled={submitting}
                  />
                )}
              </div>

              {isReset ? (
                <label className="flex flex-col gap-xs">
                  <span className="text-label-md text-on-surface-variant">确认新密码</span>
                  <input
                    className={inputClass}
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="再次输入新密码"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    disabled={submitting}
                  />
                </label>
              ) : null}

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <label
                  className="flex items-center gap-1.5 select-none cursor-pointer text-body-sm text-on-surface-variant"
                  title="勾选后在本机加密记住邮箱与密码（不上传），退出后也可一键填入登录"
                >
                  <input
                    type="checkbox"
                    checked={autoLogin}
                    disabled={submitting}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoLogin(next);
                      writeAutoLoginPref(next);
                      if (!next) {
                        setUsingSavedPassword(false);
                        savedEmailRef.current = "";
                        writeRememberedEmail(serverEnv().apiEnv, "");
                        void clearSavedLogin().catch(() => {});
                      }
                    }}
                    className="w-3.5 h-3.5 rounded accent-primary cursor-pointer"
                  />
                  <span>记住密码</span>
                </label>
                <span className="text-[11px] text-on-surface-variant/70">
                  本机加密保存，不上传
                </span>
              </div>

              {isRegister ? (
                <label className="flex flex-col gap-xs">
                  <span className="text-label-md text-on-surface-variant">昵称（可选）</span>
                  <input
                    className={inputClass}
                    type="text"
                    maxLength={50}
                    placeholder="投稿时展示的名字"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    disabled={submitting}
                  />
                </label>
              ) : null}

              {error ? <p role="alert" className="text-body-sm text-error">{error}</p> : null}

              <button type="submit" className={primaryBtnClass} disabled={!canSubmit}>
                {submitting ? "请稍候…" : isReset ? "重置密码并登录" : isRegister ? "注册并登录" : "登录"}
              </button>

              <button
                type="button"
                disabled={submitting || sendingCode}
                onClick={() => {
                  const nextMode: EmailMode = isRegister || isReset ? "login" : "register";
                  setEmailMode(nextMode);
                  setError("");
                  setCode("");
                  setConfirmPassword("");
                  if (nextMode === "register") {
                    setUsingSavedPassword(false);
                  } else if (
                    autoLogin &&
                    savedEmailRef.current &&
                    !password &&
                    (!email.trim() || email.trim().toLowerCase() === savedEmailRef.current.trim().toLowerCase())
                  ) {
                    setEmail(savedEmailRef.current);
                    setUsingSavedPassword(true);
                  }
                  formGeneration.current++;
                }}
                className="mt-xs text-label-md text-on-surface-variant hover:text-primary transition-colors"
              >
                {isReset ? "想起密码了？返回登录" : isRegister ? "已有账号？去登录" : "没有账号？注册一个"}
              </button>
            </form>
          ) : (
            <div className="flex flex-col gap-sm">
              <p className="text-body-sm text-on-surface-variant">
                点击下方按钮会在浏览器打开 {selectedProvider?.name} 授权页面，授权完成后自动回到客户端完成登录。
              </p>
              {error ? <p role="alert" className="text-body-sm text-error">{error}</p> : null}
              <button
                type="button"
                onClick={() => void startProvider()}
                disabled={submitting}
                className={primaryBtnClass}
              >
                {submitting ? "等待授权…" : `通过 ${selectedProvider?.name ?? "第三方账号"} 登录`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
