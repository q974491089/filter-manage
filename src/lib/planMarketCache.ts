import type { MarketPlan, PlanSort } from "./planMarket";

export type PlazaTab = "discover" | "favorites" | "mine";
export type IccFilter = "all" | "with_icc" | "pure";

export interface DiscoverFilterParams {
  selectedParent: string;
  selectedCategory: string;
  appliedQuery: string;
  iccFilter: IccFilter;
  sort: PlanSort;
}

export interface MarketCacheEntry {
  items: MarketPlan[];
  total: number;
  loaded: boolean;
  dirty: boolean;
  error: string | null;
  touchedAt: number;
}

export interface MarketCacheStore {
  entries: Record<string, MarketCacheEntry>;
  clock: number;
}

export const DISCOVER_CACHE_PREFIX = "discover:";
export const FAVORITES_CACHE_KEY = "favorites";
export const MINE_CACHE_KEY = "mine";
export const DEFAULT_DISCOVER_CACHE_LIMIT = 32;

export function createEmptyMarketCacheEntry(touchedAt = 0): MarketCacheEntry {
  return {
    items: [],
    total: 0,
    loaded: false,
    dirty: false,
    error: null,
    touchedAt,
  };
}

export function createInitialMarketCacheStore(): MarketCacheStore {
  return {
    entries: {},
    clock: 0,
  };
}

export function buildDiscoverFilterKey(params: DiscoverFilterParams): string {
  return JSON.stringify([
    params.selectedParent,
    params.selectedCategory,
    params.appliedQuery,
    params.iccFilter,
    params.sort,
  ]);
}

export function buildMarketCacheKey(
  tab: PlazaTab,
  discoverFilterKey: string,
): string {
  if (tab === "discover") return `${DISCOVER_CACHE_PREFIX}${discoverFilterKey}`;
  return tab;
}

export function isDiscoverCacheKey(key: string): boolean {
  return key.startsWith(DISCOVER_CACHE_PREFIX);
}

export function parseDiscoverCacheKey(key: string): DiscoverFilterParams | null {
  if (!isDiscoverCacheKey(key)) return null;
  const raw = key.slice(DISCOVER_CACHE_PREFIX.length);
  try {
    const parts = JSON.parse(raw);
    if (!Array.isArray(parts) || parts.length !== 5) return null;
    return {
      selectedParent: String(parts[0] ?? ""),
      selectedCategory: String(parts[1] ?? ""),
      appliedQuery: String(parts[2] ?? ""),
      iccFilter: parts[3] as IccFilter,
      sort: parts[4] as PlanSort,
    };
  } catch {
    return null;
  }
}

export function getCacheEntry(
  store: MarketCacheStore,
  key: string,
): MarketCacheEntry {
  return store.entries[key] ?? createEmptyMarketCacheEntry();
}

/**
 * 判断切换到某个缓存 key 时是否需要自动请求接口：
 * - 首次加载（未 loaded 且未处于报错态）→ 需要请求；
 * - 显式标脏（例如发布新方案后刷新、登录换号后刷新）→ 需要请求；
 * - 已加载且未标脏 → 命中缓存，跳过请求；
 * - 上次请求失败（error 非空且未标脏）→ 留在报错卡片由用户手动点重试，避免切 Tab 雪崩重试。
 */
export function shouldAutoFetchCacheEntry(entry: MarketCacheEntry): boolean {
  return entry.dirty || (!entry.loaded && entry.error === null);
}

function pruneDiscoverEntries(
  entries: Record<string, MarketCacheEntry>,
  protectedKey: string | null,
  maxDiscoverEntries: number,
): Record<string, MarketCacheEntry> {
  const discoverKeys = Object.keys(entries).filter(isDiscoverCacheKey);
  if (discoverKeys.length <= maxDiscoverEntries) return entries;

  const sorted = discoverKeys
    .filter((key) => key !== protectedKey)
    .sort((a, b) => entries[a].touchedAt - entries[b].touchedAt);

  const excess = discoverKeys.length - maxDiscoverEntries;
  const toDelete = new Set(sorted.slice(0, excess));
  if (toDelete.size === 0) return entries;

  const next: Record<string, MarketCacheEntry> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (!toDelete.has(k)) next[k] = v;
  }
  return next;
}

export function touchCacheKey(
  store: MarketCacheStore,
  key: string,
): MarketCacheStore {
  const existing = store.entries[key];
  if (!existing) return store;
  const nextClock = store.clock + 1;
  return {
    clock: nextClock,
    entries: {
      ...store.entries,
      [key]: { ...existing, touchedAt: nextClock },
    },
  };
}

