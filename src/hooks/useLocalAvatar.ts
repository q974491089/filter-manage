import { useCallback, useSyncExternalStore } from "react";
import { readLocalAvatar, subscribeLocalAvatar, type AvatarOwner } from "../lib/avatars";

export function useLocalAvatar(owner: AvatarOwner | null) {
  const apiEnv = owner?.apiEnv;
  const accountId = owner?.account.id;
  const snapshot = useCallback(() => apiEnv && accountId
    ? readLocalAvatar({ apiEnv, account: { id: accountId } }) : null, [apiEnv, accountId]);
  return useSyncExternalStore(subscribeLocalAvatar, snapshot, () => null);
}
