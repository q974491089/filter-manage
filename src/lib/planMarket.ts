import { invoke } from "./ipc";
import { resolveGatewayUrl } from "./gatewayUpload";
import type { BuiltinSceneId } from "./builtinPreview";

/**
 * 方案广场（Plan Market）客户端 API 层。
 *
 * 全部请求通过 Rust 专用代理命令 `plan_market_request` 转发：
 * - 路由白名单与功能开关门控（`plan_market` / `plan_market_publish`）由 Rust 与服务端双重兜底；
 * - Bearer 令牌仅在 Rust 内部从 Windows 凭据管理器读取，前端不接触任何敏感令牌；
 * - ICC 下载安装与内存模拟读取分别走 `import_market_plan_icc` / `fetch_market_plan_icc_base64`。
 *
 * 契约文档见 `.docs/api/plan-market.md`。
 */

export const PLAN_MARKET_ASSET_BASE = "https://filter-manage-download.xyls.us.kg";

const IMAGE_KEY_RE = /^(?:icc-images|icc-previews)\/[a-f0-9]{64}\.(?:webp|png|jpg|jpeg)$/;

export function planMarketAssetUrl(key: string | null | undefined): string {
  const trimmed = (key ?? "").trim();
  return IMAGE_KEY_RE.test(trimmed) ? `${PLAN_MARKET_ASSET_BASE}/${trimmed}` : "";
}

export type PlanStatus = "PUBLISHED" | "REMOVED_BY_ADMIN" | "DELETED_BY_AUTHOR";
export type PlanSort = "featured" | "latest" | "imports" | "likes";
export type ReportReasonCode = "spam_ad" | "broken_params" | "plagiarism" | "other";
export type PlanMarketAuthMode = "none" | "optional" | "required";

export interface PlanColorParams {
  brightness: number;
  contrast: number;
  gamma: number;
  digitalVibrance: number;
  rgbR: number;
  rgbG: number;
  rgbB: number;
}

export interface PlanCategory {
  key: string;
  parentKey: string;
  name: string;
  sortOrder: number;
  enabled: boolean;
  childCount?: number;
  planCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PlanCategoryGroup {
  key: string;
  name: string;
  sortOrder: number;
  children: PlanCategory[];
}

export interface MarketPlan {
  id: string;
  accountId?: number | null;
  authorName: string;
  isOfficial: boolean;
  isFeatured: boolean;
  pinnedOrder: number;
  categoryKey: string;
  categoryName: string;
  parentCategoryKey: string;
  parentCategoryName: string;
  title: string;
  description: string;
  color: PlanColorParams;
  resolution: string;
  iccSha256: string;
  iccName: string;
  sizeBytes: number;
  panel: string;
  tags: string[];
  previewScene: string;
  avatarId: string;
  coverKey: string;
  thumbKey: string;
  status: PlanStatus;
  removeReason?: string;
  importCount: number;
  likeCount: number;
  favoriteCount: number;
  likedByMe: boolean;
  favoritedByMe: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MarketPlanListResponse {
  items: MarketPlan[];
  total: number;
  limit: number;
  offset: number;
}

export interface ListMarketPlansQuery {
  q?: string;
  parentCategory?: string;
  category?: string;
  hasIcc?: boolean;
  sort?: PlanSort;
  limit?: number;
  offset?: number;
}

export interface PlanUploadTokens {
  iccToken: string;
  expiresAt: string;
  gatewayUrl: string;
  maxIccBytes: number;
}

export interface CreateMarketPlanInput {
  categoryKey: string;
  title: string;
  description: string;
  color: PlanColorParams;
  resolution: string;
  iccSha256: string;
  iccName: string;
  panel: string;
  tags: string[];
  previewScene: BuiltinSceneId;
  avatarId: string;
}

/** 仅可编辑在架方案的文案/分类元信息；色彩参数、分辨率、ICC 发布后只读锁定。 */
export interface UpdateMarketPlanInput {
  categoryKey: string;
  title: string;
  description: string;
  panel: string;
  tags: string[];
  previewScene: BuiltinSceneId;
  avatarId: string;
}

export interface CreatePlanReportInput {
  reasonCode: ReportReasonCode;
  detail?: string;
}

export interface PlanMarketReport {
  id: string;
  planId: string;
  planTitle?: string;
  planStatus?: PlanStatus;
  planAuthorName?: string;
  reporterAccountId?: number;
  reporterName?: string;
  reasonCode: ReportReasonCode;
  detail: string;
  status: "PENDING" | "RESOLVED" | "DISMISSED";
  createdAt: string;
}

export const PLAN_SORT_OPTIONS: ReadonlyArray<{ value: PlanSort; label: string }> = [
  { value: "featured", label: "精选推荐" },
  { value: "latest", label: "最新发布" },
  { value: "imports", label: "最多导入" },
  { value: "likes", label: "最多点赞" },
];

export const PLAN_REPORT_REASONS: ReadonlyArray<{
  code: ReportReasonCode;
  label: string;
  description: string;
}> = [
  {
    code: "spam_ad",
    label: "违规 / 广告推广",
    description: "包含广告引流、联系方式或其他违规内容",
  },
  {
    code: "broken_params",
    label: "参数异常或无效",
    description: "参数明显损坏、无法正常使用或与描述严重不符",
  },
  {
    code: "plagiarism",
    label: "抄袭 / 搬运",
    description: "未经授权搬运他人公开方案",
  },
  {
    code: "other",
    label: "其他问题",
    description: "请在补充说明中写明具体原因",
  },
];

export type PlanMarketErrorCode =
  | "content_rejected"
  | "feature_disabled"
  | "rate_limited"
  | "duplicate"
  | "forbidden"
  | "not_found"
  | "validation_failed"
  | "unauthorized"
  | "unknown";

const DEFAULT_ERROR_MESSAGES: Record<Exclude<PlanMarketErrorCode, "unknown">, string> = {
  content_rejected: "内容包含违规词，请修改后重试",
  feature_disabled: "方案广场暂未开放",
  rate_limited: "操作过于频繁或已达上限，请稍后再试",
  duplicate: "请勿重复操作",
  forbidden: "没有权限执行该操作",
  not_found: "方案不存在或已下架",
  validation_failed: "请求参数无效，请检查后重试",
  unauthorized: "请先登录",
};

export class PlanMarketError extends Error {
  readonly code: PlanMarketErrorCode;

