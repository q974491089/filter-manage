import { useCallback, useEffect, useState } from "react";
import { invoke } from "../lib/ipc";
import type { AuthSession } from "../lib/auth";
import { initServerEnv, serverEnv, switchApiEnv } from "../lib/serverEnv";
import type { ApiEnv, RuntimeEnv } from "../lib/serverEnv";
import { useCloudSync } from "../hooks/useCloudSync";
import { CloudSyncActions, CloudSyncPanel } from "./CloudSyncPanel";
import ShortcutInput from "./ShortcutInput";
import Toggle from "./Toggle";
import TextSwitch from "./TextSwitch";
import { Icon } from "./Icon";

interface ColorConfig {
  name: string;
  icon?: string;
  brightness: number;
  contrast: number;
  gamma: number;
  digital_vibrance: number;
  icc_profile: string | null;
}

interface ShortcutBinding {
  shortcut: string;
  config_name: string;
}

interface ProcessRule {
  id: string;                    // UUID，前端生成（crypto.randomUUID()）
  process_name: string;          // 进程名，如 "delta_force.exe"（不区分大小写）
  config_name: string;           // 绑定的预设名
  enabled: boolean;              // 是否启用
  restore_on_exit: boolean;      // 进程退出时是否恢复默认方案（默认 true）
}

interface RunningProcess {
  name: string;     // 进程名，如 "chrome.exe"
  pid: number;      // 进程 ID
  icon: string | null;  // 进程图标（base64 data URL）
}

interface AppSettings {
  close_to_tray: boolean | null;  // null=未选择，true=最小化到托盘，false=直接关闭
  close_prompted: boolean;
  autostart: boolean;
  autostart_silent: boolean;
  shortcut_notification: boolean;
  tray_presets: string[];
  shortcuts: ShortcutBinding[];
  process_watcher_enabled: boolean;   // 进程监听总开关（默认 true）
  process_notification: boolean;      // 自动切换时是否弹 Toast（默认 true）
  process_rules: ProcessRule[];       // 规则列表
}

interface DisplayMonitorInfo {
  name: string;
  device_id: string;
  pnp_id: string;
  is_primary: boolean;
}

export type SettingsTab = "general" | "shortcuts" | "display" | "process" | "cloud" | "dev";

interface SettingsModalProps {
  open: boolean;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  configs: ColorConfig[];
  showToast: (type: "success" | "error", text: string) => void;
  themeMode: "light" | "dark" | "system";
  onThemeModeChange: (mode: "light" | "dark" | "system") => void;
  /** 当前连接的显示器列表（显示器命名编辑用） */
  monitors: DisplayMonitorInfo[];
  /** 自定义命名表（键 = pnp_id 优先，空则 device_id） */
  monitorNames: Record<string, string>;
  onRenameMonitor: (key: string, name: string) => void;
  onShowAbout: () => void;
  /** 接口环境切换成功后回调（重新拉取功能开关等即环境数据） */
  onApiEnvChanged?: () => void;
  /** 云同步功能开关与账号状态 */
  cloudSyncEnabled: boolean;
  session: AuthSession | null;
  authPending: boolean;
  onOpenLogin: () => void;
  onCloudRestored: (isCurrent: () => boolean) => void | Promise<void>;
}

const NAV_ITEMS: { id: SettingsTab; icon: string; label: string }[] = [
  { id: "general", icon: "settings", label: "常规设置" },
  { id: "shortcuts", icon: "keyboard", label: "快捷键" },
  { id: "display", icon: "monitor", label: "显示设置" },
  { id: "process", icon: "terminal", label: "进程监听" },
  // 云同步按功能开关渲染（见侧栏过滤）
  { id: "cloud", icon: "cloud", label: "云同步" },
  // 开发设置只在开发构建渲染（见侧栏过滤），正式版不出现
  { id: "dev", icon: "code", label: "开发设置" },
];

const PRESET_ICONS: Record<string, string> = {
  movie: "bg-secondary-container",
  sports_esports: "bg-tertiary-container",
  edit_note: "bg-error-container",
  photo_camera: "bg-primary-container",
  palette: "bg-primary-container",
  code: "bg-tertiary-container",
  music_note: "bg-secondary-container",
  visibility: "bg-primary-container",
  auto_awesome: "bg-primary-container",
  tune: "bg-primary-container",
};

function getDefaultIcon(name: string): string {
  if (name.includes("电影") || name.toLowerCase().includes("theater")) return "movie";
  if (name.includes("游戏") || name.toLowerCase().includes("gaming")) return "sports_esports";
  if (name.includes("护眼") || name.toLowerCase().includes("reading")) return "edit_note";
  if (name.includes("摄影") || name.toLowerCase().includes("photo")) return "photo_camera";
  if (name.includes("设计") || name.toLowerCase().includes("design")) return "palette";
  if (name.includes("编程") || name.toLowerCase().includes("code")) return "code";
  return "tune";
}

function getIconBg(icon: string | undefined, name: string): string {
  if (icon && PRESET_ICONS[icon]) return PRESET_ICONS[icon];
  const fallback = getDefaultIcon(name);
  return PRESET_ICONS[fallback] || "bg-primary-container";
}

/** 根据背景色返回对应的前景文字颜色 */
function getIconTextClass(bgClass: string): string {
  if (bgClass.includes("secondary-container")) return "text-on-secondary-container";
  if (bgClass.includes("tertiary-container")) return "text-on-tertiary-container";
  if (bgClass.includes("error-container")) return "text-on-error-container";
  return "text-on-primary-container";
}

function renderConfigIcon(config: { name: string; icon?: string }) {
  const icon = config.icon || getDefaultIcon(config.name);
  const bgClass = getIconBg(config.icon, config.name);
  const textClass = getIconTextClass(bgClass);

  if (config.icon && config.icon.startsWith("http")) {
    return (
      <div className={`w-8 h-8 rounded-md ${bgClass} flex items-center justify-center overflow-hidden shadow-sm`}>
        <img src={config.icon} alt="" className="w-full h-full object-cover" />
      </div>
    );
  }

  return (
    <div className={`w-8 h-8 rounded-md ${bgClass} flex items-center justify-center shadow-sm`}>
      <Icon name={icon} className={`${textClass} text-[16px] leading-none relative top-[px]`} />
    </div>
  );
}

