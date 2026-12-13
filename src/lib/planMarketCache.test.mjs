import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

function makePlan(overrides = {}) {
  return {
    id: "plan-1",
    accountId: 42,
    authorName: "Alice",
    isOfficial: false,
    isFeatured: false,
    pinnedOrder: 0,
    categoryKey: "fps",
    categoryName: "FPS",
    parentCategoryKey: "game",
    parentCategoryName: "游戏",
    title: "CS2 亮部增强",
    description: "测试方案",
    color: {
      brightness: 50,
      contrast: 50,
      gamma: 1,
      digitalVibrance: 50,
      rgbR: 0,
      rgbG: 0,
      rgbB: 0,
    },
    resolution: "",
    iccSha256: "a".repeat(64),
    iccName: "cs2.icc",
    sizeBytes: 2048,
    panel: "IPS",
    tags: ["CS2"],
    previewScene: "deltaforce",
    avatarId: "avatar-1",
    coverKey: "",
    thumbKey: "",
    status: "PUBLISHED",
    removeReason: "",
    importCount: 3,
    likeCount: 10,
    favoriteCount: 5,
    likedByMe: false,
    favoritedByMe: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function discoverKey(
  cache,
  overrides = {},
) {
  return cache.buildMarketCacheKey(
    "discover",
    cache.buildDiscoverFilterKey({
      selectedParent: "",
      selectedCategory: "",
      appliedQuery: "",
      iccFilter: "all",
      sort: "featured",
      ...overrides,
    }),
  );
}

test("sub-tabs and discover filter keys only auto-fetch on first visit or dirty", async () => {
  const cache = await loadModule("./planMarketCache.ts");
  let store = cache.createInitialMarketCacheStore();

  const allKey = cache.buildMarketCacheKey(
    "discover",
    cache.buildDiscoverFilterKey({
      selectedParent: "",
      selectedCategory: "",
      appliedQuery: "",
      iccFilter: "all",
      sort: "featured",
    }),
  );
  const iccKey = cache.buildMarketCacheKey(
    "discover",
    cache.buildDiscoverFilterKey({
      selectedParent: "",
      selectedCategory: "",
      appliedQuery: "",
      iccFilter: "with_icc",
      sort: "featured",
    }),
  );

  // 首次访问任意子 Tab / 筛选都需要拉取
  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, allKey)), true);
  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, iccKey)), true);
  assert.equal(
    cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY)),
    true,
  );
  assert.equal(
    cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, cache.MINE_CACHE_KEY)),
    true,
  );

  // 加载完成后，来回切换不再自动请求
  store = cache.setCacheKeySuccess(store, allKey, [makePlan()], 1, false);
  store = cache.setCacheKeySuccess(store, iccKey, [makePlan({ id: "plan-2" })], 1, false);
  store = cache.setCacheKeySuccess(store, cache.FAVORITES_CACHE_KEY, [], 0, false);

  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, allKey)), false);
  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, iccKey)), false);
  assert.equal(
    cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY)),
    false,
  );

  // 首次加载失败后记录 error，切走再切回不自动重试（由用户点重新加载）
  const failed = cache.setCacheKeyFailure(store, cache.MINE_CACHE_KEY, "请求超时");
  assert.equal(failed.keptExisting, false);
  assert.equal(
    cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(failed.store, cache.MINE_CACHE_KEY)),
    false,
  );
  assert.equal(cache.getCacheEntry(failed.store, cache.MINE_CACHE_KEY).error, "请求超时");

  // 已加载过的 key 手动刷新失败时，保留旧数据不清空
  const refreshFailed = cache.setCacheKeyFailure(failed.store, allKey, "网关 504");
  assert.equal(refreshFailed.keptExisting, true);
  assert.equal(cache.getCacheEntry(refreshFailed.store, allKey).items.length, 1);
  assert.equal(cache.getCacheEntry(refreshFailed.store, allKey).loaded, true);
});

