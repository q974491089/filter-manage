import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

async function loadPlanMarket(invokeImpl = async () => ({}), development = false) {
  const gatewayUpload = await loadModule(
    "./gatewayUpload.ts",
    {
      "@noble/hashes/sha2.js": { sha256: () => new Uint8Array() },
      "@noble/hashes/utils.js": { bytesToHex: () => "" },
    },
    development,
  );
  return loadModule(
    "./planMarket.ts",
    {
      "./ipc": { invoke: invokeImpl },
      "./gatewayUpload": gatewayUpload,
    },
    development,
  );
}

test("parsePlanMarketError decodes all structured Rust error prefixes", async () => {
  const pm = await loadPlanMarket();

  const rejected = pm.parsePlanMarketError("content_rejected:title:标题包含违规词：广告");
  assert.equal(rejected instanceof pm.ContentRejectedError, true);
  assert.equal(rejected.code, "content_rejected");
  assert.equal(rejected.field, "title");
  assert.equal(rejected.message, "标题包含违规词：广告");

  const cases = [
    ["feature_disabled:方案广场暂未开放", "feature_disabled", "方案广场暂未开放"],
    ["rate_limited:今日发布次数已达上限", "rate_limited", "今日发布次数已达上限"],
    ["duplicate:你已经举报过该方案", "duplicate", "你已经举报过该方案"],
    ["forbidden:已下架方案不可编辑", "forbidden", "已下架方案不可编辑"],
    ["not_found:方案不存在", "not_found", "方案不存在"],
    ["validation_failed:最多填写 5 个标签", "validation_failed", "最多填写 5 个标签"],
    ["unauthorized:请先登录", "unauthorized", "请先登录"],
  ];
  for (const [raw, code, message] of cases) {
    const parsed = pm.parsePlanMarketError(raw);
    assert.equal(parsed instanceof pm.PlanMarketError, true);
    assert.equal(parsed.code, code);
    assert.equal(parsed.message, message);
  }

  const unknown = pm.parsePlanMarketError("网络请求失败");
  assert.equal(unknown.code, "unknown");
  assert.equal(unknown.message, "网络请求失败");
});

test("buildPlanListPath encodes filters cleanly and omits empty params", async () => {
  const pm = await loadPlanMarket();
  assert.equal(pm.buildPlanListPath({}), "/api/market/plans");
  assert.equal(
    pm.buildPlanListPath({
      q: "  cs2 提亮 ",
      parentCategory: "gaming",
      category: "cs2",
      hasIcc: true,
      sort: "imports",
      limit: 24,
      offset: 48,
    }),
    "/api/market/plans?q=cs2+%E6%8F%90%E4%BA%AE&parentCategory=gaming&category=cs2&hasIcc=true&sort=imports&limit=24&offset=48",
  );
  assert.equal(
    pm.buildPlanListPath({ q: "   ", parentCategory: "", hasIcc: false, sort: "featured" }),
    "/api/market/plans?hasIcc=false&sort=featured",
  );
});

test("API methods forward exact IPC arguments, auth modes and dev gateway rewrite", async () => {
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args.path === "/api/market/plans/upload-token") {
      return {
        iccToken: "tok",
        expiresAt: "2099-01-01T00:00:00Z",
        gatewayUrl: "https://gw.example.com/",
        maxIccBytes: 2097152,
      };
    }
    if (args.path === "/api/market/plans/categories") return { groups: [] };
    if (args.path.startsWith("/api/market/plans?")) return { items: [], total: 0, limit: 24, offset: 0 };
    if (args.path === "/api/market/plans/p-1/import") throw "network error";
    if (args.path === "/api/market/plans/p-1/reports") return { item: { id: "r-1" } };
    return { item: { id: "p-1", tags: null, color: {} } };
  };

  const pmProd = await loadPlanMarket(invoke, false);
  await pmProd.getMarketCategories();
  await pmProd.listMarketPlans({ q: "cs2", sort: "featured", limit: 24, offset: 0 });
  const prodTok = await pmProd.requestPlanUploadToken();
  assert.equal(prodTok.gatewayUrl, "https://gw.example.com");

  const importRes = await pmProd.reportMarketPlanImport("p-1");
  assert.equal(importRes, null);

  await pmProd.reportMarketPlan("p-1", { reasonCode: "spam_ad", detail: "广告" });

  assert.deepEqual(calls[0], {
    cmd: "plan_market_request",
    args: { method: "GET", path: "/api/market/plans/categories", authMode: "none" },
  });
  assert.deepEqual(calls[1], {
    cmd: "plan_market_request",
    args: {
      method: "GET",
      path: "/api/market/plans?q=cs2&sort=featured&limit=24&offset=0",
      authMode: "optional",
    },
  });
  assert.deepEqual(calls[2], {
    cmd: "plan_market_request",
    args: { method: "POST", path: "/api/market/plans/upload-token", authMode: "required" },
  });
  assert.deepEqual(calls[4], {
    cmd: "plan_market_request",
    args: {
      method: "POST",
      path: "/api/market/plans/p-1/reports",
      body: { reasonCode: "spam_ad", detail: "广告" },
      authMode: "required",
    },
  });

  const pmDev = await loadPlanMarket(invoke, true);
  const devTok = await pmDev.requestPlanUploadToken();
  assert.equal(devTok.gatewayUrl, "");
});

test("planMarketAssetUrl validates allowed R2 image keys only", async () => {
  const pm = await loadPlanMarket();
  const sha = "a".repeat(64);
  assert.equal(
    pm.planMarketAssetUrl(`icc-images/${sha}.webp`),
    `https://filter-manage-download.xyls.us.kg/icc-images/${sha}.webp`,
  );
  assert.equal(
    pm.planMarketAssetUrl(`icc-previews/${sha}.jpg`),
    `https://filter-manage-download.xyls.us.kg/icc-previews/${sha}.jpg`,
  );
  assert.equal(pm.planMarketAssetUrl("../evil.png"), "");
  assert.equal(pm.planMarketAssetUrl("https://evil.example/a.jpg"), "");
  assert.equal(pm.planMarketAssetUrl(""), "");
});
