import { useEffect, useId, useState } from "react";
import { invoke } from "../lib/ipc";
import { Icon } from "./Icon";
import AccountAvatar from "./AccountAvatar";
import AvatarPicker from "./AvatarPicker";
import AccountConnections from "./AccountConnections";
import { useModalAccessibility } from "../hooks/useModalAccessibility";
import { useAccountSettings } from "../hooks/useAccountSettings";
import type { AuthSession } from "../lib/auth";

interface MyInfoModalProps {
  open: boolean;
  onClose: () => void;
  session: AuthSession;
  onSessionUpdated: (session: AuthSession) => void;
  onReauthenticate: () => void;
  showToast: (type: "success" | "error", text: string) => void;
  onOpenSettings: () => void;
}

const rowClass = "flex items-center justify-between gap-md py-sm border-b border-outline-variant/10 last:border-b-0";
const inputClass = "w-full h-9 px-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface disabled:opacity-50 transition-colors";
const primaryClass = "h-9 px-md rounded-md bg-primary text-on-primary text-body-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:pointer-events-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
const secondaryClass = "h-9 px-md rounded-md border border-outline-variant/45 text-body-sm text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface disabled:opacity-50 disabled:pointer-events-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
const actionClass = "shrink-0 text-label-md text-primary hover:text-primary/80 disabled:opacity-50 disabled:pointer-events-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary rounded-sm";

interface AccountCodeFieldProps {
  name: string;
  code: string;
  cooldown: number;
  sending: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
}

function AccountCodeField({ name, code, cooldown, sending, disabled, onChange, onSend }: AccountCodeFieldProps) {
  const inputId = useId();
  return (
    <div data-component="AccountCodeField" data-name={name} className="flex flex-col gap-xs">
      <label htmlFor={inputId} className="text-label-md text-on-surface-variant">邮箱验证码</label>
      <div className="flex gap-sm">
        <input
          id={inputId}
          className={inputClass}
          value={code}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          pattern="[0-9]{6}"
          required
          placeholder="6 位数字"
          disabled={disabled}
          onChange={(event) => onChange(event.target.value.replace(/\D/g, ""))}
        />
        <button type="button" className={`${secondaryClass} shrink-0`} onClick={onSend} disabled={disabled || cooldown > 0}>
          {sending ? "发送中…" : cooldown > 0 ? `${cooldown}s 后重发` : "发送验证码"}
        </button>
      </div>
    </div>
  );
}

