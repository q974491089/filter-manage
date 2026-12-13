import { useEffect, useSyncExternalStore } from "react";
import {
  getAvatarCatalogSnapshot,
  subscribeAvatarCatalog,
  type AvatarCatalogSnapshot,
} from "../lib/avatars";
import { syncRemoteAvatars } from "../lib/remoteAvatars";

let triggeredOnce = false;

export function useAvatarCatalog(options?: {
  refreshOnMount?: boolean;
}): AvatarCatalogSnapshot {
  const snapshot = useSyncExternalStore(
    subscribeAvatarCatalog,
    getAvatarCatalogSnapshot,
    getAvatarCatalogSnapshot,
  );

  useEffect(() => {
    if (options?.refreshOnMount || !triggeredOnce) {
      triggeredOnce = true;
      void syncRemoteAvatars({ force: Boolean(options?.refreshOnMount) });
    }
  }, [options?.refreshOnMount]);

  return snapshot;
}