export function clearCacheKeyError(
  store: MarketCacheStore,
  key: string,
): MarketCacheStore {
  const existing = store.entries[key];
  if (!existing || existing.error === null) return store;
  return {
    ...store,
    entries: {
      ...store.entries,
      [key]: { ...existing, error: null },
    },
  };
}

export function setCacheKeySuccess(
  store: MarketCacheStore,
  key: string,
  items: MarketPlan[],
  total: number,
  append: boolean,
  maxDiscoverEntries = DEFAULT_DISCOVER_CACHE_LIMIT,
): MarketCacheStore {
  const prevEntry = getCacheEntry(store, key);
  let nextItems = items;
  if (append) {
    const seen = new Set(prevEntry.items.map((p) => p.id));
    nextItems = [...prevEntry.items];
    for (const item of items) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        nextItems.push(item);
      }
    }
  }
  const nextClock = store.clock + 1;
  const entries = pruneDiscoverEntries(
    {
      ...store.entries,
      [key]: {
        items: nextItems,
        total,
        loaded: true,
        dirty: false,
        error: null,
        touchedAt: nextClock,
      },
    },
    key,
    maxDiscoverEntries,
  );
  return { clock: nextClock, entries };
}

/**
 * 写入失败状态：
 * - 若该 key 已有成功缓存数据（手动刷新或标脏刷新失败），保留旧数据不清空列表（返回 keptExisting = true，由调用方弹 toast）；
 * - 若该 key 尚未加载过，记录 error 并保持 loaded = false，展示错误卡片与重试按钮。
 */
export function setCacheKeyFailure(
  store: MarketCacheStore,
  key: string,
  message: string,
): { store: MarketCacheStore; keptExisting: boolean } {
  const prevEntry = store.entries[key];
  if (prevEntry && prevEntry.loaded) {
    return {
      keptExisting: true,
      store: {
        ...store,
        entries: {
          ...store.entries,
          [key]: {
            ...prevEntry,
            dirty: false,
          },
        },
      },
    };
  }
  const nextClock = store.clock + 1;
  return {
    keptExisting: false,
    store: {
      clock: nextClock,
      entries: {
        ...store.entries,
        [key]: {
          items: [],
          total: 0,
          loaded: false,
          dirty: false,
          error: message,
          touchedAt: nextClock,
        },
      },
    },
  };
}

export function patchPlanAcrossCaches(
  store: MarketCacheStore,
  planId: string,
  updater: (item: MarketPlan) => MarketPlan,
): MarketCacheStore {
  let anyChanged = false;
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    let entryChanged = false;
    const nextItems = entry.items.map((item) => {
      if (item.id !== planId) return item;
      entryChanged = true;
      return updater(item);
    });
    if (entryChanged) {
      anyChanged = true;
      nextEntries[key] = { ...entry, items: nextItems };
    } else {
      nextEntries[key] = entry;
    }
  }

  return anyChanged ? { ...store, entries: nextEntries } : store;
}

function matchesDiscoverFilters(
  plan: MarketPlan,
  filters: DiscoverFilterParams,
): boolean {
  if (filters.selectedParent && plan.parentCategoryKey !== filters.selectedParent) {
    return false;
  }
  if (filters.selectedCategory && plan.categoryKey !== filters.selectedCategory) {
    return false;
  }
  if (filters.iccFilter === "with_icc" && !plan.iccSha256) {
    return false;
  }
  if (filters.iccFilter === "pure" && Boolean(plan.iccSha256)) {
    return false;
  }
  return true;
}

/**
 * 同步单条方案变更（点赞、收藏/取消收藏、编辑文案/分类、导入计数）：
 * - 全部分区和已缓存的 discover 筛选桶原地更新，0 额外请求；
 * - 若编辑改了分类，自动从不再匹配的 discover 分类桶移除；
 * - 若「我的收藏」已加载，按 `favoritedByMe` 就地插入顶部或移除，避免标脏重拉。
 */
export function applyPlanUpdateAcrossCaches(
  store: MarketCacheStore,
  updated: MarketPlan,
): MarketCacheStore {
  let anyChanged = false;
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    if (key === FAVORITES_CACHE_KEY && entry.loaded) {
      const existsIdx = entry.items.findIndex((item) => item.id === updated.id);
      if (updated.favoritedByMe) {
        if (existsIdx >= 0) {
          const nextItems = [...entry.items];
          nextItems[existsIdx] = updated;
          nextEntries[key] = { ...entry, items: nextItems };
          anyChanged = true;
        } else {
          nextEntries[key] = {
            ...entry,
            items: [updated, ...entry.items],
            total: entry.total + 1,
          };
          anyChanged = true;
        }
      } else if (existsIdx >= 0) {
        nextEntries[key] = {
          ...entry,
          items: entry.items.filter((item) => item.id !== updated.id),
          total: Math.max(0, entry.total - 1),
        };
        anyChanged = true;
      } else {
        nextEntries[key] = entry;
      }
      continue;
    }

    const existsIdx = entry.items.findIndex((item) => item.id === updated.id);
    if (existsIdx < 0) {
      nextEntries[key] = entry;
      continue;
    }

    const discoverFilters = parseDiscoverCacheKey(key);
    if (discoverFilters && !matchesDiscoverFilters(updated, discoverFilters)) {
      nextEntries[key] = {
        ...entry,
        items: entry.items.filter((item) => item.id !== updated.id),
        total: Math.max(0, entry.total - 1),
      };
      anyChanged = true;
      continue;
    }

    const nextItems = [...entry.items];
    nextItems[existsIdx] = updated;
    nextEntries[key] = { ...entry, items: nextItems };
    anyChanged = true;
  }

  return anyChanged ? { ...store, entries: nextEntries } : store;
}