export default function MyInfoModal({ open, onClose, session, onSessionUpdated, onReauthenticate, showToast, onOpenSettings }: MyInfoModalProps) {
  const settings = useAccountSettings({ open, onClose, session, onSessionUpdated, onReauthenticate, showToast });
  const [avatarEditor, setAvatarEditor] = useState<string | null>(null);
  const avatarScope = `${session.apiEnv}:${session.account.id}`;
  useEffect(() => { setAvatarEditor(null); }, [open, avatarScope]);
  const dismiss = () => { setAvatarEditor(null); settings.dismiss(); };
  const modalRef = useModalAccessibility(open, dismiss);
  if (!open) return null;

  const account = settings.profile?.account ?? session.account;
  const profile = settings.profile;
  const displayName = account.displayName?.trim() || account.email || "已登录";
  const created = new Date(account.createdAt);
  const createdAt = Number.isNaN(created.getTime()) ? "—" : created.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
  const hasVerifiedEmail = Boolean(profile?.account.email && profile.emailVerified);
  const requiresReauthentication = settings.needsReauthentication || Boolean(settings.editor === "email" && profile && !profile.hasPassword && profile.reauthenticationRequired);
  const securityDisabled = settings.busy || requiresReauthentication;
  const canSetPassword = Boolean(profile?.hasPassword || hasVerifiedEmail);
  const handleCopyUserId = async () => {
    try {
      await invoke("copy_text", { text: account.id });
      showToast("success", `已复制用户 ID：${account.id}`);
    } catch {
      showToast("error", "复制用户 ID 失败");
    }
  };

  return (
    <div data-component="MyInfoModal" data-name="my-info-modal" className="fixed inset-0 z-modal-backdrop flex items-center justify-center bg-black/60 p-3 sm:p-5">
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-info-title"
        tabIndex={-1}
        className="relative z-modal-panel bg-surface-container rounded-xl border border-outline-variant/25 w-[520px] max-w-[94vw] max-h-[90vh] flex flex-col overflow-hidden animate-[slide-fade-up_0.28s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
      >
        <div className="relative flex items-start justify-between gap-md px-lg pt-lg pb-md shrink-0 border-b border-outline-variant/15">
          <div>
            <h2 id="my-info-title" className="font-headline-sm text-headline-sm text-on-surface">
              我的信息
            </h2>
            <p className="mt-xs text-body-sm text-on-surface-variant">管理个人资料与账号安全</p>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="关闭"
            className="p-xs rounded-md text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        <div className="relative min-h-0 px-lg pb-lg pt-md flex flex-col gap-md overflow-y-auto custom-scrollbar">
          <div className="flex items-center gap-md">
            <button type="button" aria-label="更换头像" aria-expanded={avatarEditor === avatarScope} onClick={() => setAvatarEditor(avatarEditor === avatarScope ? null : avatarScope)}
              className="relative shrink-0 rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
              <AccountAvatar session={session} className="h-14 w-14 text-headline-md" />
              <span className="absolute -bottom-0.5 -right-0.5 flex h-5 w-5 items-center justify-center rounded-full border-2 border-surface-container bg-primary text-on-primary"><Icon name="edit" className="text-[12px]" /></span>
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-xs min-w-0">
                <p className="text-body-lg font-medium text-on-surface truncate">{displayName}</p>
                <button
                  type="button"
                  data-name="account-id-badge"
                  title="点击复制用户 ID"
                  onClick={() => void handleCopyUserId()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-outline-variant/30 bg-surface-container-high/80 px-1.5 py-0.5 font-mono text-label-sm text-on-surface-variant hover:border-primary/50 hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                >
                  <span>ID {account.id}</span>
                  <Icon name="content_copy" className="text-[12px]" />
                </button>
              </div>
              {account.email ? (
                <p className="text-body-sm text-on-surface-variant truncate">{account.email}</p>
              ) : null}
              <button type="button" className={`${actionClass} mt-xs`} onClick={() => setAvatarEditor(avatarEditor === avatarScope ? null : avatarScope)}>更换头像</button>
            </div>
          </div>

          {avatarEditor === avatarScope ? <AvatarPicker key={avatarScope} session={session} onClose={() => setAvatarEditor(null)} onSaved={() => showToast("success", "头像已保存到本机")} /> : null}

          {settings.notice ? <p role="status" className="text-body-sm text-tertiary">{settings.notice}</p> : null}
          {settings.loading ? <p role="status" className="text-body-sm text-on-surface-variant">正在加载账号资料…</p> : null}
          {settings.loadError ? (
            <div role="alert" className="rounded-lg border border-error/25 bg-error/5 p-md flex flex-col gap-sm">
              <p className="text-body-sm text-error">{settings.loadError}</p>
              <div className="flex gap-sm">
                <button type="button" className={secondaryClass} disabled={settings.loading || settings.busy} onClick={() => void settings.loadProfile()}>重新加载</button>
                {settings.needsReauthentication ? <button type="button" className={primaryClass} onClick={settings.reauthenticate}>重新登录</button> : null}
              </div>
            </div>
          ) : null}

          <section data-name="account-profile" aria-labelledby="account-profile-title" className="rounded-lg bg-surface-container-high/60 px-md py-sm">
            <div className={rowClass}>
              <h3 id="account-profile-title" className="text-body-md font-medium text-on-surface">个人资料</h3>
              <button type="button" className={actionClass} disabled={!profile || settings.loading || settings.busy} onClick={() => settings.selectEditor(settings.editor === "profile" ? null : "profile")}>
                {settings.editor === "profile" ? "收起" : "编辑昵称"}
              </button>
            </div>
            {settings.editor === "profile" && profile ? (
              <form data-name="profile-editor" className="flex flex-col gap-sm py-sm" onSubmit={(event) => { event.preventDefault(); void settings.save(); }}>
                <label className="flex flex-col gap-xs">
                  <span className="flex justify-between text-label-md text-on-surface-variant"><span>昵称</span><span>{Array.from(settings.displayName.trim()).length}/50</span></span>
                  <input className={inputClass} value={settings.displayName} maxLength={100} required autoComplete="nickname" disabled={settings.busy} onChange={(event) => settings.setDisplayName(event.target.value)} />
                </label>
                <p className="text-body-sm text-on-surface-variant">昵称用于账号的显示名称，可随时修改。</p>
                {settings.error ? <p role="alert" className="text-body-sm text-error">{settings.error}</p> : null}
                <div className="flex gap-sm">
                  <button type="submit" className={primaryClass} disabled={settings.busy || settings.displayName.trim() === profile.account.displayName}>{settings.busyAction === "save" ? "保存中…" : "保存昵称"}</button>
                  <button type="button" className={secondaryClass} onClick={() => settings.selectEditor(null)}>取消</button>
                </div>
              </form>
            ) : null}
            <div className={rowClass}>
              <span className="text-label-md text-on-surface-variant">账号 ID</span>
              <span className="text-body-sm text-on-surface break-all text-right">{account.id}</span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-on-surface-variant">注册时间</span>
              <span className="text-body-sm text-on-surface">{createdAt}</span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-on-surface-variant">账号状态</span>
              <span className="text-body-sm text-on-surface">
                {account.status === "ACTIVE" ? "正常" : account.status}
              </span>
            </div>
          </section>

          {profile ? (
            <section data-name="account-security" aria-labelledby="account-security-title" className="rounded-lg bg-surface-container-high/60 px-md py-sm">
              <h3 id="account-security-title" className="py-sm text-body-md font-medium text-on-surface">账号安全</h3>
              <div className={rowClass}>
                <div className="min-w-0 flex flex-col gap-xs">
                  <span className="text-label-md text-on-surface-variant">绑定邮箱</span>
                  <span className="text-body-sm text-on-surface break-all">{profile.account.email || "未绑定"}</span>
                  {profile.account.email ? <span className={`text-label-sm ${profile.emailVerified ? "text-tertiary" : "text-on-surface-variant"}`}>{profile.emailVerified ? "已验证" : "待验证"}</span> : null}
                </div>
                <button type="button" className={actionClass} disabled={settings.loading || settings.busy} onClick={() => settings.selectEditor(settings.editor === "email" ? null : "email")}>
                  {settings.editor === "email" ? "收起" : !profile.account.email ? "绑定邮箱" : profile.emailVerified ? "更换邮箱" : "验证邮箱"}
                </button>
              </div>
              <div className={rowClass}>
                <div className="flex flex-col gap-xs">
                  <span className="text-label-md text-on-surface-variant">登录密码</span>
                  <span className="text-body-sm text-on-surface">{profile.hasPassword ? "已设置" : "未设置"}</span>
                </div>
                <button type="button" className={actionClass} disabled={settings.loading || settings.busy} onClick={() => settings.selectEditor(settings.editor === "password" ? null : "password")}>
                  {settings.editor === "password" ? "收起" : profile.hasPassword ? "修改密码" : "设置密码"}
                </button>
              </div>
              <AccountConnections profile={profile} session={session} disabled={settings.busy} onLinked={(updated) => { onSessionUpdated(updated); void settings.loadProfile(); }} onReauthenticate={settings.reauthenticate} showToast={showToast} />
              <p className="pt-sm text-body-sm text-on-surface-variant">更换邮箱或设置、修改密码后，其他设备需要重新登录。</p>

              {settings.editor === "email" || settings.editor === "password" ? (
                <div className="mt-md pt-md border-t border-outline-variant/20 flex flex-col gap-sm">
                  {requiresReauthentication ? (
                    <div role="status" className="rounded-md border border-primary/25 bg-primary/5 p-sm flex flex-col gap-sm">
                      <p className="text-body-sm text-on-surface">为保护账号安全，请重新登录后继续操作。</p>
                      <button type="button" className={`${primaryClass} self-start`} onClick={settings.reauthenticate}>重新登录</button>
                    </div>
                  ) : null}
                  {settings.error ? <p role="alert" className="text-body-sm text-error">{settings.error}</p> : null}

                  {settings.editor === "email" ? (
                    <form data-name="email-editor" className="flex flex-col gap-sm" onSubmit={(event) => { event.preventDefault(); void settings.save(); }}>
                      <p className="text-body-sm text-on-surface-variant">{profile.account.email && !profile.emailVerified ? "验证当前邮箱，或填写新邮箱进行更换。" : "验证码将发送到下方邮箱，验证成功后完成绑定。"}</p>
                      <label className="flex flex-col gap-xs">
                        <span className="text-label-md text-on-surface-variant">{profile.account.email ? "待验证 / 新邮箱" : "邮箱地址"}</span>
                        <input type="email" className={inputClass} value={settings.email} autoComplete="email" required disabled={securityDisabled} onChange={(event) => settings.changeEmail(event.target.value)} />
                      </label>
                      <AccountCodeField name="email-bind-code" code={settings.credentials.code} cooldown={settings.cooldown} sending={settings.busyAction === "send_code"} disabled={securityDisabled} onChange={(value) => settings.changeCredential("code", value)} onSend={() => void settings.sendCode()} />
                      {profile.hasPassword ? (
                        <label className="flex flex-col gap-xs">
                          <span className="text-label-md text-on-surface-variant">当前密码</span>
                          <input type="password" className={inputClass} value={settings.credentials.currentPassword} autoComplete="current-password" required disabled={securityDisabled} onChange={(event) => settings.changeCredential("currentPassword", event.target.value)} />
                        </label>
                      ) : null}
                      <div className="flex gap-sm pt-xs">
                        <button type="submit" className={primaryClass} disabled={securityDisabled}>{settings.busyAction === "save" ? "验证中…" : "验证并保存邮箱"}</button>
                        <button type="button" className={secondaryClass} onClick={() => settings.selectEditor(null)}>取消</button>
                      </div>
                    </form>
                  ) : !canSetPassword ? (
                    <div data-name="password-email-guidance" className="flex flex-col gap-sm">
                      <p className="text-body-sm text-on-surface-variant">首次设置密码前，需要先绑定并验证邮箱。</p>
                      <button type="button" className={`${secondaryClass} self-start`} onClick={() => settings.selectEditor("email")}>{profile.account.email ? "去验证邮箱" : "去绑定邮箱"}</button>
                    </div>
                  ) : (
                    <form data-name="password-editor" className="flex flex-col gap-sm" onSubmit={(event) => { event.preventDefault(); void settings.save(); }}>
                      {profile.hasPassword && hasVerifiedEmail ? (
                        <fieldset disabled={securityDisabled} className="flex flex-wrap gap-sm">
                          <legend className="mb-sm text-label-md text-on-surface-variant">验证身份</legend>
                          <label className="flex items-center gap-xs text-body-sm text-on-surface">
                            <input type="radio" name="password-verification" value="current_password" checked={settings.verification === "current_password"} onChange={() => settings.changeVerification("current_password")} className="accent-primary" />当前密码
                          </label>
                          <label className="flex items-center gap-xs text-body-sm text-on-surface">
                            <input type="radio" name="password-verification" value="email_code" checked={settings.verification === "email_code"} onChange={() => settings.changeVerification("email_code")} className="accent-primary" />邮箱验证码
                          </label>
                        </fieldset>
                      ) : null}
                      {settings.usePasswordCode ? (
                        <>
                          <p className="text-body-sm text-on-surface-variant break-all">验证码将发送至已验证邮箱：{profile.account.email}</p>
                          <AccountCodeField name="password-set-code" code={settings.credentials.code} cooldown={settings.cooldown} sending={settings.busyAction === "send_code"} disabled={securityDisabled} onChange={(value) => settings.changeCredential("code", value)} onSend={() => void settings.sendCode()} />
                        </>
                      ) : (
                        <label className="flex flex-col gap-xs">
                          <span className="text-label-md text-on-surface-variant">当前密码</span>
                          <input type="password" className={inputClass} value={settings.credentials.currentPassword} autoComplete="current-password" required disabled={securityDisabled} onChange={(event) => settings.changeCredential("currentPassword", event.target.value)} />
                        </label>
                      )}
                      <label className="flex flex-col gap-xs">
                        <span className="text-label-md text-on-surface-variant">新密码</span>
                        <input type="password" className={inputClass} value={settings.credentials.password} maxLength={72} autoComplete="new-password" required disabled={securityDisabled} onChange={(event) => settings.changeCredential("password", event.target.value)} />
                      </label>
                      <label className="flex flex-col gap-xs">
                        <span className="text-label-md text-on-surface-variant">确认新密码</span>
                        <input type="password" className={inputClass} value={settings.credentials.confirmation} maxLength={72} autoComplete="new-password" required disabled={securityDisabled} onChange={(event) => settings.changeCredential("confirmation", event.target.value)} />
                      </label>
                      <p className="text-body-sm text-on-surface-variant">密码至少 8 个字符，过长时请缩短。</p>
                      {profile.hasPassword && !hasVerifiedEmail ? <button type="button" className={`${actionClass} self-start`} onClick={() => settings.selectEditor("email")}>验证邮箱后，也可使用邮箱验证码修改密码</button> : null}
                      <div className="flex gap-sm pt-xs">
                        <button type="submit" className={primaryClass} disabled={securityDisabled}>{settings.busyAction === "save" ? "保存中…" : profile.hasPassword ? "修改密码" : "设置密码"}</button>
                        <button type="button" className={secondaryClass} onClick={() => settings.selectEditor(null)}>取消</button>
                      </div>
                    </form>
                  )}
                </div>
              ) : null}
            </section>
          ) : null}

          <button
            type="button"
            onClick={() => {
              settings.dismiss();
              onOpenSettings();
            }}
            className={`w-full ${secondaryClass}`}
          >
            前往设置
          </button>
        </div>
      </div>
    </div>
  );
}
