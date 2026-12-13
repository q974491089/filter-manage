import { useEffect, useState } from "react";
import { planMarketAssetUrl, type MarketPlan } from "../../lib/planMarket";
import {
  peekPureParamThumbnail,
  renderPureParamThumbnail,
} from "../../lib/planPreviewCanvas";
import { Icon } from "../Icon";
import SharedAvatar from "../SharedAvatar";

export interface PlanCardProps {
  plan: MarketPlan;
  mode: "discover" | "favorites" | "mine";
  publishEnabled?: boolean;
  likePending?: boolean;
  onOpenDetail: (plan: MarketPlan) => void;
  onToggleLike: (plan: MarketPlan) => void;
  onEdit?: (plan: MarketPlan) => void;
  onDelete?: (plan: MarketPlan) => void;
}

export default function PlanCard({
  plan,
  mode,
  publishEnabled = false,
  likePending = false,
  onOpenDetail,
  onToggleLike,
  onEdit,
  onDelete,
}: PlanCardProps) {
  const adminCoverUrl = planMarketAssetUrl(plan.thumbKey || plan.coverKey);
  const [coverFailed, setCoverFailed] = useState(false);
  const useAdminCover = Boolean(adminCoverUrl) && !coverFailed;

  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    useAdminCover ? null : peekPureParamThumbnail(plan.previewScene, plan.color),
  );

  useEffect(() => {
    setCoverFailed(false);
  }, [adminCoverUrl]);

  const colorKey = [
    plan.previewScene,
    plan.color.brightness,
    plan.color.contrast,
    plan.color.gamma,
    plan.color.digitalVibrance,
    plan.color.rgbR,
    plan.color.rgbG,
    plan.color.rgbB,
  ].join("|");

  useEffect(() => {
    if (useAdminCover) return;
    const cached = peekPureParamThumbnail(plan.previewScene, plan.color);
    if (cached) {
      setThumbUrl(cached);
      return;
    }
    let cancelled = false;
    void renderPureParamThumbnail(plan.previewScene, plan.color)
      .then((url) => {
        if (!cancelled) setThumbUrl(url);
      })
      .catch(() => {
        if (!cancelled) setThumbUrl(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useAdminCover, colorKey]);

  const isRemoved = plan.status === "REMOVED_BY_ADMIN";
  const canOpenDetail = !isRemoved;
  const shownImage = useAdminCover ? adminCoverUrl : thumbUrl;
  const hasIcc = Boolean(plan.iccSha256);
  const displayTags = plan.tags.slice(0, 3);

  return (
    <article
      data-components="PlanCard"
      data-name={`plan-card-${plan.id}`}
      onClick={() => {
        if (canOpenDetail) onOpenDetail(plan);
      }}
      onKeyDown={(e) => {
        if (canOpenDetail && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onOpenDetail(plan);
        }
      }}
      tabIndex={canOpenDetail ? 0 : undefined}
      role={canOpenDetail ? "button" : undefined}
      className={`group flex flex-col overflow-hidden rounded-xl border bg-surface-container dark:bg-surface-container-low shadow-sm transition-all duration-200 ease-out focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
        isRemoved
          ? "border-error/30 opacity-90"
          : "border-outline-variant/20 dark:border-white/[0.08] hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md hover:shadow-black/10 dark:hover:shadow-black/35 cursor-pointer motion-reduce:hover:translate-y-0"
      }`}
    >
      {/* 16:9 预览区 */}
      <div
        data-name="plan-card-preview"
        className="relative aspect-video w-full overflow-hidden bg-surface-container-highest"
      >
        {shownImage ? (
          <img
            src={shownImage}
            alt={plan.title}
            draggable={false}
            onError={() => {
              if (useAdminCover) setCoverFailed(true);
            }}
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
        ) : (
          <div className="h-full w-full animate-pulse bg-surface-container-highest motion-reduce:animate-none" />
        )}

        {/* 底部极淡暗角，让画面自然过渡到卡片信息区 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-black/35 via-black/10 to-transparent opacity-70 transition-opacity duration-200 group-hover:opacity-45"
        />

        {/* 左上角徽标：官方 / 精选 */}
        {(plan.isOfficial || plan.isFeatured) && (
          <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5">
            {plan.isOfficial ? (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-primary/95 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-on-primary shadow-sm ring-1 ring-white/15 backdrop-blur-sm">
                <Icon name="verified" filled className="text-[12px]" />
                官方
              </span>
            ) : null}
            {plan.isFeatured ? (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-amber-300 shadow-sm ring-1 ring-amber-400/35 backdrop-blur-md">
                <Icon name="star" filled className="text-[12px]" />
                精选
              </span>
            ) : null}
          </div>
        )}

        {/* 右上角徽标：含 ICC */}
        {hasIcc ? (
          <span className="pointer-events-none absolute right-2.5 top-2.5 inline-flex items-center gap-1 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-medium leading-none text-white/95 ring-1 ring-white/12 backdrop-blur-md">
            <Icon name="layers" className="text-[12px]" />
            含 ICC
          </span>
        ) : null}
      </div>

      {/* 卡片信息区 */}
      <div className="flex flex-1 flex-col gap-2.5 p-3.5">
        <div className="flex items-start justify-between gap-sm">
          <h3
            title={plan.title}
            className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-snug tracking-[-0.01em] text-on-surface transition-colors group-hover:text-primary"
          >
            {plan.title}
          </h3>
          {mode === "mine" ? (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none ${
                isRemoved
                  ? "bg-error/12 text-error"
                  : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
              }`}
            >
              {isRemoved ? "已下架" : "已发布"}
            </span>
          ) : null}
        </div>

        {/* 一级元信息：分类强调芯片 + 显示器型号（无多余边框，降低噪点） */}
        {(plan.categoryName || plan.categoryKey || plan.panel) ? (
          <div className="flex items-center gap-2 min-w-0">
            {plan.categoryName || plan.categoryKey ? (
              <span className="shrink-0 rounded bg-primary/10 px-2 py-0.5 text-[11px] font-medium leading-tight text-primary">
                {plan.categoryName || plan.categoryKey}
              </span>
            ) : null}
            {plan.panel ? (
              <span
                title={plan.panel}
                className="inline-flex min-w-0 items-center gap-1 truncate text-[11.5px] text-on-surface-variant/85"
              >
                <Icon name="monitor" className="shrink-0 text-[13px] text-on-surface-variant/65" />
                <span className="truncate">{plan.panel}</span>
              </span>
            ) : null}
          </div>
        ) : null}

        {/* 可选标签（轻量化次级呈现） */}
        {displayTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {displayTags.map((tag) => (
              <span
                key={tag}
                className="max-w-[110px] truncate rounded bg-surface-container-high/70 dark:bg-surface-container-highest/50 px-1.5 py-0.5 text-[11px] text-on-surface-variant/85"
              >
                #{tag}
              </span>
            ))}
          </div>
        ) : null}

        {/* 管理员下架原因（仅我的发布 - 已下架项） */}
        {mode === "mine" && isRemoved ? (
          <div
            data-name="plan-remove-reason"
            className="flex items-start gap-1.5 rounded-lg border border-error/25 bg-error/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-error"
          >
            <Icon name="warning" className="mt-0.5 shrink-0 text-[14px]" />
            <span className="break-words">
              下架原因：{plan.removeReason || "该方案已被管理员下架"}
            </span>
          </div>
        ) : null}

        {/* 底部作者与互动统计 */}
        <div className="mt-auto flex items-center justify-between gap-sm border-t border-outline-variant/12 pt-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <SharedAvatar avatarId={plan.avatarId} />
            <span
              title={plan.authorName}
              className="truncate text-[12px] text-on-surface-variant"
            >
              {plan.authorName || "匿名用户"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-name="plan-like-button"
              disabled={likePending || isRemoved}
              aria-pressed={plan.likedByMe}
              aria-label={plan.likedByMe ? "取消点赞" : "点赞"}
              title={plan.likedByMe ? "取消点赞" : "点赞"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleLike(plan);
              }}
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px] tabular-nums transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                plan.likedByMe
                  ? "text-rose-600 dark:text-rose-400 hover:bg-rose-500/10"
                  : "text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface"
              }`}
            >
              <Icon
                name="favorite"
                filled={plan.likedByMe}
                className="text-[15px]"
              />
              <span>{plan.likeCount}</span>
            </button>

            <span
              title="导入次数"
              className="inline-flex items-center gap-1 text-[12px] text-on-surface-variant/85 tabular-nums"
            >
              <Icon name="download" className="text-[15px]" />
              <span>{plan.importCount}</span>
            </span>
          </div>
        </div>

        {/* 我的发布专属操作栏：在架支持编辑与删除，管理员下架仅支持删除 */}
        {mode === "mine" && publishEnabled ? (
          <div
            data-name="plan-owner-actions"
            className="flex items-center justify-end gap-xs border-t border-outline-variant/10 pt-2"
          >
            {!isRemoved ? (
              <button
                type="button"
                data-name="plan-edit-button"
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit?.(plan);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-label-md text-label-md text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <Icon name="edit" className="text-[14px]" />
                编辑
              </button>
            ) : null}
            <button
              type="button"
              data-name="plan-delete-button"
              onClick={(e) => {
                e.stopPropagation();
                onDelete?.(plan);
              }}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-label-md text-label-md text-error/85 hover:bg-error/10 hover:text-error transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
            >
              <Icon name="delete" className="text-[14px]" />
              删除
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}
