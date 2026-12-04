import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./authLifecycle.ts", import.meta.url), "utf8");
const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext } }).outputText;
const { createAuthLifecycle, createOAuthAttemptGuard, createAuthInvalidationGuard } = await import(`data:text/javascript;base64,${Buffer.from(output).toString("base64")}`);

const session = (apiEnv = "production", id = "first") => ({ apiEnv, expiresAt: "2099-01-01T00:00:00Z", account: { id, status: "ACTIVE" } });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

test("StrictMode callers share startup read and refresh", async () => {
  const read = deferred();
  let reads = 0, refreshes = 0;
  const auth = createAuthLifecycle({ read: () => { reads++; return read.promise; }, refresh: async () => { refreshes++; return session(); }, unauthorized: (err) => String(err).startsWith("unauthorized:") });
  const a = auth.restore("production"), b = auth.restore("production");
  read.resolve(session());
  await Promise.all([a, b]);
  assert.equal(reads, 1);
  assert.equal(refreshes, 1);
});

test("late startup never overwrites a new login", async () => {
  const read = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ read: () => read.promise, refresh: async () => { refreshes++; return session(); } });
  const pending = auth.restore("production");
  auth.accept(session("production", "new-login"));
  read.resolve(session());
  await pending;
  assert.equal(auth.current()?.account.id, "new-login");
  assert.equal(refreshes, 0);
});

test("a cancelled old read after new login returns the new session without throwing", async () => {
  const read = deferred(), started = deferred();
  const auth = createAuthLifecycle({ read: () => { started.resolve(); return read.promise; }, refresh: async () => session() });
  const pending = auth.restore("production");
  await started.promise;
  auth.accept(session("production", "new-login"));
  read.reject("cancelled:old native operation");
  assert.equal((await pending)?.account.id, "new-login");
  assert.equal(auth.current()?.account.id, "new-login");
});

test("late refresh cannot restore an account after logout", async () => {
  const refresh = deferred();
  const auth = createAuthLifecycle({ read: async () => session(), refresh: () => refresh.promise });
  auth.selectEnvironment("production");
  auth.accept(session());
  const pending = auth.refresh("production");
  auth.accept(null);
  refresh.resolve(session());
  await pending;
  assert.equal(auth.current(), null);
});

test("a late failed refresh after a new login returns the new session silently", async () => {
  const refresh = deferred(), started = deferred();
  const auth = createAuthLifecycle({ read: async () => session(), refresh: () => { started.resolve(); return refresh.promise; } });
  auth.selectEnvironment("production");
  auth.accept(session());
  const pending = auth.refresh("production");
  await started.promise;
  auth.accept(session("production", "new-account"));
  refresh.reject(new Error("old connection failed"));
  assert.equal((await pending)?.account.id, "new-account");
});

test("an old refresh 401 cannot invalidate a newer native account event", async () => {
  const refresh = deferred(), started = deferred();
  const auth = createAuthLifecycle({ read: async () => session(), refresh: () => { started.resolve(); return refresh.promise; }, unauthorized: (error) => String(error).startsWith("unauthorized:") });
  auth.selectEnvironment("production");
  auth.accept(session("production", "account-a"));
  const pending = auth.refresh("production");
  await started.promise;
  auth.acceptNative(session("production", "account-b"));
  refresh.reject("unauthorized:old account");
  assert.equal((await pending)?.account.id, "account-b");
  assert.equal(auth.current()?.account.id, "account-b");
});

test("switching environments ignores old restore and foreign events", async () => {
  const read = deferred();
  const auth = createAuthLifecycle({ read: () => read.promise, refresh: async () => session() });
  const old = auth.restore("production");
  auth.selectEnvironment("staging");
  auth.accept(session("staging", "staging-user"));
  assert.equal(auth.accept(session("production", "foreign")), false);
  read.resolve(session("production"));
  await old;
  assert.equal(auth.current()?.account.id, "staging-user");
});

