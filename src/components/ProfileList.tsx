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
}

function ProfileList({ activeProfile, onProfileSelect, showToast, selectedDeviceId, disabled = false, onWriteBusyChange, onWriteFinished, refreshKey = 0 }: ProfileListProps) {
  const [profiles, setProfiles] = useState<IccProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [applying, setApplying] = useState(false);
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
    if (disabled || applyPending.current) return;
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
    if (disabled || applyPending.current) return;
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
            profiles.map((profile) => (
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
                className={`p-md rounded-lg group transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${disabled || applying ? "opacity-50 cursor-not-allowed" : "cursor-pointer"} ${
                  activeProfile === profile.name
                    ? "bg-primary/15 border-2 border-primary shadow-sm"
                    : "bg-primary/5 hover:bg-primary/12 border border-primary/15 hover:border-primary/40"
                }`}
              >
                <div className="flex justify-between items-start mb-xs">
                  <span className="font-label-md text-label-md text-on-surface">{profile.name}</span>
                  {activeProfile === profile.name ? (
                    <Icon name="check_circle" className="text-primary text-[18px]" filled />
                  ) : (
                    <Icon name="radio_button_unchecked" className="text-on-surface-variant text-[18px] opacity-0 group-hover:opacity-100" />
                  )}
                </div>
                <code className="text-[10px] text-on-surface-variant block opacity-60 group-hover:opacity-100 truncate">
                  {profile.path}
                </code>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export default ProfileList;
