import type { AuthSession } from "./auth";
import avatarCatalog from "../../public/avatars/catalog.json";

export const builtinAvatars = avatarCatalog;
export const avatarCategories = [
  { id: "anime", name: "二次元" },
  { id: "beach", name: "海滩" },
  { id: "landscape", name: "山水风景" },
] as const;

export const DEFAULT_AVATAR_PUBLIC_BASE =
  "https://filter-manage-download.xyls.us.kg";

export interface CatalogAvatar {
  id: string;
  name: string;
  category: string;
  categoryName: string;
  /** Local `/avatars/<file>` for unchanged bundled v1 images, or remote HTTPS URL. */
  src: string;
  /** Public remote URL (R2 or external CDN) for sharing/fallback. */
  url: string;
  file?: string;
  position: string;
  enabled: boolean;
}

export interface AvatarCategoryOption {
  id: string;
  name: string;
}

export interface AvatarCatalogSnapshot {
  /** Currently enabled avatars shown in pickers. */
  items: CatalogAvatar[];
  /** All known avatars (enabled + retired) for rendering historical references. */
  all: CatalogAvatar[];
  categories: AvatarCategoryOption[];
}

export interface RemoteAvatarPayloadItem {
  id?: unknown;
  name?: unknown;
  category?: unknown;
  categoryName?: unknown;
  objectKey?: unknown;
  url?: unknown;
  position?: unknown;
  enabled?: unknown;
}

export interface RemoteAvatarCatalogPayload {
  items?: RemoteAvatarPayloadItem[];
  disabled?: RemoteAvatarPayloadItem[];
  categories?: { id?: unknown; name?: unknown }[];
}

export type LocalAvatar =
  | { kind: "builtin"; id: string }
  | { kind: "custom"; dataUrl: string };
export type AvatarOwner = Pick<AuthSession, "apiEnv"> & {
  account: Pick<AuthSession["account"], "id">;
};

const storagePrefix = "filter-manage:local-avatar:v1:";
const remoteCachePrefix = "filter-manage:remote-avatars:v1:";
const maxAvatarLength = 256_000;
const avatarIdRe = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const positionRe = /^(?:100|[1-9]?[0-9])% (?:100|[1-9]?[0-9])%$/;
const snapshots = new Map<
  string,
  { raw: string | null; value: LocalAvatar | null }
>();
const listeners = new Set<() => void>();
const catalogListeners = new Set<() => void>();

const bundledById = new Map(
  builtinAvatars.map((item) => [item.id, item] as const),
);
const defaultCategoryNameMap = new Map<string, string>(
  avatarCategories.map((c) => [c.id, c.name]),
);

function buildBundledSnapshot(): AvatarCatalogSnapshot {
  const items: CatalogAvatar[] = builtinAvatars.map((item) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    categoryName: defaultCategoryNameMap.get(item.category) ?? item.category,
    src: `/avatars/${item.file}`,
    url: `${DEFAULT_AVATAR_PUBLIC_BASE}/avatars/v1/${item.file}`,
    file: item.file,
    position: item.position,
    enabled: true,
  }));
  return {
    items,
    all: items,
    categories: avatarCategories.map((c) => ({ id: c.id, name: c.name })),
  };
}

let activeCatalog: AvatarCatalogSnapshot = buildBundledSnapshot();

function notifyCatalogListeners(): void {
  for (const listener of catalogListeners) listener();
}

function isSafeRemoteUrl(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.startsWith("https://") &&
    raw.length <= 500 &&
    !/[\s\u0000-\u001f]/.test(raw)
  );
}

function normalizeRemoteItem(
  raw: RemoteAvatarPayloadItem,
  enabledFallback: boolean,
): CatalogAvatar | null {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  if (!avatarIdRe.test(id)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 40) return null;
  const category =
    typeof raw.category === "string" ? raw.category.trim().toLowerCase() : "";
  if (!category || category.length > 32) return null;
  const categoryName =
    typeof raw.categoryName === "string" && raw.categoryName.trim()
      ? raw.categoryName.trim().slice(0, 20)
      : (defaultCategoryNameMap.get(category) ?? category);
  if (!isSafeRemoteUrl(raw.url)) return null;

  const position =
    typeof raw.position === "string" && positionRe.test(raw.position.trim())
      ? raw.position.trim()
      : "50% 50%";
  const enabled =
    typeof raw.enabled === "boolean" ? raw.enabled : enabledFallback;
  const objectKey =
    typeof raw.objectKey === "string" ? raw.objectKey.trim() : "";

  const bundled = bundledById.get(id);
  // Keep instant local asset path when a bundled v1 avatar still points to its
  // original R2 key; use remote URL whenever it was replaced or newly added.
  const useLocalBundle =
    Boolean(bundled) && objectKey === `avatars/v1/${bundled!.file}`;

  return {
    id,
    name,
    category,
    categoryName,
    src: useLocalBundle ? `/avatars/${bundled!.file}` : raw.url,
    url: raw.url,
    file: bundled?.file,
    position,
    enabled,
  };
}

