import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "./lib/ipc";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { exit } from "@tauri-apps/plugin-process";
import ProfileList from "./components/ProfileList";
import ColorAdjuster from "./components/ColorAdjuster";
import DisplayColorMode from "./components/DisplayColorMode";
import PreviewImage from "./components/PreviewImage";
import DisplayResolution from "./components/DisplayResolution";
import ConfigManager from "./components/ConfigManager";
import SaveModal from "./components/SaveModal";
import UpdateModal from "./components/UpdateModal";
import AboutModal from "./components/AboutModal";
import DebugModeModal from "./components/DebugModeModal";
import SettingsModal, { type SettingsTab } from "./components/SettingsModal";
import ClosePromptModal from "./components/ClosePromptModal";
import ResolutionConfirmModal, {
  formatDisplayMode,
  type PendingResolutionConfirmation,
  type ResolutionConfirmationEvent,
} from "./components/ResolutionConfirmModal";
import AnnouncementBell from "./components/AnnouncementBell";
import AnnouncementModal from "./components/AnnouncementModal";
import SharePlanModal from "./components/SharePlanModal";
import ImportShareModal from "./components/ImportShareModal";
import IccEffectPreviewModal from "./components/IccEffectPreviewModal";
import AuthModal from "./components/AuthModal";
import AccountMenu from "./components/AccountMenu";
import MyInfoModal from "./components/MyInfoModal";
import CloudSyncNotice from "./components/CloudSyncNotice";
import HeaderNavTabs from "./components/HeaderNavTabs";
import PlanMarketView from "./components/planMarket/PlanMarketView";
import { Icon } from "./components/Icon";
import { useUpdater } from "./hooks/useUpdater";
import { useAnnouncements } from "./hooks/useAnnouncements";
import { useFeatureFlags } from "./hooks/useFeatureFlags";
import { useDisplayColorBackend } from "./hooks/useDisplayColorBackend";
import { useClientAuth } from "./hooks/useClientAuth";
import {
  FEATURE_PLAN_MARKET, FEATURE_PLAN_MARKET_PUBLISH,
  FEATURE_PLAN_SHARE, FEATURE_NVIDIA_COLOR_BACKEND, FEATURE_CLIENT_LOGIN,
  FEATURE_CLOUD_SYNC, isClientFeatureEnabled,
} from "./lib/featureFlags";
import {
  cloudSyncCheckRemote,
  cloudSyncGetAutoState,
  type AutoSyncState,
} from "./lib/cloudSync";
import { normalizeColorSettings, type DisplayColorApplyResult } from "./lib/displayColor";
import { parseShareSlug } from "./lib/share";
import { ensureEnvReady, serverEnv, subscribeServerEnv } from "./lib/serverEnv";
import {
  authErrorMessage, authLogout, authLifecycle, authOwner,
  isCancelledAuthError, type AuthSession,
} from "./lib/auth";
import { createAccountReauthenticationGuard, type AccountFormScope } from "./lib/accountSettings";
import { debugNote, setDebugRecording } from "./lib/debug";
import type { RgbScaleMode } from "./lib/rgbScale";

interface ColorConfig {
  name: string;
  icon?: string;
  brightness: number;
  contrast: number;
  gamma: number;
  digital_vibrance: number;
  rgb_r?: number;
  rgb_g?: number;
  rgb_b?: number;
  /** 目标分辨率 "宽x高"，null/undefined = 方案不调节分辨率 */
  resolution?: string | null;
  icc_profile: string | null;
}

interface DisplayMonitor {
  name: string;
  device_id: string;
  pnp_id: string;
  is_primary: boolean;
}

/** 数字振动能力探测结果（对应后端 `nvidia::DvcCapability`） */
interface DvcCapability {
  supported: boolean;
  /** 命中的后端："nvidia" | "amd"；不支持时为 null */
  vendor: string | null;
  /** 不支持时的原因，可直接展示给用户 */
  reason: string | null;
  driver_min: number;
  driver_max: number;
  default_ui_value: number;
}

interface AppSettings {
  close_to_tray: boolean | null;  // null=未选择，true=最小化到托盘，false=直接关闭
  close_prompted: boolean;
  autostart: boolean;
  autostart_silent: boolean;
  tray_presets: string[];
  shortcuts: { shortcut: string; config_name: string }[];
}

