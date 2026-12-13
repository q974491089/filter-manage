import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import {
  MINE_CACHE_KEY,
  applyAuthorRenameAcrossCaches,
  applyLoginChangeToCaches,
  applyLogoutToCaches,
  applyPlanUpdateAcrossCaches,
  buildDiscoverFilterKey,
  buildMarketCacheKey,
  clearCacheKeyError,
  createInitialMarketCacheStore,
  getCacheEntry,
  invalidateAfterPublish,
  isDiscoverCacheKey,
  patchPlanAcrossCaches,
  removePlanAcrossCaches,
  setCacheKeyFailure,
  setCacheKeySuccess,
  shouldAutoFetchCacheEntry,
  touchCacheKey,
  type DiscoverFilterParams,
  type IccFilter,
  type MarketCacheStore,
  type PlazaTab,
} from "../../lib/planMarketCache";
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
  /** 当前是否处于可见视图；隐藏时保活状态与滚动位置，并暂停发起新的列表请求 */
  visible?: boolean;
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

const DISCOVER_PAGE_SIZE = 24;
const PERSONAL_PAGE_SIZE = 50;

export default function PlanMarketView({
  visible = true,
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
  const categoriesLoadedEnvRef = useRef<ApiEnv | null>(null);
  const categoriesInFlightEnvRef = useRef<ApiEnv | null>(null);

  // 发现页筛选条件
  const [selectedParent, setSelectedParent] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [iccFilter, setIccFilter] = useState<IccFilter>("all");
  const [sort, setSort] = useState<PlanSort>("featured");

  // 分 Tab + 分发现筛选条件独立内存缓存：所有子 Tab 仅首次加载，后续来回切换零请求
  const [cacheStore, setCacheStore] = useState<MarketCacheStore>(
    createInitialMarketCacheStore,
  );
  const cacheStoreRef = useRef(cacheStore);
  cacheStoreRef.current = cacheStore;

  const [loadingKeys, setLoadingKeys] = useState<Record<string, boolean>>({});
  const [loadingMoreKeys, setLoadingMoreKeys] = useState<Record<string, boolean>>({});
  const [publishRefreshSeq, setPublishRefreshSeq] = useState(0);
  const globalEpochRef = useRef(0);
  const discoverEpochRef = useRef(0);
  const requestIdByKeyRef = useRef<Record<string, number>>({});
  /** 按缓存 key 追踪在途请求签名：慢接口在途时切走再切回，直接等待已有请求不重复发 */
  const inFlightSigByKeyRef = useRef<Record<string, string>>({});

  // 按缓存 key 记住各自滚动位置（切主 Tab / 分区 Tab / 分类与 ICC 子 Tab 返回时无缝还原）
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollPositionsRef = useRef<Record<string, number>>({});

  // 回调放入 ref，避免父组件重渲染导致依赖变化并误触发反复刷新
  const onOpenLoginRef = useRef(onOpenLogin);
  onOpenLoginRef.current = onOpenLogin;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  // 互动与操作状态
  const [pendingLikes, setPendingLikes] = useState<Record<string, boolean>>({});
  const [deletingPlan, setDeletingPlan] = useState<MarketPlan | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // 弹窗状态
  const [selectedPlan, setSelectedPlan] = useState<MarketPlan | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<MarketPlan | null>(null);

  const deleteModalRef = useModalAccessibility(
    visible && deletingPlan !== null,
    () => setDeletingPlan(null),
    true,
    !deleteBusy,
  );

  const discoverFilters = useMemo<DiscoverFilterParams>(
    () => ({
      selectedParent,
      selectedCategory,
      appliedQuery,
      iccFilter,
      sort,
    }),
    [selectedParent, selectedCategory, appliedQuery, iccFilter, sort],
  );
  const discoverFilterKey = useMemo(
    () => buildDiscoverFilterKey(discoverFilters),
    [discoverFilters],
  );
  const activeCacheKey = buildMarketCacheKey(activeTab, discoverFilterKey);
  const authIdentity = session ? `${session.apiEnv}:${session.account.id}` : "anon";
  const hasSession = Boolean(session);

  const currentEntry = getCacheEntry(cacheStore, activeCacheKey);
  const items = currentEntry.items;
  const total = currentEntry.total;
  const error = currentEntry.error;
  const isKeyLoading = Boolean(loadingKeys[activeCacheKey]);
  const loadingMore = Boolean(loadingMoreKeys[activeCacheKey]);
  const isRefreshingExisting =
    isKeyLoading && currentEntry.loaded && items.length > 0;
  const loading =
    !flagsReady ||
    (isKeyLoading && !isRefreshingExisting) ||
    (!currentEntry.loaded && currentEntry.error === null);
  const anyLoading = loading || isRefreshingExisting;

  // 恢复当前子 Tab / 筛选桶的滚动位置
  useLayoutEffect(() => {
    if (!visible) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = scrollPositionsRef.current[activeCacheKey] ?? 0;
  }, [visible, activeCacheKey]);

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

  // 环境切换时重置跨环境状态与全部缓存（隐藏态下只清空，等重新可见时再拉取）
  const prevApiEnvRef = useRef<ApiEnv>(apiEnv);
  useEffect(() => {
    if (prevApiEnvRef.current === apiEnv) return;
    prevApiEnvRef.current = apiEnv;
    globalEpochRef.current++;
    discoverEpochRef.current++;
    categoriesLoadedEnvRef.current = null;
    categoriesInFlightEnvRef.current = null;
    setCategories([]);
    setSelectedParent("");
    setSelectedCategory("");
    setSelectedPlan(null);
    setPublishOpen(false);
    setEditingPlan(null);
    setDeletingPlan(null);
    setLoadingKeys({});
    setLoadingMoreKeys({});
    scrollPositionsRef.current = {};
    inFlightSigByKeyRef.current = {};
    requestIdByKeyRef.current = {};
    setCacheStore(createInitialMarketCacheStore());
  }, [apiEnv]);

  // 登录账号或昵称变化时同步缓存：
  // - 修改昵称：本地原地替换作者名，0 请求；
  // - 登出：清空个人分区，发现页各桶本地归零点赞/收藏态，0 请求；
  // - 登录/换号：清空个人分区，已缓存的发现页桶标脏以按需刷新一次新账号点赞/收藏态。
  const prevAuthIdentityRef = useRef(authIdentity);
  const prevDisplayNameRef = useRef(session?.account.displayName ?? "");
  useEffect(() => {
    const nextDisplayName = session?.account.displayName ?? "";
    const identityChanged = prevAuthIdentityRef.current !== authIdentity;
    const displayNameChanged =
      !identityChanged &&
      authIdentity !== "anon" &&
      prevDisplayNameRef.current !== nextDisplayName;

    if (!identityChanged && !displayNameChanged) return;
    prevAuthIdentityRef.current = authIdentity;
    prevDisplayNameRef.current = nextDisplayName;

    if (displayNameChanged && session) {
      const accountId = session.account.id;
      const resolvedName = nextDisplayName.trim() || `用户 ${accountId}`;
      setCacheStore((prev) =>
        applyAuthorRenameAcrossCaches(prev, accountId, nextDisplayName),
      );
      setSelectedPlan((prev) =>
        prev && prev.accountId != null && String(prev.accountId) === accountId
          ? { ...prev, authorName: resolvedName }
          : prev,
      );
      return;
    }

    globalEpochRef.current++;
    inFlightSigByKeyRef.current = {};
    setLoadingKeys({});
    setLoadingMoreKeys({});

    if (authIdentity === "anon") {
      setCacheStore(applyLogoutToCaches);
      setSelectedPlan((prev) =>
        prev && (prev.likedByMe || prev.favoritedByMe)
          ? { ...prev, likedByMe: false, favoritedByMe: false }
          : prev,
      );
      return;
    }

    setCacheStore(applyLoginChangeToCaches);
  }, [authIdentity, session]);

  // 加载两级动态分类（每个环境仅首次加载一次，慢网在途时复用不重发；仅手动刷新或切环境时重拉）
  const loadCategories = useCallback(async (force = false) => {
    if (
      !force &&
      (categoriesLoadedEnvRef.current === apiEnv ||
        categoriesInFlightEnvRef.current === apiEnv)
    ) {
      return;
    }
    const targetEnv = apiEnv;
    categoriesInFlightEnvRef.current = targetEnv;
    setCategoriesLoading(true);
    try {
      const groups = await getMarketCategories();
      if (prevApiEnvRef.current !== targetEnv) return;
      categoriesLoadedEnvRef.current = targetEnv;
      setCategories(groups);
    } catch {
      // 分类加载失败不阻断方案列表
    } finally {
      if (categoriesInFlightEnvRef.current === targetEnv) {
        categoriesInFlightEnvRef.current = null;
      }
      setCategoriesLoading(false);
    }
  }, [apiEnv]);

  useEffect(() => {
    if (!visible || !flagsReady) return;
    void loadCategories(false);
  }, [loadCategories, visible, flagsReady]);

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

  const fetchCacheKey = useCallback(
    async (
      tab: PlazaTab,
      filters: DiscoverFilterParams,
      options: { append?: boolean; offset?: number } = {},
    ) => {
      const append = options.append === true;
      const offset = options.offset ?? 0;
      const cacheKey = buildMarketCacheKey(tab, buildDiscoverFilterKey(filters));
      const isDiscover = tab === "discover";
      const globalEpoch = globalEpochRef.current;
      const discoverEpoch = discoverEpochRef.current;
      const reqId = (requestIdByKeyRef.current[cacheKey] ?? 0) + 1;
      requestIdByKeyRef.current[cacheKey] = reqId;

      const requestSig = `${globalEpoch}|${isDiscover ? discoverEpoch : 0}|${apiEnv}|${authIdentity}|${cacheKey}`;

      if (append) {
        setLoadingMoreKeys((prev) => ({ ...prev, [cacheKey]: true }));
      } else {
        inFlightSigByKeyRef.current[cacheKey] = requestSig;
        setLoadingKeys((prev) => ({ ...prev, [cacheKey]: true }));
        setCacheStore((prev) => clearCacheKeyError(prev, cacheKey));
      }

      const isStale = () =>
        globalEpoch !== globalEpochRef.current ||
        (isDiscover && discoverEpoch !== discoverEpochRef.current) ||
        reqId !== requestIdByKeyRef.current[cacheKey];

      try {
        const res = isDiscover
          ? await listMarketPlans({
              q: filters.appliedQuery || undefined,
              parentCategory: filters.selectedParent || undefined,
              category: filters.selectedCategory || undefined,
              hasIcc:
                filters.iccFilter === "with_icc"
                  ? true
                  : filters.iccFilter === "pure"
                    ? false
                    : undefined,
              sort: filters.sort,
              limit: DISCOVER_PAGE_SIZE,
              offset,
            })
          : tab === "favorites"
            ? await listFavoriteMarketPlans(PERSONAL_PAGE_SIZE, offset)
            : await listMyMarketPlans(PERSONAL_PAGE_SIZE, offset);

        if (isStale()) return;

        setCacheStore((prev) =>
          setCacheKeySuccess(prev, cacheKey, res.items, res.total, append),
        );
      } catch (err) {
        if (isStale()) return;
        const parsed = parsePlanMarketError(err);
        if (parsed.code === "unauthorized" && tab !== "discover") {
          setActiveTab("discover");
          onOpenLoginRef.current();
          return;
        }
        if (append) {
          showToastRef.current("error", parsed.message);
        } else {
          let keptExisting = false;
          setCacheStore((prev) => {
            const next = setCacheKeyFailure(prev, cacheKey, parsed.message);
            keptExisting = next.keptExisting;
            return next.store;
          });
          if (keptExisting) {
            showToastRef.current("error", `刷新失败：${parsed.message}`);
          }
        }
      } finally {
        if (reqId === requestIdByKeyRef.current[cacheKey]) {
          if (!append) {
            delete inFlightSigByKeyRef.current[cacheKey];
            setLoadingKeys((prev) => {
              if (!prev[cacheKey]) return prev;
              const next = { ...prev };
              delete next[cacheKey];
              return next;
            });
          } else {
            setLoadingMoreKeys((prev) => {
              if (!prev[cacheKey]) return prev;
              const next = { ...prev };
              delete next[cacheKey];
              return next;
            });
          }
        }
      }
    },
    [apiEnv, authIdentity],
  );

  // 仅当广场可见且当前子 Tab / 筛选桶首次加载或显式标脏时拉取；
  // 后续任意来回切换（主 Tab、分区子 Tab、分类/子分类、含 ICC/纯参数、排序）全部命中缓存跳过请求。
  useEffect(() => {
    if (!visible || !flagsReady) return;
    if ((activeTab === "favorites" || activeTab === "mine") && !hasSession) return;

    const entry = getCacheEntry(cacheStoreRef.current, activeCacheKey);
    if (!shouldAutoFetchCacheEntry(entry)) {
      // 命中缓存时仅在 discover 条目较多时刷新 LRU 热度，避免日常切换多一次渲染
      if (
        isDiscoverCacheKey(activeCacheKey) &&
        Object.keys(cacheStoreRef.current.entries).length > 16
      ) {
        setCacheStore((prev) => touchCacheKey(prev, activeCacheKey));
      }
      return;
    }

    const expectedSig = `${globalEpochRef.current}|${activeTab === "discover" ? discoverEpochRef.current : 0}|${apiEnv}|${authIdentity}|${activeCacheKey}`;
    if (inFlightSigByKeyRef.current[activeCacheKey] === expectedSig) return;

    void fetchCacheKey(activeTab, discoverFilters, { append: false, offset: 0 });
  }, [
    visible,
    flagsReady,
    apiEnv,
    authIdentity,
    activeTab,
    activeCacheKey,
    discoverFilters,
    fetchCacheKey,
    hasSession,
    currentEntry.loaded,
    currentEntry.dirty,
    currentEntry.error,
    publishRefreshSeq,
  ]);

  const handleTabChange = (next: PlazaTab) => {
    if ((next === "favorites" || next === "mine") && !session) {
      onOpenLoginRef.current();
      return;
    }
    setActiveTab(next);
  };

  const handleOpenPublish = () => {
    if (!publishEnabled) return;
    if (!session) {
      onOpenLoginRef.current();
      return;
    }
    setPublishOpen(true);
  };

  const handleSearchSubmit = () => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedQuery) {
      void fetchCacheKey("discover", discoverFilters, { append: false, offset: 0 });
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

  // 手动刷新仅刷新当前可见子 Tab / 当前筛选条件，不标脏其他未在看的子 Tab
  const handleManualRefresh = () => {
    if (activeTab === "discover") {
      void loadCategories(true);
    } else if (categories.length === 0) {
      void loadCategories(false);
    }
    void fetchCacheKey(activeTab, discoverFilters, { append: false, offset: 0 });
  };

  const handleToggleLike = useCallback(
    async (plan: MarketPlan) => {
      if (!session) {
        onOpenLoginRef.current();
        return;
      }
      if (pendingLikes[plan.id] || plan.status !== "PUBLISHED") return;

      const nextLiked = !plan.likedByMe;
      const optimisticCount = Math.max(0, plan.likeCount + (nextLiked ? 1 : -1));

      setPendingLikes((prev) => ({ ...prev, [plan.id]: true }));
      const patch = (liked: boolean, likeCount: number) => {
        setCacheStore((prev) =>
          patchPlanAcrossCaches(prev, plan.id, (item) => ({
            ...item,
            likedByMe: liked,
            likeCount,
          })),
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
          onOpenLoginRef.current();
          return;
        }
        showToastRef.current("error", parsePlanMarketError(err).message);
      } finally {
        setPendingLikes((prev) => {
          const next = { ...prev };
          delete next[plan.id];
          return next;
        });
      }
    },
    [session, pendingLikes],
  );

  const handleConfirmDelete = async () => {
    if (!deletingPlan || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await deleteMarketPlan(deletingPlan.id);
      const removedId = deletingPlan.id;
      setDeletingPlan(null);
      setCacheStore((prev) => removePlanAcrossCaches(prev, removedId));
      if (selectedPlan?.id === removedId) setSelectedPlan(null);
      showToastRef.current("success", "方案已删除");
    } catch (err) {
      const parsed = parsePlanMarketError(err);
      if (parsed.code === "unauthorized") {
        setDeletingPlan(null);
        onOpenLoginRef.current();
        return;
      }
      showToastRef.current("error", parsed.message);
    } finally {
      setDeleteBusy(false);
    }
  };

  const handlePlanUpdated = useCallback((updated: MarketPlan) => {
    setCacheStore((prev) => applyPlanUpdateAcrossCaches(prev, updated));
    setSelectedPlan((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

  // 用户自己发布方案（含 ICC 或纯参数）后跟一次刷新：
  // 立即切到「我的发布」刷新一次，并使发现页缓存失效（下次回到发现页/对应分类刷一次即可）
  const handlePlanPublished = useCallback(() => {
    setPublishOpen(false);
    discoverEpochRef.current++;
    for (const key of Object.keys(inFlightSigByKeyRef.current)) {
      if (isDiscoverCacheKey(key) || key === MINE_CACHE_KEY) {
        delete inFlightSigByKeyRef.current[key];
      }
    }
    requestIdByKeyRef.current[MINE_CACHE_KEY] =
      (requestIdByKeyRef.current[MINE_CACHE_KEY] ?? 0) + 1;
    for (const key of Object.keys(scrollPositionsRef.current)) {
      if (isDiscoverCacheKey(key) || key === MINE_CACHE_KEY) {
        scrollPositionsRef.current[key] = 0;
      }
    }
    setCacheStore(invalidateAfterPublish);
    setPublishRefreshSeq((n) => n + 1);
    setActiveTab("mine");
  }, []);

  const handleCloseDetail = useCallback(() => setSelectedPlan(null), []);
  const handleClosePublish = useCallback(() => setPublishOpen(false), []);
  const handleCloseEdit = useCallback(() => setEditingPlan(null), []);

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
      className={
        visible
          ? "pt-16 h-screen overflow-hidden flex flex-col bg-background text-on-surface"
          : "hidden"
      }
    >
      {/* 合并后的广场控制区：单层柔和底板，消除多重灰条叠加 */}
      <div className="shrink-0 border-b border-outline-variant/15 bg-surface-container-low/45 px-lg">
        <div className="mx-auto max-w-[1360px]">
          {/* 第一行：分区切换 + 计数 + 搜索 + 刷新/发布 */}
          <div className="flex flex-wrap items-center justify-between gap-sm py-3">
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
                <span className="text-[12px] text-on-surface-variant/80 tabular-nums">
                  {total} 套方案
                </span>
              ) : null}
            </div>

            <div className="flex flex-1 flex-wrap items-center justify-end gap-sm min-w-[240px]">
              {activeTab === "discover" ? (
                <div className="relative flex w-full max-w-[296px] items-center">
                  <Icon
                    name="search"
                    className="pointer-events-none absolute left-2.5 text-[16px] text-on-surface-variant/65"
                  />
                  <input
                    type="text"
                    data-name="plan-market-search-input"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSearchSubmit();
                    }}
                    placeholder="搜索标题、显示器或标签…"
                    aria-label="搜索方案"
                    className="h-8 w-full rounded-lg border border-outline-variant/25 bg-surface-container-high/80 pl-8 pr-16 text-[12.5px] text-on-surface placeholder:text-on-surface-variant/60 outline-none focus:border-primary/60 focus:bg-surface-container-high focus-visible:ring-2 focus-visible:ring-primary/25 transition-colors"
                  />
                  {searchInput ? (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => {
                        setSearchInput("");
                        setAppliedQuery("");
                      }}
                      className="absolute right-11 flex h-5 w-5 items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors"
                    >
                      <Icon name="close" className="text-[14px]" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={handleSearchSubmit}
                    className="absolute right-1 h-6 rounded-md px-2 text-[11px] font-semibold text-primary hover:bg-primary/12 transition-colors"
                  >
                    搜索
                  </button>
                </div>
              ) : null}

              <button
                type="button"
                data-name="plan-market-refresh"
                onClick={handleManualRefresh}
                disabled={anyLoading}
                title="刷新"
                aria-label="刷新方案列表"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-outline-variant/25 bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <Icon
                  name="refresh"
                  className={`text-[17px] ${anyLoading ? "animate-spin motion-reduce:animate-none" : ""}`}
                />
              </button>

              {publishEnabled ? (
                <button
                  type="button"
                  data-name="plan-market-publish-button"
                  onClick={handleOpenPublish}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-primary px-3.5 font-label-md text-label-md text-on-primary shadow-sm shadow-primary/20 hover:brightness-110 active:scale-[0.98] transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  <Icon name="add" className="text-[16px]" />
                  发布方案
                </button>
              ) : null}
            </div>
          </div>

          {/* 第二行（仅发现页）：两级分类 + ICC 过滤 + 排序 */}
          {activeTab === "discover" ? (
            <div
              data-name="plan-market-filters"
              className="flex flex-wrap items-start justify-between gap-x-md gap-y-2 border-t border-outline-variant/10 py-2.5"
            >
              <div className="min-w-0 flex-1">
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
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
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

                <Select
                  value={sort}
                  onChange={(v) => setSort(v as PlanSort)}
                  options={PLAN_SORT_OPTIONS.map((o) => ({ label: o.label, value: o.value }))}
                  className="w-[116px] shrink-0"
                />

                {hasActiveFilter ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="h-7 rounded-md px-2 text-[12px] font-medium text-on-surface-variant hover:bg-surface-variant/50 hover:text-on-surface transition-colors"
                  >
                    重置
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 主列表滚动容器 */}
      <div
        ref={scrollContainerRef}
        onScroll={(e) => {
          if (visible) {
            scrollPositionsRef.current[activeCacheKey] = e.currentTarget.scrollTop;
          }
        }}
        className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-lg py-lg"
      >
        <div className="mx-auto max-w-[1360px]">
          {loading ? (
            <div
              data-name="plan-market-skeleton"
              className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3"
            >
              {Array.from({ length: 6 }).map((_, index) => (
                <div
                  key={index}
                  className="overflow-hidden rounded-xl border border-outline-variant/15 bg-surface-container dark:bg-surface-container-low"
                >
                  <div className="aspect-video w-full animate-pulse bg-surface-container-highest motion-reduce:animate-none" />
                  <div className="space-y-2.5 p-3.5">
                    <div className="h-4 w-2/3 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                    <div className="flex gap-1.5">
                      <div className="h-5 w-14 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                      <div className="h-5 w-20 animate-pulse rounded bg-surface-container-high motion-reduce:animate-none" />
                    </div>
                    <div className="flex items-center justify-between border-t border-outline-variant/10 pt-2.5">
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
              className="mx-auto my-14 flex max-w-sm flex-col items-center rounded-2xl border border-outline-variant/20 bg-surface-container dark:bg-surface-container-low p-xl text-center shadow-sm"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-error/12 text-error">
                <Icon name="error" className="text-[26px]" />
              </div>
              <p className="mt-md font-title-sm text-title-sm text-on-surface">
                加载方案失败
              </p>
              <p className="mt-xs text-body-sm text-on-surface-variant [text-wrap:pretty]">{error}</p>
              <button
                type="button"
                onClick={() =>
                  void fetchCacheKey(activeTab, discoverFilters, {
                    append: false,
                    offset: 0,
                  })
                }
                className="mt-md inline-flex h-9 items-center gap-xs rounded-lg bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm shadow-primary/20 hover:brightness-110 transition-all"
              >
                <Icon name="refresh" className="text-[16px]" />
                重新加载
              </button>
            </div>
          ) : items.length === 0 ? (
            <div
              data-name="plan-market-empty"
              className="mx-auto my-14 flex max-w-sm flex-col items-center rounded-2xl border border-outline-variant/20 bg-surface-container dark:bg-surface-container-low p-xl text-center shadow-sm"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant/75">
                <Icon
                  name={
                    activeTab === "favorites"
                      ? "bookmark"
                      : activeTab === "mine"
                        ? "palette"
                        : "explore"
                  }
                  className="text-[24px]"
                />
              </div>
              <p className="mt-md font-title-sm text-title-sm text-on-surface">
                {activeTab === "discover"
                  ? hasActiveFilter
                    ? "没有找到符合条件的方案"
                    : "广场暂时还没有公开方案"
                  : activeTab === "favorites"
                    ? "还没有收藏任何方案"
                    : "你还没有发布过方案"}
              </p>
              <p className="mt-xs text-body-sm text-on-surface-variant [text-wrap:pretty]">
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
                    className="h-9 rounded-lg border border-outline-variant/35 px-md font-label-md text-label-md text-on-surface hover:bg-surface-variant/50 transition-colors"
                  >
                    清空筛选
                  </button>
                ) : null}
                {activeTab === "favorites" ? (
                  <button
                    type="button"
                    onClick={() => setActiveTab("discover")}
                    className="h-9 rounded-lg bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm shadow-primary/20 hover:brightness-110 transition-all"
                  >
                    去发现页看看
                  </button>
                ) : null}
                {(activeTab === "mine" || (activeTab === "discover" && !hasActiveFilter)) &&
                publishEnabled ? (
                  <button
                    type="button"
                    onClick={handleOpenPublish}
                    className="inline-flex h-9 items-center gap-xs rounded-lg bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm shadow-primary/20 hover:brightness-110 transition-all"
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
                className={`grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 transition-opacity duration-200 ${
                  isRefreshingExisting ? "opacity-60 pointer-events-none" : ""
                }`}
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
                      void fetchCacheKey(activeTab, discoverFilters, {
                        append: true,
                        offset: items.length,
                      })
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
        onClose={handleCloseDetail}
        onOpenLogin={onOpenLogin}
        onPlanUpdated={handlePlanUpdated}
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
        onClose={handleClosePublish}
        onUnauthorized={onOpenLogin}
        onPublished={handlePlanPublished}
        showToast={showToast}
      />

      {/* 编辑文案元信息弹窗 */}
      <EditPlanModal
        plan={publishEnabled ? editingPlan : null}
        categories={categories}
        onClose={handleCloseEdit}
        onUnauthorized={onOpenLogin}
        onUpdated={handlePlanUpdated}
        showToast={showToast}
      />

      {/* 删除确认弹窗 */}
      {deletingPlan ? (
        <div
          data-components="DeletePlanConfirmModal"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
        >
          <div
            ref={deleteModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-plan-confirm-title"
            tabIndex={-1}
            className="w-[420px] max-w-[92vw] rounded-xl border border-outline-variant/25 bg-surface-container p-lg"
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
