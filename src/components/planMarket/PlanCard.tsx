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
      className={`group flex flex-col overflow-hidden rounded-lg border bg-surface-container transition-colors duration-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
        isRemoved
          ? "border-error/30 opacity-90"
          : "border-outline-variant/20 hover:border-primary/45 hover:bg-surface-container-high/70 cursor-pointer"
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
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.02] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
        ) : (
          <div className="h-full w-full animate-pulse bg-surface-container-highest motion-reduce:animate-none" />
        )}

        {/* 左上角徽标：官方 / 精选 */}
        {(plan.isOfficial || plan.isFeatured) && (
          <div className="pointer-events-none absolute left-sm top-sm flex items-center gap-1">
            {plan.isOfficial ? (
              <span className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-[11px] font-semibold leading-none text-on-primary shadow-sm">
                <Icon name="verified" filled className="text-[12px]" />
                官方
              </span>
            ) : null}
            {plan.isFeatured ? (
              <span className="inline-flex items-center gap-0.5 rounded bg-amber-500 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white shadow-sm">
                <Icon name="star" filled className="text-[12px]" />
                精选
              </span>
            ) : null}
          </div>
        )}

        {/* 右上角徽标：含 ICC */}
        {hasIcc ? (
          <span className="pointer-events-none absolute right-sm top-sm inline-flex items-center gap-1 rounded bg-black/70 px-2 py-0.5 text-[11px] font-medium leading-none text-white">
            <Icon name="layers" className="text-[12px]" />
            含 ICC
          </span>
        ) : null}
      </div>

      {/* 卡片信息区 */}
      <div className="flex flex-1 flex-col gap-sm p-md">
        <div className="flex items-start justify-between gap-sm">
          <h3
            title={plan.title}
            className="min-w-0 flex-1 truncate font-title-sm text-title-sm text-on-surface"
          >
            {plan.title}
          </h3>
          {mode === "mine" ? (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none ${
                isRemoved
                  ? "bg-error/15 text-error"
                  : "bg-tertiary/15 text-tertiary"
              }`}
            >
              {isRemoved ? "已下架" : "已发布"}
            </span>
          ) : null}
        </div>

        {/* 分类 + 标签 + 显示器型号 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {plan.categoryName || plan.categoryKey ? (
            <span className="rounded bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary">
              {plan.categoryName || plan.categoryKey}
            </span>
          ) : null}
          {displayTags.map((tag) => (
            <span
              key={tag}
              className="max-w-[110px] truncate rounded bg-surface-container-high px-2 py-0.5 text-[11px] text-on-surface-variant"
            >
              {tag}
            </span>
          ))}
          {plan.panel ? (
            <span
              title={plan.panel}
              className="inline-flex max-w-[140px] items-center gap-1 truncate rounded bg-surface-container-high/70 px-2 py-0.5 text-[11px] text-on-surface-variant/85"
            >
              <Icon name="monitor" className="shrink-0 text-[12px]" />
              <span className="truncate">{plan.panel}</span>
            </span>
          ) : null}
        </div>

        {/* 管理员下架原因（仅我的发布 - 已下架项） */}
        {mode === "mine" && isRemoved ? (
          <div
            data-name="plan-remove-reason"
            className="flex items-start gap-1.5 rounded-md border border-error/25 bg-error/10 px-sm py-xs text-[11px] leading-relaxed text-error"
          >
            <Icon name="warning" className="mt-0.5 shrink-0 text-[14px]" />
            <span className="break-words">
              下架原因：{plan.removeReason || "该方案已被管理员下架"}
            </span>
          </div>
        ) : null}

        {/* 底部作者与互动统计 */}
        <div className="mt-auto flex items-center justify-between gap-sm border-t border-outline-variant/15 pt-sm">
          <div className="flex min-w-0 items-center gap-sm">
            <SharedAvatar avatarId={plan.avatarId} />
            <span
              title={plan.authorName}
              className="truncate text-[12px] text-on-surface-variant"
            >
              {plan.authorName || "匿名用户"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-sm">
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
                  ? "text-rose-400 hover:bg-rose-400/10"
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
              className="inline-flex items-center gap-1 text-[12px] text-on-surface-variant tabular-nums"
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
            className="flex items-center justify-end gap-xs border-t border-outline-variant/10 pt-xs"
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
