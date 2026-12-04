import { useEffect, useRef } from "react";
import type { AuthSession } from "../lib/auth";
import type { AutoSyncState } from "../lib/cloudSync";
import type { CloudSyncState, createCloudSyncController } from "../lib/cloudSyncState";
import AccountAvatar from "./AccountAvatar";
import { Icon } from "./Icon";
import Toggle from "./Toggle";

export type CloudSyncController = ReturnType<typeof createCloudSyncController>;

interface CloudSyncPanelProps {
  session: AuthSession | null;
  authPending: boolean;
  state: CloudSyncState;
  controller: CloudSyncController;
  autoState: AutoSyncState;
  autoBusy: boolean;
  alignmentNotice: string | null;
  onToggleAutoSync: (enabled: boolean) => void;
  onToggleIncludeAutomation: (checked: boolean) => void;
  onOpenLogin: () => void;
}

interface CloudSyncActionsProps {
  state: CloudSyncState;
  controller: CloudSyncController;
  autoState: AutoSyncState;
  autoBusy: boolean;
}

const buttonClass =
  "inline-flex items-center justify-center gap-sm rounded-lg border border-outline-variant/40 px-md py-sm text-body-sm text-on-surface hover:bg-surface-container-high disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary transition-colors";
const primaryClass =
  "inline-flex items-center justify-center gap-sm rounded-lg bg-primary px-md py-sm text-body-sm font-medium text-on-primary hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary transition-colors";

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(value: string | null) {
  if (!value) return "尚无同步记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "更新时间未知" : date.toLocaleString("zh-CN");
}

function autoSyncSubtitle(autoState: AutoSyncState): { text: string; tone: "muted" | "primary" | "success" | "warn" } {
  switch (autoState.phase) {
    case "disabled":
      return { text: "开启后，修改方案、ICC 文件、快捷键或进程规则时会自动保存到云端。", tone: "muted" };
    case "pending":
      return { text: "检测到修改，稍后自动同步…", tone: "primary" };
    case "syncing":
      return { text: "正在同步到云端…", tone: "primary" };
    case "synced":
      return {
        text: autoState.lastSyncedAt
          ? `已是最新 · ${formatUpdatedAt(autoState.lastSyncedAt)}`
          : "已开启，修改配置后会自动同步",
        tone: "success",
      };
    case "paused_conflict":
      return {
        text: autoState.message || "其他设备更新了云端数据，已暂停自动同步。请先在下方选择恢复或上传。",
        tone: "warn",
      };
    case "paused_invalid":
      return {
        text: autoState.message || "本机部分文件异常，已暂停自动同步，请查看下方提示。",
        tone: "warn",
      };
    case "error":
      return {
        text: autoState.message ? `自动同步失败：${autoState.message}` : "网络不太稳定，稍后会自动重试。",
        tone: "warn",
      };
    default:
      return { text: "已开启，修改配置后会自动保存到云端。", tone: "muted" };
  }
}

