import { useEffect, useState, useCallback, useRef } from "react";
import { invoke } from "../lib/ipc";
import { debugNote } from "../lib/debug";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Icon } from "./Icon";

interface IccProfile {
  name: string;
  path: string;
  is_active: boolean;
  is_protected?: boolean;
}

interface DeleteIccResult {
  deleted_name: string;
  detached_presets: string[];
}

interface PresetIccRef {
  name: string;
  icc_profile: string | null;
}

interface ProfileListProps {
  activeProfile: string;
  onProfileSelect: (profile: string) => void;
  showToast: (type: "success" | "error", text: string) => void;
  selectedDeviceId?: string;
  disabled?: boolean;
  onWriteBusyChange?: (busy: boolean) => void;
  onWriteFinished?: () => void;
  /** 合并恢复完成后重新读取 ICC 列表；不应用或重置颜色。 */
  refreshKey?: number;
  /** 当前已保存方案，用于删除 ICC 前提示哪些方案正在引用它。 */
  configs?: PresetIccRef[];
  /** 删除 ICC 且解除了部分方案的关联后通知父组件刷新方案列表。 */
  onIccDeleted?: (detachedPresets: string[]) => void;
}

function normalizeIccFileName(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? trimmed).toLowerCase();
}

function findReferencingPresets(
  profileName: string,
  configs: PresetIccRef[] | undefined
): string[] {
  if (!configs?.length) return [];
  const target = normalizeIccFileName(profileName);
  if (!target) return [];
  return configs
    .filter((cfg) => normalizeIccFileName(cfg.icc_profile) === target)
    .map((cfg) => cfg.name);
}

