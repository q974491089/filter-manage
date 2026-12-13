import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AuthSession } from "../../lib/auth";
import {
  BUILTIN_SCENES,
  builtinScene,
  isNeutralPreview,
  loadBuiltinOriginal,
  peekBuiltinOriginal,
  peekBuiltinPreview,
  renderBuiltinPreview,
  type BuiltinSceneId,
} from "../../lib/builtinPreview";
import { debugNote } from "../../lib/debug";
import { base64ToBytes, sha256Hex } from "../../lib/gatewayUpload";
import { invoke } from "../../lib/ipc";
import {
  analyzeImportedResolution,
  formatBytes,
  pickUniquePresetName,
  type DisplayModeList,
  type ResolutionAnalysis,
} from "../../lib/planImport";
import {
  favoriteMarketPlan,
  fetchMarketPlanIccBase64,
  getMarketPlan,
  importMarketPlanIcc,
  isUnauthorizedPlanMarketError,
  likeMarketPlan,
  parsePlanMarketError,
  planMarketAssetUrl,
  reportMarketPlanImport,
  unfavoriteMarketPlan,
  unlikeMarketPlan,
  type MarketPlan,
} from "../../lib/planMarket";
import { useModalAccessibility } from "../../hooks/useModalAccessibility";
import { Icon } from "../Icon";
import SegmentedTabs from "../SegmentedTabs";
import SharedAvatar from "../SharedAvatar";
import ReportPlanModal from "./ReportPlanModal";

/** 按 iccSha256 缓存远程拉取的 ICC base64（仅内存，不落盘，上限 16 份） */
const ICC_PREVIEW_CACHE_LIMIT = 16;
const iccPreviewBase64Cache = new Map<string, string>();

function rememberIccPreviewBase64(sha: string, base64: string) {
  iccPreviewBase64Cache.delete(sha);
  iccPreviewBase64Cache.set(sha, base64);
  while (iccPreviewBase64Cache.size > ICC_PREVIEW_CACHE_LIMIT) {
    const oldest = iccPreviewBase64Cache.keys().next().value;
    if (!oldest) break;
    iccPreviewBase64Cache.delete(oldest);
  }
}

interface ColorConfigPayload {
  name: string;
  brightness: number;
  contrast: number;
  gamma: number;
  digital_vibrance: number;
  rgb_r?: number;
  rgb_g?: number;
  rgb_b?: number;
  resolution?: string | null;
  icc_profile: string | null;
}

export interface PlanDetailModalProps {
  plan: MarketPlan | null;
  session: AuthSession | null;
  selectedDeviceId?: string;
  onClose: () => void;
  onOpenLogin: () => void;
  onPlanUpdated: (updated: MarketPlan) => void;
  onPlanImported: (name: string, importedIcc: boolean) => Promise<void> | void;
  onApplyImportedConfig: (name: string) => Promise<void>;
  showToast: (type: "success" | "error", text: string) => void;
}

type PreviewViewMode = "cover" | "effect" | "original";

