/** Shared auth operations survive React StrictMode effect cleanup/restart. */
export interface SessionShape {
  apiEnv: string;
  expiresAt: string;
  account: { id: string; status: string };
}

interface AuthOperations<T extends SessionShape> {
  read: () => Promise<T | null>;
  refresh: () => Promise<T>;
  unauthorized?: (error: unknown) => boolean;
  now?: () => number;
  online?: () => boolean;
}

export function createAuthLifecycle<T extends SessionShape>(operations: AuthOperations<T>) {
  let environment = "production";
  let selected = false;
  let version = 0;
  let eventVersion = 0;
  let mutationPending = false;
  let session: T | null = null;
  let loaded = false;
  let restoreFlight: Promise<T | null> | null = null;
  let refreshFlight: Promise<T | null> | null = null;
  let refreshVersion: number | null = null;
  let deferredRenewal = false;
  let attemptedRenewal: string | null = null;
  const listeners = new Set<(value: T | null) => void>();
  const now = operations.now ?? Date.now;
  const online = operations.online ?? (() => true);
  const valid = (value: T | null) => value && value.apiEnv === environment && value.account.status === "ACTIVE" && Date.parse(value.expiresAt) > now() ? value : null;
  const same = (a: T | null, b: T | null) => a?.account.id === b?.account.id && a?.apiEnv === b?.apiEnv && a?.expiresAt === b?.expiresAt;
  const renewalKey = (value: T | null) => value ? `${value.apiEnv}:${value.account.id}:${value.expiresAt}` : null;
  const notify = () => { for (const listener of listeners) listener(valid(session)); };
  const publish = (value: T | null) => {
    session = valid(value);
    for (const listener of listeners) listener(session);
  };
  const current = () => valid(session);

  function selectEnvironment(env: string) {
    if (selected && env === environment) return;
    selected = true;
    environment = env;
    version++;
    eventVersion = 0;
    mutationPending = false;
    loaded = false;
    restoreFlight = refreshFlight = null;
    refreshVersion = null;
    deferredRenewal = false;
    attemptedRenewal = null;
    publish(null);
  }

  function accept(value: T | null) {
    if (value && value.apiEnv !== environment) return false;
    version++;
    mutationPending = false;
    loaded = true;
    deferredRenewal = false;
    attemptedRenewal = null;
    publish(value);
    return true;
  }

  // Native events can arrive before the corresponding IPC result. Keep them
  // authoritative, and compare the result rather than cancelling our own work.
  function acceptNative(value: T | null) {
    if (value && value.apiEnv !== environment) return false;
    if (value && mutationPending) return false;
    eventVersion++;
    loaded = true;
    publish(value);
    return true;
  }

  function beginMutation() {
    version++;
    mutationPending = true;
    loaded = true;
    notify();
    return version;
  }

  function refresh(env: string): Promise<T | null> {
    selectEnvironment(env);
    if (refreshFlight) return refreshFlight;
    const startVersion = version, startEvent = eventVersion;
    const startSession = current();
    const pending = Promise.resolve().then(async () => {
      try {
        if (version !== startVersion || mutationPending) return current();
        attemptedRenewal = renewalKey(current());
        deferredRenewal = false;
        refreshVersion = startVersion;
        const result = await operations.refresh();
        if (version === startVersion && (eventVersion === startEvent || same(current(), valid(result)))) publish(result);
        return current();
      } catch (error) {
        if (version !== startVersion || (eventVersion !== startEvent && !same(current(), startSession))) return current();
        if (version === startVersion && operations.unauthorized?.(error)) accept(null);
        throw error;
      } finally {
        if (refreshFlight === pending) { refreshFlight = null; refreshVersion = null; }
      }
    });
    refreshFlight = pending;
    return pending;
  }

  function restore(env: string): Promise<T | null> {
    selectEnvironment(env);
    if (restoreFlight) return restoreFlight;
    if (loaded) return Promise.resolve(current());
    const startVersion = version, startEvent = eventVersion;
    const pending = Promise.resolve().then(async () => {
      try {
        if (version !== startVersion || mutationPending) return current();
        const stored = valid(await operations.read());
        if (version !== startVersion || (eventVersion !== startEvent && !same(current(), stored))) return current();
        publish(stored);
        if (stored && !online()) deferredRenewal = true;
        if (stored && online()) {
          try { await refresh(env); }
          catch (error) {
            if (operations.unauthorized?.(error)) return current();
            // A failed POST is never automatically retried. A usable prior
            // snapshot remains visible until authentication fails or expires.
            if (version === startVersion && (!session || same(session, stored))) publish(stored);
          }
        }
        return current();
      } catch (error) {
        if (version !== startVersion) return current();
        throw error;
      } finally {
        if (version === startVersion) loaded = true;
        if (restoreFlight === pending) restoreFlight = null;
      }
    });
    restoreFlight = pending;
    return pending;
  }

  function refreshIfNeeded(env: string): Promise<T | null> {
    selectEnvironment(env);
    if (mutationPending) return Promise.resolve(current());
    if (refreshFlight) return refreshFlight;
    const value = current();
    if (!value || !online()) return Promise.resolve(value);
    const nearExpiry = Date.parse(value.expiresAt) - now() <= 24 * 60 * 60 * 1000;
    if ((deferredRenewal || nearExpiry) && attemptedRenewal !== renewalKey(value)) return refresh(env);
    return Promise.resolve(value);
  }

  return {
    current, selectEnvironment, accept, acceptNative, beginMutation, restore, refresh, refreshIfNeeded,
    generation: () => version,
    isMutationPending: () => mutationPending,
    isCurrent(operation: number) { return operation === version; },
    finishMutation(operation: number) { if (operation === version) { mutationPending = false; notify(); } },
    subscribe(listener: (value: T | null) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    expire() {
      if (refreshFlight && refreshVersion === version && !mutationPending) return false;
      if (session && !valid(session)) { accept(null); return true; }
      return false;
    },
  };
}

export function createOAuthAttemptGuard() {
  let generation = 0;
  let environment = "";
  let attemptId: string | null = null;
  return {
    begin(env: string) { generation++; environment = env; attemptId = null; return generation; },
    bind(start: number, id: string) { if (start !== generation) return false; attemptId = id; return true; },
    accepts(event: { attemptId: string; apiEnv: string }) { return attemptId !== null && event.attemptId === attemptId && event.apiEnv === environment; },
    cancel() { generation++; const cancelled = attemptId; attemptId = null; return cancelled; },
    isCurrent(start: number) { return start === generation; },
  };
}

export function createAuthInvalidationGuard<Session extends SessionShape>(initial: Session | null = null) {
  let previous = initial;
  let deferred: Session | null = null;
  return {
    observe(value: Session | null, context: { apiEnv: string; pending: boolean; loggingOut: boolean }): boolean {
      if (value) {
        previous = value;
        deferred = null;
        return false;
      }
      if (previous) deferred = previous;
      previous = null;
      if (context.loggingOut || deferred?.apiEnv !== context.apiEnv) {
        deferred = null;
        return false;
      }
      if (deferred && !context.pending) {
        deferred = null;
        return true;
      }
      return false;
    },
    reset() { previous = null; deferred = null; },
  };
}
