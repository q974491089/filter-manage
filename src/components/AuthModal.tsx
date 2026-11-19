import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ensureEnvReady, serverEnv, subscribeServerEnv } from "../lib/serverEnv";
import {
  authErrorMessage,
  emailLogin,
  emailRegister,
  authLifecycle,
  cancelOAuth,
  cancelEmail,
  newAuthOperationId,
  finishOAuth,
  isCancelledAuthError,
  getAuthProviders,
  githubStart,
  sendEmailCode,
  type AuthProvider,
  type AuthSession,
  type OAuthEvent,
} from "../lib/auth";
import { Icon } from "./Icon";
import { useModalAccessibility } from "../hooks/useModalAccessibility";
import { createOAuthAttemptGuard } from "../lib/authLifecycle";
import { debugNote } from "../lib/debug";

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  showToast: (type: "success" | "error", text: string) => void;
  /** 登录/注册成功（已拿到 Session 并存好令牌）：App 更新会话状态 */
  onLoggedIn: (session: AuthSession) => void;
}

type Tab = "email" | "github";
type EmailMode = "register" | "login";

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

const RESEND_SECONDS = 60;
const resendAt = new Map<string, number>();

/** 未选任何登录方式时的默认路径：邮箱注册。 */
export default function AuthModal({ open, onClose, showToast, onLoggedIn }: AuthModalProps) {
  const [tab, setTab] = useState<Tab>("email");
  const [emailMode, setEmailMode] = useState<EmailMode>("register");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [providers, setProviders] = useState<AuthProvider[] | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [error, setError] = useState("");
  const openRef = useRef(open);
  openRef.current = open;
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
  const githubProvider = providers?.find((p) => p.id === "github") ?? null;

  // 打开时重置表单并拉取可用登录方式（决定 GitHub 按钮显隐）。
  useEffect(() => {
    cancelPendingAuth();
    if (!open) { setPassword(""); setCode(""); return; }
    const generation = formGeneration.current;
    setTab("email");
    setEmailMode("register");
    setEmail("");
    setCode("");
    setPassword("");
    setDisplayName("");
    setError("");
    setSubmitting(false);
    setSendingCode(codePending.current);
    setProviders(null);
    ensureEnvReady()
      .then(() => {
        if (!openRef.current || generation !== formGeneration.current) return null;
        return getAuthProviders();
      })
      .then((value) => { if (openRef.current && generation === formGeneration.current) setProviders(value); })
      .catch((err) => { if (openRef.current && generation === formGeneration.current) setError(authErrorMessage(err)); });
    return cancelPendingAuth;
  }, [open, cancelPendingAuth]);

  useEffect(() => subscribeServerEnv(() => {
    cancelPendingAuth();
    if (openRef.current) { setSubmitting(false); setProviders(null); setError("接口环境已切换，请重新打开登录窗口"); }
  }), [cancelPendingAuth]);

  useEffect(() => {
    if (!open) { setCooldown(0); return; }
    const update = () => setCooldown(Math.max(0, Math.ceil(((resendAt.get(`${serverEnv().apiEnv}:${email.trim().toLowerCase()}`) ?? 0) - Date.now()) / 1000)));
    update();
    const interval = window.setInterval(update, 1000);
    return () => window.clearInterval(interval);
  }, [open, email]);

  /** Subscribe before starting; Rust completes exchange and secure storage. */
  const startGithub = useCallback(async () => {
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
      const started = await githubStart();
      if (!openRef.current || env !== serverEnv().apiEnv || !oauth.current.bind(generation, started.attemptId)) {
        unlisten();
        await cancelOAuth(started.attemptId);
        return;
      }
      await openUrl(started.url);
      if (oauth.current.isCurrent(generation)) showToast("success", "已在浏览器打开 GitHub 授权页面");
    } catch (err) {
      if (oauth.current.isCurrent(generation)) {
        cancelPendingAuth();
        setSubmitting(false);
        if (!isCancelledAuthError(err)) setError(authErrorMessage(err));
      }
    }
  }, [cancelPendingAuth, onLoggedIn, showToast]);

  const handleSendCode = useCallback(async () => {
    if (!email.trim() || cooldown > 0 || codePending.current || submitPending.current) return;
    codePending.current = true;
    setSendingCode(true);
    const generation = formGeneration.current;
    const address = email.trim();
    setError("");
    try {
      await ensureEnvReady();
      if (!openRef.current || generation !== formGeneration.current) return;
      const env = serverEnv().apiEnv;
      await sendEmailCode(address);
      resendAt.set(`${env}:${address.toLowerCase()}`, Date.now() + RESEND_SECONDS * 1000);
      if (openRef.current && generation === formGeneration.current) {
        setCooldown(RESEND_SECONDS);
        showToast("success", "验证码已发送，请查收邮箱（注意垃圾邮件）");
      }
    } catch (err) {
      if (openRef.current && generation === formGeneration.current && !isCancelledAuthError(err)) setError(authErrorMessage(err));
    } finally {
      codePending.current = false;
      if (openRef.current) setSendingCode(false);
    }
  }, [email, cooldown, showToast]);

  const handleSubmit = useCallback(async () => {
    if (submitting || submitPending.current || codePending.current) return;
    submitPending.current = true;
    const operationId = newAuthOperationId();
    emailOperation.current = operationId;
    const generation = formGeneration.current;
    setError("");
    setSubmitting(true);
    try {
      const session = isRegister
        ? await emailRegister(email.trim(), password, displayName.trim(), code.trim(), operationId)
        : await emailLogin(email.trim(), password, operationId);
      if (openRef.current && generation === formGeneration.current && session.apiEnv === serverEnv().apiEnv) {
        onLoggedIn(session);
        showToast("success", isRegister ? "注册成功，已登录" : "登录成功");
      }
    } catch (err) {
      if (openRef.current && generation === formGeneration.current && !isCancelledAuthError(err)) setError(authErrorMessage(err));
    } finally {
      if (emailOperation.current === operationId) {
        emailOperation.current = null;
        submitPending.current = false;
        if (openRef.current && generation === formGeneration.current) setSubmitting(false);
      }
    }
  }, [submitting, isRegister, email, password, displayName, code, onLoggedIn, showToast]);

  if (!open) return null;

  const canSubmit =
    !submitting && !sendingCode &&
    email.trim() !== "" &&
    password.length >= (isRegister ? 8 : 1) &&
    (!isRegister || /^\d{6}$/.test(code.trim()));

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
              登录 Filter Manage
            </h2>
            <p className="mt-xs text-body-sm text-on-surface-variant">
              使用邮箱登录，或注册一个新账号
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
          {githubProvider ? (
            <button type="button" disabled={sendingCode || (submitting && tab === "email")} className={tabBtnClass(tab === "github")} onClick={() => { cancelPendingAuth(); setSubmitting(false); setError(""); setTab("github"); }}>
              GitHub
            </button>
          ) : null}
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
                  className={inputClass}
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="支持 QQ 邮箱、Gmail"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={submitting || sendingCode}
                />
              </label>

              {isRegister ? (
                <label className="flex flex-col gap-xs">
                  <span className="text-label-md text-on-surface-variant">验证码</span>
                  <div className="flex gap-xs">
                    <input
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
                      disabled={cooldown > 0 || submitting || sendingCode || email.trim() === ""}
                      className="shrink-0 h-8 px-sm rounded-md border border-outline-variant/45 text-label-md text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface disabled:opacity-50 disabled:pointer-events-none transition-colors"
                    >
                      {sendingCode ? "发送中…" : cooldown > 0 ? `${cooldown}s 后重发` : "发送验证码"}
                    </button>
                  </div>
                </label>
              ) : null}

              <label className="flex flex-col gap-xs">
                <span className="text-label-md text-on-surface-variant">密码</span>
                <input
                  className={inputClass}
                  type="password"
                  required
                  minLength={isRegister ? 8 : undefined}
                  autoComplete={isRegister ? "new-password" : "current-password"}
                  placeholder={isRegister ? "至少 8 个字符" : ""}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                />
              </label>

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
                {submitting ? "请稍候…" : isRegister ? "注册并登录" : "登录"}
              </button>

              <button
                type="button"
                disabled={submitting || sendingCode}
                onClick={() => {
                  setEmailMode(isRegister ? "login" : "register");
                  setError("");
                  setCode("");
                  formGeneration.current++;
                }}
                className="mt-xs text-label-md text-on-surface-variant hover:text-primary transition-colors"
              >
                {isRegister ? "已有账号？去登录" : "没有账号？注册一个"}
              </button>
            </form>
          ) : (
            <div className="flex flex-col gap-sm">
              <p className="text-body-sm text-on-surface-variant">
                点击下方按钮会在浏览器打开 GitHub 授权页面，授权完成后自动回到客户端完成登录。
              </p>
              {error ? <p role="alert" className="text-body-sm text-error">{error}</p> : null}
              <button
                type="button"
                onClick={() => void startGithub()}
                disabled={submitting}
                className={primaryBtnClass}
              >
                {submitting ? "等待授权…" : "通过 GitHub 登录"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