test("favorite / unfavorite / edit / delete update all cached sub-tabs without marking dirty", async () => {
  const cache = await loadModule("./planMarketCache.ts");
  let store = cache.createInitialMarketCacheStore();

  const allKey = discoverKey(cache);
  const fpsKey = discoverKey(cache, {
    selectedParent: "game",
    selectedCategory: "fps",
    appliedQuery: "CS2 | 亮部",
  });
  const p1 = makePlan({ id: "p1", favoritedByMe: false, favoriteCount: 5 });

  store = cache.setCacheKeySuccess(store, allKey, [p1], 1, false);
  store = cache.setCacheKeySuccess(store, fpsKey, [p1], 1, false);
  store = cache.setCacheKeySuccess(store, cache.FAVORITES_CACHE_KEY, [], 0, false);
  store = cache.setCacheKeySuccess(store, cache.MINE_CACHE_KEY, [p1], 1, false);

  // 收藏：就地插入 favorites 顶部，不标脏
  const faved = makePlan({ id: "p1", favoritedByMe: true, favoriteCount: 6 });
  store = cache.applyPlanUpdateAcrossCaches(store, faved);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).items.length, 1);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).total, 1);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).dirty, false);
  assert.equal(cache.getCacheEntry(store, allKey).items[0].favoriteCount, 6);

  // 重复以相同 favoritedByMe=true 回写（乐观更新后服务端确认）：不重复插入，不重复 +1
  store = cache.applyPlanUpdateAcrossCaches(store, faved);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).items.length, 1);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).total, 1);

  // 编辑修改分类（game/fps → work/office）：自动从不再匹配的 fpsKey 移出，其他桶原地更新
  const recategorized = makePlan({
    id: "p1",
    favoritedByMe: true,
    favoriteCount: 6,
    parentCategoryKey: "work",
    categoryKey: "office",
    title: "办公护眼",
  });
  store = cache.applyPlanUpdateAcrossCaches(store, recategorized);
  assert.equal(cache.getCacheEntry(store, fpsKey).items.length, 0);
  assert.equal(cache.getCacheEntry(store, fpsKey).total, 0);
  assert.equal(cache.getCacheEntry(store, allKey).items[0].title, "办公护眼");
  assert.equal(cache.getCacheEntry(store, cache.MINE_CACHE_KEY).items[0].title, "办公护眼");
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).items[0].title, "办公护眼");

  // 取消收藏：从 favorites 移除并 total - 1
  const unfaved = makePlan({
    ...recategorized,
    favoritedByMe: false,
    favoriteCount: 5,
  });
  store = cache.applyPlanUpdateAcrossCaches(store, unfaved);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).items.length, 0);
  assert.equal(cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY).total, 0);

  // 删除：从所有缓存移除
  store = cache.removePlanAcrossCaches(store, "p1");
  assert.equal(cache.getCacheEntry(store, allKey).items.length, 0);
  assert.equal(cache.getCacheEntry(store, cache.MINE_CACHE_KEY).items.length, 0);
});

test("invalidateAfterPublish refreshes mine and discover once while keeping favorites cached", async () => {
  const cache = await loadModule("./planMarketCache.ts");
  let store = cache.createInitialMarketCacheStore();

  const allKey = discoverKey(cache);
  const iccKey = discoverKey(cache, { iccFilter: "with_icc" });
  const p1 = makePlan({ id: "p1" });

  store = cache.setCacheKeySuccess(store, allKey, [p1], 1, false);
  store = cache.setCacheKeySuccess(store, iccKey, [p1], 1, false);
  store = cache.setCacheKeySuccess(store, cache.FAVORITES_CACHE_KEY, [p1], 1, false);
  store = cache.setCacheKeySuccess(store, cache.MINE_CACHE_KEY, [p1], 1, false);

  store = cache.invalidateAfterPublish(store);

  // mine 保留旧卡片但标脏 → 切到 mine 立刻刷新 1 次
  const mineEntry = cache.getCacheEntry(store, cache.MINE_CACHE_KEY);
  assert.equal(mineEntry.loaded, true);
  assert.equal(mineEntry.dirty, true);
  assert.equal(mineEntry.items.length, 1);
  assert.equal(cache.shouldAutoFetchCacheEntry(mineEntry), true);

  // discover 桶已失效 → 下次回到 discover 或 含 ICC 时刷新 1 次
  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, allKey)), true);
  assert.equal(cache.shouldAutoFetchCacheEntry(cache.getCacheEntry(store, iccKey)), true);

  // favorites 不受发布影响，保持缓存
  const favEntry = cache.getCacheEntry(store, cache.FAVORITES_CACHE_KEY);
  assert.equal(favEntry.loaded, true);
  assert.equal(favEntry.dirty, false);
  assert.equal(cache.shouldAutoFetchCacheEntry(favEntry), false);
});