function parseRemoteCatalog(
  payload: RemoteAvatarCatalogPayload | null | undefined,
): AvatarCatalogSnapshot | null {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
    return null;
  }
  const seen = new Set<string>();
  const items: CatalogAvatar[] = [];
  const all: CatalogAvatar[] = [];

  for (const raw of payload.items) {
    const item = normalizeRemoteItem(raw, true);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.enabled) items.push(item);
    all.push(item);
  }
  if (Array.isArray(payload.disabled)) {
    for (const raw of payload.disabled) {
      const item = normalizeRemoteItem(raw, false);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      all.push({ ...item, enabled: false });
    }
  }
  if (items.length === 0) return null;

  // Ensure bundled 12 always remain resolvable as offline/historical fallback.
  for (const b of buildBundledSnapshot().all) {
    if (!seen.has(b.id)) {
      seen.add(b.id);
      all.push({ ...b, enabled: false });
    }
  }

  const catSeen = new Set<string>();
  const categories: AvatarCategoryOption[] = [];
  if (Array.isArray(payload.categories)) {
    for (const c of payload.categories) {
      const id = typeof c?.id === "string" ? c.id.trim().toLowerCase() : "";
      const name = typeof c?.name === "string" ? c.name.trim() : "";
      if (!id || !name || catSeen.has(id)) continue;
      if (!items.some((item) => item.category === id)) continue;
      catSeen.add(id);
      categories.push({ id, name });
    }
  }
  for (const item of items) {
    if (!catSeen.has(item.category)) {
      catSeen.add(item.category);
      categories.push({ id: item.category, name: item.categoryName });
    }
  }

  return { items, all, categories };
}

export function getAvatarCatalogSnapshot(): AvatarCatalogSnapshot {
  return activeCatalog;
}

export function subscribeAvatarCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function findCatalogAvatar(
  identifier: unknown,
  options?: { enabledOnly?: boolean },
): CatalogAvatar | null {
  if (typeof identifier !== "string") return null;
  const list = options?.enabledOnly ? activeCatalog.items : activeCatalog.all;
  return list.find((avatar) => avatar.id === identifier) ?? null;
}

/**
 * Hydrate cached remote avatar catalog for the given environment without
 * touching the network. Falls back to the bundled 12 avatars if absent.
 */
export function hydrateRemoteAvatarCache(apiEnv: string): void {
  try {
    const raw = localStorage.getItem(`${remoteCachePrefix}${apiEnv}`);
    if (raw) {
      const parsed = parseRemoteCatalog(
        JSON.parse(raw) as RemoteAvatarCatalogPayload,
      );
      if (parsed) {
        activeCatalog = parsed;
        notifyCatalogListeners();
        return;
      }
    }
  } catch {
    // Fall back to bundled snapshot.
  }
  activeCatalog = buildBundledSnapshot();
  notifyCatalogListeners();
}

/** Apply a freshly fetched `/api/market/avatars` payload and cache it locally. */
export function applyRemoteAvatarCatalog(
  apiEnv: string,
  payload: RemoteAvatarCatalogPayload,
): boolean {
  const parsed = parseRemoteCatalog(payload);
  if (!parsed) return false;
  activeCatalog = parsed;
  try {
    localStorage.setItem(
      `${remoteCachePrefix}${apiEnv}`,
      JSON.stringify(payload),
    );
  } catch {
    // Ignore storage quota errors; in-memory catalog still updates.
  }
  notifyCatalogListeners();
  return true;
}

export function resetAvatarCatalogForTest(): void {
  activeCatalog = buildBundledSnapshot();
  notifyCatalogListeners();
}

function storageKey(owner: AvatarOwner): string {
  return `${storagePrefix}${owner.apiEnv}:${encodeURIComponent(owner.account.id)}`;
}