function SettingsModal({
  open,
  activeTab,
  onTabChange,
  onClose,
  configs,
  showToast,
  themeMode,
  onThemeModeChange,
  monitors,
  monitorNames,
  onRenameMonitor,
  onShowAbout,
  onApiEnvChanged,
  cloudSyncEnabled,
  session,
  authPending,
  onOpenLogin,
  onCloudRestored,
}: SettingsModalProps) {
  /** 显示器命名的本地草稿（失焦/回车才提交到父级），键同 monitorNames */
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<AppSettings>({
    close_to_tray: null,
    close_prompted: false,
    autostart: false,
    autostart_silent: true,
    shortcut_notification: true,
    tray_presets: [],
    shortcuts: [],
    process_watcher_enabled: true,
    process_notification: true,
    process_rules: [],
  });
  const [processes, setProcesses] = useState<RunningProcess[]>([]);
  const [showProcessPicker, setShowProcessPicker] = useState(false);
  const [newRuleProcessName, setNewRuleProcessName] = useState("");
  const [newRuleConfigName, setNewRuleConfigName] = useState("");
  const [processSearchQuery, setProcessSearchQuery] = useState("");
  /** 接口环境（仅开发构建显示开发设置区块） */
  const [runtimeEnv, setRuntimeEnv] = useState<RuntimeEnv>(() => serverEnv());
  const [switchingEnv, setSwitchingEnv] = useState(false);

  const effectiveTab: SettingsTab =
    (activeTab === "cloud" && !cloudSyncEnabled) || (activeTab === "dev" && !runtimeEnv.isDev)
      ? "general"
      : activeTab;

  useEffect(() => {
    if (open && effectiveTab !== activeTab) {
      onTabChange(effectiveTab);
    }
  }, [open, effectiveTab, activeTab, onTabChange]);

  const cloudSyncActive =
    open && effectiveTab === "cloud" && cloudSyncEnabled && Boolean(session) && !authPending;

  const handleCloudRestored = useCallback(
    async (isCurrent: () => boolean) => {
      await onCloudRestored(isCurrent);
      if (!isCurrent()) return;
      try {
        const refreshed = await invoke<AppSettings>("get_app_settings");
        if (isCurrent()) setSettings(refreshed);
      } catch (err) {
        console.error("Failed to refresh settings after cloud restore:", err);
      }
    },
    [onCloudRestored],
  );

  const {
    state: cloudSyncState,
    controller: cloudSyncController,
    autoState: cloudAutoState,
    autoBusy: cloudAutoBusy,
    alignmentNotice: cloudAlignmentNotice,
    setAutoEnabled: setCloudAutoEnabled,
    setIncludeAutomation: setCloudIncludeAutomation,
  } = useCloudSync({
    open: cloudSyncActive,
    enabled: cloudSyncEnabled,
    onRestored: handleCloudRestored,
  });
  const cloudSyncBusy = cloudSyncState.busy || cloudAutoBusy;

  const formatShortcutDisplay = (shortcut: string) =>
    shortcut.replace(/CommandOrControl/g, "Ctrl").replace(/Control/g, "Ctrl");

  const runOrphanCleanup = async (isActive: () => boolean): Promise<boolean> => {
    try {
      const cleaned = await invoke<{
        settings: AppSettings;
        removedShortcuts: ShortcutBinding[];
        removedProcessRules: number;
        removedTrayPresets: number;
      }>("cleanup_orphan_bindings");
      if (!isActive()) return false;
      setSettings(cleaned.settings);
      if (cleaned.removedShortcuts.length > 0) {
        const labels = cleaned.removedShortcuts
          .map((item) => formatShortcutDisplay(item.shortcut))
          .join("、");
        showToast(
          "success",
          `已自动清理 ${cleaned.removedShortcuts.length} 条失效快捷键绑定（${labels}）`,
        );
      }
      return (
        cleaned.removedShortcuts.length > 0 ||
        cleaned.removedProcessRules > 0 ||
        cleaned.removedTrayPresets > 0
      );
    } catch (err) {
      console.error("Failed to cleanup orphan bindings:", err);
      if (!isActive()) return false;
      try {
        const result = await invoke<AppSettings>("get_app_settings");
        if (isActive()) setSettings(result);
      } catch (fallbackErr) {
        console.error("Fallback get_app_settings failed:", fallbackErr);
      }
      return false;
    }
  };

  const loadSettings = async () => {
    await runOrphanCleanup(() => true);
  };

  useEffect(() => {
    if (!open || cloudSyncBusy) return;
    let active = true;
    // 打开设置及切换页签时自动检测并清理孤儿绑定，防止失效绑定占用热键或阻塞云同步
    void runOrphanCleanup(() => active).then((cleanedAny) => {
      if (active && cleanedAny && effectiveTab === "cloud" && cloudSyncActive) {
        void cloudSyncController.refresh();
      }
    });
    return () => {
      active = false;
    };
  }, [open, effectiveTab]);

  // 每次打开设置时刷新运行时环境（isDev / 当前接口环境 / 生效地址）
  useEffect(() => {
    if (open) void initServerEnv().then(setRuntimeEnv);
  }, [open]);

  const handleApiEnvChange = async (env: ApiEnv) => {
    if (switchingEnv || env === runtimeEnv.apiEnv) return;
    setSwitchingEnv(true);
    try {
      const next = await switchApiEnv(env);
      setRuntimeEnv(next);
      onApiEnvChanged?.();
      showToast(
        "success",
        next.apiEnv === "staging"
          ? "已切换到预发接口（功能开关与市场立即生效，公告/更新检查重启后生效）"
          : "已切换到线上接口",
      );
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingEnv(false);
    }
  };

  const saveSettings = async (newSettings: AppSettings) => {
    setSettings(newSettings);
    try {
      await invoke("save_app_settings", { settings: newSettings });
    } catch (err) {
      console.error("Failed to save settings:", err);
      showToast("error", "保存设置失败");
    }
  };

  const handleCloseToTrayChange = (value: string) => {
    // "" → null（未设置）, "true" → 最小化到托盘, "false" → 直接关闭
    const closeToTray = value === "" ? null : value === "true";
    saveSettings({
      ...settings,
      close_to_tray: closeToTray,
      close_prompted: closeToTray !== null,
    });
  };

  const handleToggleAutostart = async () => {
    const newValue = !settings.autostart;
    try {
      if (newValue) {
        await invoke("enable_autostart");
      } else {
        await invoke("disable_autostart");
      }
      saveSettings({ ...settings, autostart: newValue });
      showToast("success", newValue ? "已启用开机自启" : "已禁用开机自启");
    } catch (err) {
      console.error("Failed to toggle autostart:", err);
      showToast("error", `操作失败：${err}`);
    }
  };

  const handleAutostartSilentChange = async (silent: boolean) => {
    if (silent === settings.autostart_silent) return;
    const next = { ...settings, autostart_silent: silent };
    await saveSettings(next);
    if (!next.autostart) return;
    // 自启开着：覆盖注册计划任务，让新的启动参数（--silent / 无参数）立即生效
    try {
      await invoke("enable_autostart");
      showToast("success", silent ? "开机自启将静默进托盘" : "开机自启将显示主窗口");
    } catch (err) {
      console.error("Failed to re-register autostart task:", err);
      showToast("error", `应用自启方式失败：${err}`);
    }
  };

  const handleShortcutChange = async (configName: string, shortcut: string) => {
    try {
      await invoke("bind_shortcut", { shortcut, configName });
      // bind_shortcut 已在后端原子持久化并剔除孤儿绑定，直接同步后端最新设置，
      // 避免拿前端过期 settings 再次整包 save_app_settings 把旧孤儿写回磁盘。
      const latest = await invoke<AppSettings>("get_app_settings");
      setSettings(latest);
      const displayShortcut = formatShortcutDisplay(shortcut);
      showToast("success", `已绑定快捷键: ${displayShortcut}`);
    } catch (err) {
      console.error("Failed to bind shortcut:", err);
      // 处理 __default__ 的显示名称
      const errMsg = formatShortcutDisplay(String(err)).replace(/__default__/g, "恢复默认设置");
      showToast("error", `绑定失败: ${errMsg}`);
    }
  };

  const handleShortcutClear = async (configName: string) => {
    try {
      await invoke("unbind_shortcut", { configName });
      const latest = await invoke<AppSettings>("get_app_settings");
      setSettings(latest);
      showToast("success", "已清除快捷键");
    } catch (err) {
      console.error("Failed to unbind shortcut:", err);
      showToast("error", "清除失败");
    }
  };

  const handleToggleTrayPreset = async (configName: string) => {
    const presets = [...settings.tray_presets];
    const idx = presets.indexOf(configName);
    if (idx >= 0) {
      presets.splice(idx, 1);
    } else if (presets.length < 5) {
      presets.push(configName);
    } else {
      showToast("error", "最多选择 5 个托盘方案");
      return;
    }
    await saveSettings({ ...settings, tray_presets: presets });
    // 刷新托盘菜单
    try {
      await invoke("refresh_tray_menu");
    } catch (err) {
      console.error("Failed to refresh tray menu:", err);
    }
  };

  // 进程监听相关函数
  const loadRunningProcesses = async () => {
    try {
      const list = await invoke<RunningProcess[]>("get_running_processes");
      // 去重并按名称排序
      const unique = [...new Map(list.map(p => [p.name.toLowerCase(), p])).values()]
        .sort((a, b) => a.name.localeCompare(b.name));
      setProcesses(unique);
    } catch (err) {
      console.error("Failed to load running processes:", err);
      showToast("error", "获取进程列表失败");
    }
  };

  const handleToggleProcessWatcher = async () => {
    const newValue = !settings.process_watcher_enabled;
    try {
      await invoke("set_process_watcher_enabled", { enabled: newValue });
      saveSettings({ ...settings, process_watcher_enabled: newValue });
      showToast("success", newValue ? "已启用进程监听" : "已禁用进程监听");
    } catch (err) {
      console.error("Failed to toggle process watcher:", err);
      showToast("error", "操作失败");
    }
  };

  const handleAddProcessRule = async () => {
    if (!newRuleProcessName.trim()) {
      showToast("error", "请输入进程名");
      return;
    }
    if (!newRuleConfigName) {
      showToast("error", "请选择配置方案");
      return;
    }

    try {
      await invoke("add_process_rule", {
        rule: {
          id: crypto.randomUUID(),
          process_name: newRuleProcessName.trim(),
          config_name: newRuleConfigName,
          enabled: true,
          restore_on_exit: true,
        }
      });
      // 重新加载设置以获取最新规则
      await loadSettings();
      setNewRuleProcessName("");
      setNewRuleConfigName("");
      setShowProcessPicker(false);
      showToast("success", "规则添加成功");
    } catch (err) {
      console.error("Failed to add process rule:", err);
      const errorMsg = String(err);
      if (errorMsg.includes("进程名不能为空")) {
        showToast("error", "请输入进程名");
      } else if (errorMsg.includes("Config")) {
        showToast("error", "选择的配置方案不存在");
      } else if (errorMsg.includes("已存在规则")) {
        showToast("error", "该进程已有规则，请勿重复添加");
      } else {
        showToast("error", `添加失败: ${errorMsg}`);
      }
    }
  };

  const handleDeleteProcessRule = async (id: string) => {
    try {
      await invoke("delete_process_rule", { id });
      await loadSettings();
      showToast("success", "规则已删除");
    } catch (err) {
      console.error("Failed to delete process rule:", err);
      showToast("error", "删除失败");
    }
  };

  const handleToggleProcessRule = async (rule: ProcessRule) => {
    try {
      await invoke("update_process_rule", {
        rule: { ...rule, enabled: !rule.enabled }
      });
      await loadSettings();
    } catch (err) {
      console.error("Failed to toggle process rule:", err);
      showToast("error", "更新失败");
    }
  };

  const handleUpdateProcessRule = async (rule: ProcessRule) => {
    try {
      await invoke("update_process_rule", { rule });
      await loadSettings();
    } catch (err) {
      console.error("Failed to update process rule:", err);
      showToast("error", "更新失败");
    }
  };

  if (!open) return null;

  return (
    <div
      data-components="SettingsModal"
      className="fixed inset-0 z-[100] flex items-center justify-center"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-md transition-opacity duration-300"
        onClick={() => {
          if (!cloudSyncBusy) onClose();
        }}
      />

      {/* Modal Container - 900x650 glass panel */}
      <div
        data-name="settings-modal"
        className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[110] flex w-[900px] h-[650px] rounded-xl shadow-2xl overflow-hidden animate-[modal-spring-up_0.5s_cubic-bezier(0.2,0.8,0.2,1)_forwards] bg-surface-container/80 backdrop-blur-xl border border-outline-variant/20"
      >
        {/* Sidebar */}
        <div className="w-64 bg-surface-container-low/50 border-r border-outline-variant/20 flex flex-col gap-2 p-6">
          {NAV_ITEMS.filter((item) => {
            if (item.id === "cloud") return cloudSyncEnabled;
            if (item.id === "dev") return runtimeEnv.isDev;
            return true;
          }).map((item) => (
            <button
              key={item.id}
              data-name={`settings-tab-${item.id}`}
              disabled={cloudSyncBusy && item.id !== effectiveTab}
              onClick={() => {
                if (!cloudSyncBusy) onTabChange(item.id);
              }}
              className={`flex items-center gap-3 p-3 rounded-lg transition-all duration-200 font-title-sm text-title-sm active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${
                effectiveTab === item.id
                  ? "bg-primary/15 text-primary"
                  : "text-on-surface-variant hover:bg-surface-variant/40 hover:text-on-surface"
              }`}
            >
              <Icon
                name={item.icon}
                filled={effectiveTab === item.id}
              />
              <span>{item.label}</span>
            </button>
          ))}

          {/* 关于应用 - pushed to bottom */}
          <button
            disabled={cloudSyncBusy}
            onClick={() => {
              if (!cloudSyncBusy) onShowAbout();
            }}
            data-name="settings-about-button"
            className="flex items-center justify-between gap-2 p-3 rounded-lg transition-all duration-200 font-title-sm text-title-sm active:scale-95 mt-auto text-on-surface-variant hover:bg-surface-variant/40 hover:text-on-surface disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <span className="flex items-center gap-3 min-w-0">
              <Icon name="info" />
              <span>关于应用</span>
            </span>
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-on-surface-variant/65">
              v{__APP_VERSION__}
            </span>
          </button>
        </div>

        {/* Content Area */}
        <div className="flex-1 flex flex-col bg-surface/20 overflow-hidden">
          {/* Fixed Header */}
          <div className="flex justify-between items-start px-12 pt-12 pb-6 shrink-0 border-b border-outline-variant/20">
            <div>
              <h2 className="font-headline-md text-headline-md font-bold mb-1">
                {effectiveTab === "general" && "常规设置"}
                {effectiveTab === "shortcuts" && "快捷键绑定"}
                {effectiveTab === "display" && "显示设置"}
                {effectiveTab === "process" && "进程监听"}
                {effectiveTab === "cloud" && "云同步"}
                {effectiveTab === "dev" && "开发设置"}
              </h2>
              <p className="font-body-md text-body-md text-on-surface-variant">
                {effectiveTab === "general" && "管理 Filter Manage 的核心运行行为"}
                {effectiveTab === "shortcuts" && "为每个颜色方案绑定全局快捷键"}
                {effectiveTab === "display" && "管理显示器命名与托盘展示的方案"}
                {effectiveTab === "process" && "根据运行中的进程自动切换配色方案"}
                {effectiveTab === "cloud" && "将你的配色方案、ICC 文件与自动化规则保存到云端，换机重装随时恢复"}
                {effectiveTab === "dev" && "接口环境等开发者选项，仅开发构建可见"}
              </p>
            </div>
            <button
              disabled={cloudSyncBusy}
              title={cloudSyncBusy ? "同步进行中，请稍候" : "关闭设置"}
              onClick={() => {
                if (!cloudSyncBusy) onClose();
              }}
              className="w-8 h-8 flex items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface transition-colors duration-200 hover:bg-surface-variant/40 active:scale-90 disabled:opacity-40 disabled:cursor-not-allowed"
            >
                <Icon name="close" className="text-[20px]" />
            </button>
          </div>

          {/* Scrollable Content */}
          <div className="flex-1 overflow-y-auto px-12 pt-4 pb-6 custom-scrollbar">
            <div className="animate-[slide-fade-up_0.3s_cubic-bezier(0.16,1,0.3,1)_forwards]">

            {/* ===== 常规设置 ===== */}
            {effectiveTab === "general" && (
              <div className="space-y-6">
                {/* 界面外观 - Theme Switcher */}
                <div className="space-y-4">
                  <div className="flex items-center gap-2">
                    <Icon name="palette" className="text-primary text-[18px]" />
                    <h4 className="font-title-sm text-title-sm">界面外观</h4>
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <button
                      onClick={() => onThemeModeChange("light")}
                      className={`flex flex-col items-center justify-center gap-2 p-4 rounded-xl border transition-colors focus:outline-none ${
                        themeMode === "light"
                          ? "border-2 border-primary bg-primary/10"
                          : "border-outline-variant/30 bg-surface-container-high hover:bg-surface-bright"
                      }`}
                    >
                      <Icon name="light_mode" className={`text-[24px] ${themeMode === "light" ? "text-primary" : "text-on-surface-variant"}`} />
                      <span className={`font-label-sm text-label-sm ${themeMode === "light" ? "text-primary font-bold" : "text-on-surface-variant"}`}>
                        浅色模式
                      </span>
                    </button>
                    <button
                      onClick={() => onThemeModeChange("dark")}
                      className={`flex flex-col items-center justify-center gap-2 p-4 rounded-xl border transition-colors focus:outline-none ${
                        themeMode === "dark"
                          ? "border-2 border-primary bg-primary/10"
                          : "border-outline-variant/30 bg-surface-container-high hover:bg-surface-bright"
                      }`}
                    >
                      <Icon name="dark_mode" className={`text-[24px] ${themeMode === "dark" ? "text-primary" : "text-on-surface-variant"}`} />
                      <span className={`font-label-sm text-label-sm ${themeMode === "dark" ? "text-primary font-bold" : "text-on-surface-variant"}`}>
                        深色模式
                      </span>
                    </button>
                    <button
                      onClick={() => onThemeModeChange("system")}
                      className={`flex flex-col items-center justify-center gap-2 p-4 rounded-xl border transition-colors focus:outline-none ${
                        themeMode === "system"
                          ? "border-2 border-primary bg-primary/10"
                          : "border-outline-variant/30 bg-surface-container-high hover:bg-surface-bright"
                      }`}
                    >
                      <Icon name="settings_brightness" className={`text-[24px] ${themeMode === "system" ? "text-primary" : "text-on-surface-variant"}`} />
                      <span className={`font-label-sm text-label-sm ${themeMode === "system" ? "text-primary font-bold" : "text-on-surface-variant"}`}>
                        跟随系统
                      </span>
                    </button>
                  </div>
                </div>

                {/* Divider */}
                <div className="h-px bg-outline-variant/30 w-full" />

                {/* 关闭行为下拉框 */}
                <div className="flex items-center justify-between gap-6">
                  <div className="flex-1 min-w-0 space-y-1 text-left">
                    <h4 className="font-title-sm text-title-sm">
                      关闭行为
                    </h4>
                    <p className="font-label-sm text-label-sm leading-normal text-on-surface-variant">
                      {settings.close_to_tray === null
                        ? "首次关闭时将弹窗询问"
                        : settings.close_to_tray
                          ? "点击关闭按钮后应用将继续在后台运行"
                          : "关闭后将直接退出应用"}
                    </p>
                  </div>
                  <div className="relative shrink-0">
                    <select
                      value={settings.close_to_tray === null ? "" : String(settings.close_to_tray)}
                      onChange={(e) => handleCloseToTrayChange(e.target.value)}
                      className="appearance-none bg-surface-container-highest/60 border border-outline-variant/40 text-on-surface font-label-md text-label-md rounded-lg px-3 py-1.5 pr-8 cursor-pointer hover:border-primary/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 transition-all duration-200"
                    >
                      <option value="">未设置</option>
                      <option value="true">系统托盘</option>
                      <option value="false">直接关闭</option>
                    </select>
                    <Icon name="expand_more" className="absolute right-1.5 top-1/2 -translate-y-1/2 text-on-surface-variant text-[18px] pointer-events-none" />
                  </div>
                </div>

                <div className="space-y-2">
                  <button
                    onClick={handleToggleAutostart}
                    className="w-full flex items-center justify-between gap-6 group cursor-pointer"
                  >
                    <div className="flex-1 min-w-0 space-y-1 text-left">
                      <h4 className="font-title-sm text-title-sm group-hover:text-primary transition-colors duration-200">
                        开机时自动启动
                      </h4>
                      <p className="font-label-sm text-label-sm leading-normal text-on-surface-variant">
                        在 Windows 启动时自动运行 Filter Manage
                      </p>
                    </div>
                    <Toggle checked={settings.autostart} onChange={handleToggleAutostart} />
                  </button>

                  {settings.autostart && (
                    <div className="flex items-center justify-between gap-6 ml-4 pl-5 py-1 border-l-2 border-outline-variant/30 animate-[slide-fade-up_0.3s_cubic-bezier(0.16,1,0.3,1)_forwards]">
                      <div className="flex-1 min-w-0 space-y-1 text-left">
                        <h4 className="font-label-md text-label-md">启动方式</h4>
                        <p className="font-label-sm text-label-sm leading-normal text-on-surface-variant">
                          静默托盘：开机只进系统托盘，不弹出主窗口
                          <br />
                          显示窗口：开机直接弹出主界面
                        </p>
                      </div>
                      <div className="flex items-center rounded-lg bg-surface-container-highest/60 p-[3px] shrink-0">
                        <button
                          onClick={() => handleAutostartSilentChange(true)}
                          className={`px-3.5 py-1.5 rounded-md font-label-md text-label-md whitespace-nowrap transition-all duration-200 active:scale-95 ${
                            settings.autostart_silent
                              ? "bg-primary/15 text-primary"
                              : "text-on-surface-variant hover:text-on-surface"
                          }`}
                        >
                          静默托盘
                        </button>
                        <button
                          onClick={() => handleAutostartSilentChange(false)}
                          className={`px-3.5 py-1.5 rounded-md font-label-md text-label-md whitespace-nowrap transition-all duration-200 active:scale-95 ${
                            settings.autostart_silent
                              ? "text-on-surface-variant hover:text-on-surface"
                              : "bg-primary/15 text-primary"
                          }`}
                        >
                          显示窗口
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Divider */}
                <div className="h-px bg-outline-variant/30 w-full" />

                {/* 通知 */}
                <div className="space-y-5">
                  <h4 className="font-title-sm text-title-sm">通知</h4>
                  <div className="px-3 py-5 bg-surface-container-high/60 rounded-xl border border-outline-variant/20 transition-all duration-300 hover:bg-surface-container-high/80">
                    <button
                      onClick={() => saveSettings({ ...settings, shortcut_notification: !settings.shortcut_notification })}
                      className="w-full flex items-center gap-3 hover:bg-white/5 p-2 rounded-lg transition-colors duration-200 cursor-pointer"
                    >
                      <Icon name="notifications" className="text-primary" />
                      <span className="font-body-md text-body-md">切换方案时显示通知</span>
                      <div className="ml-auto">
                        <Toggle checked={settings.shortcut_notification} onChange={(v) => saveSettings({ ...settings, shortcut_notification: v })} />
                      </div>
                    </button>
                  </div>
                </div>

              </div>
            )}

            {/* ===== 快捷键 ===== */}
            {effectiveTab === "shortcuts" && (
              <div className="space-y-6">
                {/* 恢复默认快捷键 */}
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Icon name="restart_alt" className="text-primary text-[18px]" />
                    <h4 className="font-title-sm text-title-sm">系统快捷键</h4>
                  </div>
                  <div className="flex items-center justify-between p-5 bg-surface-container-high/60 rounded-xl border border-outline-variant/20 hover:bg-surface-container-high/80 transition-all duration-300">
                    <div className="space-y-1">
                      <span className="font-title-sm text-title-sm">恢复默认设置</span>
                      <p className="font-label-sm text-on-surface-variant">一键恢复所有设置到初始状态</p>
                    </div>
                    <div className="w-52">
                      <ShortcutInput
                        value={settings.shortcuts.find(s => s.config_name === "__default__")?.shortcut || ""}
                        onChange={(shortcut) => handleShortcutChange("__default__", shortcut)}
                        onClear={() => handleShortcutClear("__default__")}
                      />
                    </div>
                  </div>
                </div>

                {/* Divider */}
                <div className="h-px bg-outline-variant/30 w-full" />

                {/* 方案快捷键 */}
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Icon name="palette" className="text-primary text-[18px]" />
                    <h4 className="font-title-sm text-title-sm">方案快捷键</h4>
                  </div>
                  {configs.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-16 text-on-surface-variant/40">
                      <Icon name="keyboard" className="text-[48px] mb-4" />
                      <p className="font-body-md">暂无方案</p>
                      <p className="font-body-sm mt-1">请先在主界面保存颜色方案</p>
                    </div>
                  ) : (
                    configs.map((config) => {
                      const configName = config.name;
                      const binding = settings.shortcuts.find(s => s.config_name === configName);
                      return (
                        <div
                          key={configName}
                          className="flex items-center justify-between p-5 bg-surface-container-high/60 rounded-xl border border-outline-variant/20 hover:bg-surface-container-high/80 transition-all duration-300"
                        >
                          <div className="flex items-center gap-3">
                            {renderConfigIcon(config)}
                            <span className="font-title-sm text-title-sm">{configName}</span>
                          </div>
                          <div className="w-52">
                            <ShortcutInput
                              value={binding?.shortcut || ""}
                              onChange={(shortcut) => handleShortcutChange(configName, shortcut)}
                              onClear={() => handleShortcutClear(configName)}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* ===== 显示设置 ===== */}
            {effectiveTab === "display" && (
              <div className="space-y-6">
                {/* 显示器命名 */}
                <div className="space-y-3">
                  <div className="flex items-center gap-3">
                    <Icon name="edit" className="text-primary text-[18px]" />
                    <div className="space-y-0.5">
                      <h4 className="font-title-sm text-title-sm">显示器命名</h4>
                      <p className="font-label-sm text-label-sm text-on-surface-variant">
                        为顶部切换器的显示器起个好认的名字，留空恢复默认（保存在本机）
                      </p>
                    </div>
                  </div>
                  {monitors.length === 0 ? (
                    <p className="font-label-sm text-on-surface-variant/50 py-4 text-center">
                      未检测到显示器
                    </p>
                  ) : (
                    monitors.map((m) => {
                      const key = m.pnp_id || m.device_id;
                      const value = nameDrafts[key] ?? monitorNames[key] ?? "";
                      return (
                        <div
                          key={key}
                          className="flex items-center gap-3 p-4 rounded-xl bg-surface-container-high/60 border border-outline-variant/20"
                        >
                          <Icon name="monitor" className="text-on-surface-variant text-[20px] shrink-0" />
                          <div className="min-w-0 flex-1">
                            <p className="font-title-sm text-title-sm truncate">
                              {monitorNames[key] || m.name}
                            </p>
                            <p className="font-label-sm text-label-sm text-on-surface-variant truncate">
                              {m.name}
                            </p>
                          </div>
                          <input
                            data-name="monitor-name-input"
                            value={value}
                            placeholder={m.name}
                            onChange={(e) =>
                              setNameDrafts((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            onBlur={() => onRenameMonitor(key, value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") e.currentTarget.blur();
                            }}
                            className="w-40 shrink-0 px-md py-sm rounded-lg bg-surface-container-high border border-outline-variant/30 font-label-md text-label-md text-on-surface outline-none focus:border-primary/60 transition-colors"
                          />
                        </div>
                      );
                    })
                  )}
                </div>

                {/* 托盘快速方案 */}
                <div className="flex items-center justify-between">
                  <span className="font-body-md text-on-surface-variant">已选方案</span>
                  <span className="font-label-sm text-primary">{settings.tray_presets.length}/5</span>
                </div>

                {configs.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-16 text-on-surface-variant/40">
                    <Icon name="monitor" className="text-[48px] mb-4" />
                    <p className="font-body-md">暂无方案</p>
                    <p className="font-body-sm mt-1">请先在主界面保存颜色方案</p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-3">
                      {configs.map((config) => {
                        const configName = config.name;
                        const isSelected = settings.tray_presets.includes(configName);
                        return (
                          <div
                            key={configName}
                            onClick={() => handleToggleTrayPreset(configName)}
                            className={`flex items-center gap-3 p-4 rounded-xl cursor-pointer transition-all duration-200 active:scale-[0.98] ${
                              isSelected
                                ? "bg-primary/15 border border-primary/30"
                                : "bg-surface-container-high/60 border border-outline-variant/20 hover:bg-surface-container-high/80"
                            }`}
                          >
                            <div
                              className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-colors duration-200 ${
                                isSelected ? "bg-primary border-primary" : "border-outline-variant"
                              }`}
                            >
                              {isSelected && (
                                <Icon name="check" className="text-[14px] text-on-primary" />
                              )}
                            </div>
                            {renderConfigIcon(config)}
                            <span className="font-title-sm text-title-sm">{configName}</span>
                          </div>
                        );
                      })}
                    </div>
                    <p className="font-label-sm text-on-surface-variant/50 mt-2">
                      选择在系统托盘菜单中展示的方案（最多5个）。不选择则默认展示前5个。
                    </p>
                  </>
                )}
              </div>
            )}

            {/* ===== 进程监听 ===== */}
            {effectiveTab === "process" && (
              <div className="space-y-6">
                {/* 总开关 */}
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Icon name="monitoring" className="text-primary text-[18px]" />
                    <div className="space-y-0.5">
                      <h4 className="font-title-sm text-title-sm">进程监听</h4>
                      <p className="font-label-sm text-label-sm text-on-surface-variant">
                        当指定进程运行时自动切换配色方案
                      </p>
                    </div>
                  </div>
                  <Toggle checked={settings.process_watcher_enabled} onChange={handleToggleProcessWatcher} />
                </div>

                {/* 通知开关 */}
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Icon name="notifications" className="text-primary text-[18px]" />
                    <div className="space-y-0.5">
                      <h4 className="font-title-sm text-title-sm">切换通知</h4>
                      <p className="font-label-sm text-label-sm text-on-surface-variant">
                        自动切换配色方案时弹出 Toast 提示
                      </p>
                    </div>
                  </div>
                  <Toggle checked={settings.process_notification} onChange={(v) => saveSettings({ ...settings, process_notification: v })} />
                </div>

                {/* Divider */}
                <div className="h-px bg-outline-variant/30 w-full" />

                {/* 规则列表区域 — 跟随总开关状态 */}
                <div className={`space-y-3 transition-opacity duration-300 ${settings.process_watcher_enabled ? "opacity-100" : "opacity-40 pointer-events-none"}`}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Icon name="rule" className="text-primary text-[18px]" />
                      <h4 className="font-title-sm text-title-sm">监听规则</h4>
                      <div className="group relative flex items-center">
                        <Icon name="help" className="text-[16px] text-on-surface-variant/40 cursor-help hover:text-on-surface-variant/70 transition-colors leading-none relative -top-px" />
                        <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 w-[240px] px-3 py-2.5 rounded-lg bg-surface-container-highest text-on-surface text-[12px] leading-relaxed opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 pointer-events-none shadow-lg border border-outline-variant/20 z-50">
                          规则按列表顺序匹配，第一个命中的生效。当指定进程运行时，自动切换到绑定的配色方案。进程退出后可选择是否恢复默认方案。
                          <div className="absolute left-1/2 -translate-x-1/2 top-full w-2 h-2 bg-surface-container-highest rotate-45 -mt-1 border-r border-b border-outline-variant/20" />
                        </div>
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        setShowProcessPicker(true);
                        setProcessSearchQuery("");
                        loadRunningProcesses();
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-primary/15 text-primary rounded-lg hover:bg-primary/25 transition-colors duration-200 active:scale-95"
                    >
                      <Icon name="add" className="text-[16px]" />
                      <span className="font-label-md text-label-md">添加规则</span>
                    </button>
                  </div>

                  {settings.process_rules.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-12 text-on-surface-variant/40">
                      <Icon name="terminal" className="text-[48px] mb-4" />
                      <p className="font-body-md">暂无监听规则</p>
                      <p className="font-body-sm mt-1">添加规则后，当指定进程运行时自动切换配色方案</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                       {settings.process_rules.map((rule, index) => (
                        <div
                          key={rule.id}
                          className={`group relative rounded-xl border transition-all duration-200 ${
                            rule.enabled
                              ? "bg-surface-container-high/60 border-outline-variant/20 hover:bg-surface-container-high/80"
                              : "bg-surface-container-high/25 border-outline-variant/10"
                          }`}
                        >
                          {/* Row 1: 优先级 + Toggle + 进程名 + 方案标签 + 删除 */}
                          <div className="flex items-center gap-3 px-4 py-3">
                            {/* 优先级徽章 */}
                            <div className={`w-6 h-6 rounded-md flex items-center justify-center text-[11px] font-bold shrink-0 ${
                              index === 0
                                ? "bg-primary/20 text-primary"
                                : "bg-surface-container-highest/60 text-on-surface-variant/60"
                            }`}>
                              {index + 1}
                            </div>

                            <Toggle size="sm" checked={rule.enabled} onChange={() => handleToggleProcessRule(rule)} />

                            {/* 进程名 */}
                            <span className={`font-mono text-[14px] font-medium flex-1 min-w-0 truncate ${rule.enabled ? "text-on-surface" : "text-on-surface-variant/50"}`}>
                              {rule.process_name}
                            </span>

                            {/* 方案标签 */}
                            <span className={`text-[13px] font-semibold px-2.5 py-1 rounded-lg shrink-0 ${
                              rule.enabled
                                ? "bg-primary/10 text-primary"
                                : "bg-surface-container-highest/40 text-on-surface-variant/50"
                            }`}>
                              {rule.config_name}
                            </span>

                            {/* 删除 */}
                            <button
                              onClick={() => handleDeleteProcessRule(rule.id)}
                              className="w-7 h-7 flex items-center justify-center rounded-lg text-on-surface-variant/40 hover:text-error hover:bg-error/10 transition-all duration-200 active:scale-90 shrink-0"
                            >
                              <Icon name="delete" className="text-[18px]" />
                            </button>
                          </div>

                          {/* Row 2: 方案下拉（左）+ 退出时恢复（右） */}
                          <div className="flex items-center justify-between px-4 pb-3 pt-0">
                            {/* 方案切换下拉 */}
                            <div className="flex items-center gap-2">
                              <div className="relative">
                                <select
                                  value={rule.config_name}
                                  onChange={(e) => handleUpdateProcessRule({ ...rule, config_name: e.target.value })}
                                  className="appearance-none bg-surface-container-highest/40 border border-outline-variant/30 text-on-surface-variant text-[13px] font-normal rounded-lg px-2.5 py-1 pr-7 cursor-pointer hover:border-primary/40 hover:text-on-surface focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 transition-all duration-200"
                                >
                                  {configs.map((config) => (
                                    <option key={config.name} value={config.name}>
                                      {config.name}
                                    </option>
                                  ))}
                                </select>
                                <Icon name="expand_more" className="absolute right-1 top-1/2 -translate-y-1/2 text-on-surface-variant/50 text-[16px] pointer-events-none" />
                              </div>
                              <span className="text-[12px] text-on-surface-variant/60">可切换</span>
                            </div>

                            {/* 退出时恢复 */}
                            <div className="flex items-center gap-2">
                              <span className="text-[12px] text-on-surface-variant/60">退出时恢复</span>
                              <TextSwitch
                                checked={rule.restore_on_exit}
                                onChange={(v) => handleUpdateProcessRule({ ...rule, restore_on_exit: v })}
                                checkedLabel="是"
                                uncheckedLabel="否"
                              />
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                </div>
              </div>
            )}

            {/* ===== 云同步 ===== */}
            {effectiveTab === "cloud" && cloudSyncEnabled && (
              <CloudSyncPanel
                session={session}
                authPending={authPending}
                state={cloudSyncState}
                controller={cloudSyncController}
                autoState={cloudAutoState}
                autoBusy={cloudAutoBusy}
                alignmentNotice={cloudAlignmentNotice}
                onToggleAutoSync={(checked) => void setCloudAutoEnabled(checked)}
                onToggleIncludeAutomation={(checked) => void setCloudIncludeAutomation(checked)}
                onOpenLogin={onOpenLogin}
              />
            )}

            {/* ===== 开发设置（仅开发构建显示此页签） ===== */}
            {effectiveTab === "dev" && runtimeEnv.isDev && (
              <div className="space-y-6">
                <div className="flex items-center justify-between gap-6 p-5 bg-surface-container-high/60 rounded-xl border border-outline-variant/20 transition-all duration-300 hover:bg-surface-container-high/80">
                  <div className="flex-1 min-w-0 space-y-1 text-left">
                    <h4 className="font-title-sm text-title-sm">接口环境</h4>
                    <p className="font-label-sm text-label-sm leading-normal text-on-surface-variant">
                      当前：{runtimeEnv.apiHosts.join(" / ") || "线上接口"}
                      <br />
                      功能开关与方案分享立即生效，公告与更新检查重启后生效。
                      <br />
                      仅开发构建可用，正式版固定使用线上接口。
                    </p>
                  </div>
                  <div className="flex items-center rounded-lg bg-surface-container-highest/60 p-[3px] shrink-0">
                    <button
                      onClick={() => void handleApiEnvChange("production")}
                      disabled={switchingEnv}
                      className={`px-3.5 py-1.5 rounded-md font-label-md text-label-md whitespace-nowrap transition-all duration-200 active:scale-95 disabled:opacity-40 ${
                        runtimeEnv.apiEnv === "production"
                          ? "bg-primary/15 text-primary"
                          : "text-on-surface-variant hover:text-on-surface"
                      }`}
                    >
                      线上
                    </button>
                    <button
                      onClick={() => void handleApiEnvChange("staging")}
                      disabled={switchingEnv}
                      className={`px-3.5 py-1.5 rounded-md font-label-md text-label-md whitespace-nowrap transition-all duration-200 active:scale-95 disabled:opacity-40 ${
                        runtimeEnv.apiEnv === "staging"
                          ? "bg-primary/15 text-primary"
                          : "text-on-surface-variant hover:text-on-surface"
                      }`}
                    >
                      预发
                    </button>
                  </div>
                </div>
              </div>
            )}
            </div>
          </div>

          {effectiveTab === "cloud" && cloudSyncEnabled && session && !authPending ? (
            <CloudSyncActions
              state={cloudSyncState}
              controller={cloudSyncController}
              autoState={cloudAutoState}
              autoBusy={cloudAutoBusy}
            />
          ) : null}
        </div>
      </div>

      {/* 进程选择器弹窗 */}
      {showProcessPicker && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-md"
            onClick={() => setShowProcessPicker(false)}
          />
          <div className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[130] w-[500px] max-h-[600px] rounded-xl shadow-2xl overflow-hidden bg-surface-container/80 backdrop-blur-xl border border-outline-variant/20 flex flex-col">
            {/* Header */}
            <div className="flex justify-between items-center px-6 pt-6 pb-4 border-b border-outline-variant/20 shrink-0">
              <h3 className="font-headline-sm text-headline-sm font-bold">添加进程规则</h3>
              <button
                onClick={() => setShowProcessPicker(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface transition-colors duration-200 hover:bg-surface-variant/40 active:scale-90"
              >
              <Icon name="close" className="text-[20px]" />
              </button>
            </div>

            {/* Content */}
            <div className="p-6 space-y-4 flex-1 overflow-y-auto">
              {/* 进程名输入 */}
              <div className="space-y-2">
                <label className="font-label-md text-label-md text-on-surface">进程名</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newRuleProcessName}
                    onChange={(e) => setNewRuleProcessName(e.target.value)}
                    placeholder="例如: chrome.exe"
                    className="flex-1 bg-surface-container-highest/60 border border-outline-variant/40 text-on-surface font-body-md text-body-md rounded-lg px-3 py-2 placeholder:text-on-surface-variant/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 transition-all duration-200"
                  />
                </div>
              </div>

              {/* 配置方案选择 */}
              <div className="space-y-2">
                <label className="font-label-md text-label-md text-on-surface">配置方案</label>
                <div className="relative">
                  <select
                    value={newRuleConfigName}
                    onChange={(e) => setNewRuleConfigName(e.target.value)}
                    className="w-full appearance-none bg-surface-container-highest/60 border border-outline-variant/40 text-on-surface font-body-md text-body-md rounded-lg px-3 py-2 pr-8 cursor-pointer hover:border-primary/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 transition-all duration-200"
                  >
                    <option value="">请选择配置方案</option>
                    {configs.map((config) => (
                      <option key={config.name} value={config.name}>
                        {config.name}
                      </option>
                    ))}
                  </select>
                  <Icon name="expand_more" className="absolute right-1.5 top-1/2 -translate-y-1/2 text-on-surface-variant text-[18px] pointer-events-none" />
                </div>
              </div>

              {/* 运行中进程列表 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-label-md text-label-md text-on-surface">运行中进程</label>
                  <button
                    onClick={loadRunningProcesses}
                    className="flex items-center gap-1 px-2 py-1 text-primary hover:bg-primary/10 rounded transition-colors duration-200"
                  >
                    <Icon name="refresh" className="text-[16px]" />
                    <span className="font-label-sm text-label-sm">刷新</span>
                  </button>
                </div>
                {/* 搜索框 */}
                <div className="relative">
                  <Icon name="search" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-on-surface-variant/50 text-[18px] pointer-events-none" />
                  <input
                    type="text"
                    value={processSearchQuery}
                    onChange={(e) => setProcessSearchQuery(e.target.value)}
                    placeholder="搜索进程名..."
                    className="w-full bg-surface-container-highest/60 border border-outline-variant/40 text-on-surface font-body-md text-body-md rounded-lg pl-9 pr-3 py-2 placeholder:text-on-surface-variant/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 transition-all duration-200"
                  />
                </div>
                <div className="max-h-56 overflow-y-auto space-y-1 bg-surface-container-highest/30 rounded-xl p-1.5 custom-scrollbar">
                  {processes.length === 0 ? (
                    <div className="text-center py-4 text-on-surface-variant/50">
                      <span className="font-body-sm">点击"刷新"获取进程列表</span>
                    </div>
                  ) : (
                    (() => {
                      const filtered = processSearchQuery.trim()
                        ? processes.filter(p => p.name.toLowerCase().includes(processSearchQuery.trim().toLowerCase()))
                        : processes;
                      return filtered.length === 0 ? (
                        <div className="text-center py-4 text-on-surface-variant/50">
                          <span className="font-body-sm">未找到匹配的进程</span>
                        </div>
                      ) : (
                         filtered.map((p) => (
                          <button
                            key={p.name}
                            onClick={() => setNewRuleProcessName(p.name)}
                            className={`w-full text-left px-3 py-2.5 rounded-xl transition-all duration-200 active:scale-[0.98] flex items-center gap-3 ${
                              newRuleProcessName === p.name
                                ? "bg-primary/15 border border-primary/30 shadow-sm shadow-primary/5"
                                : "border border-transparent hover:bg-surface-variant/40 text-on-surface"
                            }`}
                          >
                            {/* 进程图标 */}
                            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 overflow-hidden ${
                              newRuleProcessName === p.name ? "bg-primary/10" : "bg-surface-container-highest/40"
                            }`}>
                              {p.icon ? (
                                <img src={p.icon} alt="" className="w-5 h-5 object-contain" />
                              ) : (
                                <Icon name="terminal" className={`text-[18px] ${
                                  newRuleProcessName === p.name ? "text-primary" : "text-on-surface-variant/40"
                                }`} />
                              )}
                            </div>

                            {/* 进程信息 */}
                            <div className="flex-1 min-w-0">
                              <span className={`font-mono text-sm block truncate ${
                                newRuleProcessName === p.name ? "text-primary font-medium" : "text-on-surface"
                              }`}>
                                {p.name}
                              </span>
                              <span className="font-mono text-[11px] text-on-surface-variant/40 block">
                                PID {p.pid}
                              </span>
                            </div>

                            {/* 选中标记 */}
                            {newRuleProcessName === p.name && (
                              <Icon name="check_circle" className="text-[18px] text-primary shrink-0" />
                            )}
                          </button>
                        ))
                      );
                    })()
                  )}
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="flex justify-end gap-3 px-6 py-4 border-t border-outline-variant/20 shrink-0">
              <button
                onClick={() => setShowProcessPicker(false)}
                className="px-4 py-2 font-label-md text-label-md text-on-surface-variant hover:text-on-surface hover:bg-surface-variant/40 rounded-lg transition-colors duration-200 active:scale-95"
              >
                取消
              </button>
              <button
                onClick={handleAddProcessRule}
                className="px-4 py-2 font-label-md text-label-md bg-primary text-on-primary rounded-lg hover:bg-primary/90 transition-colors duration-200 active:scale-95"
              >
                添加规则
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default SettingsModal;