test("expired offline sessions are not displayed or refreshed", async () => {
  let refreshes = 0;
  const expired = { ...session(), expiresAt: "2000-01-01T00:00:00Z" };
  const auth = createAuthLifecycle({ read: async () => expired, refresh: async () => { refreshes++; return session(); } });
  assert.equal(await auth.restore("production"), null);
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 0);
});

test("a disabled account snapshot is never exposed or renewed", async () => {
  let refreshes = 0;
  const disabled = { ...session(), account: { id: "disabled", status: "DISABLED" } };
  const auth = createAuthLifecycle({ read: async () => disabled, refresh: async () => { refreshes++; return session(); } });
  assert.equal(await auth.restore("production"), null);
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 0);
});

test("401 invalidates state without retry", async () => {
  let calls = 0;
  const auth = createAuthLifecycle({ read: async () => session(), refresh: async () => { calls++; throw "unauthorized:expired"; }, unauthorized: (err) => String(err).startsWith("unauthorized:") });
  assert.equal(await auth.restore("production"), null);
  assert.equal(auth.current(), null);
  assert.equal(calls, 1);
});

test("network refresh failure keeps only the valid prior session", async () => {
  const auth = createAuthLifecycle({ read: async () => session(), refresh: async () => { throw new Error("offline"); } });
  assert.equal((await auth.restore("production"))?.account.id, "first");
});

test("native session events before read and refresh promises preserve one startup refresh", async () => {
  const read = deferred(), refresh = deferred(), started = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ read: () => read.promise, refresh: () => { refreshes++; started.resolve(); return refresh.promise; } });
  const pending = auth.restore("production");
  auth.acceptNative(session());
  read.resolve(session());
  await started.promise;
  const rotated = { ...session(), expiresAt: "2099-02-01T00:00:00Z" };
  auth.acceptNative(rotated);
  refresh.resolve(rotated);
  await pending;
  assert.equal(refreshes, 1);
  assert.equal(auth.current()?.expiresAt, rotated.expiresAt);
});

test("native account B event wins over late account A promise", async () => {
  const read = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ read: () => read.promise, refresh: async () => { refreshes++; return session(); } });
  const pending = auth.restore("production");
  auth.acceptNative(session("production", "account-b"));
  read.resolve(session("production", "account-a"));
  await pending;
  assert.equal(auth.current()?.account.id, "account-b");
  assert.equal(refreshes, 0);
});

test("an explicit mutation blocks pending startup even before it completes", async () => {
  const read = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ read: () => read.promise, refresh: async () => { refreshes++; return session(); } });
  const pending = auth.restore("production");
  auth.beginMutation();
  auth.acceptNative(null);
  read.resolve(session());
  await pending;
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 0);
});

test("native account A is ignored while a newer login B is pending", () => {
  const auth = createAuthLifecycle({ read: async () => null, refresh: async () => session() });
  auth.selectEnvironment("production");
  const first = auth.beginMutation();
  const second = auth.beginMutation();
  assert.equal(auth.acceptNative(session("production", "account-a")), false);
  assert.equal(auth.current(), null);
  auth.finishMutation(first);
  assert.equal(auth.acceptNative(session("production", "account-a")), false);
  assert.equal(auth.isCurrent(second), true);
  auth.acceptNative(null);
  assert.equal(auth.isCurrent(second), true);
  auth.accept(session("production", "account-b"));
  assert.equal(auth.current()?.account.id, "account-b");
});

test("a refresh cancelled before dispatch does not poison the next refresh", async () => {
  let calls = 0;
  const auth = createAuthLifecycle({ read: async () => session(), refresh: async () => { calls++; return session(); } });
  auth.selectEnvironment("production");
  auth.accept(session());
  const skipped = auth.refresh("production");
  auth.beginMutation();
  await skipped;
  auth.accept(session("production", "new-account"));
  await auth.refresh("production");
  assert.equal(calls, 1);
});

