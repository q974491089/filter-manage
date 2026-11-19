import { Icon } from "./Icon";
import { useModalAccessibility } from "../hooks/useModalAccessibility";
import type { AuthSession } from "../lib/auth";

interface MyInfoModalProps {
  open: boolean;
  onClose: () => void;
  session: AuthSession;
  /** 预留：以后加「我的投稿」入口 */
  onOpenSettings: () => void;
  bindingIssue?: { kind: "conflict" | "retry"; message: string } | null;
  bindingPending?: boolean;
  onRetryBinding?: () => void;
  onOpenCloudSync?: () => void;
}

const rowClass = "flex items-center justify-between gap-md py-sm border-b border-outline-variant/10 last:border-b-0";

/** 我的信息：账号资料只读展示（大头像 + 昵称/邮箱/注册时间）。 */
export default function MyInfoModal({ open, onClose, session, onOpenSettings, bindingIssue, bindingPending, onRetryBinding, onOpenCloudSync }: MyInfoModalProps) {
  const modalRef = useModalAccessibility(open, onClose);
  if (!open) return null;

  const { account } = session;
  const displayName = account.displayName?.trim() || account.email || "已登录";
  const initial = displayName.charAt(0).toUpperCase();
  const createdAt = (() => {
    try {
      return new Date(account.createdAt).toLocaleDateString("zh-CN", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });
    } catch {
      return account.createdAt;
    }
  })();

  return (
    <div data-component="MyInfoModal" data-name="my-info-modal" className="fixed inset-0 z-modal-backdrop flex items-center justify-center bg-black/60 p-3 sm:p-5">
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-info-title"
        tabIndex={-1}
        className="relative z-modal-panel bg-surface-container rounded-xl border border-outline-variant/25 w-[420px] max-w-[94vw] max-h-[90vh] flex flex-col overflow-y-auto animate-[slide-fade-up_0.28s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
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
            <h2 id="my-info-title" className="font-headline-sm text-headline-sm text-on-surface">
              我的信息
            </h2>
          </div>
          <button
            onClick={onClose}
            aria-label="关闭"
            className="p-xs rounded-md text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Body */}
        <div className="relative px-lg pb-lg pt-md flex flex-col gap-md">
          <div className="flex items-center gap-md">
            <div className="w-14 h-14 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="font-headline-md text-headline-md font-medium">{initial}</span>
            </div>
            <div className="min-w-0">
              <p className="font-title-sm text-title-sm text-on-surface truncate">{displayName}</p>
              {account.email ? (
                <p className="text-body-sm text-body-sm text-on-surface-variant truncate">{account.email}</p>
              ) : null}
            </div>
          </div>

          <div className="rounded-lg bg-surface-container-high/60 px-md py-xs">
            <div className={rowClass}>
              <span className="text-label-md text-on-surface-variant">账号 ID</span>
              <span className="text-body-sm text-on-surface break-all">{account.id}</span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-on-surface-variant">环境</span>
              <span className="text-body-sm text-on-surface">{session.apiEnv === "staging" ? "预发" : "线上"}</span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-label-md text-on-surface-variant">邮箱</span>
              <span className="text-body-md text-body-md text-on-surface truncate">
                {account.email || "—"}
              </span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-label-md text-on-surface-variant">注册时间</span>
              <span className="text-body-md text-body-md text-on-surface">{createdAt}</span>
            </div>
            <div className={rowClass}>
              <span className="text-label-md text-label-md text-on-surface-variant">状态</span>
              <span className="text-body-md text-body-md text-on-surface">
                {account.status === "ACTIVE" ? "正常" : account.status}
              </span>
            </div>
          </div>

          {onRetryBinding || bindingIssue || bindingPending ? (
            <div role="status" className="rounded-lg bg-surface-container-high/60 px-md py-sm flex flex-col gap-sm">
              <p className="text-body-sm text-on-surface-variant">{bindingPending ? "正在关联旧投稿…" : bindingIssue?.message || "需要时可把这台电脑登录前的投稿关联到当前账号。"}</p>
              {bindingIssue?.kind !== "conflict" && onRetryBinding ? (
                <button disabled={bindingPending} onClick={onRetryBinding} className="self-start text-label-md text-primary hover:text-primary/80 disabled:opacity-50">
                  {bindingIssue?.kind === "retry" ? "重新关联旧投稿" : "关联本机旧投稿"}
                </button>
              ) : null}
            </div>
          ) : null}

          {onOpenCloudSync ? <button onClick={() => { onClose(); onOpenCloudSync(); }} className="w-full h-9 rounded-md bg-primary text-on-primary text-body-md hover:bg-primary/90 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">云端备份</button> : null}

          <button
            onClick={() => {
              onClose();
              onOpenSettings();
            }}
            className="w-full h-9 rounded-md border border-outline-variant/45 text-body-md text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface transition-colors"
          >
            前往设置
          </button>
        </div>
      </div>
    </div>
  );
}