export function CloudSyncPanel({
  session,
  authPending,
  state,
  controller,
  autoState,
  autoBusy,
  alignmentNotice,
  onToggleAutoSync,
  onToggleIncludeAutomation,
  onOpenLogin,
}: CloudSyncPanelProps) {
  const confirmationRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state.confirmation) return;
    confirmationRef.current?.focus();
    confirmationRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [state.confirmation]);

  if (authPending) {
    return (
      <div
        data-component="CloudSyncPanel"
        data-name="cloud-sync-panel"
        className="flex items-center gap-sm rounded-xl border border-outline-variant/20 bg-surface-container-high/60 p-lg text-body-sm text-on-surface-variant"
      >
        <Icon name="refresh" className="animate-spin text-[18px] text-primary motion-reduce:animate-none" />
        <span>正在检查账号登录状态…</span>
      </div>
    );
  }

  if (!session) {
    return (
      <div
        data-component="CloudSyncPanel"
        data-name="cloud-sync-panel"
        className="flex flex-col items-start gap-md rounded-xl border border-outline-variant/20 bg-surface-container-high/60 p-lg"
      >
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/15 text-primary">
          <Icon name="cloud" className="text-[24px]" />
        </div>
        <div className="space-y-xs">
          <h3 className="font-title-sm text-title-sm text-on-surface">登录后使用云同步</h3>
          <p className="text-body-sm leading-relaxed text-on-surface-variant">
            登录后，可把你的配色方案、ICC 文件、快捷键和进程规则保存到云端；开启自动同步后，换电脑或重装系统也能一键恢复。
          </p>
        </div>
        <button
          type="button"
          data-name="cloud-sync-login"
          className={primaryClass}
          onClick={onOpenLogin}
        >
          <Icon name="person" className="text-[18px]" />
          登录 / 注册
        </button>
      </div>
    );
  }

  const localStats = state.preview
    ? [
        ["已保存方案", String(state.preview.presetCount)],
        ["ICC 文件", String(state.preview.iccCount)],
        ["去重文件", String(state.preview.uniqueIccCount)],
        ["文件总大小", formatBytes(state.preview.totalBytes)],
      ]
    : [];

  const accountName = session.account.displayName.trim() || session.account.email || "已登录";
  const accountSecondary = session.account.email && session.account.email !== accountName ? session.account.email : null;
  const autoSyncing = autoState.phase === "syncing";
  const autoSwitchingOrSyncing = autoBusy || autoSyncing;
  const autoInfo = autoBusy
    ? {
        text: autoState.enabled ? "正在更新自动云同步设置…" : "正在检查云端记录并开启自动云同步…",
        tone: "primary" as const,
      }
    : autoSyncSubtitle(autoState);
  const autoToneClass =
    autoInfo.tone === "success"
      ? "text-tertiary"
      : autoInfo.tone === "primary"
        ? "text-primary"
        : autoInfo.tone === "warn"
          ? "text-error"
          : "text-on-surface-variant";

  return (
    <div data-component="CloudSyncPanel" data-name="cloud-sync-panel" className="flex flex-col gap-md">
      {/* 当前账号条 */}
      <div className="flex items-center justify-between gap-md rounded-xl border border-outline-variant/20 bg-surface-container-high/60 px-md py-sm">
        <div className="flex min-w-0 items-center gap-sm">
          <AccountAvatar session={session} className="h-8 w-8 text-label-md" />
          <div className="min-w-0">
            <p className="truncate font-title-sm text-title-sm text-on-surface">
              {accountName}
              {session.apiEnv === "staging" ? (
                <span className="ml-sm text-label-md font-normal text-on-surface-variant">· 预发环境</span>
              ) : null}
            </p>
            {accountSecondary ? (
              <p className="truncate text-label-sm text-on-surface-variant">{accountSecondary}</p>
            ) : null}
          </div>
        </div>
        <span className="shrink-0 text-label-sm text-on-surface-variant">当前同步账号</span>
      </div>

      {/* 自动云同步开关卡片 */}
      <div
        data-name="cloud-sync-auto-card"
        className="flex flex-col gap-sm rounded-xl border border-outline-variant/20 bg-surface-container-high/60 p-md"
      >
        <div className="flex items-center justify-between gap-md">
          <div className="min-w-0 flex-1 space-y-xs">
            <div className="flex items-center gap-sm">
              <h3 className="font-title-sm text-title-sm text-on-surface">自动云同步</h3>
              {autoBusy || autoState.phase === "syncing" || autoState.phase === "pending" ? (
                <Icon name="refresh" className="animate-spin text-[15px] text-primary motion-reduce:animate-none" />
              ) : null}
            </div>
            <p className={`text-body-sm leading-relaxed ${autoToneClass}`}>{autoInfo.text}</p>
          </div>
          <Toggle
            checked={autoState.enabled}
            loading={autoSwitchingOrSyncing}
            disabled={autoSwitchingOrSyncing || state.busy || state.loading}
            onChange={(checked) => onToggleAutoSync(checked)}
          />
        </div>
        {alignmentNotice ? (
          <p
            role="status"
            data-name="cloud-sync-alignment-notice"
            className="rounded-lg border border-primary/30 bg-primary/5 px-md py-sm text-body-sm text-on-surface"
          >
            {alignmentNotice}
          </p>
        ) : null}
      </div>

      {/* 本机与云端不一致提醒 */}
      {(autoState.divergence || autoState.remoteUpdateAvailable) && !state.confirmation && !state.busy ? (
        <div
          role="status"
          data-name="cloud-sync-remote-update"
          className="flex items-center justify-between gap-md rounded-xl border border-primary/35 bg-primary/8 px-md py-sm text-body-sm text-on-surface"
        >
          <span>
            {autoState.divergence?.reason === "local_changed"
              ? `检测到本机与云端配置不一致（本机 ${autoState.divergence.localPresetCount} 方案 / ${autoState.divergence.localIccCount} ICC，云端 ${autoState.divergence.remotePresetCount} 方案 / ${autoState.divergence.remoteIccCount} ICC）。为防误覆盖，请在下方选择「从云端恢复」或「${autoState.enabled ? "立即同步" : "手动备份到云端"}」。`
              : autoState.divergence?.reason === "unaligned_new_device"
                ? `云端已有备份记录（版本 ${autoState.divergence.remoteRevision}），如需将云端方案和 ICC 恢复到本机，请点击下方「从云端恢复」。`
                : "云端有更新的同步记录，如需获取其他设备上的修改，可点击下方「从云端恢复」。"}
          </span>
        </div>
      ) : null}

      {/* 本机 vs 云端数据摘要 */}
      <div className="grid gap-md sm:grid-cols-2">
        <section
          data-name="cloud-sync-local-preview"
          className="rounded-xl border border-outline-variant/20 bg-surface-container-high/60 p-md"
          aria-labelledby="cloud-sync-local-title"
        >
          <h3 id="cloud-sync-local-title" className="text-title-sm text-on-surface">
            本机待同步
          </h3>
          {state.preview ? (
            <>
              <dl className="mt-md grid grid-cols-2 gap-md">
                {localStats.map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-body-sm text-on-surface-variant">{label}</dt>
                    <dd className="mt-xs text-body-lg font-medium text-on-surface">{value}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-md text-body-sm text-on-surface-variant">
                所有已安装的 ICC 文件都会一起同步，重复文件不会重复占用空间。
              </p>
            </>
          ) : (
            <p className="mt-md text-body-sm text-on-surface-variant">
              {state.loading ? "正在扫描方案与 ICC…" : "本机预览尚未就绪"}
            </p>
          )}
        </section>

        <section
          data-name="cloud-sync-cloud-summary"
          className="rounded-xl border border-outline-variant/20 bg-surface-container-high/60 p-md"
          aria-labelledby="cloud-sync-cloud-title"
        >
          <h3 id="cloud-sync-cloud-title" className="text-title-sm text-on-surface">
            账号云端数据
          </h3>
          {state.cloud ? (
            <>
              <dl className="mt-md grid grid-cols-2 gap-md">
                <div>
                  <dt className="text-body-sm text-on-surface-variant">方案</dt>
                  <dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.presetCount}</dd>
                </div>
                <div>
                  <dt className="text-body-sm text-on-surface-variant">ICC 文件</dt>
                  <dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.iccCount}</dd>
                </div>
                <div>
                  <dt className="text-body-sm text-on-surface-variant">同步版本</dt>
                  <dd className="mt-xs text-body-lg font-medium text-on-surface">{state.cloud.revision}</dd>
                </div>
                {typeof state.cloud.shortcutCount === "number" || typeof state.cloud.processRuleCount === "number" ? (
                  <div>
                    <dt className="text-body-sm text-on-surface-variant">规则 / 快捷键</dt>
                    <dd className="mt-xs text-body-lg font-medium text-on-surface">
                      {state.cloud.processRuleCount ?? 0} / {state.cloud.shortcutCount ?? 0}
                    </dd>
                  </div>
                ) : null}
              </dl>
              <p className="mt-md text-body-sm text-on-surface-variant">
                {formatUpdatedAt(state.cloud.updatedAt)}
              </p>
            </>
          ) : (
            <p className="mt-md text-body-sm text-on-surface-variant">
              {state.loading ? "正在读取云端状态…" : "云端状态尚未就绪"}
            </p>
          )}
        </section>
      </div>

      {state.preview?.warnings.length ? (
        <div
          role="status"
          data-name="cloud-sync-preview-warnings"
          className="rounded-xl border border-outline-variant/30 bg-surface-container-high p-md"
        >
          <p className="text-title-sm text-on-surface">本机检查提示</p>
          <ul className="mt-sm list-disc space-y-sm pl-md text-body-md leading-relaxed text-on-surface-variant">
            {state.preview.warnings.map((warning, index) => (
              <li key={index} className="whitespace-pre-wrap break-words">
                {warning}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {state.preview && !state.preview.canUpload ? (
        <p role="status" className="text-body-sm text-error">
          本机有缺失或异常的文件，暂无法上传。请根据上方提示处理后，点击「刷新状态」重试。
        </p>
      ) : null}

      <label className="flex items-start gap-sm rounded-xl border border-outline-variant/20 bg-surface-container-high/40 p-md">
        <input
          data-name="cloud-sync-automation"
          type="checkbox"
          checked={state.includeAutomation}
          disabled={autoSwitchingOrSyncing || state.busy || state.loading}
          onChange={(event) => onToggleIncludeAutomation(event.target.checked)}
          className="mt-1 h-4 w-4 shrink-0 accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
        />
        <span>
          <span className="block text-body-md text-on-surface">同时包含进程规则和快捷键</span>
          <span className="mt-xs block text-body-sm text-on-surface-variant">
            取消勾选时，只同步方案和 ICC，云端原有的快捷键和进程规则会保留不变；恢复后重启软件生效。
          </span>
        </span>
      </label>

      {state.error ? (
        <p
          role="alert"
          data-name="cloud-sync-error"
          className="rounded-xl border border-error/30 bg-error/5 p-md text-body-sm text-error"
        >
          {state.error}
        </p>
      ) : null}

      {state.loading || state.busy ? (
        <p role="status" aria-live="polite" className="flex items-center gap-sm text-body-sm text-primary">
          <Icon name="refresh" className="animate-spin text-[18px] motion-reduce:animate-none" />
          {state.task === "upload"
            ? "正在上传并更新云端数据…"
            : state.task === "restore"
              ? "正在下载并合并恢复…"
              : state.busy
                ? "正在等待已有同步任务结束…"
                : "正在刷新本机与云端状态…"}
        </p>
      ) : null}

      {state.result ? (
        <div
          role="status"
          data-name="cloud-sync-result"
          className="rounded-xl border border-tertiary/30 bg-tertiary/5 p-md"
        >
          {state.result.kind === "upload" ? (
            <>
              <p className="text-title-sm text-tertiary">云同步已完成 · 版本 {state.result.value.revision}</p>
              <p className="mt-sm text-body-sm text-on-surface-variant">
                新增上传 {state.result.value.uploadedFiles} 个 ICC 文件，跳过 {state.result.value.reusedFiles} 个云端已有文件。
              </p>
            </>
          ) : (
            <>
              <p className="text-title-sm text-tertiary">已从云端恢复到本机</p>
              <p className="mt-sm text-body-md text-on-surface-variant">
                恢复 {state.result.value.restoredPresets} 个方案，安装 {state.result.value.installedFiles} 个 ICC，复用{" "}
                {state.result.value.reusedFiles} 个本机文件。
              </p>
              <p className="mt-sm text-body-md text-on-surface-variant">
                {state.result.includeAutomation
                  ? "本次恢复没有应用颜色方案。恢复的进程规则和快捷键已保存，将在下次启动软件后生效。"
                  : "本次只恢复方案和 ICC，没有应用颜色方案。需要时可手动选择方案。"}
              </p>
              {state.result.value.warnings.length ? (
                <div data-name="cloud-sync-restore-warnings" className="mt-md border-t border-outline-variant/20 pt-md">
                  <p className="text-title-sm text-on-surface">恢复提示</p>
                  <ul className="mt-sm list-disc space-y-sm pl-md text-body-md leading-relaxed text-on-surface-variant">
                    {state.result.value.warnings.map((warning, index) => (
                      <li key={index} className="whitespace-pre-wrap break-words">
                        {warning}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {state.confirmation ? (
        <div
          ref={confirmationRef}
          tabIndex={-1}
          role="region"
          aria-labelledby="cloud-sync-confirm-title"
          data-name="cloud-sync-confirmation"
          className="rounded-xl border border-primary/40 bg-primary/5 p-md focus:outline-none"
        >
          <h3 id="cloud-sync-confirm-title" className="text-title-sm text-on-surface">
            {state.confirmation.kind === "upload" ? "确认上传到云端" : "确认从云端恢复"}
          </h3>
          <p className="mt-sm text-body-sm text-on-surface-variant">
            {state.confirmation.kind === "upload"
              ? `本次以当前本机的 ${state.preview?.presetCount} 个方案和 ${state.preview?.iccCount} 个 ICC 文件更新云端数据${
                  state.confirmation.revision ? `（当前版本 ${state.confirmation.revision}）` : ""
                }。原云端数据会被本次上传替换；其他设备的新内容请先从云端恢复。`
              : `将云端记录（版本 ${state.confirmation.revision}）合并到本机。同名但内容不同的方案和 ICC 会自动另名保留，不会覆盖你当前屏幕颜色；默认方案、开机自启等本机偏好保持不变，恢复前也会自动备份本机原配置。`}
          </p>
          <p
            className={`mt-sm text-body-md ${
              state.confirmation.kind === "restore" && state.confirmation.includeAutomation
                ? "font-medium text-on-surface"
                : "text-on-surface-variant"
            }`}
          >
            {state.confirmation.includeAutomation
              ? state.confirmation.kind === "restore"
                ? "本次还恢复进程规则和快捷键：保留本机已有绑定，恢复的规则和快捷键将在下次启动软件后生效。"
                : "本次同步包含进程规则和快捷键。"
              : "本次只同步方案和 ICC（云端已有快捷键和进程规则将保持不变）。"}
          </p>
          <div className="mt-md flex justify-end gap-sm">
            <button type="button" className={buttonClass} onClick={() => controller.cancelConfirmation()}>
              返回检查
            </button>
            <button
              type="button"
              data-name="cloud-sync-confirm"
              className={primaryClass}
              disabled={state.busy}
              onClick={() => void controller.confirm()}
            >
              {state.confirmation.kind === "upload" ? "确认上传" : "确认恢复"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function CloudSyncActions({ state, controller, autoState, autoBusy }: CloudSyncActionsProps) {
  const autoSyncing = autoState.phase === "syncing";
  const locked = state.busy || autoBusy || autoSyncing;
  const ready = !!state.owner && !!state.preview && !!state.cloud && !state.loading && !locked;
  const hasCloudData = (state.cloud?.revision ?? 0) > 0;
  // 存在差异、云端有更新或冲突时高亮「从云端恢复」；开启自动同步且正常时两个按钮都降级为普通边框按钮，避免误导用户必须手动点上传
  const emphasizeRestore =
    hasCloudData &&
    (!!autoState.divergence || autoState.remoteUpdateAvailable || autoState.phase === "paused_conflict");
  const emphasizeUpload = !emphasizeRestore && !autoState.enabled;

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-sm border-t border-outline-variant/20 px-12 py-4">
      <button
        type="button"
        data-name="cloud-sync-refresh"
        className={buttonClass}
        disabled={state.loading || locked}
        onClick={() => void controller.refresh()}
      >
        <Icon
          name="refresh"
          className={`text-[18px] ${state.loading ? "animate-spin motion-reduce:animate-none" : ""}`}
        />
        {state.loading ? "刷新中…" : "刷新状态"}
      </button>
      <div className="flex flex-wrap gap-sm">
        <button
          type="button"
          data-name="cloud-sync-restore"
          title="将云端方案和 ICC 下载并合并到本机（不会删除本机原有方案）"
          className={emphasizeRestore ? primaryClass : buttonClass}
          disabled={!ready || !hasCloudData || !!state.confirmation}
          onClick={() => controller.requestRestore()}
        >
          <Icon
            name={state.task === "restore" ? "refresh" : "download"}
            className={`text-[18px] ${state.task === "restore" ? "animate-spin motion-reduce:animate-none" : ""}`}
          />
          {state.task === "restore"
            ? "恢复中…"
            : state.conflict
              ? "重新确认恢复"
              : "从云端恢复"}
        </button>
        <button
          type="button"
          data-name="cloud-sync-upload"
          title={autoState.enabled ? "立即将本机当前配置同步到云端" : "手动将本机方案和 ICC 备份到云端"}
          className={emphasizeUpload ? primaryClass : buttonClass}
          disabled={!ready || !state.preview?.canUpload || !!state.confirmation}
          onClick={() => controller.requestUpload()}
        >
          <Icon
            name={state.task === "upload" || autoSyncing ? "refresh" : "upload"}
            className={`text-[18px] ${state.task === "upload" || autoSyncing ? "animate-spin motion-reduce:animate-none" : ""}`}
          />
          {state.task === "upload" || autoSyncing
            ? "同步中…"
            : state.conflict
              ? "重新确认上传"
              : autoState.enabled
                ? "立即同步"
                : "手动备份到云端"}
        </button>
      </div>
    </div>
  );
}
