import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthSession } from "../../lib/auth";
import type { ApiEnv } from "../../lib/serverEnv";
import {
  PLAN_SORT_OPTIONS,
  deleteMarketPlan,
  getMarketCategories,
  isUnauthorizedPlanMarketError,
  likeMarketPlan,
  listFavoriteMarketPlans,
  listMarketPlans,
  listMyMarketPlans,
  parsePlanMarketError,
  unlikeMarketPlan,
  type MarketPlan,
  type PlanCategoryGroup,
  type PlanColorParams,
  type PlanSort,
} from "../../lib/planMarket";
import { useModalAccessibility } from "../../hooks/useModalAccessibility";
import { Icon } from "../Icon";
import SegmentedTabs from "../SegmentedTabs";
import Select from "../Select";
import CategoryFilterBar from "./CategoryFilterBar";
import EditPlanModal from "./EditPlanModal";
import PlanCard from "./PlanCard";
import PlanDetailModal from "./PlanDetailModal";
import PublishPlanModal from "./PublishPlanModal";

export interface LocalPlanConfig {
  name: string;
  icon?: string;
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

export interface PlanMarketViewProps {
  publishEnabled: boolean;
  /** 远端功能开关已完成同步；在缓存首屏短暂窗口期暂停发起 Rust 门控请求避免误报 feature_disabled。 */
  flagsReady?: boolean;
  session: AuthSession | null;
  apiEnv: ApiEnv;
  configs: LocalPlanConfig[];
  currentColor: PlanColorParams;
  currentResolution: string | null;
  activeProfile: string;
  selectedDeviceId?: string;
  onOpenLogin: () => void;
  onPlanImported: (name: string, importedIcc: boolean) => Promise<void> | void;
  onApplyImportedConfig: (name: string) => Promise<void>;
  showToast: (type: "success" | "error", text: string) => void;
}

type PlazaTab = "discover" | "favorites" | "mine";
type IccFilter = "all" | "with_icc" | "pure";

const DISCOVER_PAGE_SIZE = 24;
const PERSONAL_PAGE_SIZE = 50;

export default function PlanMarketView({
  publishEnabled,
  flagsReady = true,
  session,
  apiEnv,
  configs,
  currentColor,
  currentResolution,
  activeProfile,
  selectedDeviceId,
  onOpenLogin,
  onPlanImported,
  onApplyImportedConfig,
  showToast,
}: PlanMarketViewProps) {
  const [activeTab, setActiveTab] = useState<PlazaTab>("discover");
  const [categories, setCategories] = useState<PlanCategoryGroup[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(false);

  // 发现页筛选条件
  const [selectedParent, setSelectedParent] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [iccFilter, setIccFilter] = useState<IccFilter>("all");
  const [sort, setSort] = useState<PlanSort>("featured");

  // 列表状态
  const [items, setItems] = useState<MarketPlan[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  // 互动与操作状态
  const [pendingLikes, setPendingLikes] = useState<Record<string, boolean>>({});
  const [deletingPlan, setDeletingPlan] = useState<MarketPlan | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // 弹窗状态（Task 14/15 挂载详情/发布/编辑）
  const [selectedPlan, setSelectedPlan] = useState<MarketPlan | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<MarketPlan | null>(null);

  const deleteModalRef = useModalAccessibility(
    deletingPlan !== null,
    () => setDeletingPlan(null),
    true,
    !deleteBusy,
  );

  // 登出后若停留在需登录的个人页签，自动退回发现页并收起发布/编辑/删除弹窗
  useEffect(() => {
    if (!session) {
      if (activeTab === "favorites" || activeTab === "mine") {
        setActiveTab("discover");
      }
      setPublishOpen(false);
      setEditingPlan(null);
      setDeletingPlan(null);
    }
  }, [session, activeTab]);

  // 发布开关关闭时收起发布/编辑/删除弹窗
  useEffect(() => {
    if (!publishEnabled) {
      setPublishOpen(false);
      setEditingPlan(null);
      setDeletingPlan(null);
    }
  }, [publishEnabled]);

  // 环境切换时关闭所有跨环境方案弹窗
  useEffect(() => {
    setSelectedPlan(null);
    setPublishOpen(false);
    setEditingPlan(null);
    setDeletingPlan(null);
  }, [apiEnv]);

  // 加载两级动态分类（环境切换时重拉）
  const loadCategories = useCallback(async () => {
    setCategoriesLoading(true);
    try {
      const groups = await getMarketCategories();
      setCategories(groups);
    } catch {
      // 分类加载失败不阻断方案列表
    } finally {
      setCategoriesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!flagsReady) return;
    void loadCategories();
  }, [loadCategories, apiEnv, flagsReady]);

  // 分类更新后若当前选中的大类/子类已停用或被删，自动重置
  useEffect(() => {
    if (!selectedParent) return;
    const parent = categories.find((g) => g.key === selectedParent);
    if (!parent) {
      setSelectedParent("");
      setSelectedCategory("");
      return;
    }
    if (
      selectedCategory &&
      !parent.children.some((c) => c.key === selectedCategory && c.enabled !== false)
    ) {
      setSelectedCategory("");
    }
  }, [categories, selectedParent, selectedCategory]);

  const fetchList = useCallback(
    async (options: { append?: boolean; offset?: number } = {}) => {
      const append = options.append === true;
      const offset = options.offset ?? 0;
      const reqId = ++requestIdRef.current;

      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const res =
          activeTab === "discover"
            ? await listMarketPlans({
                q: appliedQuery || undefined,
                parentCategory: selectedParent || undefined,
                category: selectedCategory || undefined,
                hasIcc:
                  iccFilter === "with_icc"
                    ? true
                    : iccFilter === "pure"
                      ? false
                      : undefined,
                sort,
                limit: DISCOVER_PAGE_SIZE,
                offset,
              })
            : activeTab === "favorites"
              ? await listFavoriteMarketPlans(PERSONAL_PAGE_SIZE, offset)
              : await listMyMarketPlans(PERSONAL_PAGE_SIZE, offset);

        if (reqId !== requestIdRef.current) return;

        setTotal(res.total);
        setItems((prev) => {
          if (!append) return res.items;
          const seen = new Set(prev.map((p) => p.id));
          const merged = [...prev];
          for (const item of res.items) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (err) {
        if (reqId !== requestIdRef.current) return;
        const parsed = parsePlanMarketError(err);
        if (parsed.code === "unauthorized" && activeTab !== "discover") {
          setActiveTab("discover");
          onOpenLogin();
          return;
        }
        if (append) {
          showToast("error", parsed.message);
        } else {
          setError(parsed.message);
          setItems([]);
          setTotal(0);
        }
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [
      activeTab,
      appliedQuery,
      selectedParent,
      selectedCategory,
      iccFilter,
      sort,
      onOpenLogin,
      showToast,
    ],
  );

  // 筛选条件、Tab、登录态/昵称或环境变化时自动重拉；首屏缓存态等待远端开关就绪后再发请求
  useEffect(() => {
    if (!flagsReady) {
      setLoading(true);
      setError(null);
      return;
    }
    void fetchList({ append: false, offset: 0 });
  }, [
    fetchList,
    apiEnv,
    flagsReady,
    session?.account.id,
    session?.apiEnv,
    session?.account.displayName,
  ]);

  const handleTabChange = (next: PlazaTab) => {
    if ((next === "favorites" || next === "mine") && !session) {
      onOpenLogin();
      return;
    }
    setActiveTab(next);
  };

  const handleOpenPublish = () => {
    if (!publishEnabled) return;
    if (!session) {
      onOpenLogin();
      return;
    }
    setPublishOpen(true);
  };

  const handleSearchSubmit = () => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedQuery) {
      void fetchList({ append: false, offset: 0 });
    } else {
      setAppliedQuery(trimmed);
    }
  };

  const handleResetFilters = () => {
    setSelectedParent("");
    setSelectedCategory("");
    setSearchInput("");
    setAppliedQuery("");
    setIccFilter("all");
    setSort("featured");
  };

  const handleToggleLike = useCallback(
    async (plan: MarketPlan) => {
      if (!session) {
        onOpenLogin();
        return;
      }
      if (pendingLikes[plan.id] || plan.status !== "PUBLISHED") return;

      const nextLiked = !plan.likedByMe;
      const optimisticCount = Math.max(0, plan.likeCount + (nextLiked ? 1 : -1));

      setPendingLikes((prev) => ({ ...prev, [plan.id]: true }));
      const patch = (liked: boolean, likeCount: number) => {
        setItems((prev) =>
          prev.map((item) =>
            item.id === plan.id ? { ...item, likedByMe: liked, likeCount } : item,
          ),
        );
        setSelectedPlan((prev) =>
          prev && prev.id === plan.id
            ? { ...prev, likedByMe: liked, likeCount }
            : prev,
        );
      };

      patch(nextLiked, optimisticCount);
      try {
        const res = nextLiked
          ? await likeMarketPlan(plan.id)
          : await unlikeMarketPlan(plan.id);
        patch(res.liked, res.likeCount);
      } catch (err) {
        patch(plan.likedByMe, plan.likeCount);
        if (isUnauthorizedPlanMarketError(err)) {
          onOpenLogin();
          return;
        }
        showToast("error", parsePlanMarketError(err).message);
      } finally {
        setPendingLikes((prev) => {
          const next = { ...prev };
          delete next[plan.id];
          return next;
        });
      }
    },
    [session, pendingLikes, onOpenLogin, showToast],
  );

  const handleConfirmDelete = async () => {
    if (!deletingPlan || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await deleteMarketPlan(deletingPlan.id);
      const removedId = deletingPlan.id;
      setDeletingPlan(null);
      setItems((prev) => prev.filter((item) => item.id !== removedId));
      setTotal((prev) => Math.max(0, prev - 1));
      if (selectedPlan?.id === removedId) setSelectedPlan(null);
      showToast("success", "方案已删除");
    } catch (err) {
      const parsed = parsePlanMarketError(err);
      if (parsed.code === "unauthorized") {
        setDeletingPlan(null);
        onOpenLogin();
        return;
      }
      showToast("error", parsed.message);
    } finally {
      setDeleteBusy(false);
    }
  };

  const handlePlanUpdated = useCallback((updated: MarketPlan) => {
    setItems((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    setSelectedPlan((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

  const handlePlanUnfavorited = useCallback(
    (planId: string) => {
      if (activeTab !== "favorites") return;
      setItems((prev) => prev.filter((item) => item.id !== planId));
      setTotal((prev) => Math.max(0, prev - 1));
    },
    [activeTab],
  );

  const handlePlanPublished = useCallback(() => {
    setPublishOpen(false);
    if (activeTab === "mine") {
      void fetchList({ append: false, offset: 0 });
    } else {
      setActiveTab("mine");
    }
  }, [activeTab, fetchList]);

  const hasActiveFilter =
    Boolean(appliedQuery) ||
    Boolean(selectedParent) ||
    Boolean(selectedCategory) ||
    iccFilter !== "all";
  const hasMore = items.length < total;

  return (
    <section
      data-components="PlanMarketView"
      data-name="plan-market-view"
      className="pt-16 h-screen overflow-hidden flex flex-col bg-background text-on-surface"
    >
      {/* 顶部栏：子页签 + 发布入口 */}
      <div className="shrink-0 border-b border-outline-variant/15 bg-surface-container-low/60 px-lg py-sm">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-sm">
          <div className="flex items-center gap-md">
            <SegmentedTabs
              items={[
                { id: "discover", label: "发现" },
                { id: "favorites", label: "我的收藏" },
                { id: "mine", label: "我的发布" },
              ]}
              value={activeTab}
              onChange={handleTabChange}
              variant="surface"
              size="md"
              ariaLabel="方案广场分区"
              className="relative shrink-0"
            />
            {!loading && !error ? (
              <span className="text-[12px] text-on-surface-variant tabular-nums">
                共 {total} 套方案
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-sm">
            <button
              type="button"
              data-name="plan-market-refresh"
              onClick={() => {
                void loadCategories();
                void fetchList({ append: false, offset: 0 });
              }}
              disabled={loading}
              title="刷新"
              aria-label="刷新方案列表"
              className="flex h-8 w-8 items-center justify-center rounded-md border border-outline-variant/25 bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
            >
              <Icon
                name="refresh"
                className={`text-[18px] ${loading ? "animate-spin motion-reduce:animate-none" : ""}`}
              />
            </button>

            {publishEnabled ? (
              <button
                type="button"
                data-name="plan-market-publish-button"
                onClick={handleOpenPublish}
                className="inline-flex h-8 items-center gap-xs rounded-md bg-primary px-md font-label-md text-label-md text-on-primary shadow-sm hover:brightness-110 active:scale-[0.98] transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                <Icon name="add" className="text-[16px]" />
                发布方案
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* 发现区筛选工具栏 */}
      {activeTab === "discover" ? (
        <div
          data-name="plan-market-filters"
          className="shrink-0 border-b border-outline-variant/15 bg-surface/80 px-lg py-sm"
        >
          <div className="mx-auto max-w-[1280px] space-y-sm">
            <CategoryFilterBar
              groups={categories}
              selectedParent={selectedParent}
              selectedCategory={selectedCategory}
              loading={categoriesLoading}
              onChange={(parent, category) => {
                setSelectedParent(parent);
                setSelectedCategory(category);
              }}
            />

            <div className="flex flex-wrap items-center gap-sm">
              {/* 搜索框 */}
              <div className="relative flex min-w-[220px] flex-1 max-w-md items-center">
                <Icon
                  name="search"
                  className="pointer-events-none absolute left-2.5 text-[16px] text-on-surface-variant/70"
                />
                <input
                  type="text"
                  data-name="plan-market-search-input"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSearchSubmit();
                  }}
                  placeholder="搜索方案标题、显示器或标签…"
                  aria-label="搜索方案"
                  className="h-8 w-full rounded-md border border-outline-variant/25 bg-surface-container-high pl-8 pr-16 text-body-sm text-on-surface placeholder:text-on-surface-variant/60 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 transition-colors"
                />
                {searchInput ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => {
                      setSearchInput("");
                      setAppliedQuery("");
                    }}
                    className="absolute right-11 flex h-5 w-5 items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface"
                  >
                    <Icon name="close" className="text-[14px]" />
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={handleSearchSubmit}
                  className="absolute right-1 h-6 rounded px-2 font-label-sm text-label-sm text-primary hover:bg-primary/15 transition-colors"
                >
                  搜索
                </button>
              </div>

              {/* ICC 过滤 */}
              <SegmentedTabs
                items={[
                  { id: "all", label: "全部" },
                  { id: "with_icc", label: "含 ICC" },
                  { id: "pure", label: "纯参数" },
                ]}
                value={iccFilter}
                onChange={setIccFilter}
                variant="surface"
                size="sm"
                ariaLabel="按 ICC 筛选"
                className="relative shrink-0"
              />

              {/* 排序 */}
              <Select
                value={sort}
                onChange={(v) => setSort(v as PlanSort)}
                options={PLAN_SORT_OPTIONS.map((o) => ({ label: o.label, value: o.value }))}
                className="w-32 shrink-0"
              />

              {hasActiveFilter ? (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="h-8 rounded-md px-2.5 font-label-md text-label-md text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface transition-colors"
                >
                  重置筛选
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* 主列表滚动容器 */}
      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-lg py-md">
        <div className="mx-auto max-w-[1280px]">
          {loading ? (
            <div
              data-name="plan-market-skeleton"
              className="grid grid-cols-1 gap-md md:grid-cols-2 xl:grid-cols-3"
            >
              {Array.from({ length: 6 }).map((_, index) => (
                <div
                  key={index}
                  className="overflow-hidden rounded-lg border border-outline-variant/15 bg-surface-container"
                >
                  <div className="aspect-video w-full animate-pulse bg-surface-container-highest motion-reduce:animate-none" />
                  <div className="space-y-sm p-md">
                    <div className="h-4 w-2/3 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                    <div className="flex gap-1.5">
                      <div className="h-5 w-14 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                      <div className="h-5 w-16 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                    </div>
                    <div className="flex items-center justify-between border-t border-outline-variant/10 pt-sm">
                      <div className="h-6 w-24 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                      <div className="h-5 w-16 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : error ? (
            <div
              data-name="plan-market-error"
              className="mx-auto my-12 flex max-w-md flex-col items-center rounded-xl border border-outline-variant/20 bg-surface-container p-xl text-center"
            >
              <Icon name="error" className="text-[36px] text-error" />
              <p className="mt-md font-title-sm text-title-sm text-on-surface">
                加载方案失败
              </p>
              <p className="mt-xs text-body-sm text-on-surface-variant">{error}</p>
              <button
                type="button"
                onClick={() => void fetchList({ append: false, offset: 0 })}
                className="mt-md inline-flex h-9 items-center gap-xs rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary hover:brightness-110 transition-all"
              >
                <Icon name="refresh" className="text-[16px]" />
                重新加载
              </button>
            </div>
          ) : items.length === 0 ? (
            <div
              data-name="plan-market-empty"
              className="mx-auto my-12 flex max-w-md flex-col items-center rounded-xl border border-outline-variant/20 bg-surface-container p-xl text-center"
            >
              <Icon
                name={
                  activeTab === "favorites"
                    ? "bookmark"
                    : activeTab === "mine"
                      ? "palette"
                      : "explore"
                }
                className="text-[40px] text-on-surface-variant/50"
              />
              <p className="mt-md font-title-sm text-title-sm text-on-surface">
                {activeTab === "discover"
                  ? hasActiveFilter
                    ? "没有找到符合条件的方案"
                    : "广场暂时还没有公开方案"
                  : activeTab === "favorites"
                    ? "还没有收藏任何方案"
                    : "你还没有发布过方案"}
              </p>
              <p className="mt-xs text-body-sm text-on-surface-variant">
                {activeTab === "discover"
                  ? hasActiveFilter
                    ? "试试调整搜索关键词或切换其他分类"
                    : "欢迎发布你的第一套调色方案，与大家共享显示效果"
                  : activeTab === "favorites"
                    ? "在发现页点击心仪方案的收藏按钮，方便随时查看与导入"
                    : "可以把当前调节的参数或本地已保存方案一键分享到广场"}
              </p>
              <div className="mt-md flex items-center gap-sm">
                {activeTab === "discover" && hasActiveFilter ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="h-9 rounded-md border border-outline-variant/40 px-md font-label-md text-label-md text-on-surface hover:bg-surface-variant/50 transition-colors"
                  >
                    清空筛选
                  </button>
                ) : null}
                {activeTab === "favorites" ? (
                  <button
                    type="button"
                    onClick={() => setActiveTab("discover")}
                    className="h-9 rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary hover:brightness-110 transition-all"
                  >
                    去发现页看看
                  </button>
                ) : null}
                {(activeTab === "mine" || (activeTab === "discover" && !hasActiveFilter)) &&
                publishEnabled ? (
                  <button
                    type="button"
                    onClick={handleOpenPublish}
                    className="inline-flex h-9 items-center gap-xs rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary hover:brightness-110 transition-all"
                  >
                    <Icon name="add" className="text-[16px]" />
                    发布方案
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div
                data-name="plan-market-grid"
                className="grid grid-cols-1 gap-md md:grid-cols-2 xl:grid-cols-3"
              >
                {items.map((plan) => (
                  <PlanCard
                    key={plan.id}
                    plan={plan}
                    mode={activeTab}
                    publishEnabled={publishEnabled}
                    likePending={Boolean(pendingLikes[plan.id])}
                    onOpenDetail={setSelectedPlan}
                    onToggleLike={(p) => void handleToggleLike(p)}
                    onEdit={(p) => setEditingPlan(p)}
                    onDelete={(p) => setDeletingPlan(p)}
                  />
                ))}
              </div>

              {hasMore ? (
                <div className="mt-lg flex justify-center pb-md">
                  <button
                    type="button"
                    data-name="plan-market-load-more"
                    disabled={loadingMore}
                    onClick={() =>
                      void fetchList({ append: true, offset: items.length })
                    }
                    className="inline-flex h-9 items-center gap-xs rounded-md border border-outline-variant/35 bg-surface-container px-lg font-label-md text-label-md text-on-surface hover:bg-surface-container-high transition-colors disabled:opacity-50"
                  >
                    {loadingMore ? "加载中…" : `加载更多（已显示 ${items.length} / ${total}）`}
                  </button>
                </div>
              ) : (
                <p className="mt-lg pb-md text-center text-[11px] text-on-surface-variant/60">
                  已显示全部 {items.length} 套方案
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {/* 方案详情弹窗 */}
      <PlanDetailModal
        plan={selectedPlan}
        session={session}
        selectedDeviceId={selectedDeviceId}
        onClose={() => setSelectedPlan(null)}
        onOpenLogin={onOpenLogin}
        onPlanUpdated={handlePlanUpdated}
        onUnfavorited={handlePlanUnfavorited}
        onPlanImported={onPlanImported}
        onApplyImportedConfig={onApplyImportedConfig}
        showToast={showToast}
      />

      {/* 发布方案弹窗 */}
      <PublishPlanModal
        open={publishEnabled && publishOpen}
        categories={categories}
        configs={configs}
        currentColor={currentColor}
        currentResolution={currentResolution}
        activeProfile={activeProfile}
        session={session}
        onClose={() => setPublishOpen(false)}
        onUnauthorized={onOpenLogin}
        onPublished={handlePlanPublished}
        showToast={showToast}
      />

      {/* 编辑文案元信息弹窗 */}
      <EditPlanModal
        plan={publishEnabled ? editingPlan : null}
        categories={categories}
        onClose={() => setEditingPlan(null)}
        onUnauthorized={onOpenLogin}
        onUpdated={handlePlanUpdated}
        showToast={showToast}
      />

      {/* 删除确认弹窗 */}
      {deletingPlan ? (
        <div
          data-components="DeletePlanConfirmModal"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
          onClick={() => {
            if (!deleteBusy) setDeletingPlan(null);
          }}
        >
          <div
            ref={deleteModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-plan-confirm-title"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            className="w-[420px] max-w-[92vw] rounded-xl border border-outline-variant/25 bg-surface-container p-lg shadow-2xl"
          >
            <div className="flex items-start gap-sm">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-error/15 text-error">
                <Icon name="delete" className="text-[20px]" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="delete-plan-confirm-title"
                  className="font-headline-sm text-headline-sm text-on-surface"
                >
                  删除已发布方案
                </h3>
                <p className="mt-xs text-body-sm text-on-surface-variant leading-relaxed">
                  确定要删除「{deletingPlan.title}」吗？删除后将立即从方案广场下架且无法恢复，不会影响你本机已保存的方案与 ICC 文件。
                </p>
              </div>
            </div>

            <div className="mt-lg flex justify-end gap-sm">
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => setDeletingPlan(null)}
                className="h-9 rounded-md px-md font-label-md text-label-md text-on-surface-variant hover:bg-surface-variant/50 transition-colors disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => void handleConfirmDelete()}
                className="h-9 rounded-md bg-error px-lg font-label-md text-label-md text-on-error hover:brightness-110 transition-all disabled:opacity-50"
              >
                {deleteBusy ? "删除中…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