function App() {
  const [activeProfile, setActiveProfile] = useState<string>("Default");
  const [brightness, setBrightness] = useState(0);
  const [contrast, setContrast] = useState(0);
  const [gamma, setGamma] = useState(1.0);
  const [digitalVibrance, setDigitalVibrance] = useState(50);
  const [rgbR, setRgbR] = useState(0);
  const [rgbG, setRgbG] = useState(0);
  const [rgbB, setRgbB] = useState(0);
  const [rgbScaleMode, setRgbScaleMode] = useState<RgbScaleMode>(() => {
    const saved = localStorage.getItem("rgbScaleMode");
    if (saved === "nvidia" || saved === "zowie" || saved === "aoc") return saved;
    return "nvidia";
  });
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | undefined>();

  const [configs, setConfigs] = useState<ColorConfig[]>([]);
  const [selectedConfig, setSelectedConfig] = useState("");
  const [loading, setLoading] = useState(false);
  const [sliderWritePending, setSliderWritePending] = useState(false);
  const [profileWritePending, setProfileWritePending] = useState(false);
  const configApplyPending = useRef(false);
  const configApplySequence = useRef(0);
  const [toast, setToast] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [showSaveModal, setShowSaveModal] = useState(false);
  type ThemeMode = "light" | "dark" | "system";
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    return (localStorage.getItem("themeMode") as ThemeMode) || "dark";
  });
  const [systemDark, setSystemDark] = useState(() => {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const dark = themeMode === "system" ? systemDark : themeMode === "dark";
  const [showAboutModal, setShowAboutModal] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [iccEffectPreview, setIccEffectPreview] = useState<string | null>(null);
  const [iccEffectPreviewPath, setIccEffectPreviewPath] = useState<string | null>(null);
  const [iccEffectPreviewOpen, setIccEffectPreviewOpen] = useState(false);
  const [capturingIccPreview, setCapturingIccPreview] = useState(false);
  const [showClosePrompt, setShowClosePrompt] = useState(false);
  const [closePromptInitialTray, setClosePromptInitialTray] = useState<boolean | null>(null);
  const [resolutionConfirm, setResolutionConfirm] =
    useState<PendingResolutionConfirmation | null>(null);
  const [resolutionConfirmBusy, setResolutionConfirmBusy] = useState(false);
  // 调试模式：左上角图标 15 秒内连点 10 次触发（彩蛋入口），授权后记录操作与系统响应
  const [showDebugModal, setShowDebugModal] = useState(false);
  const [debugActive, setDebugActive] = useState(false);
  const [debugLogPath, setDebugLogPath] = useState<string | null>(null);
  const [lastReportPath, setLastReportPath] = useState<string | null>(null);
  /** 分享：待分享的方案名（null = 关闭）；importShareOpen 控制导入弹窗 */
  const [shareConfigName, setShareConfigName] = useState<string | null>(null);
  const [shareConfig, setShareConfig] = useState<ColorConfig | null>(null);
  const [importShareOpen, setImportShareOpen] = useState(false);
  /** 启动时从剪贴板检测到的分享 slug（null = 手动打开入口） */
  const [importShareSlug, setImportShareSlug] = useState<string | null>(null);
  const importedFromShareRef = useRef(false);
  /** 本会话已处理过（导入或忽略）的分享 slug：防止焦点检测反复打扰 */
  const handledShareSlugsRef = useRef(new Set<string>());
  const importShareOpenRef = useRef(false);
  importShareOpenRef.current = importShareOpen;
  const updater = useUpdater();
  const ann = useAnnouncements();
  const featureFlags = useFeatureFlags();
  const featureFlagsRef = useRef(featureFlags);
  featureFlagsRef.current = featureFlags;

  const clientDevEntry = import.meta.env.DEV || featureFlags.runtimeEnv?.isDev === true;
  const clientLoginEnabled = isClientFeatureEnabled(featureFlags.state.flags, FEATURE_CLIENT_LOGIN, clientDevEntry);
  const cloudSyncEnabled = clientLoginEnabled && isClientFeatureEnabled(featureFlags.state.flags, FEATURE_CLOUD_SYNC, clientDevEntry);
  const planMarketEnabled = featureFlags.isEnabled(FEATURE_PLAN_MARKET);
  const planMarketPublishEnabled = planMarketEnabled && featureFlags.isEnabled(FEATURE_PLAN_MARKET_PUBLISH);
  const [activeView, setActiveView] = useState<"tuner" | "market">("tuner");
  /** 方案广场懒挂载保活：首次点进后常驻，切回调色仅隐藏不卸载，避免重复刷接口 */
  const [marketEverOpened, setMarketEverOpened] = useState(false);
  useEffect(() => {
    if (!planMarketEnabled) {
      setActiveView("tuner");
      setMarketEverOpened(false);
    } else if (activeView === "market") {
      setMarketEverOpened(true);
    }
  }, [planMarketEnabled, activeView]);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const openAuthModal = useCallback(() => setShowAuthModal(true), []);
  const [showMyInfoModal, setShowMyInfoModal] = useState(false);
  const reauthentication = useRef(createAccountReauthenticationGuard());
  const [myInfoAfterLogin, setMyInfoAfterLogin] = useState<AccountFormScope | null>(null);
  const [iccRefreshKey, setIccRefreshKey] = useState(0);
  const [cloudAutoState, setCloudAutoState] = useState<AutoSyncState | null>(null);
  const { session, pending: authPending } = useClientAuth({
    enabled: clientLoginEnabled,
    onInvalidated: () => {
      reauthentication.current.cancel();
      setMyInfoAfterLogin(null);
      setShowMyInfoModal(false);
      setShowAuthModal(true);
      showToast("error", "登录状态已失效，请重新登录");
    },
    onError: (message) => showToast("error", message),
  });

  useEffect(() => {
    setShowMyInfoModal(false);
  }, [session?.account.id, session?.apiEnv]);

  // 登录后轻量检查云端差异并订阅云同步状态事件，供主界面右上角非阻塞通知卡片使用
  useEffect(() => {
    if (!cloudSyncEnabled || authPending || !session || session.apiEnv !== serverEnv().apiEnv) {
      setCloudAutoState(null);
      return;
    }
    let active = true;
    let unlisten: (() => void) | null = null;
    void listen<AutoSyncState>("cloud-sync-auto-state", (event) => {
      if (active) setCloudAutoState(event.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    void cloudSyncGetAutoState()
      .then((state) => {
        if (active) setCloudAutoState(state);
      })
      .catch(() => {});
    void cloudSyncCheckRemote().catch(() => {});
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [cloudSyncEnabled, authPending, session?.account.id, session?.apiEnv]);

  useEffect(() => {
    if (!myInfoAfterLogin || authPending || !session || session.apiEnv !== serverEnv().apiEnv ||
        session.apiEnv !== myInfoAfterLogin.apiEnv || session.account.id !== myInfoAfterLogin.accountId) return;
    setShowMyInfoModal(true);
    setMyInfoAfterLogin(null);
  }, [myInfoAfterLogin, session?.account.id, session?.apiEnv, authPending]);

  useEffect(() => {
    if (!clientLoginEnabled) { reauthentication.current.cancel(); setMyInfoAfterLogin(null); setShowAuthModal(false); setShowMyInfoModal(false); }
  }, [clientLoginEnabled]);

  useEffect(() => subscribeServerEnv(() => {
    reauthentication.current.cancel();
    setMyInfoAfterLogin(null);
    setShowAuthModal(false);
    setShowMyInfoModal(false);
  }), []);

  /** 手动打开导入弹窗：不带预填 slug */
  const openImportShare = useCallback(() => {
    importedFromShareRef.current = false;
    setImportShareSlug(null);
    setImportShareOpen(true);
  }, []);

  /**
   * 从一条链接/协议 URL 打开导入弹窗。
   * force = true 时跳过抑制检查（落地页按钮、协议唤起都是显式意图）。
   */
  const openShareFromUrl = useCallback((url: string, force: boolean) => {
    const slug = parseShareSlug(url);
    debugNote(`[share] 收到链接 ${url} (force=${force}, slug=${slug ?? "无"})`);
    if (!slug) return;
    if (!featureFlagsRef.current.isEnabled(FEATURE_PLAN_SHARE)) return;
    if (!force) {
      // 本会话已处理过（导入或忽略）→ 不再打扰
      if (handledShareSlugsRef.current.has(slug)) return;
      let dismissed: string[] = [];
      try {
        dismissed = JSON.parse(localStorage.getItem("dismissedShareSlugs") ?? "[]");
      } catch {
        /* localStorage 不可用就算了 */
      }
      if (Array.isArray(dismissed) && dismissed.includes(slug)) return;
    }
    importedFromShareRef.current = false;
    setImportShareSlug(slug);
    setImportShareOpen(true);
  }, []);

  /** 读取剪贴板，是分享链接就弹导入窗（启动与窗口聚焦共用） */
  const checkClipboardForShare = useCallback(() => {
    if (importShareOpenRef.current) return;
    if (!featureFlagsRef.current.isEnabled(FEATURE_PLAN_SHARE)) return;
    void (async () => {
      try {
        // 先等接口环境就绪，否则会用线上兜底值查询（明明切了预发却请求线上的竞态）
        await ensureEnvReady();
        const text = await invoke<string>("read_clipboard_text");
        openShareFromUrl(text, false);
      } catch {
        // 剪贴板没有文本或放的是文件等其他格式：静默
      }
    })();
  }, [openShareFromUrl]);

  // 启动后 600ms 检测一次剪贴板
  useEffect(() => {
    const timer = window.setTimeout(() => checkClipboardForShare(), 600);
    return () => window.clearTimeout(timer);
  }, [checkClipboardForShare]);

  // 窗口获得焦点时再检测一次：客户端开着的时候复制链接切回来也能弹
  const lastClipboardCheckRef = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastClipboardCheckRef.current < 2000) return;
      lastClipboardCheckRef.current = now;
      checkClipboardForShare();
    };
    window.addEventListener("focus", onFocus);
    const onVisibility = () => {
      if (!document.hidden) onFocus();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [checkClipboardForShare]);

  // 协议唤起（热启动）：单实例回调转发的 filter-manage:// 链接
  useEffect(() => {
    const unlisten = listen<string>("share-deep-link", (event) => {
      openShareFromUrl(event.payload, true);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [openShareFromUrl]);

  // 协议唤起（冷启动）：setup 阶段暂存的链接，前端挂载后取走
  useEffect(() => {
    void (async () => {
      try {
        const url = await invoke<string | null>("get_pending_share_url");
        if (url) openShareFromUrl(url, true);
      } catch {
        /* 没有待处理的链接 */
      }
    })();
  }, [openShareFromUrl]);

  const [baseline, setBaseline] = useState({
    brightness: 0,
    contrast: 0,
    gamma: 1.0,
    digitalVibrance: 50,
    rgbR: 0,
    rgbG: 0,
    rgbB: 0,
    iccProfile: "Default",
    /** 分辨率基线：最近一次采纳点（启动/加载方案/切显示器）的实际模式 "宽x高@Hz" */
    resolution: null as string | null,
    /** 保存范围基线：上次保存/加载时"是否把分辨率写入方案" */
    includeResolution: false,
  });
  /**
   * 保存范围开关：是否把当前分辨率和刷新率写入方案。
   * 新建方案默认关闭；加载含 resolution 的已有方案时开启（见 handleApply / syncUiFromAppliedConfig）。
   * 关闭时保存不写入目标模式，且不自动改动已有方案的 JSON——只有用户保存/更新时才落盘。
   */
  const [includeResolution, setIncludeResolution] = useState(false);
  /**
   * 保存范围控件是否对用户可见。
   *
   * 分辨率卡片（分辨率功能入口）目前没有独立远程开关，始终渲染 → 控件可见。
   * 但保存路径必须按"控件可见性"收敛：一旦未来入口被远程开关隐藏
   * （用 featureFlags.isEnabled(<key>) 包住 DisplayResolution 即可），
   * 把这里改成对应的 isEnabled 判断——不可见时更新已有方案保留原 resolution
   * 字段、新建方案不携带分辨率，绝不因控件不可见而静默清空用户的方案字段。
   */
  const resolutionSaveControlVisible = true;
  /** 方案区域的部分成功/失败说明（role="status"）；null = 不显示。每次应用前清空，不积累 */
  const [presetStatusNote, setPresetStatusNote] = useState<string | null>(null);
  const [monitors, setMonitors] = useState<DisplayMonitor[]>([]);
  const [dvcCap, setDvcCap] = useState<DvcCapability | null>(null);
  /** 显示器自定义命名：键取稳定标识（pnp_id 优先，空则 device_id），存本机 localStorage */
  const [monitorNames, setMonitorNames] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("monitorNames") || "{}");
    } catch {
      return {};
    }
  });
  /** 命名/编辑态变化时 +1，让顶部滑动指示器重新测量标签宽度 */
  const [monitorNameRev, setMonitorNameRev] = useState(0);
  /** 正在内联重命名的显示器标签键 */
  const [editingMonitorKey, setEditingMonitorKey] = useState<string | null>(null);

  const setMonitorName = (key: string, name: string) => {
    const trimmed = name.trim();
    setMonitorNames((prev) => {
      const next = { ...prev };
      if (trimmed) next[key] = trimmed;
      else delete next[key];
      localStorage.setItem("monitorNames", JSON.stringify(next));
      return next;
    });
    setMonitorNameRev((r) => r + 1);
  };
  const getMonitorDisplayName = (m: DisplayMonitor) =>
    monitorNames[m.pnp_id || m.device_id] || m.name;
  const activeMonitor = monitors.find((m) => m.device_id === selectedDeviceId);
  /** 当前选中显示器的实际分辨率 "宽x高"，由 DisplayResolution 卡片上报；保存方案时写入 */
  const [currentResolution, setCurrentResolution] = useState<string | null>(null);
  /** 变化时让 DisplayResolution 重拉模式（托盘/快捷键/进程监听应用方案后同步真实状态） */
  const [resRefreshKey, setResRefreshKey] = useState(0);
  const nvidiaColorEnabled = featureFlags.isEnabled(FEATURE_NVIDIA_COLOR_BACKEND);
  const displayColor = useDisplayColorBackend(nvidiaColorEnabled, selectedDeviceId, resRefreshKey);
  const colorActionBusy = loading || sliderWritePending || profileWritePending || displayColor.switching;
  const emergencyColorRecovery = !nvidiaColorEnabled && displayColor.status?.active_backend === "nvidia";
  /** 分辨率基线采纳开关：置 true 后，卡片上报的下一个实际模式写入 baseline.resolution
   *  （启动、应用方案、切显示器时置位），其余上报只更新当前值参与脏判断 */
  const awaitResBaselineRef = useRef(true);
  const handleCurrentResolutionReport = (res: string | null) => {
    setCurrentResolution(res);
    if (awaitResBaselineRef.current) {
      awaitResBaselineRef.current = false;
      setBaseline((prev) =>
        prev.resolution === res ? prev : { ...prev, resolution: res }
      );
    }
  };
  const monitorRefs = useRef<(HTMLElement | null)[]>([]);
  const logoClicksRef = useRef({ count: 0, first: 0 });
  const [indicator, setIndicator] = useState({ left: 0, width: 0 });

  const hasChanges =
    brightness !== baseline.brightness ||
    contrast !== baseline.contrast ||
    gamma !== baseline.gamma ||
    digitalVibrance !== baseline.digitalVibrance ||
    rgbR !== baseline.rgbR ||
    rgbG !== baseline.rgbG ||
    rgbB !== baseline.rgbB ||
    activeProfile !== baseline.iccProfile ||
    // 保存范围开关变化本身参与脏判断
    includeResolution !== baseline.includeResolution ||
    // 仅在开关开启（保存会写入分辨率）时，实际模式变化才计为分辨率变更
    (includeResolution && currentResolution !== baseline.resolution);

  const handleRgbScaleModeChange = (mode: RgbScaleMode) => {
    setRgbScaleMode(mode);
    localStorage.setItem("rgbScaleMode", mode);
  };

  // 监听系统主题变化
  useEffect(() => {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  // 应用主题到 DOM
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("themeMode", themeMode);
  }, [dark, themeMode]);

  // 更新滑动指示器位置
  useEffect(() => {
    if (activeView !== "tuner") return;
    const sync = () => {
      const idx = monitors.findIndex((m) => m.device_id === selectedDeviceId);
      const btn = monitorRefs.current[idx];
      if (btn) {
        setIndicator({ left: btn.offsetLeft, width: btn.offsetWidth });
      }
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [selectedDeviceId, monitors, monitorNameRev, editingMonitorKey, activeView]);

  useEffect(() => {
    if (!import.meta.env.DEV) {
      const handler = (e: Event) => e.preventDefault();
      document.addEventListener("contextmenu", handler);
      return () => document.removeEventListener("contextmenu", handler);
    }
  }, []);

  // 监听窗口关闭事件
  useEffect(() => {
    const unlisten = getCurrentWindow().onCloseRequested(async (event) => {
      console.log("[App] CloseRequested event received");
      try {
        const settings = await invoke<AppSettings>("get_app_settings");
        console.log("[App] settings:", settings);

        if (settings.close_to_tray === true) {
          // 已设置为最小化到托盘 → 直接隐藏
          console.log("[App] close_to_tray=true, hiding window");
          event.preventDefault();
          await getCurrentWindow().hide();
          return;
        }
        if (settings.close_to_tray === false) {
          // 已设置为直接关闭 → 显式退出应用。
          //
          // 不能靠"不 preventDefault 让它自然关闭"：Tauri 只要检测到前端注册了
          // close-requested 监听器就会自己 prevent_close，再由 JS 包装层调
          // window.destroy()。而 capabilities 里没有 core:window:allow-destroy
          // （只加了 allow-hide），destroy 会被权限系统拒绝，窗口纹丝不动。
          // 走 process 插件的 exit()，和弹窗里选"直接退出"完全一致。
          console.log("[App] close_to_tray=false, exiting");
          event.preventDefault();
          await exit(0);
          return;
        }

        // close_to_tray === null → 未设置，弹窗询问
        console.log("[App] close_to_tray=null, showing prompt");
        event.preventDefault();
        setClosePromptInitialTray(null);
        setShowClosePrompt(true);
      } catch (err) {
        console.error("Failed to get settings:", err);
        event.preventDefault();
        setClosePromptInitialTray(null);
        setShowClosePrompt(true);
      }
    });
    return () => { unlisten.then(fn => fn()); };
  }, []);

  // 将已应用的方案同步到快速方案勾选 / 滑块（托盘、快捷键、进程监听共用）
  const syncUiFromAppliedConfig = useCallback(async (configName: string) => {
    if (configName === "__default__") {
      try {
        const def = await invoke<ColorConfig | null>("load_default_config");
        if (def) {
          const rr = def.rgb_r ?? 0;
          const rg = def.rgb_g ?? 0;
          const rb = def.rgb_b ?? 0;
          setBrightness(def.brightness);
          setContrast(def.contrast);
          setGamma(def.gamma);
          setDigitalVibrance(def.digital_vibrance);
          setRgbR(rr);
          setRgbG(rg);
          setRgbB(rb);
          setActiveProfile(def.icc_profile || "Default");
          setSelectedConfig("");
          // 默认方案不携带分辨率：保存范围基线同步归位，避免只改 UI 不改基线
          setIncludeResolution(false);
          setBaseline((prev) => ({
            brightness: def.brightness,
            contrast: def.contrast,
            gamma: def.gamma,
            digitalVibrance: def.digital_vibrance,
            rgbR: rr,
            rgbG: rg,
            rgbB: rb,
            iccProfile: def.icc_profile || "Default",
            resolution: prev.resolution,
            includeResolution: false,
          }));
        }
        // 后台路径可能改了分辨率：卡片重拉真实状态，并以重拉上报值为分辨率基线
        awaitResBaselineRef.current = true;
        setResRefreshKey((k) => k + 1);
      } catch (err) {
        console.error("Failed to sync UI after config-applied:", err);
      }
      return;
    }

    try {
      const cfg = await invoke<ColorConfig>("load_config", { name: configName });
      const rr = cfg.rgb_r ?? 0;
      const rg = cfg.rgb_g ?? 0;
      const rb = cfg.rgb_b ?? 0;
      setBrightness(cfg.brightness);
      setContrast(cfg.contrast);
      setGamma(cfg.gamma);
      setDigitalVibrance(cfg.digital_vibrance);
      setRgbR(rr);
      setRgbG(rg);
      setRgbB(rb);
      setActiveProfile(cfg.icc_profile || "Default");
      setSelectedConfig(configName);
      // 后台应用的方案带不带分辨率 → 保存范围状态与基线一起显式更新
      const cfgIncludeResolution = !!cfg.resolution;
      setIncludeResolution(cfgIncludeResolution);
      setBaseline((prev) => ({
        brightness: cfg.brightness,
        contrast: cfg.contrast,
        gamma: cfg.gamma,
        digitalVibrance: cfg.digital_vibrance,
        rgbR: rr,
        rgbG: rg,
        rgbB: rb,
        iccProfile: cfg.icc_profile || "Default",
        resolution: prev.resolution,
        includeResolution: cfgIncludeResolution,
      }));
      // 后台路径可能改了分辨率：卡片重拉真实状态，并以重拉上报值为分辨率基线
      awaitResBaselineRef.current = true;
      setResRefreshKey((k) => k + 1);
    } catch (err) {
      console.error("Failed to sync UI after config-applied:", err);
    }
  }, []);

  // 监听快捷键/托盘/进程监听应用方案事件
  useEffect(() => {
    const unlisten = listen<string>("config-applied", async (event) => {
      await syncUiFromAppliedConfig(event.payload);
    });

    return () => { unlisten.then(fn => fn()); };
  }, [syncUiFromAppliedConfig]);

  // 启动时补同步：进程监听 reconcile 可能在前端 listen 就绪前就 emit，事件会丢
  useEffect(() => {
    let cancelled = false;

    const syncFromWatcher = async () => {
      try {
        const status = await invoke<{
          active_config_name: string | null;
        }>("get_watcher_status");
        if (cancelled) return;
        const name = status.active_config_name;
        if (name) {
          await syncUiFromAppliedConfig(name);
        }
      } catch (err) {
        console.error("Failed to sync UI from watcher status:", err);
      }
    };

    void syncFromWatcher();
    // reconcile/apply 可能稍晚于首屏，短延迟再拉一次
    const t = window.setTimeout(() => { void syncFromWatcher(); }, 800);

    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [syncUiFromAppliedConfig]);

  // 数字振动只有 NVIDIA 输出的显示器支持。先探测，再决定滑块能不能拖、
  // 应用方案时要不要调它 —— 否则 AMD / Intel 机器上每次操作都会弹一次错误。
  useEffect(() => {
    let cancelled = false;
    // 切显示器后模式列表不同，卡片重拉上报时采纳为新分辨率基线
    awaitResBaselineRef.current = true;
    invoke<DvcCapability>("get_dvc_capability", { deviceId: selectedDeviceId })
      .then((cap) => { if (!cancelled) setDvcCap(cap); })
      .catch((err) => {
        console.error("Failed to probe DVC capability:", err);
        if (!cancelled) setDvcCap(null);
      });
    return () => { cancelled = true; };
  }, [selectedDeviceId]);

  const showToast = useCallback((type: "success" | "error", text: string) => {
    setToast({ type, text });
    // error toast 是「用户可见失败」的统一出口：后端校验失败、前端本地判断失败
    // （如方案重名）最终都会走到这里。调试中一并落盘——比 invoke 漏斗多覆盖
    // 一层不发命令、纯前端判断出来的失败。
    if (type === "error") {
      debugNote(`用户可见错误提示：${text}`, "ui-error");
    }
    setTimeout(() => setToast(null), 3000);
  }, []);

  const refreshConfigs = useCallback(async () => {
    try {
      const result = await invoke<ColorConfig[]>("list_configs");
      setConfigs(result);
    } catch (err) {
      console.error("Failed to load configs:", err);
    }
  }, []);

  const handleAuthLoggedIn = useCallback((loggedIn: AuthSession) => {
    if (loggedIn.apiEnv !== serverEnv().apiEnv || authLifecycle.current()?.account.id !== loggedIn.account.id) return;
    const destination = reauthentication.current.complete(loggedIn);
    setShowAuthModal(false);
    if (destination) setMyInfoAfterLogin(destination);
  }, []);

  const handleAccountReauthenticate = useCallback(() => {
    const current = authLifecycle.current();
    if (!current || current.apiEnv !== serverEnv().apiEnv) return;
    reauthentication.current.begin(current.apiEnv);
    setMyInfoAfterLogin(null);
    setShowMyInfoModal(false);
    setShowAuthModal(true);
  }, []);

  const handleAccountSessionUpdated = useCallback((updated: AuthSession) => {
    const current = authLifecycle.current();
    if (updated.apiEnv !== serverEnv().apiEnv || current?.apiEnv !== updated.apiEnv || current.account.id !== updated.account.id) return;
    setIccRefreshKey((value) => value + 1);
  }, []);

  const handleAuthLogout = useCallback(async () => {
    if (!authOwner()) return;
    reauthentication.current.cancel();
    setMyInfoAfterLogin(null);
    const env = serverEnv().apiEnv;
    const pendingLogout = authLogout();
    const generation = authLifecycle.generation();
    try {
      await pendingLogout;
      if (serverEnv().apiEnv !== env || authLifecycle.generation() !== generation + 1) return;
      setShowMyInfoModal(false);
      showToast("success", "已退出登录");
    } catch (error) {
      if (serverEnv().apiEnv === env && authLifecycle.isCurrent(generation) && !isCancelledAuthError(error)) showToast("error", authErrorMessage(error));
    }
  }, [showToast]);

  const handleCloudRestored = useCallback(async (isCurrent: () => boolean) => {
    const result = await invoke<ColorConfig[]>("list_configs");
    if (!isCurrent()) return;
    setConfigs(result);
    setIccRefreshKey((value) => value + 1);
  }, []);

  useEffect(() => {
    const loadMonitors = async () => {
      try {
        const result = await invoke<DisplayMonitor[]>("get_display_monitors");
        setMonitors(result);
        if (result.length > 0 && !selectedDeviceId) {
          const primary = result.find((m) => m.is_primary) || result[0];
          setSelectedDeviceId(primary.device_id);
        }
      } catch (err) {
        console.error("Failed to load monitors:", err);
      }
    };
    loadMonitors();
  }, []);

  useEffect(() => {
    const init = async () => {
      await invoke("install_builtin_icc_profiles");
      await refreshConfigs();
      try {
        const existing = await invoke<ColorConfig | null>("load_default_config");
        if (existing) {
          const rr = existing.rgb_r ?? 0;
          const rg = existing.rgb_g ?? 0;
          const rb = existing.rgb_b ?? 0;
          setBrightness(existing.brightness);
          setContrast(existing.contrast);
          setGamma(existing.gamma);
          setRgbR(rr);
          setRgbG(rg);
          setRgbB(rb);
          const profile = existing.icc_profile || "Default";
          setActiveProfile(profile);
          setBaseline((prev) => ({
            brightness: existing.brightness,
            contrast: existing.contrast,
            gamma: existing.gamma,
            digitalVibrance: existing.digital_vibrance,
            rgbR: rr,
            rgbG: rg,
            rgbB: rb,
            iccProfile: profile,
            resolution: prev.resolution,
            includeResolution: false,
          }));
        } else {
          const dvcDefault = await invoke<number>("get_dvc_default_ui_value", { deviceId: selectedDeviceId });
          await invoke("save_default_config", {
            config: {
              name: "__default__",
              brightness: 0,
              contrast: 0,
              gamma: 1.0,
              digital_vibrance: dvcDefault,
              rgb_r: 0,
              rgb_g: 0,
              rgb_b: 0,
              icc_profile: null,
            },
          });
        }
        const driverDvc = await invoke<number>("sync_dvc_from_driver", { deviceId: selectedDeviceId });
        setDigitalVibrance(driverDvc);
        setBaseline((prev) => ({ ...prev, digitalVibrance: driverDvc }));
      } catch (err) {
        console.error("Failed to init defaults:", err);
      }
    };
    init();
  }, [refreshConfigs]);

  // 静默自启期间仅在挂载时读过一次驱动 DVC，窗口从托盘唤醒/重新聚焦时再回读一次，
  // 避免驱动或外部工具改过数字振动但滑块仍停留在旧值；若用户当前有未保存的 DVC 编辑则不覆盖。
  const dvcSyncStateRef = useRef({ digitalVibrance, baselineDvc: baseline.digitalVibrance });
  dvcSyncStateRef.current = { digitalVibrance, baselineDvc: baseline.digitalVibrance };
  const lastDvcResyncAtRef = useRef(0);
  useEffect(() => {
    const syncDvcOnResume = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastDvcResyncAtRef.current < 2000) return;
      if (dvcSyncStateRef.current.digitalVibrance !== dvcSyncStateRef.current.baselineDvc) return;
      lastDvcResyncAtRef.current = now;
      const requestedDevice = selectedDeviceRef.current;
      void invoke<number>("sync_dvc_from_driver", { deviceId: requestedDevice })
        .then((driverDvc) => {
          if (selectedDeviceRef.current !== requestedDevice) return;
          if (dvcSyncStateRef.current.digitalVibrance !== dvcSyncStateRef.current.baselineDvc) return;
          if (driverDvc !== dvcSyncStateRef.current.digitalVibrance) {
            setDigitalVibrance(driverDvc);
            setBaseline((prev) => ({ ...prev, digitalVibrance: driverDvc }));
          }
        })
        .catch(() => {
          /* 驱动读数暂不可用时保持界面当前值 */
        });
    };
    window.addEventListener("focus", syncDvcOnResume);
    document.addEventListener("visibilitychange", syncDvcOnResume);
    return () => {
      window.removeEventListener("focus", syncDvcOnResume);
      document.removeEventListener("visibilitychange", syncDvcOnResume);
    };
  }, []);

  // 全局 JS 错误兜底：调试中任何未捕获异常 / 未处理 Promise 拒绝都进日志
  useEffect(() => {
    if (!debugActive) return;
    const onError = (e: ErrorEvent) => {
      debugNote(`JS 错误：${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`, "ui-error");
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      debugNote(`未处理的 Promise 拒绝：${String(e.reason)}`, "ui-error");
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [debugActive]);

  // 应用启动时同步一次后端的记录状态（调试中重启 app 后状态条要能恢复）；
  // debugActive 变化同步给行为记录模块（所有组件的 debugNote 靠这个开关门控）
  useEffect(() => {
    invoke<boolean>("debug_status")
      .then((active) => {
        setDebugActive(active);
        setDebugRecording(active);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setDebugRecording(debugActive);
  }, [debugActive]);

  // 左上角图标 15 秒内连点 10 次进入调试模式；记录中再点 = 打开控制弹窗
  const handleLogoClick = () => {
    if (debugActive) {
      setShowDebugModal(true);
      return;
    }
    const now = Date.now();
    const st = logoClicksRef.current;
    // 从第一次点击起算 15 秒窗口，超时重新计数
    if (now - st.first > 15000) st.count = 0;
    if (st.count === 0) st.first = now;
    st.count += 1;
    if (st.count >= 5 && st.count < 10) {
      showToast("success", `再点击 ${10 - st.count} 次开启调试模式`);
    } else if (st.count >= 10) {
      st.count = 0;
      setShowDebugModal(true);
    }
  };

  const handleApply = async (config: ColorConfig) => {
    const normalization = normalizeColorSettings(config);
    config = normalization.config;
    const targetDevice = selectedDeviceId;
    const sequence = ++configApplySequence.current;
    debugNote(`应用方案「${config.name}」`);
    setPresetStatusNote(null);
    try {
      // 整组颜色由后端在同一写入锁内处理，分辨率先行且只应用一次。
      const result = await invoke<DisplayColorApplyResult>("apply_display_color_config", {
        deviceId: targetDevice,
        config,
      });
      if (sequence !== configApplySequence.current || selectedDeviceRef.current !== targetDevice) return;
      displayColor.adoptStatus(result.status);
      const rr = config.rgb_r ?? 0;
      const rg = config.rgb_g ?? 0;
      const rb = config.rgb_b ?? 0;
      const profile = config.icc_profile || "Default";
      setBrightness(config.brightness);
      setContrast(config.contrast);
      setGamma(config.gamma);
      setDigitalVibrance(config.digital_vibrance);
      setRgbR(rr);
      setRgbG(rg);
      setRgbB(rb);
      setActiveProfile(profile);
      setIncludeResolution(!!config.resolution);
      setBaseline({
        brightness: config.brightness,
        contrast: config.contrast,
        gamma: config.gamma,
        digitalVibrance: config.digital_vibrance,
        rgbR: rr,
        rgbG: rg,
        rgbB: rb,
        iccProfile: profile,
        resolution: currentResolution,
        includeResolution: !!config.resolution,
      });
      const notes = [...normalization.warnings, ...result.warnings];
      if (result.resolution.status === "skipped_unsupported") {
        notes.unshift(`当前显示器不支持方案中的 ${result.resolution.requested}，已保留当前分辨率`);
      } else if (result.resolution.status === "skipped_invalid") {
        debugNote(`方案分辨率字段非法，已忽略: ${result.resolution.requested}`);
      }
      if (notes.length > 0) setPresetStatusNote(`颜色参数已写入；${notes.join("；")}`);
      return { ...result, warnings: notes };
    } catch (err) {
      if (sequence === configApplySequence.current && selectedDeviceRef.current === targetDevice) {
        setPresetStatusNote(`颜色设置应用失败：${String(err)}`);
        await displayColor.refresh();
      }
      throw err;
    } finally {
      if (sequence === configApplySequence.current && selectedDeviceRef.current === targetDevice) {
        awaitResBaselineRef.current = true;
        setResRefreshKey((k) => k + 1);
      }
    }
  };

  const handleRestore = async () => {
    if (colorActionBusy || configApplyPending.current) return;
    configApplyPending.current = true;
    setLoading(true);
    debugNote("点击「重置默认」");
    try {
      const def = await invoke<ColorConfig | null>("load_default_config");
      const applied = await handleApply(def ?? {
        name: "__default__",
        brightness: 0,
        contrast: 0,
        gamma: 1.0,
        digital_vibrance: 50,
        rgb_r: 0,
        rgb_g: 0,
        rgb_b: 0,
        icc_profile: null,
        resolution: null,
      });
      setSelectedConfig("");
      showToast("success", applied?.warnings.length ? "默认颜色已部分应用，详见方案区域说明" : "默认颜色已写入");
    } catch (err) {
      showToast("error", `恢复失败: ${err}`);
    } finally {
      configApplyPending.current = false;
      setLoading(false);
    }
  };

  const handleProfileChange = (profile: string) => {
    setActiveProfile(profile);
  };

  const handleMonitorChange = async (deviceId: string) => {
    setSelectedDeviceId(deviceId || undefined);
    debugNote(`切换显示器 → ${deviceId || "主显示器"}`);
    // 旧显示器上的兼容跳过说明对新显示器不再成立，切走即清
    setPresetStatusNote(null);
    try {
      const settings = await invoke<{
        brightness: number;
        contrast: number;
        gamma: number;
        digital_vibrance: number;
        rgb_r?: number;
        rgb_g?: number;
        rgb_b?: number;
      }>("get_nvidia_settings", { deviceId: deviceId || undefined });
      const rr = settings.rgb_r ?? 0;
      const rg = settings.rgb_g ?? 0;
      const rb = settings.rgb_b ?? 0;
      setBrightness(settings.brightness);
      setContrast(settings.contrast);
      setGamma(settings.gamma);
      setDigitalVibrance(settings.digital_vibrance);
      setRgbR(rr);
      setRgbG(rg);
      setRgbB(rb);
      setBaseline((prev) => ({
        brightness: settings.brightness,
        contrast: settings.contrast,
        gamma: settings.gamma,
        digitalVibrance: settings.digital_vibrance,
        rgbR: rr,
        rgbG: rg,
        rgbB: rb,
        iccProfile: activeProfile,
        resolution: prev.resolution,
        // 切显示器与颜色参数一样重新对齐保存范围基线（实际模式由重拉上报采纳）
        includeResolution,
      }));
    } catch (err) {
      console.error("Failed to load settings for display:", err);
    }
  };

  // 监听显示器拓扑变化（Win+P 投影 / 关显示器 / 热插拔，后端 WM_DISPLAYCHANGE /
  // WM_DEVICECHANGE 事件驱动）：「显示器 1/2」标签动态增减；当前选中的显示器
  // 被移除时自动落到主显示器并加载其参数。
  // 用 ref 持最新处理器，监听器只注册一次、不随状态重建
  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;
  const selectedMonitorPnpRef = useRef<string | undefined>();
  selectedMonitorPnpRef.current =
    monitors.find((m) => m.device_id === selectedDeviceId)?.pnp_id || undefined;
  const monitorChangeRef = useRef(handleMonitorChange);
  monitorChangeRef.current = handleMonitorChange;
  useEffect(() => {
    const unlisten = listen<DisplayMonitor[]>("monitors-changed", (event) => {
      const list = event.payload;
      setMonitors(list);
      setResRefreshKey((k) => k + 1);
      const trackedPnp = selectedMonitorPnpRef.current;
      const matchedByPnp = trackedPnp
        ? list.find((m) => m.pnp_id === trackedPnp)
        : undefined;
      if (matchedByPnp) {
        if (matchedByPnp.device_id !== selectedDeviceRef.current) {
          monitorChangeRef.current(matchedByPnp.device_id);
        }
        return;
      }
      const stillThere =
        !trackedPnp && list.some((m) => m.device_id === selectedDeviceRef.current);
      if (!stillThere) {
        const fallback = list.find((m) => m.is_primary) || list[0];
        if (fallback) {
          monitorChangeRef.current(fallback.device_id);
        } else {
          setSelectedDeviceId(undefined);
        }
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // 分辨率两段式确认与 15 秒自动回滚同步：挂载先补查询防事件竞态，再订阅状态变更事件
  const resolutionToastRef = useRef(showToast);
  resolutionToastRef.current = showToast;
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void invoke<PendingResolutionConfirmation | null>("get_pending_resolution_confirmation")
      .then((pending) => {
        if (active && pending) setResolutionConfirm(pending);
      })
      .catch(() => {});
    void listen<ResolutionConfirmationEvent>("resolution-confirmation-changed", (event) => {
      if (!active) return;
      const payload = event.payload;
      switch (payload.status) {
        case "pending":
          setResolutionConfirm(payload.confirmation);
          setResRefreshKey((k) => k + 1);
          break;
        case "confirmed":
          setResolutionConfirm((cur) => (cur?.token === payload.token ? null : cur));
          setResRefreshKey((k) => k + 1);
          resolutionToastRef.current(
            "success",
            `已保留显示设置 ${formatDisplayMode(payload.target)}`,
          );
          break;
        case "reverted_manual":
          setResolutionConfirm((cur) => (cur?.token === payload.token ? null : cur));
          setResRefreshKey((k) => k + 1);
          resolutionToastRef.current(
            "success",
            `已还原为原显示设置 ${formatDisplayMode(payload.previous)}`,
          );
          break;
        case "reverted_timeout":
          setResolutionConfirm((cur) => (cur?.token === payload.token ? null : cur));
          setResRefreshKey((k) => k + 1);
          resolutionToastRef.current(
            "error",
            `未在倒计时内确认，已自动还原为 ${formatDisplayMode(payload.previous)}`,
          );
          break;
        case "cleared":
          setResolutionConfirm(null);
          setResRefreshKey((k) => k + 1);
          break;
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleConfirmResolution = async (token: number) => {
    if (resolutionConfirmBusy) return;
    setResolutionConfirmBusy(true);
    try {
      const applied = await invoke<boolean>("confirm_resolution_change", { token });
      if (!applied) {
        const latest = await invoke<PendingResolutionConfirmation | null>(
          "get_pending_resolution_confirmation",
        ).catch(() => null);
        setResolutionConfirm(latest);
      }
    } catch (err) {
      showToast("error", `保存显示设置失败: ${err}`);
    } finally {
      setResolutionConfirmBusy(false);
    }
  };

  const handleRevertResolution = async (token: number) => {
    if (resolutionConfirmBusy) return;
    setResolutionConfirmBusy(true);
    try {
      const reverted = await invoke<boolean>("revert_resolution_change", { token });
      if (!reverted) {
        const latest = await invoke<PendingResolutionConfirmation | null>(
          "get_pending_resolution_confirmation",
        ).catch(() => null);
        setResolutionConfirm(latest);
      }
    } catch (err) {
      showToast("error", `还原显示设置失败: ${err}`);
    } finally {
      setResolutionConfirmBusy(false);
    }
  };

  const buildColorFields = () => ({
    brightness,
    contrast,
    gamma,
    digital_vibrance: digitalVibrance,
    rgb_r: rgbR,
    rgb_g: rgbG,
    rgb_b: rgbB,
    // 保存范围开关决定是否写入目标模式；关闭时写 null，且不自动改动已有方案的 JSON
    // （只在用户保存/更新时落盘）
    resolution: includeResolution ? currentResolution : null,
    icc_profile: activeProfile !== "Default" ? activeProfile : null,
  });

  /** 另存为 / 无当前方案时的新建；禁止重名覆盖 */
  const handleSaveCurrent = async (name: string, icon?: string) => {
    const exists = configs.some((c) => c.name.toLowerCase() === name.toLowerCase());
    if (exists) {
      showToast("error", `方案「${name}」已存在，请换一个名称`);
      throw new Error("duplicate name");
    }

    setLoading(true);
    try {
      const config: ColorConfig = {
        name,
        icon,
        ...buildColorFields(),
        // 保存范围控件不可见（分辨率功能入口被远程开关隐藏）时，新建方案不携带分辨率
        ...(resolutionSaveControlVisible ? {} : { resolution: null }),
      };
      await invoke("save_config", { config });
      setSelectedConfig(name);
      setBaseline({
        brightness,
        contrast,
        gamma,
        digitalVibrance,
        rgbR,
        rgbG,
        rgbB,
        iccProfile: activeProfile,
        resolution: currentResolution,
        includeResolution,
      });
      showToast("success", `「${name}」已保存`);
      await refreshConfigs();
    } catch (err) {
      if (err instanceof Error && err.message === "duplicate name") throw err;
      showToast("error", `保存失败: ${err}`);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  /** 将当前颜色参数写回当前方案（不改名称/图标） */
  const handleUpdateCurrent = async () => {
    if (!selectedConfig || !hasChanges) return;

    const stillExists = configs.some((c) => c.name === selectedConfig);
    if (!stillExists) {
      showToast("error", `方案「${selectedConfig}」不存在，请另存为新方案`);
      setSelectedConfig("");
      return;
    }

    setLoading(true);
    try {
      const existing = await invoke<ColorConfig>("load_config", { name: selectedConfig });
      const config: ColorConfig = {
        ...existing,
        name: selectedConfig,
        ...buildColorFields(),
        // 保留原 icon（load 的 existing.icon）
        icon: existing.icon,
        // 保存范围控件不可见（分辨率功能入口被远程开关隐藏）时，不因控件不可见
        // 而清空原 resolution 字段——只有用户可见地关闭保存范围后才写入 null
        ...(resolutionSaveControlVisible ? {} : { resolution: existing.resolution ?? null }),
      };
      await invoke("save_config", { config });
      setBaseline({
        brightness,
        contrast,
        gamma,
        digitalVibrance,
        rgbR,
        rgbG,
        rgbB,
        iccProfile: activeProfile,
        resolution: currentResolution,
        includeResolution,
      });
      showToast("success", `「${selectedConfig}」已更新`);
      await refreshConfigs();
    } catch (err) {
      const msg = String(err);
      if (/not found/i.test(msg)) {
        showToast("error", `方案「${selectedConfig}」不存在，请另存为新方案`);
        setSelectedConfig("");
      } else {
        showToast("error", `更新失败: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleConfigLoad = async (config: ColorConfig) => {
    if (colorActionBusy || configApplyPending.current) throw new Error("正在应用颜色，请稍后重试");
    configApplyPending.current = true;
    setLoading(true);
    const targetDevice = selectedDeviceId;
    try {
      const applied = await handleApply(config);
      if (selectedDeviceRef.current === targetDevice && applied) {
        setSelectedConfig(config.name);
        showToast("success", applied.warnings.length
          ? `「${config.name}」已部分应用，详见方案区域说明`
          : `「${config.name}」颜色已写入`);
      }
    } finally {
      configApplyPending.current = false;
      setLoading(false);
    }
  };

  const handleClosePromptSelect = async (closeToTray: boolean, remember: boolean) => {
    console.log("[ClosePrompt] handle select:", { closeToTray, remember });

    // 保存到后端设置
    try {
      const settings = await invoke<AppSettings>("get_app_settings");
      await invoke("save_app_settings", {
        settings: {
          ...settings,
          // 勾选「记住」→ 写入具体值；不勾 → 保持 null（下次再问）
          close_to_tray: remember ? closeToTray : null,
          close_prompted: remember,
        },
      });
      console.log("[ClosePrompt] settings saved");
    } catch (err) {
      console.error("Failed to save settings:", err);
    }

    setShowClosePrompt(false);
    console.log("[ClosePrompt] modal closed");

    if (closeToTray) {
      console.log("[ClosePrompt] hiding window...");
      await getCurrentWindow().hide();   // 隐藏窗口到托盘
      console.log("[ClosePrompt] window hidden");
    } else {
      console.log("[ClosePrompt] exiting...");
      await exit(0);   // 退出应用
    }
  };

  /** 分享前把方案完整读出：ConfigManager 的本地类型缺 rgb/resolution 字段 */
  useEffect(() => {
    if (!shareConfigName) {
      setShareConfig(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const cfg = await invoke<ColorConfig>("load_config", { name: shareConfigName });
        if (!cancelled) setShareConfig(cfg);
      } catch (err) {
        if (cancelled) return;
        setShareConfigName(null);
        showToast("error", err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shareConfigName, showToast]);

  /**
   * 按给定参数生成模拟效果图并打上 SIMULATED 标识，返回 base64。
   *
   * 不读写任何 UI 状态：分享弹窗要的是「被分享方案」的画面，而不是当前
   * 屏幕正在用的参数；顶栏相机入口再自己决定保存/打开预览。
   */
  const renderSimulatedPreview = async (params: {
    iccProfile: string | null;
    brightness: number;
    contrast: number;
    gamma: number;
    digitalVibrance: number;
    rgbR: number;
    rgbG: number;
    rgbB: number;
  }): Promise<string> => {
    const pngBase64 = await invoke<string>("capture_icc_effect_preview", {
      profileName:
        !params.iccProfile || params.iccProfile === "Default"
          ? null
          : params.iccProfile,
      settings: {
        brightness: params.brightness,
        contrast: params.contrast,
        gamma: params.gamma,
        digitalVibrance: params.digitalVibrance,
        rgbR: params.rgbR,
        rgbG: params.rgbG,
        rgbB: params.rgbB,
      },
    });

    const image = new Image();
    image.src = `data:image/png;base64,${pngBase64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法生成模拟效果图");
    context.drawImage(image, 0, 0);
    const fontSize = Math.max(14, Math.round(canvas.width / 100));
    const label = "SIMULATED DISPLAY PREVIEW";
    context.font = `600 ${fontSize}px Inter, sans-serif`;
    const padding = Math.round(fontSize * 0.7);
    const labelWidth = context.measureText(label).width;
    context.fillStyle = "rgba(0, 0, 0, 0.72)";
    context.fillRect(16, 16, labelWidth + padding * 2, fontSize + padding * 2);
    context.fillStyle = "#ffffff";
    context.fillText(label, 16 + padding, 16 + padding + fontSize * 0.82);
    const stampedImage = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG 编码失败")), "image/png");
    });
    const bytes = new Uint8Array(await stampedImage.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  };

  const handleCaptureIccPreview = async () => {
    if (capturingIccPreview) return;
    setCapturingIccPreview(true);
    try {
      const stampedBase64 = await renderSimulatedPreview({
        iccProfile: activeProfile,
        brightness,
        contrast,
        gamma,
        digitalVibrance,
        rgbR,
        rgbG,
        rgbB,
      });
      const savedPath = await invoke<string>("save_icc_effect_preview", {
        pngBase64: stampedBase64,
      });
      setIccEffectPreviewPath(savedPath);
      setIccEffectPreview(stampedBase64);
      setIccEffectPreviewOpen(true);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setCapturingIccPreview(false);
    }
  };

  return (
    <div data-components="App" className="min-h-screen bg-background text-on-surface font-body-md">
      <UpdateModal updater={updater} />
      <AnnouncementModal items={ann.modalItems} onDismiss={ann.dismissModal} />
      <DebugModeModal
        open={showDebugModal}
        active={debugActive}
        logPath={debugLogPath}
        reportPath={lastReportPath}
        onClose={() => {
          setShowDebugModal(false);
          setLastReportPath(null);
        }}
        onStarted={(logPath) => {
          setDebugActive(true);
          setDebugLogPath(logPath);
          setLastReportPath(null);
          showToast("success", "调试记录已开启");
        }}
        onStopped={(reportPath) => {
          setDebugActive(false);
          setDebugLogPath(null);
          // 弹窗停在「报告已生成」完成态：文件已自动复制到剪贴板，可复制文案或确认路径
          setLastReportPath(reportPath);
          // 后端停止时已自动恢复默认配置：把界面滑条拉回与屏幕一致，
          // 避免界面显示调试值、屏幕却是默认值的错位
          (async () => {
            try {
              const def = await invoke<ColorConfig | null>("load_default_config");
              const dvcDefault = await invoke<number>("get_dvc_default_ui_value", {
                deviceId: selectedDeviceId,
              });
              const rr = def?.rgb_r ?? 0;
              const rg = def?.rgb_g ?? 0;
              const rb = def?.rgb_b ?? 0;
              const profile = def?.icc_profile || "Default";
              setBrightness(def?.brightness ?? 0);
              setContrast(def?.contrast ?? 0);
              setGamma(def?.gamma ?? 1.0);
              setDigitalVibrance(dvcDefault);
              setRgbR(rr);
              setRgbG(rg);
              setRgbB(rb);
              setActiveProfile(profile);
              setSelectedConfig("");
              setIncludeResolution(false);
              setBaseline({
                brightness: def?.brightness ?? 0,
                contrast: def?.contrast ?? 0,
                gamma: def?.gamma ?? 1.0,
                digitalVibrance: dvcDefault,
                rgbR: rr,
                rgbG: rg,
                rgbB: rb,
                iccProfile: profile,
                resolution: null,
                includeResolution: false,
              });
              // 后端复位可能改过分辨率：卡片重拉，以上报的实际模式为新基线
              awaitResBaselineRef.current = true;
              setResRefreshKey((k) => k + 1);
            } catch {
              // 恢复界面状态失败不影响报告流程；屏幕本身已被后端重置
            }
          })();
        }}
      />
      {/* Header - Filter Manage style */}
      <header data-name="header" className="bg-surface-container-low border-b border-outline-variant/20 flex items-center px-lg h-16 w-full z-50 fixed top-0">
        {/* Logo & Title */}
        <div className={`flex items-center gap-3 shrink-0 ${planMarketEnabled ? "mr-md" : "mr-lg"}`}>
          <img
            src="/favicon.png"
            alt="icon"
            onClick={handleLogoClick}
            className="w-8 h-8 rounded-md cursor-default select-none"
          />
          <h1 className="text-[20px] leading-none font-semibold tracking-[-0.015em] text-primary select-none">
            Filter Manage
          </h1>
        </div>

        {/* 主视图切换（方案 A：纯文字 + 贴底细滑条），仅在 plan_market 开启时显示 */}
        {planMarketEnabled && (
          <>
            <div aria-hidden="true" className="w-px h-5 shrink-0 bg-outline-variant/25 mr-sm" />
            <HeaderNavTabs
              items={[
                { id: "tuner", label: "调色" },
                { id: "market", label: "方案广场" },
              ]}
              value={activeView}
              onChange={setActiveView}
              ariaLabel="主视图切换"
              className="mr-md shrink-0"
            />
          </>
        )}

        {/* Spacer */}
        <div className="flex-1" />

        <div data-name="header-actions" className="flex items-center gap-sm">
          {activeView === "tuner" && (
            <>
              <button
                data-name="restore-button"
                onClick={handleRestore}
                disabled={colorActionBusy || emergencyColorRecovery}
                className="flex items-center gap-xs px-md py-sm rounded text-on-surface-variant hover:bg-surface-variant/50 transition-all active:scale-95 duration-150 disabled:opacity-40"
              >
                <Icon name="settings_backup_restore" className="text-[18px]" />
                <span className="font-label-md text-label-md">重置默认</span>
              </button>

              {selectedConfig ? (
                <>
                  <button
                    data-name="update-button"
                    onClick={handleUpdateCurrent}
                    disabled={loading || !hasChanges}
                    className="flex items-center gap-xs px-lg py-sm rounded bg-primary text-on-primary font-bold shadow-lg shadow-primary/20 active:scale-95 duration-150 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    title={hasChanges ? `将颜色参数写回「${selectedConfig}」` : "当前参数与方案一致，无需更新"}
                  >
                    <Icon name="save" className="text-[18px]" />
                    <span className="font-label-md text-label-md">更新方案</span>
                  </button>
                  <button
                    data-name="save-as-button"
                    onClick={() => setShowSaveModal(true)}
                    disabled={loading}
                    className="flex items-center gap-xs px-md py-sm rounded border border-outline-variant/50 text-on-surface hover:bg-surface-variant/50 active:scale-95 duration-150 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    title="将当前颜色参数另存为新方案"
                  >
                    <Icon name="add" className="text-[18px]" />
                    <span className="font-label-md text-label-md">另存为</span>
                  </button>
                </>
              ) : (
                <button
                  data-name="save-button"
                  onClick={() => setShowSaveModal(true)}
                  disabled={loading || !hasChanges}
                  className="flex items-center gap-xs px-lg py-sm rounded bg-primary text-on-primary font-bold shadow-lg shadow-primary/20 active:scale-95 duration-150 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Icon name="save" className="text-[18px]" />
                  <span className="font-label-md text-label-md">保存方案</span>
                </button>
              )}

              <div className="w-[1px] h-6 bg-outline-variant/30 mx-sm"></div>

              <button
                data-name="icc-effect-preview-button"
                onClick={() => void handleCaptureIccPreview()}
                disabled={capturingIccPreview}
                className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-primary/10 hover:text-primary transition-colors disabled:opacity-50"
                title={capturingIccPreview ? "正在生成模拟效果图" : "生成当前显示效果模拟图"}
                aria-label="生成当前显示效果模拟图"
              >
                <Icon name="photo_camera" className="text-[20px]" />
              </button>
            </>
          )}

          <AnnouncementBell
            items={ann.visibleItems}
            unreadCount={ann.unreadCount}
            unreadByCategory={ann.unreadByCategory}
            activeTab={ann.activeTab}
            setActiveTab={ann.setActiveTab}
            isRead={ann.isRead}
            open={ann.panelOpen}
            setOpen={ann.setPanelOpen}
            markAllRead={ann.markAllRead}
            detailItem={ann.detailItem}
            openDetail={ann.openDetail}
            closeDetail={ann.closeDetail}
          />

          <button
            data-name="settings-button"
            onClick={() => setSettingsTab("general")}
            className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-primary/10 hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
            title="设置"
            aria-label="设置"
          >
            <Icon name="settings" className="text-[20px]" />
          </button>

          {(clientLoginEnabled || Boolean(session)) && (
            <>
              <div aria-hidden="true" className="w-px h-6 shrink-0 bg-outline-variant/30 mx-sm" />

              <AccountMenu
                session={session}
                loginEnabled={clientLoginEnabled}
                cloudSyncEnabled={cloudSyncEnabled}
                authPending={authPending}
                onOpenLogin={() => setShowAuthModal(true)}
                onOpenMyInfo={() => setShowMyInfoModal(true)}
                onOpenCloudSync={() => setSettingsTab("cloud")}
                onLogout={() => void handleAuthLogout()}
              />
            </>
          )}

        </div>
      </header>

      {/* 调试记录中：常驻状态条（点击打开控制弹窗）。
          交互状态全集：hover 抬升+提亮、active 按压、focus-visible 环、
          脉冲点传达「记录中」状态，reduced-motion 下全部静态化 */}
      {debugActive && (
        <button
          data-name="debug-chip"
          onClick={() => setShowDebugModal(true)}
          title="点击停止记录并生成报告"
          className="fixed bottom-4 right-4 z-[200] flex items-center gap-xs pl-md pr-sm py-sm rounded-full bg-error text-on-error font-label-md text-label-md shadow-lg ring-1 ring-error/40 cursor-pointer select-none transition-all duration-200 ease-out hover:shadow-xl hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error focus-visible:ring-offset-2 motion-reduce:transition-none"
        >
          <span className="w-2 h-2 rounded-full bg-white animate-pulse motion-reduce:animate-none" />
          调试记录中
          <Icon name="expand_more" className="text-[16px] rotate-180 opacity-80" />
        </button>
      )}

      {/* Toast */}
      {toast && (
        <div data-name="toast" className="fixed top-20 left-1/2 -translate-x-1/2 z-[300]">
          <div className={`px-md py-sm rounded-md font-label-md text-label-md shadow-lg backdrop-blur-sm ${
            toast.type === "success"
              ? "bg-primary/90 text-on-primary"
              : "bg-error/90 text-on-error"
          }`}>
            {toast.text}
          </div>
        </div>
      )}

      {/* 云同步差异非阻塞通知卡片（打开设置→云同步面板时自动隐藏，避免重复提示） */}
      <CloudSyncNotice
        key={session ? `${session.apiEnv}:${session.account.id}` : "anon"}
        visible={
          cloudSyncEnabled &&
          !authPending &&
          !!session &&
          session.apiEnv === serverEnv().apiEnv &&
          settingsTab !== "cloud"
        }
        divergence={cloudAutoState?.divergence ?? null}
        includeAutomation={cloudAutoState?.includeAutomation ?? true}
        onRestored={async () => {
          await handleCloudRestored(() => true);
        }}
        onOpenDetails={() => setSettingsTab("cloud")}
        showToast={showToast}
      />

      {/* Main Content — 三列等高，底部卡片底边对齐；切到方案广场时用 hidden 保活未保存滑块状态 */}
      <main
        data-name="main-content"
        className={activeView === "tuner" ? "pt-16 h-screen overflow-hidden flex flex-col" : "hidden"}
      >
        {/* 多显示器上下文条：仅 ≥2 台显示器时出现，单屏零占位；保持顶栏全局导航绝对清爽 */}
        {monitors.length > 1 && (
          <div
            data-name="monitor-context-bar"
            className="shrink-0 border-b border-outline-variant/15 bg-surface-container-low/45 px-md py-2 flex items-center justify-between gap-md"
          >
            <div className="flex items-center gap-sm min-w-0">
              <span className="inline-flex items-center gap-1.5 shrink-0 text-[12px] font-medium text-on-surface-variant">
                <Icon name="monitor" className="text-[15px] text-on-surface-variant/75" />
                显示器
              </span>
              <div className="min-w-0 max-w-full overflow-x-auto custom-scrollbar">
                <div
                  data-name="monitor-tabs"
                  className="relative inline-flex items-center bg-surface-container-highest/60 rounded-lg p-[3px] h-8"
                >
                  {monitors.map((monitor, idx) => {
                    const isSelected = selectedDeviceId === monitor.device_id;
                    const nameKey = monitor.pnp_id || monitor.device_id;
                    const isEditing = editingMonitorKey === nameKey;
                    return (
                      <div
                        key={monitor.device_id}
                        ref={(el) => { monitorRefs.current[idx] = el; }}
                        className="relative z-10 shrink-0 max-w-[240px]"
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            data-name="monitor-rename-input"
                            defaultValue={monitorNames[nameKey] || ""}
                            placeholder={monitor.name}
                            onClick={(e) => e.stopPropagation()}
                            onBlur={(e) => {
                              setMonitorName(nameKey, e.target.value);
                              setEditingMonitorKey(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                setMonitorName(nameKey, e.currentTarget.value);
                                setEditingMonitorKey(null);
                              } else if (e.key === "Escape") {
                                setEditingMonitorKey(null);
                              }
                            }}
                            className="w-32 h-[26px] px-2 rounded-md bg-surface-container-high border border-primary/60 font-label-md text-label-md text-on-surface text-center outline-none"
                          />
                        ) : (
                          <button
                            disabled={colorActionBusy}
                            onClick={() => handleMonitorChange(monitor.device_id)}
                            title={getMonitorDisplayName(monitor)}
                            className={`group relative w-full h-[26px] flex items-center justify-center px-3 rounded-md font-label-md text-label-md transition-colors duration-200 whitespace-nowrap ${
                              isSelected
                                ? "text-on-surface"
                                : "text-on-surface-variant hover:text-on-surface"
                            }`}
                          >
                            <span className="truncate">{getMonitorDisplayName(monitor)}</span>
                            {/* 编辑图标悬浮覆盖在标签右缘，不占布局宽度 */}
                            <span
                              role="button"
                              data-name="monitor-rename-trigger"
                              title="重命名显示器"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingMonitorKey(nameKey);
                              }}
                              className="absolute right-0.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-surface-container shadow-sm flex items-center justify-center text-on-surface-variant opacity-0 group-hover:opacity-100 hover:!opacity-100 hover:!text-on-surface transition-opacity"
                            >
                              <Icon name="edit" className="text-[13px]" />
                            </span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {/* Sliding indicator */}
                  <span
                    className="absolute inset-y-[3px] rounded-md bg-surface-container shadow-sm transition-all duration-300 ease-out motion-reduce:transition-none"
                    style={{ left: `${indicator.left}px`, width: `${indicator.width}px` }}
                  />
                </div>
              </div>
            </div>

            <span className="hidden lg:inline shrink-0 text-[11.5px] text-on-surface-variant/65">
              悬停标签可重命名显示器
            </span>
          </div>
        )}

        <div className="flex-1 min-h-0 grid grid-cols-12 gap-md p-md items-stretch">
          <div data-name="profile-panel" className="col-span-3 flex flex-col min-h-0 h-full">
            <ProfileList
              refreshKey={iccRefreshKey}
              activeProfile={activeProfile}
              onProfileSelect={handleProfileChange}
              showToast={showToast}
              selectedDeviceId={selectedDeviceId}
              disabled={colorActionBusy || emergencyColorRecovery}
              onWriteBusyChange={setProfileWritePending}
              onWriteFinished={() => void displayColor.refresh()}
              configs={configs}
              onIccDeleted={() => void refreshConfigs()}
            />
          </div>
          <div data-name="adjuster-panel" className="col-span-5 flex flex-col min-h-0 h-full overflow-hidden">
            <ColorAdjuster
              brightness={brightness}
              contrast={contrast}
              gamma={gamma}
              digitalVibrance={digitalVibrance}
              rgbR={rgbR}
              rgbG={rgbG}
              rgbB={rgbB}
              rgbScaleMode={rgbScaleMode}
              selectedDeviceId={selectedDeviceId}
              monitors={monitors}
              currentMonitorName={activeMonitor ? getMonitorDisplayName(activeMonitor) : undefined}
              onBrightnessChange={setBrightness}
              onContrastChange={setContrast}
              onGammaChange={setGamma}
              onDigitalVibranceChange={setDigitalVibrance}
              onRgbChange={(r, g, b) => {
                setRgbR(r);
                setRgbG(g);
                setRgbB(b);
              }}
              onRgbScaleModeChange={handleRgbScaleModeChange}
              onDeviceChange={setSelectedDeviceId}
              showToast={showToast}
              dvcCapability={dvcCap}
              disabled={loading || profileWritePending || displayColor.switching || emergencyColorRecovery}
              onWriteBusyChange={setSliderWritePending}
              onWriteFinished={() => void displayColor.refresh()}
              modePanel={
                <DisplayColorMode
                  enabled={nvidiaColorEnabled}
                  deviceId={selectedDeviceId}
                  status={displayColor.status}
                  error={displayColor.error}
                  querying={displayColor.querying}
                  busy={colorActionBusy}
                  monitorName={activeMonitor ? getMonitorDisplayName(activeMonitor) : undefined}
                  onSwitch={(backend) => colorActionBusy ? Promise.resolve(false) : displayColor.switchBackend(backend)}
                  onRefresh={displayColor.refresh}
                  showToast={showToast}
                />
              }
            />
          </div>
          <div data-name="preview-config-panel" className="col-span-4 flex flex-col min-h-0 h-full overflow-hidden gap-gutter">
            <DisplayResolution
              showToast={showToast}
              deviceId={selectedDeviceId}
              deviceName={activeMonitor ? getMonitorDisplayName(activeMonitor) : undefined}
              onCurrentResolution={handleCurrentResolutionReport}
              refreshKey={resRefreshKey}
              // 保存范围开关与保存路径按同一可见性收敛：入口被隐藏时开关一并消失，
              // 更新已有方案保留原 resolution 字段、新建方案不携带分辨率
              includeResolution={resolutionSaveControlVisible ? includeResolution : undefined}
              onIncludeResolutionChange={
                resolutionSaveControlVisible ? setIncludeResolution : undefined
              }
              onPendingConfirmation={setResolutionConfirm}
            />
            <PreviewImage showToast={showToast} />
            {/* 应用方案的部分成功/失败说明：分辨率被兼容跳过、颜色已应用或失败。
                role="status" 让读屏软件播报变化；持续显示至下一次应用/切换，不积累 */}
            {presetStatusNote && (
              <div
                role="status"
                data-name="preset-status-note"
                className="shrink-0 rounded-lg border border-outline-variant/20 bg-surface-container px-md py-sm"
              >
                <p className="font-body-sm text-body-sm text-on-surface-variant leading-snug">
                  {presetStatusNote}
                </p>
              </div>
            )}
            <ConfigManager
              configs={configs}
              selectedConfig={selectedConfig}
              onConfigLoad={handleConfigLoad}
              disabled={colorActionBusy || emergencyColorRecovery}
              onConfigsChange={refreshConfigs}
              showToast={showToast}
              shareEnabled={featureFlags.isEnabled(FEATURE_PLAN_SHARE)}
              onShareConfig={(name) => setShareConfigName(name)}
              onImportShare={() => openImportShare()}
            />
          </div>
        </div>
      </main>

      {planMarketEnabled && (marketEverOpened || activeView === "market") ? (
        <PlanMarketView
          visible={activeView === "market"}
          publishEnabled={planMarketPublishEnabled}
          flagsReady={featureFlags.state.source === "remote"}
          session={session}
          apiEnv={featureFlags.runtimeEnv?.apiEnv ?? serverEnv().apiEnv}
          configs={configs}
          currentColor={{
            brightness,
            contrast,
            gamma,
            digitalVibrance,
            rgbR,
            rgbG,
            rgbB,
          }}
          currentResolution={includeResolution ? currentResolution : null}
          activeProfile={activeProfile}
          selectedDeviceId={selectedDeviceId}
          onOpenLogin={openAuthModal}
          onPlanImported={async (_name, importedIcc) => {
            await refreshConfigs();
            if (importedIcc) setIccRefreshKey((value) => value + 1);
          }}
          onApplyImportedConfig={async (name) => {
            const cfg = await invoke<ColorConfig>("load_config", { name });
            await handleConfigLoad(cfg);
          }}
          showToast={showToast}
        />
      ) : null}

      <SaveModal
        open={showSaveModal}
        onClose={() => setShowSaveModal(false)}
        onSave={handleSaveCurrent}
        loading={loading}
        existingNames={configs.map((c) => c.name)}
        title={selectedConfig ? "另存为新方案" : "保存配置方案"}
        description={
          selectedConfig
            ? "以当前颜色参数创建新方案（不会修改当前方案）"
            : "为当前的颜色设置命名"
        }
        confirmLabel={selectedConfig ? "另存为" : "保存"}
      />

      <AboutModal
        open={showAboutModal}
        onClose={() => setShowAboutModal(false)}
        onCheckUpdate={async () => {
          const result = await updater.checkForUpdate();
          if (result === "available") setShowAboutModal(false);
          return result;
        }}
      />

      <SettingsModal
        open={settingsTab !== null}
        activeTab={settingsTab ?? "general"}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsTab(null)}
        configs={configs}
        showToast={showToast}
        themeMode={themeMode}
        onThemeModeChange={setThemeMode}
        monitors={monitors}
        monitorNames={monitorNames}
        onRenameMonitor={setMonitorName}
        onShowAbout={() => {
          setSettingsTab(null);
          setShowAboutModal(true);
        }}
        onApiEnvChanged={() => {
          setShowAuthModal(false);
          setShowMyInfoModal(false);
        }}
        cloudSyncEnabled={cloudSyncEnabled}
        session={session}
        authPending={authPending}
        onOpenLogin={() => setShowAuthModal(true)}
        onCloudRestored={handleCloudRestored}
      />

      <AuthModal
        open={clientLoginEnabled && showAuthModal}
        initialEmailMode="login"
        reauthenticate={reauthentication.current.pending()}
        onClose={() => { reauthentication.current.cancel(); setMyInfoAfterLogin(null); setShowAuthModal(false); }}
        showToast={showToast}
        onLoggedIn={handleAuthLoggedIn}
      />

      {session && clientLoginEnabled ? (
        <MyInfoModal
          open={showMyInfoModal}
          onClose={() => setShowMyInfoModal(false)}
          session={session}
          onSessionUpdated={handleAccountSessionUpdated}
          onReauthenticate={handleAccountReauthenticate}
          showToast={showToast}
          onOpenSettings={() => setSettingsTab("general")}
        />
      ) : null}

      <SharePlanModal
        open={shareConfigName !== null}
        config={shareConfig}
        session={session}
        onClose={() => setShareConfigName(null)}
        showToast={showToast}
        onShared={(slug) => handledShareSlugsRef.current.add(slug)}
      />

      <ImportShareModal
        open={importShareOpen}
        initialSlug={importShareSlug}
        deviceId={selectedDeviceId}
        onClose={() => {
          if (importShareSlug) {
            // 本会话不再为它弹
            handledShareSlugsRef.current.add(importShareSlug);
            // 没导入就关（取消/×/Esc）→ 持久忽略，重启也不弹；导入过则清除
            try {
              const dismissed = JSON.parse(
                localStorage.getItem("dismissedShareSlugs") ?? "[]",
              );
              const list = Array.isArray(dismissed) ? dismissed : [];
              const next = importedFromShareRef.current
                ? list.filter((s) => s !== importShareSlug)
                : list.includes(importShareSlug)
                  ? list
                  : [...list, importShareSlug].slice(-50);
              localStorage.setItem("dismissedShareSlugs", JSON.stringify(next));
            } catch {
              /* localStorage 不可用就算了 */
            }
          }
          importedFromShareRef.current = false;
          setImportShareOpen(false);
        }}
        showToast={showToast}
        onImported={(name) => {
          importedFromShareRef.current = true;
          handledShareSlugsRef.current.add(importShareSlug ?? "");
          void refreshConfigs();
          setSelectedConfig(name);
        }}
      />

      <ClosePromptModal
        open={showClosePrompt}
        initialCloseToTray={closePromptInitialTray}
        onSelect={handleClosePromptSelect}
      />

      <ResolutionConfirmModal
        confirmation={resolutionConfirm}
        monitorName={
          resolutionConfirm
            ? (() => {
                const m = monitors.find((item) => item.device_id === resolutionConfirm.device_id);
                return m ? getMonitorDisplayName(m) : resolutionConfirm.device_id;
              })()
            : undefined
        }
        busy={resolutionConfirmBusy}
        onConfirm={handleConfirmResolution}
        onRevert={handleRevertResolution}
      />

      <IccEffectPreviewModal
        open={iccEffectPreviewOpen}
        imageBase64={iccEffectPreview}
        profileName={activeProfile}
        savedPath={iccEffectPreviewPath}
        onOpenFolder={async () => {
          try {
            await invoke("open_icc_effect_preview_directory");
          } catch (err) {
            showToast("error", `打开效果图目录失败：${String(err)}`);
          }
        }}
        onClose={() => setIccEffectPreviewOpen(false)}
      />
    </div>
  );
}

export default App;