function isCustomImage(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxAvatarLength &&
    /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

function parseAvatar(raw: string): LocalAvatar | null {
  if (raw.length > maxAvatarLength + 100) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      value?.kind === "builtin" &&
      typeof value.id === "string" &&
      findCatalogAvatar(value.id) !== null
    ) {
      return { kind: "builtin", id: value.id };
    }
    if (value?.kind === "custom" && isCustomImage(value.dataUrl)) {
      return { kind: "custom", dataUrl: value.dataUrl };
    }
  } catch {
    return null;
  }
  return null;
}

export function readLocalAvatar(owner: AvatarOwner): LocalAvatar | null {
  const key = storageKey(owner);
  try {
    const raw = localStorage.getItem(key);
    const previous = snapshots.get(key);
    if (previous && previous.raw === raw) {
      // Re-validate if a previously unrecognized remote ID is now in catalog.
      if (previous.value !== null || !raw) return previous.value;
    }
    const value = raw ? parseAvatar(raw) : null;
    snapshots.set(key, { raw, value });
    return value;
  } catch {
    return snapshots.get(key)?.value ?? null;
  }
}

export function saveLocalAvatar(
  owner: AvatarOwner,
  value: LocalAvatar | null,
): void {
  const key = storageKey(owner);
  const raw = value
    ? JSON.stringify(
        value.kind === "builtin"
          ? { kind: value.kind, id: value.id }
          : { kind: value.kind, dataUrl: value.dataUrl },
      )
    : null;
  const validated = raw ? parseAvatar(raw) : null;
  if (raw && !validated) throw new Error("头像格式不正确，请重新选择图片");
  try {
    if (raw) localStorage.setItem(key, raw);
    else localStorage.removeItem(key);
  } catch {
    throw new Error("头像未能保存到本机，可能是本地存储空间不足，请重试");
  }
  snapshots.set(key, { raw, value: validated });
  for (const listener of listeners) listener();
}

export function subscribeLocalAvatar(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(storagePrefix)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function builtinAvatar(
  owner: AvatarOwner,
  value: LocalAvatar | null,
): CatalogAvatar {
  if (value?.kind === "builtin") {
    const selected = findCatalogAvatar(value.id);
    if (selected) return selected;
  }
  const defaults = activeCatalog.items.filter(
    (avatar) => avatar.category !== "anime",
  );
  const pool =
    defaults.length > 0
      ? defaults
      : activeCatalog.items.length > 0
        ? activeCatalog.items
        : buildBundledSnapshot().items;
  let hash = 0;
  for (const character of `${owner.apiEnv}:${owner.account.id}`) {
    hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  }
  return pool[hash % pool.length];
}

export function avatarSource(
  owner: AvatarOwner,
  value: LocalAvatar | null,
): string {
  if (value?.kind === "custom") {
    return isCustomImage(value.dataUrl) ? value.dataUrl : "";
  }
  return builtinAvatar(owner, value).src;
}

export function avatarPosition(
  owner: AvatarOwner,
  value: LocalAvatar | null,
): string {
  return value?.kind === "custom"
    ? "50% 50%"
    : builtinAvatar(owner, value).position;
}

export async function prepareCustomAvatar(file: File): Promise<LocalAvatar> {
  if (file.size === 0) throw new Error("这张图片是空文件，请重新选择");
  if (file.size > 5 * 1024 * 1024) {
    throw new Error("图片不能超过 5 MB，请选择小一些的图片");
  }
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const png =
    header.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every(
      (byte, index) => header[index] === byte,
    );
  const jpeg =
    header.length >= 3 &&
    header[0] === 255 &&
    header[1] === 216 &&
    header[2] === 255;
  const webp =
    header.length >= 12 &&
    String.fromCharCode(...header.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...header.slice(8, 12)) === "WEBP";
  if (!png && !jpeg && !webp) throw new Error("请选择 PNG、JPG 或 WebP 图片");
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("图片无法读取，请换一张图片");
  }
  try {
    if (
      !image.width ||
      !image.height ||
      image.width > 8192 ||
      image.height > 8192 ||
      image.width * image.height > 32_000_000
    ) {
      throw new Error("图片尺寸过大或无效，请选择较小的图片");
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("图片处理暂不可用，请稍后重试");
    const side = Math.min(image.width, image.height);
    context.drawImage(
      image,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      256,
      256,
    );
    const dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!isCustomImage(dataUrl)) throw new Error("图片处理失败，请换一张图片");
    return { kind: "custom", dataUrl };
  } finally {
    image.close();
  }
}