function ProfileList({
  activeProfile,
  onProfileSelect,
  showToast,
  selectedDeviceId,
  disabled = false,
  onWriteBusyChange,
  onWriteFinished,
  refreshKey = 0,
  configs,
  onIccDeleted,
}: ProfileListProps) {
  const [profiles, setProfiles] = useState<IccProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<IccProfile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const applyPending = useRef(false);

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const profilesResult = await invoke<IccProfile[]>("get_icc_profiles");
      setProfiles(profilesResult);
      setError(null);
    } catch (err) {
      setError("加载失败，请重试");
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData, refreshKey]);

  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "over") {
        setDragOver(true);
      } else if (event.payload.type === "drop") {
        setDragOver(false);
        const paths = event.payload.paths;
        console.log("[ProfileList] dropped paths:", paths);
        const iccPaths = paths.filter(
          (p) => p.endsWith(".icc") || p.endsWith(".icm")
        );
        if (iccPaths.length > 0) {
          importIccFiles(iccPaths);
        }
      } else {
        setDragOver(false);
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const importIccFiles = async (paths: string[]) => {
    setImporting(true);
    debugNote(`拖拽导入 ${paths.length} 个 ICC 文件`);
    let successCount = 0;
    for (const filePath of paths) {
      try {
        console.log("[ProfileList] importing:", filePath);
        await invoke("import_icc_profile", { srcPath: filePath });
        successCount++;
      } catch (err) {
        console.error("[ProfileList] Import failed:", err);
      }
    }
    setImporting(false);

    if (successCount > 0) {
      showToast("success", `成功导入 ${successCount} 个配置文件`);
      await loadData();
    } else {
      showToast("error", "导入失败");
    }
  };

  const handleImport = async () => {
    try {
      debugNote("点击「导入 ICC」按钮");
      const selected = await open({
        filters: [{ name: "ICC Profile", extensions: ["icc", "icm"] }],
        multiple: false,
      });
      if (!selected) return;
      setImporting(true);
      await invoke("import_icc_profile", { srcPath: selected as string });
      showToast("success", "ICC 配置文件导入成功");
      await loadData();
    } catch (err) {
      showToast("error", `导入失败: ${err}`);
    } finally {
      setImporting(false);
    }
  };

  const handleProfileSelect = async (profile: IccProfile) => {
    if (disabled || applyPending.current || deleting) return;
    applyPending.current = true;
    setApplying(true);
    onWriteBusyChange?.(true);
    try {
      debugNote(`点击 ICC「${profile.name}」`);
      await invoke("set_icc_profile", {
        profilePath: profile.path,
        deviceId: selectedDeviceId,
      });
      onProfileSelect(profile.name);
    } catch (err) {
      console.error("Failed to set ICC profile:", err);
      showToast("error", `ICC 应用失败：${String(err)}`);
    } finally {
      applyPending.current = false;
      setApplying(false);
      onWriteBusyChange?.(false);
      onWriteFinished?.();
    }
  };

  const handleRestoreDefault = async () => {
    if (disabled || applyPending.current || deleting) return;
    applyPending.current = true;
    setApplying(true);
    onWriteBusyChange?.(true);
    try {
      debugNote("点击「恢复默认」ICC");
      await invoke("restore_default_icc_profile", {
        deviceId: selectedDeviceId,
      });
      onProfileSelect("Default");
    } catch (err) {
      console.error("Failed to restore default ICC profile:", err);
      showToast("error", `ICC 恢复失败：${String(err)}`);
    } finally {
      applyPending.current = false;
      setApplying(false);
      onWriteBusyChange?.(false);
      onWriteFinished?.();
    }
  };

  const handleRequestDelete = (
    event: React.MouseEvent,
    profile: IccProfile
  ) => {
    event.stopPropagation();
    if (deleting) return;
    if (profile.is_protected) {
      showToast("error", "系统默认色彩配置文件不允许删除");
      return;
    }
    if (
      normalizeIccFileName(activeProfile) ===
      normalizeIccFileName(profile.name)
    ) {
      showToast("error", "正在应用的 ICC 不能删除，请先点击「恢复默认」或切换其他 ICC");
      return;
    }
    setDeleteTarget(profile);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    const targetName = deleteTarget.name;
    try {
      debugNote(`删除 ICC「${targetName}」`);
      const res = await invoke<DeleteIccResult>("delete_icc_profile", {
        profileName: targetName,
      });
      setDeleteTarget(null);
      await loadData();
      if (res.detached_presets.length > 0) {
        onIccDeleted?.(res.detached_presets);
        showToast(
          "success",
          `已删除「${res.deleted_name}」，并解除 ${res.detached_presets.length} 个方案的关联`
        );
      } else {
        showToast("success", `已删除「${res.deleted_name}」`);
      }
    } catch (err) {
      showToast("error", String(err));
    } finally {
      setDeleting(false);
    }
  };

  const referencingPresets = deleteTarget
    ? findReferencingPresets(deleteTarget.name, configs)
    : [];

  if (loading) {
    return (
      <div data-components="ProfileList" className="flex flex-col h-full min-h-0 overflow-hidden">
        <div className="mb-md flex justify-between items-end shrink-0">
          <h3 data-name="title" className="font-headline-sm text-headline-sm text-on-surface">ICC 配置文件</h3>
        </div>
        <div className="flex-1 min-h-0 bg-surface-container rounded-lg border border-outline-variant/20 overflow-hidden flex flex-col">
          <div className="flex items-center justify-center py-12 text-on-surface-variant">
            <svg className="animate-spin w-5 h-5 mr-2" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            加载中...
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div data-components="ProfileList" className="flex flex-col h-full min-h-0 overflow-hidden">
        <div className="mb-md flex justify-between items-end shrink-0">
          <h3 data-name="title" className="font-headline-sm text-headline-sm text-on-surface">ICC 配置文件</h3>
        </div>
        <div className="flex-1 min-h-0 bg-surface-container rounded-lg border border-outline-variant/20 overflow-hidden flex flex-col">
          <div className="text-center py-8">
            <p className="text-body-md text-error mb-3">{error}</p>
            <button
              onClick={loadData}
              className="text-body-md text-primary hover:text-primary-container font-medium transition-colors"
            >
              重新加载
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div data-components="ProfileList" className="flex flex-col h-full min-h-0 overflow-hidden">
      <div className="mb-md flex justify-between items-center shrink-0">
        <div className="flex items-baseline gap-sm">
          <h3 data-name="title" className="font-headline-sm text-headline-sm text-on-surface">ICC 配置文件</h3>
          <span data-name="count" className="text-label-sm text-on-surface-variant font-medium">{profiles.length} 个文件</span>
        </div>
        <button
          data-name="refresh-button"
          onClick={loadData}
          className="flex items-center gap-xs px-sm py-xs rounded text-on-surface-variant hover:bg-surface-variant/50 transition-colors font-label-md text-label-md"
        >
          <Icon name="refresh" className="text-[16px]" />
          刷新
        </button>
      </div>

      <div
        className={`flex-1 min-h-0 bg-surface-container rounded-lg border overflow-hidden flex flex-col transition-colors ${
          dragOver ? "border-primary border-2" : "border-outline-variant/20"
        }`}
      >
        {/* Action buttons */}
        <div data-name="action-buttons" className="p-sm border-b border-outline-variant/15 bg-surface-container-high/30 flex gap-sm">
          <button
            data-name="restore-button"
            onClick={handleRestoreDefault}
            disabled={disabled || applying}
            className="flex-1 py-xs px-sm rounded-md bg-primary/10 text-primary border border-primary/25 font-label-md text-label-md flex flex-col items-center justify-center gap-xs hover:bg-primary/18 hover:border-primary/40 transition-all whitespace-nowrap"
          >
            <Icon name="refresh" className="text-[18px]" />
            恢复默认
          </button>
          <div className="relative flex-1">
            <button
              data-name="import-button"
              onClick={() => void handleImport()}
              disabled={importing}
              className="w-full h-full py-xs px-sm rounded-md bg-surface-variant/50 text-on-surface-variant border border-outline-variant/30 font-label-md text-label-md flex flex-col items-center justify-center gap-xs hover:bg-surface-variant/80 hover:border-outline-variant/50 transition-all disabled:opacity-40 whitespace-nowrap"
            >
              <Icon name="upload" className="text-[18px]" />
              <span>{importing ? "导入中..." : "导入 ICC"}</span>
            </button>
          </div>
          <button
            data-name="open-dir-button"
            onClick={() => invoke("open_icc_directory")}
            className="flex-1 py-xs px-sm rounded-md bg-surface-variant/50 text-on-surface-variant border border-outline-variant/30 font-label-md text-label-md flex flex-col items-center justify-center gap-xs hover:bg-surface-variant/80 hover:border-outline-variant/50 transition-all whitespace-nowrap"
          >
            <Icon name="folder_open" className="text-[18px]" />
            打开目录
          </button>
        </div>

        {/* Drag overlay */}
        {dragOver && (
          <div data-name="drag-overlay" className="absolute inset-0 bg-primary/10 backdrop-blur-sm z-10 flex items-center justify-center rounded-md border-2 border-dashed border-primary m-sm">
            <div className="text-center">
              <Icon name="upload_file" className="text-primary text-[48px]" />
              <p className="text-primary font-label-md text-label-md mt-sm">释放以导入 ICC 文件</p>
            </div>
          </div>
        )}

        {/* Profile list */}
        <div data-name="profile-list" className="flex-1 overflow-y-auto p-sm space-y-sm relative">
          {profiles.length === 0 ? (
            <div className="text-center py-8 text-on-surface-variant text-body-md">
              未找到 ICC 配置文件
            </div>
          ) : (
            profiles.map((profile) => {
              const isActive =
                normalizeIccFileName(activeProfile) ===
                normalizeIccFileName(profile.name);
              const isProtected = Boolean(profile.is_protected);
              return (
                <div
                  key={profile.name}
                  data-name="profile-item"
                  role="button"
                  tabIndex={disabled || applying ? -1 : 0}
                  aria-disabled={disabled || applying}
                  onClick={() => void handleProfileSelect(profile)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void handleProfileSelect(profile);
                    }
                  }}
                  className={`relative overflow-hidden pl-[20px] pr-md pt-[18px] pb-3.5 rounded-lg group transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                    disabled || applying ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                  } ${
                    isActive
                      ? "bg-primary/15 border-2 border-primary shadow-md shadow-primary/15"
                      : `bg-primary/5 border border-primary/15 ${
                          disabled || applying
                            ? ""
                            : "hover:bg-primary/15 hover:border-primary/60 hover:shadow-md hover:shadow-primary/10 hover:-translate-y-[1px]"
                        }`
                  }`}
                >
                  {isActive && (
                    <span
                      data-name="active-check-badge"
                      aria-label="当前已应用"
                      className="absolute top-0 left-0 w-[18px] h-[18px] rounded-br-lg bg-primary text-on-primary flex items-center justify-center shadow-sm pointer-events-none"
                    >
                      <Icon name="check" className="text-[12px]" filled />
                    </span>
                  )}
                  <div className="flex justify-between items-center gap-xs mb-xs">
                    <span
                      className={`font-label-md text-label-md truncate transition-colors ${
                        isActive
                          ? "text-primary"
                          : "text-on-surface group-hover:text-primary"
                      }`}
                    >
                      {profile.name}
                    </span>
                    <div className="flex items-center shrink-0">
                      {isProtected ? (
                        <span
                          title="系统默认色彩配置文件，不可删除"
                          className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-surface-variant/70 text-on-surface-variant/80"
                        >
                          系统
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-name="delete-icc-button"
                          aria-label={`删除 ICC ${profile.name}`}
                          disabled={isActive || deleting}
                          onClick={(e) => handleRequestDelete(e, profile)}
                          title={
                            isActive
                              ? "正在应用的 ICC 不能删除，请先恢复默认或切换其他 ICC"
                              : `删除 ${profile.name}`
                          }
                          className={`w-6 h-6 rounded-md transition-all flex items-center justify-center ${
                            isActive
                              ? "opacity-25 cursor-not-allowed text-on-surface-variant"
                              : "opacity-0 group-hover:opacity-100 focus:opacity-100 text-on-surface-variant/80 hover:text-error hover:bg-error/15 active:scale-90"
                          }`}
                        >
                          <Icon name="delete" className="text-[16px]" />
                        </button>
                      )}
                    </div>
                  </div>
                  <code className="text-[10px] text-on-surface-variant block opacity-60 group-hover:opacity-90 truncate transition-opacity">
                    {profile.path}
                  </code>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Delete confirmation modal */}
      {deleteTarget && (
        <div
          data-name="delete-icc-modal"
          className="fixed inset-0 z-[120] flex items-center justify-center p-4"
        >
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-md"
            onClick={() => {
              if (!deleting) setDeleteTarget(null);
            }}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-icc-title"
            className="relative z-10 w-full max-w-[420px] rounded-xl shadow-2xl overflow-hidden bg-surface-container border border-outline-variant/25"
          >
            <div className="px-6 pt-5 pb-3 border-b border-outline-variant/20 flex items-center gap-2.5">
              <Icon name="delete" className="text-error text-[22px]" />
              <h3 id="delete-icc-title" className="font-headline-sm text-headline-sm font-bold text-on-surface">
                删除 ICC 配置文件
              </h3>
            </div>
            <div className="px-6 py-4 space-y-3 text-body-md text-on-surface-variant">
              <p>
                确定要从系统色彩目录中永久删除{" "}
                <span className="font-semibold text-on-surface break-all">
                  {deleteTarget.name}
                </span>{" "}
                吗？此操作无法撤销。
              </p>
              {referencingPresets.length > 0 && (
                <div className="rounded-lg bg-amber-500/12 border border-amber-500/30 px-3 py-2.5 text-[12px] text-amber-200 leading-relaxed">
                  以下方案正在引用该 ICC：
                  <span className="font-semibold text-amber-100">
                    {" "}
                    {referencingPresets.join("、")}
                  </span>
                  。删除后会自动清除这些方案的 ICC 关联。
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2.5 px-6 py-4 border-t border-outline-variant/20 bg-surface-container-high/30">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-1.5 rounded-lg font-label-md text-label-md text-on-surface-variant hover:text-on-surface hover:bg-surface-variant/40 transition-colors disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-1.5 rounded-lg font-label-md text-label-md bg-error text-on-error hover:bg-error/90 transition-colors disabled:opacity-50"
              >
                {deleting ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ProfileList;
