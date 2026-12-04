import { useEffect, useRef, useState } from "react";
import { authLifecycle, authOwner, isUnauthorizedError } from "../lib/auth";
import {
  cloudSyncPreview,
  cloudSyncRestore,
  cloudSyncStatus,
  cloudSyncUpload,
  type SyncDivergence,
} from "../lib/cloudSync";
import { Icon } from "./Icon";

interface CloudSyncNoticeProps {
  visible: boolean;
  divergence: SyncDivergence | null;
  includeAutomation: boolean;
  onRestored: () => Promise<void>;
  onOpenDetails: () => void;
  showToast: (type: "success" | "error", text: string) => void;
}

function divergenceKey(d: SyncDivergence): string {
  return `${d.reason}:${d.remoteRevision}:${d.localPresetCount}:${d.localIccCount}:${d.remotePresetCount}:${d.remoteIccCount}`;
}

function stripErrorPrefix(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/^[a-z_]+:/, "")
    .trim();
}

function noticeCopy(d: SyncDivergence): { title: string; subtitle: string } {
  switch (d.reason) {
    case "unaligned_new_device":
      return {
        title: "发现云端配置备份",
        subtitle: "是否将云端方案与 ICC 恢复到本机？不会删除本机已有方案。",
      };
    case "remote_newer":
      return {
        title: "云端有更新的配置",
        subtitle: "其他设备更新了云端数据，自动同步已暂停，请选择同步方向：",
      };
    default:
      return {
        title: "本机与云端配置不一致",
        subtitle: "为避免误覆盖云端备份，自动同步已暂停，请选择以哪一边为准：",
      };
  }
}