export function removePlanAcrossCaches(
  store: MarketCacheStore,
  planId: string,
): MarketCacheStore {
  let anyChanged = false;
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    const nextItems = entry.items.filter((item) => item.id !== planId);
    if (nextItems.length !== entry.items.length) {
      anyChanged = true;
      nextEntries[key] = {
        ...entry,
        items: nextItems,
        total: Math.max(0, entry.total - 1),
      };
    } else {
      nextEntries[key] = entry;
    }
  }

  return anyChanged ? { ...store, entries: nextEntries } : store;
}

/**
 * 用户发布新方案后：
 * - `mine`（我的发布）标脏（若已加载则保留旧卡片做无闪烁刷新；未加载则清空旧错误等待立即首次拉取）；
 * - 所有 `discover:*` 缓存清空，确保用户下次切回发现页/对应分类/含 ICC 时刷新一次拿到刚发布的方案，
 *   之后继续保持缓存不重复刷新；
 * - `favorites` 不受发布影响，保持缓存。
 */
export function invalidateAfterPublish(store: MarketCacheStore): MarketCacheStore {
  const nextEntries: Record<string, MarketCacheEntry> = {};

  const fav = store.entries[FAVORITES_CACHE_KEY];
  if (fav) {
    nextEntries[FAVORITES_CACHE_KEY] = fav;
  }

  const mine = store.entries[MINE_CACHE_KEY];
  if (mine && mine.loaded) {
    nextEntries[MINE_CACHE_KEY] = { ...mine, dirty: true, error: null };
  }

  return {
    ...store,
    entries: nextEntries,
  };
}

/**
 * 登出：清空个人分区（favorites / mine），所有已缓存的 discover 桶原地归零点赞/收藏状态，0 网络请求。
 */
export function applyLogoutToCaches(store: MarketCacheStore): MarketCacheStore {
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    if (!isDiscoverCacheKey(key)) continue;
    let changed = false;
    const nextItems = entry.items.map((item) => {
      if (!item.likedByMe && !item.favoritedByMe) return item;
      changed = true;
      return { ...item, likedByMe: false, favoritedByMe: false };
    });
    nextEntries[key] = changed ? { ...entry, items: nextItems } : entry;
  }

  return {
    ...store,
    entries: nextEntries,
  };
}

/**
 * 登录或切换账号：清空个人分区，已加载的 discover 桶标脏（仅在真正访问对应筛选时刷新一次以同步个人点赞/收藏态）。
 */
export function applyLoginChangeToCaches(store: MarketCacheStore): MarketCacheStore {
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    if (!isDiscoverCacheKey(key)) continue;
    nextEntries[key] = entry.loaded ? { ...entry, dirty: true } : entry;
  }

  return {
    ...store,
    entries: nextEntries,
  };
}

/**
 * 当前账号修改昵称：本地原地更新作者名，无需触发列表重拉。
 */
export function applyAuthorRenameAcrossCaches(
  store: MarketCacheStore,
  accountId: string | number,
  displayName: string,
): MarketCacheStore {
  const targetId = String(accountId);
  const resolvedName = displayName.trim() || `用户 ${targetId}`;
  let anyChanged = false;
  const nextEntries: Record<string, MarketCacheEntry> = {};

  for (const [key, entry] of Object.entries(store.entries)) {
    let entryChanged = false;
    const nextItems = entry.items.map((item) => {
      if (
        item.accountId == null ||
        String(item.accountId) !== targetId ||
        item.authorName === resolvedName
      ) {
        return item;
      }
      entryChanged = true;
      return { ...item, authorName: resolvedName };
    });
    if (entryChanged) {
      anyChanged = true;
      nextEntries[key] = { ...entry, items: nextItems };
    } else {
      nextEntries[key] = entry;
    }
  }

  return anyChanged ? { ...store, entries: nextEntries } : store;
}
