import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";

export interface DisplayModeSummary {
  width: number;
  height: number;
  refresh_rate: number;
}

export interface PendingResolutionConfirmation {
  token: number;
  device_id: string;
  previous: DisplayModeSummary;
  target: DisplayModeSummary;
  remaining_ms: number;
  timeout_secs: number;
  persist_on_confirm: boolean;
}

export type ResolutionConfirmationEvent =
  | { status: "pending"; confirmation: PendingResolutionConfirmation }
  | {
      status: "confirmed";
      token: number;
      device_id: string;
      target: DisplayModeSummary;
      persisted: boolean;
    }
  | {
      status: "reverted_manual";
      token: number;
      device_id: string;
      previous: DisplayModeSummary;
    }
  | {
      status: "reverted_timeout";
      token: number;
      device_id: string;
      previous: DisplayModeSummary;
    }
  | { status: "cleared" };

export function formatDisplayMode(mode: DisplayModeSummary): string {
  return `${mode.width} × ${mode.height} @ ${mode.refresh_rate} Hz`;
}

interface ResolutionConfirmModalProps {
  confirmation: PendingResolutionConfirmation | null;
  monitorName?: string;
  busy: boolean;
  onConfirm: (token: number) => void;
  onRevert: (token: number) => void;
}

function ResolutionConfirmModal({
  confirmation,
  monitorName,
  busy,
  onConfirm,
  onRevert,
}: ResolutionConfirmModalProps) {
  const [remainingMs, setRemainingMs] = useState(0);
  const revertButtonRef = useRef<HTMLButtonElement | null>(null);
  const onRevertRef = useRef(onRevert);
  onRevertRef.current = onRevert;

  // 倒计时跟随每次新 token 重置；真实回滚由后端看门狗兜底，这里只做界面反馈
  useEffect(() => {
    if (!confirmation) return;
    const deadline = Date.now() + confirmation.remaining_ms;
    setRemainingMs(confirmation.remaining_ms);
    const timer = window.setInterval(() => {
      setRemainingMs(Math.max(0, deadline - Date.now()));
    }, 200);
    return () => window.clearInterval(timer);
  }, [confirmation?.token, confirmation?.remaining_ms]);

  // 默认把焦点落在「立即还原」并绑定 Esc 立即还原，防止花屏/黑屏时误按回车或空格确认保留
  useEffect(() => {
    if (!confirmation) return;
    revertButtonRef.current?.focus();
    const token = confirmation.token;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onRevertRef.current(token);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmation?.token]);

  if (!confirmation) return null;

  const totalMs = Math.max(1000, confirmation.timeout_secs * 1000);
  const secondsLeft = Math.ceil(remainingMs / 1000);
  const progressPct = Math.min(100, Math.max(0, (remainingMs / totalMs) * 100));

  return (
    <div
      data-components="ResolutionConfirmModal"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="resolution-confirm-title"
      className="fixed inset-0 z-[250] flex items-center justify-center"
    >
      <div className="absolute inset-0 bg-black/65 backdrop-blur-sm" />

      <div
        data-name="resolution-confirm-modal"
        className="relative bg-surface-container/90 backdrop-blur-xl border border-outline-variant/30 rounded-xl shadow-2xl w-full max-w-md mx-4 overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-3">
          <h2
            id="resolution-confirm-title"
            className="font-headline-md text-headline-md text-on-surface flex items-center gap-2"
          >
            <Icon name="monitor" className="text-primary" filled />
            是否保留当前显示设置？
          </h2>
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-container-high text-label-sm font-label-sm text-primary tabular-nums">
            <Icon name="schedule" className="text-[14px]" />
            {secondsLeft > 0 ? `${secondsLeft}s` : "还原中"}
          </span>
        </div>

        {/* Content */}
        <div className="px-6 pb-5 flex flex-col gap-4">
          <p className="font-body-md text-body-md text-on-surface-variant leading-relaxed">
            {secondsLeft > 0
              ? `若画面出现花屏、黑屏或显示异常，请勿点击保留，将在 ${secondsLeft} 秒后自动还原（按 Esc 可立即还原）。`
              : "倒计时已结束，正在自动还原为原显示设置…"}
          </p>

          <div className="rounded-lg border border-outline-variant/30 bg-surface-container-low/70 p-4 flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-label-sm font-label-sm text-on-surface-variant">
              <span>目标显示器</span>
              <span className="text-on-surface truncate max-w-[240px]">
                {monitorName || confirmation.device_id}
              </span>
            </div>
            <div className="flex items-center justify-between text-body-sm font-body-sm">
              <span className="text-on-surface-variant">原模式</span>
              <span className="text-on-surface tabular-nums">
                {formatDisplayMode(confirmation.previous)}
              </span>
            </div>
            <div className="flex items-center justify-between text-body-sm font-body-sm">
              <span className="text-on-surface-variant">新模式</span>
              <span className="text-primary font-medium tabular-nums">
                {formatDisplayMode(confirmation.target)}
              </span>
            </div>
          </div>

          {/* Countdown bar */}
          <div className="flex flex-col gap-1.5">
            <div className="h-1.5 w-full rounded-full bg-surface-container-high overflow-hidden">
              <div
                className="h-full bg-primary transition-[width] duration-200 ease-linear"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <p className="text-[11px] text-on-surface-variant/90 leading-snug">
              {confirmation.persist_on_confirm
                ? "确认保留后才会写入系统设置；未确认前重启电脑也会自动回到原分辨率。"
                : "方案分辨率仅本次会话生效，不改写系统默认显示设置。"}
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="bg-surface-container-low/50 border-t border-outline-variant/30 px-6 py-4 flex items-center justify-end gap-3">
          <button
            ref={revertButtonRef}
            type="button"
            disabled={busy}
            onClick={() => onRevert(confirmation.token)}
            className="px-4 py-2 rounded font-title-sm text-title-sm border border-outline-variant/50 bg-surface-container-high text-on-surface hover:bg-surface-variant/60 transition-all focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 active:scale-95 duration-150 inline-flex items-center gap-1.5"
          >
            <Icon name="settings_backup_restore" className="text-[16px]" />
            立即还原{secondsLeft > 0 ? ` (${secondsLeft}s)` : ""}
          </button>
          <button
            type="button"
            disabled={busy || secondsLeft <= 0}
            onClick={() => onConfirm(confirmation.token)}
            className="px-5 py-2 rounded font-title-sm text-title-sm bg-primary text-on-primary shadow-[0_0_15px_rgba(173,198,255,0.2)] hover:brightness-110 transition-all focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 focus:ring-offset-surface-container-low disabled:opacity-50 active:scale-95 duration-150 inline-flex items-center gap-1.5"
          >
            <Icon name="check" className="text-[16px]" />
            保留当前设置
          </button>
        </div>
      </div>
    </div>
  );
}

export default ResolutionConfirmModal;
