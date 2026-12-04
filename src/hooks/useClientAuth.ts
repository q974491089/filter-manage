import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { authErrorMessage, authLifecycle, isAuthLogoutPending, isCancelledAuthError, isUnauthorizedError, type AuthSession, type AuthSessionEvent } from "../lib/auth";
import { createAuthInvalidationGuard } from "../lib/authLifecycle";
import { ensureEnvReady, serverEnv, subscribeServerEnv } from "../lib/serverEnv";
import { debugNote } from "../lib/debug";

interface ClientAuthOptions {
  enabled: boolean;
  onInvalidated: () => void;
  onError: (message: string) => void;
}

/** React mounts subscribe to one shared auth lifecycle, including StrictMode. */
export function useClientAuth(options: ClientAuthOptions) {
  const [session, setSession] = useState<AuthSession | null>(() => authLifecycle.current());
  const [pending, setPending] = useState(false);
  const invalidation = useRef(createAuthInvalidationGuard<AuthSession>(session));
  const callbacks = useRef(options);
  callbacks.current = options;

  useEffect(() => {
    if (!options.enabled) {
      invalidation.current.reset();
      if (authLifecycle.current() !== null) authLifecycle.accept(null);
      setSession(null);
      setPending(false);
      return;
    }
    let active = true;
    let restoreGeneration = 0;
    const unsubscribe = authLifecycle.subscribe((value) => {
      if (!active) return;
      setSession(value);
      setPending(authLifecycle.isMutationPending());
      if (invalidation.current.observe(value, { apiEnv: serverEnv().apiEnv, pending: authLifecycle.isMutationPending(), loggingOut: isAuthLogoutPending() })) {
        callbacks.current.onInvalidated();
      }
    });
    const nativeSubscription = listen<AuthSessionEvent>("auth://session", ({ payload }) => {
      if (!active || payload.apiEnv !== serverEnv().apiEnv) return;
      authLifecycle.acceptNative(payload.session);
    });
    const restore = async () => {
      const generation = ++restoreGeneration;
      try {
        await nativeSubscription;
        await ensureEnvReady();
        if (!active || generation !== restoreGeneration) return;
        await authLifecycle.restore(serverEnv().apiEnv);
        if (active && generation === restoreGeneration) setSession(authLifecycle.current());
      } catch (error) {
        if (!active || generation !== restoreGeneration || isCancelledAuthError(error)) return;
        debugNote(`startup auth: ${authErrorMessage(error)}`);
        if (active) callbacks.current.onError(authErrorMessage(error));
      }
    };
    const unsubscribeEnv = subscribeServerEnv(({ apiEnv }) => {
      authLifecycle.selectEnvironment(apiEnv);
      void restore();
    });
    void restore();
    const renew = () => {
      void authLifecycle.refreshIfNeeded(serverEnv().apiEnv).catch((error) => {
        if (!active || isCancelledAuthError(error) || isUnauthorizedError(error)) return;
        debugNote(`auth renewal: ${authErrorMessage(error)}`);
        callbacks.current.onError(authErrorMessage(error));
      });
    };
    const expiryTimer = window.setInterval(() => {
      authLifecycle.expire();
      renew();
    }, 30_000);
    window.addEventListener("online", renew);
    return () => {
      active = false;
      unsubscribe();
      unsubscribeEnv();
      window.clearInterval(expiryTimer);
      window.removeEventListener("online", renew);
      void nativeSubscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [options.enabled]);

  return { session: options.enabled ? session : null, pending };
}