test("discover LRU cap prunes oldest unused discover keys without touching favorites or mine", async () => {
  const cache = await loadModule("./planMarketCache.ts");
  let store = cache.createInitialMarketCacheStore();

  store = cache.setCacheKeySuccess(store, cache.FAVORITES_CACHE_KEY, [makePlan({ id: "fav" })], 1, false, 2);
  store = cache.setCacheKeySuccess(store, cache.MINE_CACHE_KEY, [makePlan({ id: "mine" })], 1, false, 2);
  store = cache.setCacheKeySuccess(store, "discover:k1|||all|featured", [makePlan({ id: "1" })], 1, false, 2);
  store = cache.setCacheKeySuccess(store, "discover:k2|||all|featured", [makePlan({ id: "2" })], 1, false, 2);
  // 访问 k1 刷新 LRU 热度，再写入 k3 应淘汰 k2
  store = cache.touchCacheKey(store, "discover:k1|||all|featured");
  store = cache.setCacheKeySuccess(store, "discover:k3|||all|featured", [makePlan({ id: "3" })], 1, false, 2);

  assert.equal(Boolean(store.entries["discover:k1|||all|featured"]), true);
  assert.equal(Boolean(store.entries["discover:k2|||all|featured"]), false);
  assert.equal(Boolean(store.entries["discover:k3|||all|featured"]), true);
  assert.equal(Boolean(store.entries[cache.FAVORITES_CACHE_KEY]), true);
  assert.equal(Boolean(store.entries[cache.MINE_CACHE_KEY]), true);
});

test("logout clears personal caches and zeroes discover interaction flags locally; rename patches authorName", async () => {
  const cache = await loadModule("./planMarketCache.ts");
  let store = cache.createInitialMarketCacheStore();

  const allKey = discoverKey(cache);
  store = cache.setCacheKeySuccess(
    store,
    allKey,
    [makePlan({ id: "p1", accountId: 42, authorName: "OldName", likedByMe: true, favoritedByMe: true })],
    1,
    false,
  );
  store = cache.setCacheKeySuccess(store, cache.MINE_CACHE_KEY, [makePlan({ id: "p1", accountId: 42, authorName: "OldName" })], 1, false);

  // AuthAccount.id 为字符串而 MarketPlan.accountId 为数字，字符串化比对兼容两者
  store = cache.applyAuthorRenameAcrossCaches(store, "42", "NewName");
  assert.equal(cache.getCacheEntry(store, allKey).items[0].authorName, "NewName");
  assert.equal(cache.getCacheEntry(store, cache.MINE_CACHE_KEY).items[0].authorName, "NewName");
  assert.equal(cache.getCacheEntry(store, allKey).dirty, false);

  store = cache.applyLogoutToCaches(store);
  assert.equal(cache.getCacheEntry(store, allKey).items[0].likedByMe, false);
  assert.equal(cache.getCacheEntry(store, allKey).items[0].favoritedByMe, false);
  assert.equal(cache.getCacheEntry(store, allKey).loaded, true);
  assert.equal(cache.getCacheEntry(store, cache.MINE_CACHE_KEY).loaded, false);
});