test("a restore cancelled before dispatch does not retain a stale promise", async () => {
  const auth = createAuthLifecycle({ read: async () => session(), refresh: async () => session() });
  const skipped = auth.restore("production");
  auth.beginMutation();
  await skipped;
  auth.accept(session("production", "new-account"));
  assert.equal((await auth.restore("production"))?.account.id, "new-account");
});

test("OAuth guard rejects replaced attempt, cancelled start, and another environment", () => {
  const guard = createOAuthAttemptGuard();
  const first = guard.begin("production");
  assert.equal(guard.bind(first, "old"), true);
  const second = guard.begin("production");
  assert.equal(guard.accepts({ attemptId: "old", apiEnv: "production" }), false);
  assert.equal(guard.bind(second, "new"), true);
  assert.equal(guard.accepts({ attemptId: "new", apiEnv: "staging" }), false);
  assert.equal(guard.accepts({ attemptId: "new", apiEnv: "production" }), true);
  guard.cancel();
  assert.equal(guard.bind(second, "new"), false);
  assert.equal(guard.accepts({ attemptId: "new", apiEnv: "production" }), false);
});

const DAY = 24 * 60 * 60 * 1000;
const datedSession = (now, days = 30, apiEnv = "production", id = "first") => ({
  ...session(apiEnv, id), expiresAt: new Date(now + days * DAY).toISOString(),
});

test("a fresh process renews a restored session even when it is far from expiry", async () => {
  const now = Date.parse("2026-11-10T00:00:00Z");
  let refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, read: async () => datedSession(now, 20), refresh: async () => { refreshes++; return datedSession(now); } });
  await auth.restore("production");
  assert.equal(refreshes, 1);
  assert.equal(auth.current()?.expiresAt, datedSession(now).expiresAt);
});

test("runtime checks renew at the last 24 hours and share a pending rotation", async () => {
  let now = Date.parse("2026-11-10T00:00:00Z"), refreshes = 0;
  const rotation = deferred();
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: () => { refreshes++; return rotation.promise; } });
  auth.selectEnvironment("production");
  auth.accept(datedSession(now));
  now += 28 * DAY;
  assert.equal(typeof auth.refreshIfNeeded, "function");
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 0);
  now += DAY;
  const first = auth.refreshIfNeeded("production");
  const second = auth.refreshIfNeeded("production");
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(refreshes, 1);
  rotation.resolve(datedSession(now));
  await first;
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 1);
  assert.equal(auth.current()?.expiresAt, datedSession(now).expiresAt);
});

test("expiry checks do not discard an in-flight renewal that began before expiry", async () => {
  let now = Date.parse("2026-11-10T00:00:00Z");
  const rotation = deferred(), started = deferred();
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: () => { started.resolve(); return rotation.promise; } });
  auth.selectEnvironment("production");
  auth.accept({ ...session(), expiresAt: new Date(now + 1000).toISOString() });
  const pending = auth.refresh("production");
  await started.promise;
  now += 2000;
  assert.equal(auth.expire(), false);
  rotation.resolve(datedSession(now));
  await pending;
  assert.equal(auth.current()?.expiresAt, datedSession(now).expiresAt);
});

test("a failed rotation is not automatically replayed by later runtime checks", async () => {
  let now = Date.parse("2026-11-10T00:00:00Z"), refreshes = 0;
  const stored = datedSession(now, 0.5);
  const auth = createAuthLifecycle({ now: () => now, read: async () => stored, refresh: async () => { refreshes++; throw new Error("response lost"); } });
  await auth.restore("production");
  now += 5 * 60 * 1000;
  assert.equal(typeof auth.refreshIfNeeded, "function");
  await auth.refreshIfNeeded("production");
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 1);
  assert.equal(auth.current()?.expiresAt, stored.expiresAt);
});

test("offline startup defers rotation until connectivity returns even for a fresh token", async () => {
  const now = Date.parse("2026-11-10T00:00:00Z");
  let online = false, refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, online: () => online, read: async () => datedSession(now, 20), refresh: async () => { refreshes++; return datedSession(now); } });
  await auth.restore("production");
  assert.equal(refreshes, 0);
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 0);
  online = true;
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 1);
});

