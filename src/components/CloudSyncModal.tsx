import { useEffect, useRef } from "react";
import type { AuthSession } from "../lib/auth";
import { useCloudSync } from "../hooks/useCloudSync";
import { useModalAccessibility } from "../hooks/useModalAccessibility";
import { Icon } from "./Icon";

interface CloudSyncModalProps {
  open: boolean;
  enabled: boolean;
  session: AuthSession | null;
  onClose: () => void;
  onRestored: (isCurrent: () => boolean) => void | Promise<void>;
}

const buttonClass = "inline-flex items-center justify-center gap-sm rounded-md border border-outline-variant/40 px-md py-sm text-body-sm text-on-surface hover:bg-surface-container-high disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary transition-colors";
const primaryClass = "inline-flex items-center justify-center gap-sm rounded-md bg-primary px-md py-sm text-body-sm font-medium text-on-primary hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary transition-colors";

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(value: string | null) {
  if (!value) return "尚无备份";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "更新时间未知" : date.toLocaleString("zh-CN");
}

export default function CloudSyncModal({ open, enabled, session, onClose, onRestored }: CloudSyncModalProps) {
  const { state, controller } = useCloudSync({ open, enabled, onRestored });
  const modalRef = useModalAccessibility(open && enabled, onClose, true, !state.busy);
  const confirmationRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (state.confirmation) confirmationRef.current?.focus(); }, [state.confirmation]);
  if (!open || !enabled) return null;

  const ready = !!state.owner && !!state.preview && !!state.cloud && !state.loading && !state.busy;
  const localStats = state.preview ? [
    ["已保存方案", String(state.preview.presetCount)],
    ["ICC 文件", String(state.preview.iccCount)],
    ["不同文件内容", String(state.preview.uniqueIccCount)],
    ["文件总大小", formatBytes(state.preview.totalBytes)],
  ] : [];

  return (
    <div
      data-component="CloudSyncModal"
      data-name="cloud-sync-modal"
      className="fixed inset-0 z-modal-backdrop flex items-center justify-center bg-black/60 p-md"
      onClick={() => { if (!state.busy) onClose(); }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cloud-sync-title"
        aria-describedby="cloud-sync-description"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        className="relative z-modal-panel flex max-h-[90vh] w-[680px] max-w-[94vw] flex-col overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container"
      >
        <div className="flex shrink-0 items-start justify-between gap-md border-b border-outline-variant/20 px-lg py-md">
          <div>
            <h2 id="cloud-sync-title" className="font-headline-sm text-headline-sm text-on-surface">云端备份</h2>
            <p id="cloud-sync-description" className="mt-sm text-body-sm text-on-surface-variant">备份已保存的方案和本机 ICC，恢复时合并到本机。每次操作都由你确认。</p>
            {session ? (
              <p className="mt-sm break-all text-label-md text-on-surface-variant">
                {session.account.email || session.account.displayName} · {session.apiEnv === "staging" ? "预发环境" : "线上环境"}
              </p>
            ) : null}
          </div>
          <button data-name="cloud-sync-close" disabled={state.busy} onClick={onClose} aria-label="关闭云端备份" className="rounded-md p-xs text-on-surface-variant hover:bg-surface-container-high disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        <div className="custom-scrollbar flex min-h-0 flex-col gap-md overflow-y-auto px-lg py-md">
          <div className="grid gap-md sm:grid-cols-2">
            <section data-name="cloud-sync-local-preview" className="rounded-lg border border-outline-variant/20 bg-surface-container-low p-md" aria-labelledby="cloud-sync-local-title">
              <h3 id="cloud-sync-local-title" className="text-title-sm text-on-surface">本机待备份</h3>
              {state.preview ? (
                <>
                  <dl className="mt-md grid grid-cols-2 gap-md">
                    {localStats.map(([label, value]) => (
                      <div key={label}><dt className="text-body-sm text-on-surface-variant">{label}</dt><dd className="mt-xs text-body-lg font-medium text-on-surface">{value}</dd></div>
                    ))}
                  </dl>
                  <p className="mt-md text-body-sm text-on-surface-variant">包括未被方案引用的 ICC；同内容文件按一份内容备份。</p>
                </>
              ) : <p className="mt-md text-body-sm text-on-surface-variant">{state.loading ? "正在扫描方案与 ICC…" : "本机预览尚未就绪"}</p>}
            </section>

            <section data-name="cloud-sync-cloud-summary" className="rounded-lg border border-outline-variant/20 bg-surface-container-low p-md" aria-labelledby="cloud-sync-cloud-title">
              <h3 id="cloud-sync-cloud-title" className="text-title-sm text-on-surface">账号云端备份</h3>
              {state.cloud ? (
                <>
                  <dl className="mt-md grid grid-cols-2 gap-md">
                    <div><dt className="text-body-sm text-on-surface-variant">方案</dt><dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.presetCount}</dd></div>
                    <div><dt className="text-body-sm text-on-surface-variant">ICC 文件</dt><dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.iccCount}</dd></div>
                    <div><dt className="text-body-sm text-on-surface-variant">备份版本</dt><dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.revision}</dd></div>
                  </dl>
                  <p className="mt-md text-body-sm text-on-surface-variant">{formatUpdatedAt(state.cloud.updatedAt)}</p>
                </>
              ) : <p className="mt-md text-body-sm text-on-surface-variant">{state.loading ? "正在读取云端状态…" : "云端状态尚未就绪"}</p>}
            </section>
          </div>

          {state.preview?.warnings.length ? (
            <div role="status" data-name="cloud-sync-preview-warnings" className="rounded-lg border border-outline-variant/30 bg-surface-container-high p-md">
              <p className="text-title-sm text-on-surface">本机检查提示</p>
              <ul className="mt-sm list-disc space-y-sm pl-md text-body-md leading-relaxed text-on-surface-variant">{state.preview.warnings.map((warning, index) => <li key={index} className="whitespace-pre-wrap break-words">{warning}</li>)}</ul>
            </div>
          ) : null}
          {state.preview && !state.preview.canUpload ? <p role="status" className="text-body-sm text-error">本机数据暂不满足备份要求。请检查缺失引用、损坏文件或数量限制，刷新预览后再上传。</p> : null}

          <label className="flex items-start gap-sm rounded-lg border border-outline-variant/20 p-md">
            <input data-name="cloud-sync-automation" type="checkbox" checked={state.includeAutomation} disabled={state.busy || state.loading} onChange={(event) => controller.setIncludeAutomation(event.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary" />
            <span><span className="block text-body-md text-on-surface">同时包含进程规则和快捷键</span><span className="mt-xs block text-body-sm text-on-surface-variant">恢复时保留本机已有绑定，恢复的进程规则和快捷键将在下次启动软件后生效。本次恢复不会应用颜色方案。</span></span>
          </label>

          {state.error ? <p role="alert" data-name="cloud-sync-error" className="rounded-lg border border-error/30 bg-error/5 p-md text-body-sm text-error">{state.error}</p> : null}
          {state.loading || state.busy ? (
            <p role="status" aria-live="polite" className="flex items-center gap-sm text-body-sm text-primary">
              <Icon name="refresh" className="animate-spin text-[18px] motion-reduce:animate-none" />
              {state.task === "upload" ? "正在上传并提交云端备份…" : state.task === "restore" ? "正在下载并合并恢复…" : state.busy ? "正在等待已有同步任务结束…" : "正在刷新本机与云端状态…"}
            </p>
          ) : null}

          {state.result ? (
            <div role="status" data-name="cloud-sync-result" className="rounded-lg border border-tertiary/30 bg-tertiary/5 p-md">
              {state.result.kind === "upload" ? (
                <><p className="text-title-sm text-tertiary">云端备份已更新 · 版本 {state.result.value.revision}</p><p className="mt-sm text-body-sm text-on-surface-variant">新增上传 {state.result.value.uploadedFiles} 个 ICC 内容，复用 {state.result.value.reusedFiles} 个已有内容。</p></>
              ) : (
                <>
                  <p className="text-title-sm text-tertiary">已合并恢复到本机</p>
                  <p className="mt-sm text-body-md text-on-surface-variant">恢复 {state.result.value.restoredPresets} 个方案，安装 {state.result.value.installedFiles} 个 ICC，复用 {state.result.value.reusedFiles} 个本机文件。</p>
                  <p className="mt-sm text-body-md text-on-surface-variant">{state.result.includeAutomation
                    ? "本次恢复没有应用颜色方案。恢复的进程规则和快捷键已保存，将在下次启动软件后生效。"
                    : "本次只恢复方案和 ICC，没有应用颜色方案。需要时可手动选择方案。"}</p>
                  {state.result.value.warnings.length ? (
                    <div data-name="cloud-sync-restore-warnings" className="mt-md border-t border-outline-variant/20 pt-md">
                      <p className="text-title-sm text-on-surface">恢复提示</p>
                      <ul className="mt-sm list-disc space-y-sm pl-md text-body-md leading-relaxed text-on-surface-variant">{state.result.value.warnings.map((warning, index) => <li key={index} className="whitespace-pre-wrap break-words">{warning}</li>)}</ul>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {state.confirmation ? (
            <div ref={confirmationRef} tabIndex={-1} role="region" aria-labelledby="cloud-sync-confirm-title" data-name="cloud-sync-confirmation" className="rounded-lg border border-primary/40 bg-primary/5 p-md focus:outline-none">
              <h3 id="cloud-sync-confirm-title" className="text-title-sm text-on-surface">{state.confirmation.kind === "upload" ? "确认更新云端备份" : "确认合并恢复"}</h3>
              <p className="mt-sm text-body-sm text-on-surface-variant">
                {state.confirmation.kind === "upload"
                  ? `本次以当前本机的 ${state.preview?.presetCount} 个方案和 ${state.preview?.iccCount} 个 ICC 文件更新云端备份${state.confirmation.revision ? `（当前版本 ${state.confirmation.revision}）` : ""}。原云端备份会被这份备份替换；其他设备的新内容请先合并恢复。`
                  : `将云端版本 ${state.confirmation.revision} 合并到本机。同名但内容不同的方案和 ICC 会分别保留。本次恢复不会应用颜色；默认方案、开机自启和显示器后端保持本机设置。恢复前会保留本机方案和设置的备份。`}
              </p>
              <p className={`mt-sm text-body-md ${state.confirmation.kind === "restore" && state.confirmation.includeAutomation ? "font-medium text-on-surface" : "text-on-surface-variant"}`}>{state.confirmation.includeAutomation
                ? state.confirmation.kind === "restore"
                  ? "本次还恢复进程规则和快捷键：保留本机已有绑定，恢复的规则和快捷键将在下次启动软件后生效。"
                  : "本次备份包含进程规则和快捷键。"
                : "本次只包含方案和 ICC。"}</p>
              <div className="mt-md flex justify-end gap-sm">
                <button className={buttonClass} onClick={() => controller.cancelConfirmation()}>返回检查</button>
                <button data-name="cloud-sync-confirm" className={primaryClass} disabled={state.busy} onClick={() => void controller.confirm()}>{state.confirmation.kind === "upload" ? "确认上传" : "确认合并恢复"}</button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-sm border-t border-outline-variant/20 px-lg py-md">
          <button data-name="cloud-sync-refresh" className={buttonClass} disabled={state.loading || state.busy} onClick={() => void controller.refresh()}><Icon name="refresh" className="text-[18px]" />刷新状态</button>
          <div className="flex flex-wrap gap-sm">
            <button data-name="cloud-sync-restore" className={buttonClass} disabled={!ready || state.cloud?.revision === 0 || !!state.confirmation} onClick={() => controller.requestRestore()}><Icon name="download" className="text-[18px]" />{state.conflict ? "重新确认恢复" : "合并恢复到本机"}</button>
            <button data-name="cloud-sync-upload" className={primaryClass} disabled={!ready || !state.preview?.canUpload || !!state.confirmation} onClick={() => controller.requestUpload()}><Icon name="upload" className="text-[18px]" />{state.conflict ? "重新确认上传" : "上传本机备份"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
