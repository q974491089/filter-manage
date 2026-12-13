import {
  applyRemoteAvatarCatalog,
  hydrateRemoteAvatarCache,
  type RemoteAvatarCatalogPayload,
} from "./avatars";
import { ensureEnvReady, serverEnv, subscribeServerEnv } from "./serverEnv";

let inflightEnv: string | null = null;
let inflightPromise: Promise<boolean> | null = null;
let subscribed = false;

function ensureEnvSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  subscribeServerEnv((next) => {
    hydrateRemoteAvatarCache(next.apiEnv);
    void syncRemoteAvatars({ force: true });
  });
}

/**
 * Sync the remote built-in avatar catalog (`GET /api/market/avatars`) for the
 * active environment. Never throws: failures keep the cached or bundled 12
 * built-in avatars usable offline.
 */
export async function syncRemoteAvatars(options?: {
  force?: boolean;
}): Promise<boolean> {
  ensureEnvSubscription();
  const env = await ensureEnvReady();
  const targetEnv = env.apiEnv;
  const base = env.marketApiBase.replace(/\/+$/, "");

  if (!options?.force && inflightPromise && inflightEnv === targetEnv) {
    return inflightPromise;
  }

  hydrateRemoteAvatarCache(targetEnv);

  const task = (async () => {
    try {
      const res = await fetch(`${base}/api/market/avatars`, {
        method: "GET",
      });
      if (!res.ok) return false;
      const data = (await res.json()) as RemoteAvatarCatalogPayload;
      // Ignore stale responses if the user switched environments mid-flight.
      if (serverEnv().apiEnv !== targetEnv) return false;
      return applyRemoteAvatarCatalog(targetEnv, data);
    } catch {
      return false;
    }
  })();

  inflightEnv = targetEnv;
  inflightPromise = task;
  void task.finally(() => {
    if (inflightPromise === task) {
      inflightPromise = null;
      inflightEnv = null;
    }
  });
  return task;
}
