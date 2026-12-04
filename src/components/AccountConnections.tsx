import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  accountSettingsErrorMessage, authLifecycle, cancelOAuth, invalidateAuthProfile, finishOAuth,
  getAuthProviders, isCancelledAuthError, isReauthenticationRequired, oauthLinkStart, oauthProviderOptions,
  type AuthProfile, type AuthProvider, type AuthSession, type OAuthEvent, type OAuthProviderId,
} from "../lib/auth";
import { createOAuthAttemptGuard } from "../lib/authLifecycle";
import { serverEnv, subscribeServerEnv } from "../lib/serverEnv";

interface AccountConnectionsProps {
  profile: AuthProfile;
  session: AuthSession;
  disabled: boolean;
  onLinked: (session: AuthSession) => void;
  onReauthenticate: () => void;
  showToast: (type: "success" | "error", message: string) => void;
}

export default function AccountConnections({ profile, session, disabled, onLinked, onReauthenticate, showToast }: AccountConnectionsProps) {
  const [providers, setProviders] = useState<AuthProvider[] | null>(null);
  const [selected, setSelected] = useState<OAuthProviderId | null>(null);
  const [password, setPassword] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const [reauthentication, setReauthentication] = useState(false);
  const guard = useRef(createOAuthAttemptGuard());
  const unlisten = useRef<(() => void) | null>(null);
  const starting = useRef(false);
  const callbacks = useRef({ onLinked, showToast });
  callbacks.current = { onLinked, showToast };
  const owner = `${session.apiEnv}:${session.account.id}`;
  const cancel = () => {
    unlisten.current?.();
    unlisten.current = null;
    const attempt = guard.current.cancel();
    if (attempt) void cancelOAuth(attempt).catch(() => {});
    starting.current = false;
    setWaiting(false);
    setPassword("");
  };

  useEffect(() => {
    let active = true;
    const environment = session.apiEnv;
    setProviders(null);
    setSelected(null);
    setError("");
    setReauthentication(false);
    void getAuthProviders().then((value) => {
      if (active && serverEnv().apiEnv === environment) setProviders(value);
    }).catch(() => { if (active) setError("暂时无法读取第三方登录状态，请稍后重新打开我的信息。"); });
    const invalidate = () => {
      const current = authLifecycle.current();
      if (current?.account.id === session.account.id && current.apiEnv === environment && serverEnv().apiEnv === environment) return;
      cancel();
      setSelected(null);
    };
    const unsubscribeAuth = authLifecycle.subscribe(invalidate);
    const unsubscribeEnv = subscribeServerEnv(invalidate);
    return () => { active = false; unsubscribeAuth(); unsubscribeEnv(); cancel(); };
  }, [owner]);

  const start = async () => {
    if (!selected || waiting || starting.current || disabled || authLifecycle.isMutationPending()) return;
    const provider = selected;
    const environment = session.apiEnv;
    const accountId = session.account.id;
    const generation = guard.current.begin(environment);
    starting.current = true;
    setWaiting(true);
    setError("");
    try {
      const unsubscribe = await listen<OAuthEvent>("auth://oauth", ({ payload }) => {
        if (payload.purpose !== "link" || payload.provider !== provider || !guard.current.accepts(payload)) return;
        unlisten.current?.();
        unlisten.current = null;
        guard.current.cancel();
        starting.current = false;
        setWaiting(false);
        setPassword("");
        if (!finishOAuth(payload.attemptId)) return;
        if (payload.status === "success" && payload.session) {
          if (payload.session.apiEnv !== environment || payload.session.account.id !== accountId || serverEnv().apiEnv !== environment) {
            setError("绑定结果与当前账号不匹配，请重新打开我的信息确认。");
            return;
          }
          invalidateAuthProfile();
          if (!authLifecycle.accept(payload.session)) return;
          setSelected(null);
          callbacks.current.onLinked(payload.session);
          callbacks.current.showToast("success", "第三方账号已绑定，之后可用它登录当前账号");
        } else if (payload.status !== "cancelled") {
          setError(payload.message || "绑定授权未完成，请重新尝试。");
        }
      });
      if (!guard.current.isCurrent(generation)) { unsubscribe(); return; }
      unlisten.current = unsubscribe;
      const started = await oauthLinkStart(provider, password);
      setPassword("");
      if (!guard.current.bind(generation, started.attemptId) || serverEnv().apiEnv !== environment) {
        await cancelOAuth(started.attemptId);
        return;
      }
      await openUrl(started.url);
    } catch (failure) {
      if (!guard.current.isCurrent(generation)) return;
      cancel();
      if (isReauthenticationRequired(failure)) setReauthentication(true);
      if (!isCancelledAuthError(failure)) setError(accountSettingsErrorMessage(failure));
    }
  };

  const needsLogin = reauthentication || (!profile.hasPassword && profile.reauthenticationRequired);
  const selectedName = oauthProviderOptions.find((provider) => provider.id === selected)?.name;
  return (
    <div data-component="AccountConnections" className="border-t border-outline-variant/10">
      {oauthProviderOptions.map((provider) => {
        const linked = profile.providers.includes(provider.id);
        const available = providers?.some((entry) => entry.id === provider.id);
        return (
          <div key={provider.id} className="flex items-center justify-between gap-md py-sm border-b border-outline-variant/10">
            <span className="text-label-md text-on-surface-variant">{provider.name}</span>
            {linked ? <span className="text-body-sm text-tertiary">已绑定</span> : <button type="button" disabled={disabled || waiting || !available} onClick={() => { cancel(); setError(""); setReauthentication(false); setSelected(selected === provider.id ? null : provider.id); }} className="text-label-md text-primary disabled:text-on-surface-variant disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary rounded-sm">{!providers ? "检查中…" : !available ? "暂未开放" : selected === provider.id ? "收起" : "绑定账号"}</button>}
          </div>
        );
      })}
      {error ? <p role="alert" className="mt-sm text-body-sm text-error">{error}</p> : null}
      {selected ? <form className="my-sm flex flex-col gap-sm rounded-md border border-outline-variant/20 p-sm" onSubmit={(event) => { event.preventDefault(); void start(); }}>
        <p className="text-body-sm text-on-surface">绑定 {selectedName} 到当前账号</p>
        <p className="text-body-sm text-on-surface-variant">授权后可用它登录当前账号，已有方案和投稿保留。已绑定其他账号时会提示冲突。</p>
        {needsLogin ? <>
          <p className="text-body-sm text-on-surface-variant">请重新登录以确认当前账号身份，然后继续绑定。</p>
          <button type="button" onClick={onReauthenticate} className="self-start text-label-md text-primary">重新登录</button>
        </> : profile.hasPassword ? <label className="flex flex-col gap-xs"><span className="text-label-md text-on-surface-variant">当前 Filter Manage 登录密码</span><input type="password" autoComplete="current-password" required value={password} disabled={waiting} onChange={(event) => setPassword(event.target.value)} className="h-9 w-full rounded-md border border-outline-variant/25 bg-surface-container-high px-sm text-body-sm text-on-surface outline-none focus:border-primary/60" /></label> : null}
        <div className="flex items-center gap-md">
          <button type="submit" disabled={disabled || waiting || needsLogin} className="h-9 rounded-md bg-primary px-md text-body-sm text-on-primary disabled:opacity-50">{waiting ? "等待浏览器授权…" : "前往授权绑定"}</button>
          <button type="button" onClick={() => { cancel(); setSelected(null); setError(""); }} className="text-label-md text-on-surface-variant">取消</button>
        </div>
      </form> : null}
    </div>
  );
}