export default function CloudSyncNotice({
  visible,
  divergence,
  includeAutomation,
  onRestored,
  onOpenDetails,
  showToast,
}: CloudSyncNoticeProps) {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [confirmUpload, setConfirmUpload] = useState(false);
  const [busy, setBusy] = useState<"restore" | "upload" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const key = divergence ? divergenceKey(divergence) : null;

  useEffect(() => {
    setError(null);
    setConfirmUpload(false);
    if (!key) {
      setDismissedKey(null);
    }
  }, [key]);

  if (!visible || !divergence || !key || dismissedKey === key) {
    return null;
  }

  const copy = noticeCopy(divergence);

  const handleRestore = async () => {
    if (busyRef.current) return;
    const owner = authOwner();
    if (!owner) return;
    busyRef.current = true;
    setConfirmUpload(false);
    setBusy("restore");
    setError(null);
    try {
      const [preview, status] = await Promise.all([
        cloudSyncPreview(),
        cloudSyncStatus(),
      ]);
      if (authOwner() !== owner) return;
      if (status.revision === 0) {
        setError("云端暂无可恢复的同步记录");
        return;
      }
      const res = await cloudSyncRestore({
        revision: status.revision,
        expectedLocalVersion: preview.localVersion,
        includeAutomation,
      });
      if (authOwner() !== owner) return;
      await onRestored();
      const warningSuffix = res.warnings.length > 0 ? `（${res.warnings[0]}）` : "";
      showToast(
        "success",
        `已从云端恢复 ${res.restoredPresets} 个方案、安装 ${res.installedFiles} 个 ICC${warningSuffix}`
      );
    } catch (err) {
      if (authOwner() !== owner) return;
      if (isUnauthorizedError(err)) {
        authLifecycle.accept(null);
        return;
      }
      setError(stripErrorPrefix(err));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const handleUpload = async () => {
    if (busyRef.current) return;
    const owner = authOwner();
    if (!owner) return;
    busyRef.current = true;
    setConfirmUpload(false);
    setBusy("upload");
    setError(null);
    try {
      const [preview, status] = await Promise.all([
        cloudSyncPreview(),
        cloudSyncStatus(),
      ]);
      if (authOwner() !== owner) return;
      if (!preview.canUpload) {
        setError("本机存在异常或缺失的 ICC 文件，请点「查看详情」检查后再上传");
        return;
      }
      const res = await cloudSyncUpload({
        baseRevision: status.revision,
        expectedLocalVersion: preview.localVersion,
        includeAutomation,
      });
      if (authOwner() !== owner) return;
      showToast("success", `已以本机为准同步到云端（版本 v${res.revision}）`);
    } catch (err) {
      if (authOwner() !== owner) return;
      if (isUnauthorizedError(err)) {
        authLifecycle.accept(null);
        return;
      }
      setError(stripErrorPrefix(err));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  return (
    <aside
      data-component="CloudSyncNotice"
      data-name="cloud-sync-notice"
      role="status"
      aria-live="polite"
      className="fixed top-[72px] right-4 z-[220] w-[368px] max-w-[calc(100vw-2rem)] rounded-xl border border-primary/35 bg-surface-container/95 backdrop-blur-xl shadow-2xl overflow-hidden animate-[slide-fade-up_0.25s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
    >
      <div className="px-4 pt-3.5 pb-3 space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
              <Icon name="cloud" className="text-[18px]" />
            </span>
            <h4 className="font-title-sm text-title-sm text-on-surface truncate">
              {copy.title}
            </h4>
          </div>
          <button
            type="button"
            disabled={busy !== null}
            aria-label="稍后处理云同步差异"
            title="稍后处理（不改动任何数据）"
            onClick={() => setDismissedKey(key)}
            className="p-1 rounded-md text-on-surface-variant hover:text-on-surface hover:bg-surface-variant/50 transition-colors disabled:opacity-40"
          >
            <Icon name="close" className="text-[16px]" />
          </button>
        </div>

        <p className="text-body-sm leading-relaxed text-on-surface-variant">
          {copy.subtitle}
        </p>

        {/* Compact side-by-side count comparison */}
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-outline-variant/20 bg-surface-container-high/60 p-2.5 text-[12px]">
          <div>
            <div className="text-on-surface-variant/80">本机当前</div>
            <div className="mt-0.5 font-medium text-on-surface">
              {divergence.localPresetCount} 方案 · {divergence.localIccCount} ICC
            </div>
          </div>
          <div className="border-l border-outline-variant/20 pl-2.5">
            <div className="text-on-surface-variant/80">
              云端备份（v{divergence.remoteRevision}）
            </div>
            <div className="mt-0.5 font-medium text-primary">
              {divergence.remotePresetCount} 方案 · {divergence.remoteIccCount} ICC
            </div>
          </div>
        </div>

        {error && (
          <p role="alert" className="text-[12px] text-error leading-snug">
            {error}
          </p>
        )}

        {confirmUpload ? (
          <div className="rounded-lg border border-warning/40 bg-warning/10 p-2.5 space-y-2">
            <p className="text-[12px] leading-relaxed text-on-surface">
              确认用本机配置（{divergence.localPresetCount} 方案 · {divergence.localIccCount} ICC）覆盖云端备份 v{divergence.remoteRevision}（{divergence.remotePresetCount} 方案 · {divergence.remoteIccCount} ICC）？
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmUpload(false)}
                className="rounded-lg border border-outline-variant/40 px-2.5 py-1 text-[12px] text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                data-name="notice-sync-upload-confirm"
                disabled={busy !== null}
                onClick={() => void handleUpload()}
                className="inline-flex items-center gap-1 rounded-lg bg-warning px-2.5 py-1 text-[12px] font-medium text-on-surface hover:brightness-105 transition-colors disabled:opacity-40"
              >
                确认覆盖云端
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              disabled={busy !== null}
              onClick={onOpenDetails}
              className="text-[12px] text-on-surface-variant hover:text-primary transition-colors disabled:opacity-40"
            >
              查看详情
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-name="notice-sync-upload"
                disabled={busy !== null}
                onClick={() => setConfirmUpload(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-outline-variant/40 px-2.5 py-1.5 text-[12px] font-medium text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-40"
              >
                {busy === "upload" ? (
                  <Icon name="refresh" className="animate-spin text-[14px]" />
                ) : (
                  <Icon name="upload" className="text-[14px]" />
                )}
                {busy === "upload" ? "同步中…" : "以本机为准同步"}
              </button>
              <button
                type="button"
                data-name="notice-sync-restore"
                disabled={busy !== null}
                onClick={() => void handleRestore()}
                className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-[12px] font-medium text-on-primary hover:bg-primary/90 transition-colors disabled:opacity-40"
              >
                {busy === "restore" ? (
                  <Icon name="refresh" className="animate-spin text-[14px]" />
                ) : (
                  <Icon name="download" className="text-[14px]" />
                )}
                {busy === "restore" ? "恢复中…" : "从云端恢复"}
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
