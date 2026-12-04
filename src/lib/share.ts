import { serverEnv } from "./serverEnv";
import { sharedAvatar } from "./shareAvatars";

/**
 * 方案分享接口（market 服务 :9879 的 /api/market/shares*）。
 *
 * 匿名：没有登录，分享由不可猜的 slug 定位；ICC 文件走既有的内容寻址上传
 * 网关（与投稿共用 token 与对象存储），所以同一份文件无论被分享多少次都只
 * 存一份。
 *
 * 后端契约见 .docs/api/share.md。
 */

export interface ShareColor {
  brightness: number;
  contrast: number;
  gamma: number;
  digitalVibrance: number;
  rgbR: number;
  rgbG: number;
  rgbB: number;
}

export interface PublicShare {
  slug: string;
  title: string;
  description: string;
  color: ShareColor;
  resolution: string;
  iccName: string;
  iccSha256: string;
  sizeBytes: number;
  coverKey: string;
  thumbKey: string;
  /** 发送方选的内置预览场景 id；旧数据/未部署的服务端没有该字段。 */
  previewScene?: string;
  contributorName: string;
  avatarId?: string;
  importCount: number;
  createdAt: string;
}

export interface CreateSharePayload {
  title: string;
  description: string;
  color: ShareColor;
  resolution: string;
  iccSha256: string;
  iccName: string;
  previewScene: string;
  contributorId: string;
  contributorName: string;
  avatarId?: string;
}

const base = () => serverEnv().marketApiBase;

/** 服务端文件库里是否已有这份 ICC（只回布尔，不泄露其它信息）。 */
export async function checkShareIcc(sha256: string): Promise<boolean> {
  const res = await fetch(`${base()}/api/market/shares/check-icc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sha256 }),
  });
  if (!res.ok) {
    throw new Error(`检查文件失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as { exists?: boolean };
  return Boolean(data.exists);
}

/** 服务端内容拦截（敏感词 / 联系方式 / 网址）。field 对应 title/description/nickname。 */
export class ContentRejectedError extends Error {
  readonly field: string;

  constructor(message: string, field: string) {
    super(message);
    this.name = "ContentRejectedError";
    this.field = field;
  }
}

export async function createShare(
  payload: CreateSharePayload,
): Promise<{ slug: string; item: PublicShare }> {
  const avatarId = payload.avatarId ?? "";
  if (avatarId !== "" && !sharedAvatar(avatarId)) throw new Error("请选择内置分享头像");
  const res = await fetch(`${base()}/api/market/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: payload.title,
      description: payload.description,
      color: payload.color,
      resolution: payload.resolution,
      iccSha256: payload.iccSha256,
      iccName: payload.iccName,
      previewScene: payload.previewScene,
      contributorId: payload.contributorId,
      contributorName: payload.contributorName,
      avatarId,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const failure = data as { error?: string; field?: string; message?: string } | null;
    const message = failure?.message || `创建分享失败（HTTP ${res.status}）`;
    if (failure?.error === "content_rejected") {
      throw new ContentRejectedError(message, failure.field ?? "");
    }
    throw new Error(message);
  }
  return data as { slug: string; item: PublicShare };
}

/** 公开详情。分享被撤销或不存在时返回 null，调用方按「链接失效」处理。 */
export async function getShare(slug: string): Promise<PublicShare | null> {
  const res = await fetch(
    `${base()}/api/market/shares/${encodeURIComponent(slug)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`加载分享失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { item: PublicShare };
  return data.item;
}

/** 导入计数 +1；失败静默（导入本身已在本地完成，不该因此报错）。 */
export async function reportShareImport(slug: string): Promise<void> {
  try {
    await fetch(`${base()}/api/market/shares/${encodeURIComponent(slug)}/import`, {
      method: "POST",
    });
  } catch {
    // 计数是尽力而为
  }
}

/** 从完整 URL 或裸 slug 里取出 slug。支持落地页地址、协议链接、裸分享码。 */
export function parseShareSlug(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  // 裸 slug：22 位 URL-safe 字符
  if (/^[A-Za-z0-9_-]{10,64}$/.test(text)) return text;
  // 协议链接：filter-manage://import?slug=xxx（一键唤起客户端）
  const proto = text.match(/^filter-manage:\/\/.*[?&]slug=([A-Za-z0-9_-]{10,64})/i);
  if (proto) return proto[1];
  // /s/<slug> 或带域名
  const match = text.match(/\/s\/([A-Za-z0-9_-]{10,64})/);
  return match ? match[1] : null;
}

/**
 * 分享落地页基址。落地页挂在官网（EdgeOne Pages）而不是 admin 域：
 * admin 前端公开出 /s/* 会让管理台暴露在分享链接的流量里，且社交抓取
 * 标题是「Filter Manage Admin」。官网由 Edge Function 注入 og:* 预览。
 *
 * 预发环境没有独立官网，仍复用 admin 域的落地页（staging admin 也部署
 * 了 /s/:slug 页面）。
 */
const SHARE_LANDING_BASE_PROD = "https://filter-manage.6ya.site/s";

/** 分享落地页地址。 */
export function shareUrl(slug: string): string {
  const base =
    serverEnv().apiEnv === "staging"
      ? `${serverEnv().marketApiBase}/s`
      : SHARE_LANDING_BASE_PROD;
  return `${base}/${slug}`;
}

/** 一键唤起客户端导入的协议链接（需客户端已注册协议）。 */
export function shareProtocolUrl(slug: string): string {
  return `filter-manage://import?slug=${slug}`;
}

/** 图片资产地址（与 ICC 市场同一 R2 桶）。 */
export const SHARE_ASSET_BASE = "https://filter-manage-download.xyls.us.kg";

export function shareAssetUrl(key: string): string {
  return /^icc-previews\/[a-f0-9]{64}\.jpg$/.test(key) ? `${SHARE_ASSET_BASE}/${key}` : "";
}
