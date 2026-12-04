import { builtinAvatar, builtinAvatars, readLocalAvatar, type AvatarOwner } from "./avatars";

export const SHARE_AVATAR_BASE = "https://filter-manage-download.xyls.us.kg/avatars/v1";
export const DEFAULT_SHARE_AVATAR_ID = "beach-sunset";

export function sharedAvatar(identifier: unknown) {
  return typeof identifier === "string" ? builtinAvatars.find((avatar) => avatar.id === identifier) ?? null : null;
}

export function sharedAvatarUrl(identifier: unknown): string {
  const avatar = sharedAvatar(identifier);
  return avatar ? `${SHARE_AVATAR_BASE}/${avatar.file}` : "";
}

export function defaultShareAvatarId(owner: AvatarOwner | null): string {
  return owner ? builtinAvatar(owner, readLocalAvatar(owner)).id : DEFAULT_SHARE_AVATAR_ID;
}