  constructor(code: PlanMarketErrorCode, message: string) {
    super(message);
    this.name = "PlanMarketError";
    this.code = code;
  }
}

export class ContentRejectedError extends PlanMarketError {
  readonly field: string;

  constructor(message: string, field: string) {
    super("content_rejected", message);
    this.name = "ContentRejectedError";
    this.field = field;
  }
}

export function parsePlanMarketError(raw: unknown): PlanMarketError {
  if (raw instanceof PlanMarketError) return raw;
  const text = (raw instanceof Error ? raw.message : String(raw ?? "")).trim();
  const contentMatch = text.match(/^content_rejected:([^:]*):([\s\S]*)$/);
  if (contentMatch) {
    const field = contentMatch[1].trim();
    const message = contentMatch[2].trim() || DEFAULT_ERROR_MESSAGES.content_rejected;
    return new ContentRejectedError(message, field);
  }
  const structuredMatch = text.match(
    /^(feature_disabled|rate_limited|duplicate|forbidden|not_found|validation_failed|unauthorized):([\s\S]*)$/,
  );
  if (structuredMatch) {
    const code = structuredMatch[1] as Exclude<PlanMarketErrorCode, "content_rejected" | "unknown">;
    const message = structuredMatch[2].trim() || DEFAULT_ERROR_MESSAGES[code];
    return new PlanMarketError(code, message);
  }
  return new PlanMarketError("unknown", text || "请求失败，请稍后再试");
}

export function isUnauthorizedPlanMarketError(err: unknown): boolean {
  return parsePlanMarketError(err).code === "unauthorized";
}

export function isFeatureDisabledError(err: unknown): boolean {
  return parsePlanMarketError(err).code === "feature_disabled";
}

function normalizePlan(plan: MarketPlan): MarketPlan {
  return {
    ...plan,
    tags: Array.isArray(plan.tags) ? plan.tags : [],
    color: {
      brightness: Number(plan.color?.brightness ?? 0),
      contrast: Number(plan.color?.contrast ?? 0),
      gamma: Number(plan.color?.gamma ?? 1),
      digitalVibrance: Number(plan.color?.digitalVibrance ?? 50),
      rgbR: Number(plan.color?.rgbR ?? 0),
      rgbG: Number(plan.color?.rgbG ?? 0),
      rgbB: Number(plan.color?.rgbB ?? 0),
    },
    resolution: plan.resolution ?? "",
    iccSha256: plan.iccSha256 ?? "",
    iccName: plan.iccName ?? "",
    sizeBytes: Number(plan.sizeBytes ?? 0),
    panel: plan.panel ?? "",
    description: plan.description ?? "",
    previewScene: plan.previewScene ?? "",
    avatarId: plan.avatarId ?? "",
    coverKey: plan.coverKey ?? "",
    thumbKey: plan.thumbKey ?? "",
    removeReason: plan.removeReason ?? "",
    importCount: Number(plan.importCount ?? 0),
    likeCount: Number(plan.likeCount ?? 0),
    favoriteCount: Number(plan.favoriteCount ?? 0),
    likedByMe: Boolean(plan.likedByMe),
    favoritedByMe: Boolean(plan.favoritedByMe),
  };
}

export function buildPlanListPath(query: ListMarketPlansQuery = {}): string {
  const params = new URLSearchParams();
  const q = query.q?.trim();
  if (q) params.set("q", q);
  const parentCategory = query.parentCategory?.trim();
  if (parentCategory) params.set("parentCategory", parentCategory);
  const category = query.category?.trim();
  if (category) params.set("category", category);
  if (typeof query.hasIcc === "boolean") {
    params.set("hasIcc", query.hasIcc ? "true" : "false");
  }
  if (query.sort) params.set("sort", query.sort);
  if (typeof query.limit === "number" && Number.isFinite(query.limit)) {
    params.set("limit", String(Math.max(1, Math.min(60, Math.floor(query.limit)))));
  }
  if (typeof query.offset === "number" && Number.isFinite(query.offset) && query.offset >= 0) {
    params.set("offset", String(Math.floor(query.offset)));
  }
  const qs = params.toString();
  return qs ? `/api/market/plans?${qs}` : "/api/market/plans";
}

export function buildPagedPlansPath(
  endpoint: "/api/market/plans/mine" | "/api/market/plans/favorites",
  limit = 50,
  offset = 0,
): string {
  const params = new URLSearchParams();
  params.set("limit", String(Math.max(1, Math.min(100, Math.floor(limit)))));
  params.set("offset", String(Math.max(0, Math.floor(offset))));
  return `${endpoint}?${params.toString()}`;
}

async function planMarketRequest<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: { body?: unknown; authMode?: PlanMarketAuthMode } = {},
): Promise<T> {
  try {
    return await invoke<T>("plan_market_request", {
      method,
      path,
      ...(options.body !== undefined ? { body: options.body } : {}),
      authMode: options.authMode ?? "optional",
    });
  } catch (err) {
    throw parsePlanMarketError(err);
  }
}

export async function getMarketCategories(): Promise<PlanCategoryGroup[]> {
  const data = await planMarketRequest<{ groups?: PlanCategoryGroup[] }>(
    "GET",
    "/api/market/plans/categories",
    { authMode: "none" },
  );
  return Array.isArray(data?.groups) ? data.groups : [];
}

export async function listMarketPlans(
  query: ListMarketPlansQuery = {},
): Promise<MarketPlanListResponse> {
  const data = await planMarketRequest<MarketPlanListResponse>("GET", buildPlanListPath(query), {
    authMode: "optional",
  });
  return {
    items: Array.isArray(data?.items) ? data.items.map(normalizePlan) : [],
    total: Number(data?.total ?? 0),
    limit: Number(data?.limit ?? query.limit ?? 24),
    offset: Number(data?.offset ?? query.offset ?? 0),
  };
}

export async function listMyMarketPlans(
  limit = 50,
  offset = 0,
): Promise<MarketPlanListResponse> {
  const data = await planMarketRequest<MarketPlanListResponse>(
    "GET",
    buildPagedPlansPath("/api/market/plans/mine", limit, offset),
    { authMode: "required" },
  );
  return {
    items: Array.isArray(data?.items) ? data.items.map(normalizePlan) : [],
    total: Number(data?.total ?? 0),
    limit: Number(data?.limit ?? limit),
    offset: Number(data?.offset ?? offset),
  };
}

export async function listFavoriteMarketPlans(
  limit = 50,
  offset = 0,
): Promise<MarketPlanListResponse> {
  const data = await planMarketRequest<MarketPlanListResponse>(
    "GET",
    buildPagedPlansPath("/api/market/plans/favorites", limit, offset),
    { authMode: "required" },
  );
  return {
    items: Array.isArray(data?.items) ? data.items.map(normalizePlan) : [],
    total: Number(data?.total ?? 0),
    limit: Number(data?.limit ?? limit),
    offset: Number(data?.offset ?? offset),
  };
}

export async function getMarketPlan(planId: string): Promise<MarketPlan> {
  const data = await planMarketRequest<{ item: MarketPlan }>(
    "GET",
    `/api/market/plans/${encodeURIComponent(planId)}`,
    { authMode: "optional" },
  );
  return normalizePlan(data.item);
}

/** 尽力上报导入计数；失败静默（本地导入已完成，不阻断用户）。 */
export async function reportMarketPlanImport(
  planId: string,
): Promise<{ ok: boolean; importCount: number } | null> {
  try {
    return await planMarketRequest<{ ok: boolean; importCount: number }>(
      "POST",
      `/api/market/plans/${encodeURIComponent(planId)}/import`,
      { authMode: "none" },
    );
  } catch {
    return null;
  }
}

export async function checkMarketPlanIcc(sha256: string): Promise<boolean> {
  const data = await planMarketRequest<{ exists?: boolean }>(
    "POST",
    "/api/market/plans/check-icc",
    { body: { sha256 }, authMode: "required" },
  );
  return Boolean(data?.exists);
}

export async function requestPlanUploadToken(): Promise<PlanUploadTokens> {
  const tokens = await planMarketRequest<PlanUploadTokens>(
    "POST",
    "/api/market/plans/upload-token",
    { authMode: "required" },
  );
  return {
    ...tokens,
    gatewayUrl: resolveGatewayUrl(tokens.gatewayUrl, import.meta.env.DEV),
  };
}

export async function createMarketPlan(input: CreateMarketPlanInput): Promise<MarketPlan> {
  const data = await planMarketRequest<{ item: MarketPlan }>("POST", "/api/market/plans", {
    body: input,
    authMode: "required",
  });
  return normalizePlan(data.item);
}

export async function updateMarketPlan(
  planId: string,
  input: UpdateMarketPlanInput,
): Promise<MarketPlan> {
  const data = await planMarketRequest<{ item: MarketPlan }>(
    "PATCH",
    `/api/market/plans/${encodeURIComponent(planId)}`,
    { body: input, authMode: "required" },
  );
  return normalizePlan(data.item);
}

export async function deleteMarketPlan(planId: string): Promise<void> {
  await planMarketRequest<{ ok?: boolean }>(
    "DELETE",
    `/api/market/plans/${encodeURIComponent(planId)}`,
    { authMode: "required" },
  );
}

export async function likeMarketPlan(
  planId: string,
): Promise<{ liked: boolean; likeCount: number }> {
  return planMarketRequest<{ liked: boolean; likeCount: number }>(
    "POST",
    `/api/market/plans/${encodeURIComponent(planId)}/like`,
    { authMode: "required" },
  );
}

export async function unlikeMarketPlan(
  planId: string,
): Promise<{ liked: boolean; likeCount: number }> {
  return planMarketRequest<{ liked: boolean; likeCount: number }>(
    "DELETE",
    `/api/market/plans/${encodeURIComponent(planId)}/like`,
    { authMode: "required" },
  );
}

export async function favoriteMarketPlan(
  planId: string,
): Promise<{ favorited: boolean; favoriteCount: number }> {
  return planMarketRequest<{ favorited: boolean; favoriteCount: number }>(
    "POST",
    `/api/market/plans/${encodeURIComponent(planId)}/favorite`,
    { authMode: "required" },
  );
}

export async function unfavoriteMarketPlan(
  planId: string,
): Promise<{ favorited: boolean; favoriteCount: number }> {
  return planMarketRequest<{ favorited: boolean; favoriteCount: number }>(
    "DELETE",
    `/api/market/plans/${encodeURIComponent(planId)}/favorite`,
    { authMode: "required" },
  );
}

export async function reportMarketPlan(
  planId: string,
  input: CreatePlanReportInput,
): Promise<PlanMarketReport> {
  const data = await planMarketRequest<{ item: PlanMarketReport }>(
    "POST",
    `/api/market/plans/${encodeURIComponent(planId)}/reports`,
    { body: input, authMode: "required" },
  );
  return data.item;
}

export async function importMarketPlanIcc(planId: string, fileName: string): Promise<string> {
  return invoke<string>("import_market_plan_icc", { planId, fileName });
}

export async function fetchMarketPlanIccBase64(planId: string): Promise<string> {
  return invoke<string>("fetch_market_plan_icc_base64", { planId });
}