test("automatic renewal respects logout and cannot restore a late response", async () => {
  const now = Date.parse("2026-11-10T00:00:00Z"), rotation = deferred(), started = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: () => { refreshes++; started.resolve(); return rotation.promise; } });
  auth.selectEnvironment("production");
  auth.accept(datedSession(now, 0.5));
  const pending = auth.refreshIfNeeded("production");
  await started.promise;
  auth.beginMutation();
  auth.accept(null);
  rotation.resolve(datedSession(now));
  await pending;
  await auth.refreshIfNeeded("production");
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 1);
});

test("a newer login blocks renewal and its result wins over the old rotation", async () => {
  const now = Date.parse("2026-11-10T00:00:00Z"), rotation = deferred(), started = deferred();
  let refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: () => { refreshes++; started.resolve(); return rotation.promise; } });
  auth.selectEnvironment("production");
  auth.accept(datedSession(now, 0.5));
  const operation = auth.beginMutation();
  await auth.refreshIfNeeded("production");
  assert.equal(refreshes, 0);
  auth.finishMutation(operation);
  const pending = auth.refreshIfNeeded("production");
  await started.promise;
  auth.accept(datedSession(now, 30, "production", "new-account"));
  rotation.resolve(datedSession(now));
  await pending;
  assert.equal(auth.current()?.account.id, "new-account");
});

test("401 during automatic renewal clears the account without another request", async () => {
  const now = Date.parse("2026-11-10T00:00:00Z");
  let refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: async () => { refreshes++; throw "unauthorized:revoked"; }, unauthorized: (error) => String(error).startsWith("unauthorized:") });
  auth.selectEnvironment("production");
  auth.accept(datedSession(now, 0.5));
  await assert.rejects(auth.refreshIfNeeded("production"), (error) => error === "unauthorized:revoked");
  await auth.refreshIfNeeded("production");
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 1);
});

test("expired sessions are cleared instead of being automatically renewed", async () => {
  let now = Date.parse("2026-11-10T00:00:00Z"), refreshes = 0;
  const auth = createAuthLifecycle({ now: () => now, read: async () => null, refresh: async () => { refreshes++; return datedSession(now); } });
  auth.selectEnvironment("production");
  auth.accept(datedSession(now, 0.5));
  now += DAY;
  assert.equal(auth.expire(), true);
  await auth.refreshIfNeeded("production");
  assert.equal(auth.current(), null);
  assert.equal(refreshes, 0);
});

test("native invalidation during an account mutation is reported once when the mutation finishes", () => {
  const guard = createAuthInvalidationGuard(session());
  const context = { apiEnv: "production", pending: true, loggingOut: false };
  assert.equal(guard.observe(null, context), false);
  assert.equal(guard.observe(null, { ...context, pending: false }), true);
  assert.equal(guard.observe(null, { ...context, pending: false }), false);
});

test("a successful newer login clears a deferred old account invalidation", () => {
  const guard = createAuthInvalidationGuard(session());
  const context = { apiEnv: "production", pending: true, loggingOut: false };
  guard.observe(null, context);
  assert.equal(guard.observe(session("production", "new-account"), { ...context, pending: false }), false);
  assert.equal(guard.observe(session("production", "new-account"), { ...context, pending: false }), false);
});

test("logout, environment changes and disabled login discard deferred invalidations", () => {
  for (const transition of ["logout", "environment", "disabled"]) {
    const guard = createAuthInvalidationGuard(session());
    const context = { apiEnv: "production", pending: true, loggingOut: false };
    guard.observe(null, context);
    if (transition === "disabled") guard.reset();
    else assert.equal(guard.observe(null, { ...context, loggingOut: transition === "logout", apiEnv: transition === "environment" ? "staging" : "production" }), false);
    assert.equal(guard.observe(null, { ...context, pending: false }), false);
  }
});