function formatDate(raw: string): string {
  if (!raw) return "";
  const time = Date.parse(raw);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

export default function PlanDetailModal({
  plan,
  session,
  selectedDeviceId,
  onClose,
  onOpenLogin,
  onPlanUpdated,
  onPlanImported,
  onApplyImportedConfig,
  showToast,
}: PlanDetailModalProps) {
  const open = plan !== null;
  const [scene, setScene] = useState<BuiltinSceneId>("deltaforce");
  const [viewMode, setViewMode] = useState<PreviewViewMode>("effect");
  const [coverFailed, setCoverFailed] = useState(false);

  const [iccBase64, setIccBase64] = useState<string | null>(null);
  const [iccPreviewLoading, setIccPreviewLoading] = useState(false);
  const [iccPreviewNote, setIccPreviewNote] = useState<string | null>(null);

  const [originalUrl, setOriginalUrl] = useState<string>("");
  const [effectUrl, setEffectUrl] = useState<string | null>(null);
  const [effectBusy, setEffectBusy] = useState(false);

  const [resCompat, setResCompat] = useState<ResolutionAnalysis | null>(null);
  const [likePending, setLikePending] = useState(false);
  const [favoritePending, setFavoritePending] = useState(false);
  const [importing, setImporting] = useState(false);
  const [stage, setStage] = useState("");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const modalRef = useModalAccessibility(
    open,
    onClose,
    !reportOpen && !zoomOpen,
    !importing,
  );

  const adminCoverUrl = plan ? planMarketAssetUrl(plan.coverKey || plan.thumbKey) : "";
  const hasAdminCover = Boolean(adminCoverUrl) && !coverFailed;
  const planId = plan?.id ?? "";
  const planIccSha = plan?.iccSha256 ?? "";
  const planResolution = plan?.resolution ?? "";
  const planSceneRaw = plan?.previewScene ?? "";

  // 打开新方案时重置预览状态
  useEffect(() => {
    if (!plan) return;
    const defaultScene = builtinScene(plan.previewScene);
    setScene(defaultScene);
    setCoverFailed(false);
    setViewMode(planMarketAssetUrl(plan.coverKey || plan.thumbKey) ? "cover" : "effect");
    setIccBase64(null);
    setIccPreviewLoading(false);
    setIccPreviewNote(null);
    setEffectUrl(null);
    setResCompat(null);
    setStage("");
    setZoomOpen(false);
    setReportOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planId]);

  const onPlanUpdatedRef = useRef(onPlanUpdated);
  onPlanUpdatedRef.current = onPlanUpdated;

  // 列表接口已返回完整方案字段，普通点开详情不额外发请求；
  // 仅当详情弹窗处于打开态且用户在弹窗内完成登录/切换账号时，补拉一次个人点赞/收藏态。
  const sessionAccountId = session?.account.id ?? null;
  const openedSessionAccountIdRef = useRef<string | null>(sessionAccountId);
  useEffect(() => {
    openedSessionAccountIdRef.current = sessionAccountId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, planId]);

  useEffect(() => {
    if (!open || !planId || plan?.status !== "PUBLISHED") return;
    if (openedSessionAccountIdRef.current === sessionAccountId) return;
    openedSessionAccountIdRef.current = sessionAccountId;
    if (sessionAccountId === null) return;

    let cancelled = false;
    void getMarketPlan(planId)
      .then((fresh) => {
        if (!cancelled) onPlanUpdatedRef.current(fresh);
      })
      .catch(() => {
        // 使用列表快照展示即可，不打扰用户
      });
    return () => {
      cancelled = true;
    };
  }, [open, planId, plan?.status, sessionAccountId]);

  // 放大层打开时拦截 Esc，不连带关掉详情弹窗
  useEffect(() => {
    if (!zoomOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setZoomOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [zoomOpen]);

  // 按需拉取方案附带的 ICC（内存按 sha256 缓存，不写盘），失败时降级纯参数模拟
  useEffect(() => {
    if (!open || !planId || !planIccSha) {
      setIccBase64(null);
      setIccPreviewLoading(false);
      setIccPreviewNote(null);
      return;
    }
    const cached = iccPreviewBase64Cache.get(planIccSha);
    if (cached) {
      setIccBase64(cached);
      setIccPreviewLoading(false);
      setIccPreviewNote(null);
      return;
    }
    let cancelled = false;
    setIccPreviewLoading(true);
    setIccPreviewNote(null);
    void fetchMarketPlanIccBase64(planId)
      .then((encoded) => {
        if (cancelled) return;
        rememberIccPreviewBase64(planIccSha, encoded);
        setIccBase64(encoded);
      })
      .catch((err) => {
        if (cancelled) return;
        debugNote(`广场详情拉取 ICC 预览失败（降级纯参数）：${String(err)}`);
        setIccBase64(null);
        setIccPreviewNote("ICC 预览加载失败，仅展示参数效果");
      })
      .finally(() => {
        if (!cancelled) setIccPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, planId, planIccSha]);

  // 加载当前场景内置原图
  useEffect(() => {
    if (!open) return;
    const cached = peekBuiltinOriginal(scene);
    if (cached) {
      setOriginalUrl(cached);
      return;
    }
    let cancelled = false;
    void loadBuiltinOriginal(scene)
      .then((url) => {
        if (!cancelled) setOriginalUrl(url);
      })
      .catch(() => {
        if (!cancelled) setOriginalUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [open, scene]);

  // 调用 Rust render_builtin_icc_preview 精确模拟「参数 + ICC VCGT」
  const colorSignature = plan
    ? JSON.stringify(plan.color)
    : "";
  useEffect(() => {
    if (!open || !plan) {
      setEffectUrl(null);
      setEffectBusy(false);
      return;
    }
    // 含 ICC 且正在下载 ICC 时等待下载完成（避免渲染两遍）
    if (plan.iccSha256 && iccPreviewLoading) {
      setEffectBusy(true);
      return;
    }
    if (!iccBase64 && isNeutralPreview(plan.color)) {
      setEffectUrl(null);
      setEffectBusy(false);
      return;
    }
    const opts = {
      scene,
      settings: plan.color,
      iccBase64,
      iccToken: iccBase64 ? `market:${plan.iccSha256}` : "none",
    };
    const cached = peekBuiltinPreview(opts);
    if (cached) {
      setEffectUrl(cached);
      setEffectBusy(false);
      return;
    }
    let cancelled = false;
    setEffectBusy(true);
    void renderBuiltinPreview(opts)
      .then((url) => {
        if (!cancelled) setEffectUrl(url);
      })
      .catch((err) => {
        debugNote(`广场详情渲染模拟效果失败：${String(err)}`);
        if (!cancelled) setEffectUrl(null);
      })
      .finally(() => {
        if (!cancelled) setEffectBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, planId, scene, colorSignature, iccBase64, iccPreviewLoading]);

  // 预检目标显示器分辨率兼容性
  useEffect(() => {
    if (!open || !planResolution) {
      setResCompat(null);
      return;
    }
    let cancelled = false;
    void invoke<DisplayModeList>("get_display_modes", {
      deviceId: selectedDeviceId ?? null,
    })
      .then((list) => {
        if (!cancelled) setResCompat(analyzeImportedResolution(planResolution, list));
      })
      .catch((err) => {
        debugNote(`广场详情预检分辨率失败：${String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [open, planId, planResolution, selectedDeviceId]);

  // 官方封面加载失败时自动切回模拟效果
  useEffect(() => {
    if (coverFailed && viewMode === "cover") {
      setViewMode("effect");
    }
  }, [coverFailed, viewMode]);

  if (!open || !plan) return null;

  const activeSceneMeta =
    BUILTIN_SCENES.find((item) => item.id === scene) ?? BUILTIN_SCENES[0];
  const fallbackOriginal = originalUrl || peekBuiltinOriginal(scene) || "";
  const shownImage =
    viewMode === "cover" && hasAdminCover
      ? adminCoverUrl
      : viewMode === "original"
        ? fallbackOriginal
        : effectUrl || fallbackOriginal;
  const previewBadgeText =
    viewMode === "cover" && hasAdminCover
      ? "官方封面"
      : viewMode === "original"
        ? "内置原图"
        : effectBusy
          ? "正在生成预览…"
          : effectUrl
            ? plan.iccSha256 && iccBase64
              ? "模拟效果（含 ICC）"
              : "模拟效果"
            : "内置原图";

  const handleToggleLike = async () => {
    if (!session) {
      onOpenLogin();
      return;
    }
    if (likePending) return;
    const nextLiked = !plan.likedByMe;
    const optimisticCount = Math.max(0, plan.likeCount + (nextLiked ? 1 : -1));
    setLikePending(true);
    onPlanUpdated({ ...plan, likedByMe: nextLiked, likeCount: optimisticCount });
    try {
      const res = nextLiked
        ? await likeMarketPlan(plan.id)
        : await unlikeMarketPlan(plan.id);
      onPlanUpdated({ ...plan, likedByMe: res.liked, likeCount: res.likeCount });
    } catch (err) {
      onPlanUpdated(plan);
      if (isUnauthorizedPlanMarketError(err)) {
        onOpenLogin();
        return;
      }
      showToast("error", parsePlanMarketError(err).message);
    } finally {
      setLikePending(false);
    }
  };

  const handleToggleFavorite = async () => {
    if (!session) {
      onOpenLogin();
      return;
    }
    if (favoritePending) return;
    const nextFav = !plan.favoritedByMe;
    const optimisticCount = Math.max(0, plan.favoriteCount + (nextFav ? 1 : -1));
    setFavoritePending(true);
    onPlanUpdated({ ...plan, favoritedByMe: nextFav, favoriteCount: optimisticCount });
    try {
      const res = nextFav
        ? await favoriteMarketPlan(plan.id)
        : await unfavoriteMarketPlan(plan.id);
      onPlanUpdated({
        ...plan,
        favoritedByMe: res.favorited,
        favoriteCount: res.favoriteCount,
      });
    } catch (err) {
      onPlanUpdated(plan);
      if (isUnauthorizedPlanMarketError(err)) {
        onOpenLogin();
        return;
      }
      showToast("error", parsePlanMarketError(err).message);
    } finally {
      setFavoritePending(false);
    }
  };

  const handleOpenReport = () => {
    if (!session) {
      onOpenLogin();
      return;
    }
    setReportOpen(true);
  };

  const doImport = async (applyImmediately: boolean) => {
    if (importing) return;
    setImporting(true);
    let importedIcc = false;
    try {
      let iccProfile: string | null = null;
      if (plan.iccSha256) {
        setStage("检查本地 ICC 文件…");
        let matchedLocal = false;
        if (plan.iccName) {
          try {
            const localFile = await invoke<{ base64: string }>("read_icc_file", {
              name: plan.iccName,
            });
            const localSha = await sha256Hex(base64ToBytes(localFile.base64).buffer as ArrayBuffer);
            if (localSha === plan.iccSha256) {
              iccProfile = plan.iccName;
              matchedLocal = true;
              debugNote(`本机已有相同 ICC「${plan.iccName}」，跳过下载`);
            }
          } catch {
            // 本机不存在该文件名，走下载安装（Rust 层仍会对全部已安装 ICC 做内容去重）
          }
        }

        if (!matchedLocal) {
          setStage("下载并安装 ICC 文件…");
          try {
            iccProfile = await importMarketPlanIcc(
              plan.id,
              plan.iccName || plan.title,
            );
            importedIcc = true;
          } catch (err) {
            debugNote(`广场 ICC 安装失败：${String(err)}`);
            showToast(
              "error",
              `ICC 安装失败（${err instanceof Error ? err.message : String(err)}），方案仍会导入但不含 ICC`,
            );
          }
        }
      }

      setStage("保存本地方案…");
      const existing = await invoke<Array<{ name?: string }>>("list_configs").catch(
        () => [] as Array<{ name?: string }>,
      );
      const existingNames = (Array.isArray(existing) ? existing : [])
        .map((item) => (typeof item === "string" ? item : item?.name ?? ""))
        .filter(Boolean);
      const savedName = pickUniquePresetName(plan.title, existingNames, "广场", "广场方案");

      let resolution: string | null = plan.resolution || null;
      let resNote: string | null = null;
      if (resolution) {
        try {
          const list = await invoke<DisplayModeList>("get_display_modes", {
            deviceId: selectedDeviceId ?? null,
          });
          const compat = analyzeImportedResolution(resolution, list);
          resolution = compat.value;
          resNote = compat.note;
        } catch (err) {
          debugNote(`导入前分辨率复检失败（保留原值）：${String(err)}`);
        }
      }

      const config: ColorConfigPayload = {
        name: savedName,
        brightness: plan.color.brightness,
        contrast: plan.color.contrast,
        gamma: plan.color.gamma,
        digital_vibrance: plan.color.digitalVibrance,
        rgb_r: plan.color.rgbR,
        rgb_g: plan.color.rgbG,
        rgb_b: plan.color.rgbB,
        resolution,
        icc_profile: iccProfile,
      };
      await invoke("save_config", { config });

      // 异步尽力上报导入计数并更新详情/卡片显示
      void reportMarketPlanImport(plan.id).then((res) => {
        if (res && typeof res.importCount === "number") {
          onPlanUpdated({ ...plan, importCount: res.importCount });
        }
      });

      await onPlanImported(savedName, importedIcc);
      debugNote(`从方案广场导入「${savedName}」${resNote ? `（${resNote}）` : ""}`);

      if (applyImmediately) {
        setStage("正在应用到显示器…");
        await onApplyImportedConfig(savedName);
        if (resNote) {
          showToast("success", `已导入并应用「${savedName}」；${resNote}`);
        }
      } else {
        showToast(
          "success",
          resNote ? `已导入「${savedName}」；${resNote}` : `已导入「${savedName}」`,
        );
      }
      onClose();
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
      setStage("");
    }
  };

  const paramCells: Array<[string, string]> = [
    ["亮度", String(plan.color.brightness)],
    ["对比度", String(plan.color.contrast)],
    ["Gamma", String(plan.color.gamma)],
    ["数字振动", String(plan.color.digitalVibrance)],
    ["RGB 增益", `${plan.color.rgbR} / ${plan.color.rgbG} / ${plan.color.rgbB}`],
    [
      "分辨率",
      plan.resolution
        ? resCompat && resCompat.value === null
          ? `${plan.resolution}（将移除）`
          : plan.resolution
        : "不调整",
    ],
  ];

  const viewModeItems: Array<{ id: PreviewViewMode; label: string }> = hasAdminCover
    ? [
        { id: "cover", label: "官方封面" },
        { id: "effect", label: "效果" },
        { id: "original", label: "原图" },
      ]
    : [
        { id: "original", label: "原图" },
        { id: "effect", label: "效果" },
      ];

  const categoryBreadcrumb = plan.parentCategoryName
    ? `${plan.parentCategoryName} · ${plan.categoryName || plan.categoryKey}`
    : plan.categoryName || plan.categoryKey;

  return (
    <div
      data-components="PlanDetailModal"
      data-name="plan-detail-modal"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[2px] sm:p-5"
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-detail-title"
        tabIndex={-1}
        className="relative z-[110] flex w-[680px] max-w-[95vw] max-h-[92vh] flex-col overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container animate-[slide-fade-up_0.24s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
      >
        {/* 头部品牌色洗染 */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-28"
          style={{
            backgroundImage:
              "radial-gradient(120% 120% at 50% 0%, rgb(var(--color-primary) / 0.07), transparent 62%)",
          }}
        />

        {/* Header */}
        <div className="relative flex items-start justify-between gap-md border-b border-outline-variant/15 px-lg pt-lg pb-md shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-xs">
              {plan.isOfficial ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-[11px] font-semibold leading-none text-on-primary">
                  <Icon name="verified" filled className="text-[12px]" />
                  官方
                </span>
              ) : null}
              {plan.isFeatured ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/25">
                  <Icon name="star" filled className="text-[12px]" />
                  精选
                </span>
              ) : null}
              {categoryBreadcrumb ? (
                <span className="rounded bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary">
                  {categoryBreadcrumb}
                </span>
              ) : null}
            </div>
            <h2
              id="plan-detail-title"
              className="mt-xs break-words font-headline-sm text-headline-sm text-on-surface"
            >
              {plan.title}
            </h2>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-xs text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors disabled:opacity-40"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Body */}
        <div className="relative flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="space-y-lg px-lg py-lg">
            {/* 视觉对比预览区 */}
            <div className="space-y-xs">
              <div className="overflow-hidden rounded-lg border border-outline-variant/20 bg-surface-container-highest">
                <div className="relative aspect-video w-full overflow-hidden">
                  {viewMode !== "cover" ? (
                    <SegmentedTabs
                      items={BUILTIN_SCENES.map((item) => ({
                        id: item.id,
                        label: item.game,
                      }))}
                      value={scene}
                      onChange={setScene}
                      variant="overlay"
                      size="sm"
                      ariaLabel="切换预览游戏场景"
                      className="absolute right-sm top-sm z-10"
                    />
                  ) : null}

                  <button
                    type="button"
                    onClick={() => shownImage && setZoomOpen(true)}
                    aria-label="放大查看预览图"
                    className="group relative block h-full w-full cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                  >
                    {shownImage ? (
                      <img
                        src={shownImage}
                        alt={plan.title}
                        draggable={false}
                        onError={() => {
                          if (viewMode === "cover") setCoverFailed(true);
                        }}
                        className="h-full w-full object-contain"
                      />
                    ) : (
                      <div className="h-full w-full animate-pulse bg-surface-container-highest motion-reduce:animate-none" />
                    )}
                    <span className="pointer-events-none absolute bottom-sm right-sm flex items-center gap-xs rounded-md bg-black/60 backdrop-blur-md ring-1 ring-white/12 px-sm py-xs text-[11px] text-white opacity-80 transition-opacity group-hover:opacity-100">
                      <Icon name="zoom_in" className="text-[14px]" />
                      点击放大
                    </span>
                  </button>

                  <span className="pointer-events-none absolute left-sm top-sm rounded-md bg-black/60 backdrop-blur-md ring-1 ring-white/12 px-sm py-xs text-[11px] text-white">
                    {previewBadgeText}
                  </span>
                </div>

                {/* 预览底栏：场景说明 + 原图/效果切换 */}
                <div className="flex flex-wrap items-center justify-between gap-sm bg-surface-container px-sm py-xs">
                  <span className="text-[11px] text-on-surface-variant">
                    {viewMode === "cover" && hasAdminCover
                      ? "官方方案封面图 · 可切到「效果」对比真实画面"
                      : `${activeSceneMeta.name} · ${activeSceneMeta.game}${
                          scene === builtinScene(planSceneRaw) ? "（推荐场景）" : ""
                        }`}
                  </span>
                  <SegmentedTabs
                    items={viewModeItems}
                    value={viewMode}
                    onChange={setViewMode}
                    variant="surface"
                    size="sm"
                    ariaLabel="预览模式对比"
                    className="relative shrink-0"
                  />
                </div>
              </div>

              {iccPreviewNote ? (
                <p
                  role="status"
                  className="flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
                >
                  <Icon name="warning" className="text-[14px]" />
                  {iccPreviewNote}
                </p>
              ) : null}
            </div>

            {/* 作者信息与互动按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-md rounded-lg border border-outline-variant/15 bg-surface-container-high/40 px-md py-sm">
              <div className="flex min-w-0 items-center gap-sm">
                <SharedAvatar avatarId={plan.avatarId} />
                <div className="min-w-0">
                  <div className="truncate font-label-md text-label-md text-on-surface">
                    {plan.authorName || "匿名用户"}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-sm text-[11px] text-on-surface-variant">
                    {formatDate(plan.createdAt) ? (
                      <span>发布于 {formatDate(plan.createdAt)}</span>
                    ) : null}
                    <span className="tabular-nums">{plan.importCount} 次导入</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-xs">
                <button
                  type="button"
                  data-name="detail-like-button"
                  disabled={likePending}
                  aria-pressed={plan.likedByMe}
                  onClick={() => void handleToggleLike()}
                  className={`inline-flex h-8 items-center gap-1 rounded-md border px-2.5 font-label-md text-label-md tabular-nums transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                    plan.likedByMe
                      ? "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                      : "border-outline-variant/30 bg-surface-container text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface"
                  }`}
                >
                  <Icon name="favorite" filled={plan.likedByMe} className="text-[15px]" />
                  <span>{plan.likeCount}</span>
                </button>

                <button
                  type="button"
                  data-name="detail-favorite-button"
                  disabled={favoritePending}
                  aria-pressed={plan.favoritedByMe}
                  onClick={() => void handleToggleFavorite()}
                  className={`inline-flex h-8 items-center gap-1 rounded-md border px-2.5 font-label-md text-label-md tabular-nums transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                    plan.favoritedByMe
                      ? "border-primary/45 bg-primary/12 text-primary"
                      : "border-outline-variant/30 bg-surface-container text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface"
                  }`}
                >
                  <Icon
                    name="bookmark"
                    filled={plan.favoritedByMe}
                    className="text-[15px]"
                  />
                  <span>{plan.favoritedByMe ? "已收藏" : "收藏"}</span>
                  <span className="text-[11px] opacity-80">{plan.favoriteCount}</span>
                </button>

                <button
                  type="button"
                  data-name="detail-report-button"
                  onClick={handleOpenReport}
                  title="举报该方案"
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-outline-variant/25 px-2.5 font-label-md text-label-md text-on-surface-variant hover:bg-error/10 hover:border-error/30 hover:text-error transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                >
                  <Icon name="flag" className="text-[15px]" />
                  举报
                </button>
              </div>
            </div>

            {/* 方案说明 */}
            {plan.description ? (
              <div className="space-y-xs">
                <h3 className="font-label-md text-label-md text-on-surface-variant">
                  方案说明
                </h3>
                <p className="whitespace-pre-wrap rounded-lg bg-surface-container-high/40 px-md py-sm text-body-sm leading-relaxed text-on-surface">
                  {plan.description}
                </p>
              </div>
            ) : null}

            {/* 适用显示器与标签 */}
            {plan.panel || plan.tags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {plan.panel ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-outline-variant/25 bg-surface-container-high/60 px-2.5 py-1 text-[12px] text-on-surface">
                    <Icon name="monitor" className="text-[14px] text-primary" />
                    适用显示器：{plan.panel}
                  </span>
                ) : null}
                {plan.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-md bg-surface-container-high px-2.5 py-1 text-[12px] text-on-surface-variant"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
            ) : null}

            {/* 完整色彩参数网格 */}
            <div className="space-y-xs">
              <h3 className="font-label-md text-label-md text-on-surface-variant">
                色彩与显示参数
              </h3>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {paramCells.map(([label, value]) => (
                  <div
                    key={label}
                    className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-outline-variant/12 bg-surface-container-high/50 px-3 py-2"
                  >
                    <span className="text-[11px] text-on-surface-variant/85">
                      {label}
                    </span>
                    <span className="truncate text-[13px] font-semibold text-on-surface tabular-nums">
                      {value}
                    </span>
                  </div>
                ))}
              </div>
              {resCompat?.note ? (
                <div
                  role="status"
                  className="flex items-start gap-xs rounded-md bg-tertiary/10 px-md py-sm text-[11px] leading-relaxed text-tertiary"
                >
                  <Icon name="info" className="mt-0.5 shrink-0 text-[14px]" />
                  <span>{resCompat.note}</span>
                </div>
              ) : null}
            </div>

            {/* ICC 配置文件卡片 */}
            <div className="space-y-xs">
              <h3 className="font-label-md text-label-md text-on-surface-variant">
                ICC 色彩文件
              </h3>
              <div className="flex items-start gap-sm rounded-lg border border-outline-variant/15 bg-surface-container-high/40 px-md py-sm">
                <Icon
                  name={plan.iccSha256 ? "layers" : "info"}
                  className={`mt-0.5 shrink-0 text-[18px] ${
                    plan.iccSha256 ? "text-primary" : "text-on-surface-variant"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  {plan.iccSha256 ? (
                    <>
                      <div className="flex flex-wrap items-baseline justify-between gap-sm">
                        <span className="break-all font-mono text-[12px] font-medium text-on-surface">
                          {plan.iccName || "附带 ICC 色彩配置文件"}
                        </span>
                        {plan.sizeBytes > 0 ? (
                          <span className="shrink-0 text-[11px] text-on-surface-variant tabular-nums">
                            {formatBytes(plan.sizeBytes)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-on-surface-variant">
                        导入时将自动校验并安装到系统色彩目录；若本机已有相同文件会自动去重复用。
                      </p>
                    </>
                  ) : (
                    <p className="text-body-sm text-on-surface-variant">
                      该方案为纯参数方案，不附带 ICC 色彩配置文件。
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Footer：双模式导入 */}
        <div className="relative flex shrink-0 flex-wrap items-center justify-between gap-sm border-t border-outline-variant/15 bg-surface-container px-lg py-md">
          <span className="mr-auto text-[11px] text-on-surface-variant">{stage}</span>
          <div className="flex items-center gap-sm">
            <button
              type="button"
              disabled={importing}
              onClick={onClose}
              className="h-9 rounded-md px-md font-label-md text-label-md text-on-surface-variant hover:bg-surface-variant/50 transition-colors disabled:opacity-50"
            >
              关闭
            </button>
            <button
              type="button"
              data-name="detail-import-only-button"
              disabled={importing}
              onClick={() => void doImport(false)}
              className="inline-flex h-9 items-center gap-xs rounded-md border border-primary/45 px-md font-label-md text-label-md text-primary hover:bg-primary/12 transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
            >
              <Icon name="download" className="text-[16px]" />
              {importing ? "处理中…" : "仅导入"}
            </button>
            <button
              type="button"
              data-name="detail-import-apply-button"
              disabled={importing}
              onClick={() => void doImport(true)}
              className="inline-flex h-9 items-center gap-xs rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm hover:brightness-110 transition-all disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <Icon name="play_arrow" className="text-[17px]" />
              {importing ? stage || "处理中…" : "导入并立即应用"}
            </button>
          </div>
        </div>
      </div>

      {/* 举报子弹窗 */}
      <ReportPlanModal
        open={reportOpen}
        plan={plan}
        onClose={() => setReportOpen(false)}
        onUnauthorized={onOpenLogin}
        showToast={showToast}
      />

      {/* 图片放大层 */}
      {zoomOpen && shownImage
        ? createPortal(
            <div
              data-components="PlanDetailModal"
              data-name="plan-detail-zoom"
              role="dialog"
              aria-modal="true"
              aria-label="预览图放大查看"
              onClick={() => setZoomOpen(false)}
              className="fixed inset-0 z-[250] flex flex-col items-center justify-center gap-md bg-black/90 p-4 sm:p-8"
            >
              <img
                src={shownImage}
                alt={plan.title}
                draggable={false}
                onClick={(e) => e.stopPropagation()}
                className="max-h-[82vh] max-w-[95vw] rounded-md object-contain shadow-2xl"
              />
              <div
                className="flex flex-wrap items-center justify-center gap-sm"
                onClick={(e) => e.stopPropagation()}
              >
                <span className="text-label-sm text-white/75">{previewBadgeText}</span>
                <SegmentedTabs
                  items={viewModeItems}
                  value={viewMode}
                  onChange={setViewMode}
                  variant="overlay"
                  size="sm"
                  ariaLabel="放大预览模式切换"
                  className="relative"
                />
                <button
                  type="button"
                  onClick={() => setZoomOpen(false)}
                  aria-label="关闭放大预览"
                  className="grid h-8 w-8 place-items-center rounded-md text-white/75 hover:bg-white/15 hover:text-white transition-colors"
                >
                  <Icon name="close" className="text-[18px]" />
                </button>
              </div>
              <p className="text-[11px] text-white/45">点击空白处或按 Esc 关闭</p>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
