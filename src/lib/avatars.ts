import type { AuthSession } from "./auth";
import avatarCatalog from "../../public/avatars/catalog.json";

export const builtinAvatars = avatarCatalog;
export const avatarCategories = [
  { id: "anime", name: "二次元" },
  { id: "beach", name: "海滩" },
  { id: "landscape", name: "山水风景" },
] as const;

export type LocalAvatar = { kind: "builtin"; id: string } | { kind: "custom"; dataUrl: string };
export type AvatarOwner = Pick<AuthSession, "apiEnv"> & { account: Pick<AuthSession["account"], "id"> };

const storagePrefix = "filter-manage:local-avatar:v1:";
const maxAvatarLength = 256_000;
const snapshots = new Map<string, { raw: string | null; value: LocalAvatar | null }>();
const listeners = new Set<() => void>();

function storageKey(owner: AvatarOwner): string {
  return `${storagePrefix}${owner.apiEnv}:${encodeURIComponent(owner.account.id)}`;
}

function isCustomImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxAvatarLength &&
    /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function parseAvatar(raw: string): LocalAvatar | null {
  if (raw.length > maxAvatarLength + 100) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value?.kind === "builtin" && builtinAvatars.some((avatar) => avatar.id === value.id)) {
      return { kind: "builtin", id: String(value.id) };
    }
    if (value?.kind === "custom" && isCustomImage(value.dataUrl)) return { kind: "custom", dataUrl: value.dataUrl };
  } catch { return null; }
  return null;
}

export function readLocalAvatar(owner: AvatarOwner): LocalAvatar | null {
  const key = storageKey(owner);
  try {
    const raw = localStorage.getItem(key);
    const previous = snapshots.get(key);
    if (previous && previous.raw === raw) return previous.value;
    const value = raw ? parseAvatar(raw) : null;
    snapshots.set(key, { raw, value });
    return value;
  } catch { return snapshots.get(key)?.value ?? null; }
}

export function saveLocalAvatar(owner: AvatarOwner, value: LocalAvatar | null): void {
  const key = storageKey(owner);
  const raw = value ? JSON.stringify(value.kind === "builtin"
    ? { kind: value.kind, id: value.id } : { kind: value.kind, dataUrl: value.dataUrl }) : null;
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
  return () => { listeners.delete(listener); window.removeEventListener("storage", onStorage); };
}

export function builtinAvatar(owner: AvatarOwner, value: LocalAvatar | null) {
  if (value?.kind === "builtin") {
    const selected = builtinAvatars.find((avatar) => avatar.id === value.id);
    if (selected) return selected;
  }
  const defaults = builtinAvatars.filter((avatar) => avatar.category !== "anime");
  let hash = 0;
  for (const character of `${owner.apiEnv}:${owner.account.id}`) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return defaults[hash % defaults.length];
}

export function avatarSource(owner: AvatarOwner, value: LocalAvatar | null): string {
  if (value?.kind === "custom") return isCustomImage(value.dataUrl) ? value.dataUrl : "";
  return `/avatars/${builtinAvatar(owner, value).file}`;
}

export function avatarPosition(owner: AvatarOwner, value: LocalAvatar | null): string {
  return value?.kind === "custom" ? "50% 50%" : builtinAvatar(owner, value).position;
}

export async function prepareCustomAvatar(file: File): Promise<LocalAvatar> {
  if (file.size === 0) throw new Error("这张图片是空文件，请重新选择");
  if (file.size > 5 * 1024 * 1024) throw new Error("图片不能超过 5 MB，请选择小一些的图片");
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const png = header.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => header[index] === byte);
  const jpeg = header.length >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255;
  const webp = header.length >= 12 && String.fromCharCode(...header.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...header.slice(8, 12)) === "WEBP";
  if (!png && !jpeg && !webp) throw new Error("请选择 PNG、JPG 或 WebP 图片");
  let image: ImageBitmap;
  try { image = await createImageBitmap(file); }
  catch { throw new Error("图片无法读取，请换一张图片"); }
  try {
    if (!image.width || !image.height || image.width > 8192 || image.height > 8192 || image.width * image.height > 32_000_000) {
      throw new Error("图片尺寸过大或无效，请选择较小的图片");
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("图片处理暂不可用，请稍后重试");
    const side = Math.min(image.width, image.height);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 256, 256);
    const dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!isCustomImage(dataUrl)) throw new Error("图片处理失败，请换一张图片");
    return { kind: "custom", dataUrl };
  } finally { image.close(); }
}
