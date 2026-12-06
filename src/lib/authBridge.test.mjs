import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { beforeEach } from "node:test";
import ts from "typescript";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    key: (index) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

beforeEach((context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage() });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
});

let fixtureId = 0;
async function loadModule(name, dependencies = {}, development = false) {
  const source = await readFile(new URL(name, import.meta.url), "utf8");
  const key = `__filterAuthFixture_${++fixtureId}`;
  globalThis[key] = dependencies;
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^import (.+) from ["'](.+)["'];$/gm, (_, bindings, path) => {
      if (!(path in dependencies)) throw new Error(`missing dependency ${path}`);
      return `const ${bindings} = globalThis[${JSON.stringify(key)}][${JSON.stringify(path)}];`;
    }).replaceAll("import.meta.env.DEV", String(development));
  try { return await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`); }
  finally { delete globalThis[key]; }
}

const lifecycle = await loadModule("./authLifecycle.ts");
const runtime = (apiEnv) => ({ apiEnv, isDev: true, apiHosts: [], marketApiBase: `https://${apiEnv}.example.com` });
const session = (id, apiEnv = "production") => ({ apiEnv, expiresAt: "2099-01-01T00:00:00Z", account: { id, status: "ACTIVE" } });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

async function authModules(invoke) {
  const env = await loadModule("./serverEnv.ts", { "./ipc": { invoke } });
  const auth = await loadModule("./auth.ts", { "./ipc": { invoke }, "./serverEnv": env, "./authLifecycle": lifecycle });
  return { env, auth };
}

test("ensureEnvReady reads the switched environment, not the first resolved result", async () => {
  const env = await loadModule("./serverEnv.ts", { "./ipc": { invoke: async (cmd, args) => runtime(cmd === "set_api_env" ? args.env : "production") } });
  await env.ensureEnvReady();
  await env.switchApiEnv("staging");
  assert.equal((await env.ensureEnvReady()).apiEnv, "staging");
});

test("a late initial environment read cannot undo a completed switch", async () => {
  const initial = deferred();
  const env = await loadModule("./serverEnv.ts", { "./ipc": { invoke: (cmd) => cmd === "get_runtime_env" ? initial.promise : Promise.resolve(runtime("staging")) } });
  const pending = env.ensureEnvReady();
  await env.switchApiEnv("staging");
  initial.resolve(runtime("production"));
  assert.equal((await pending).apiEnv, "staging");
  assert.equal(env.serverEnv().apiEnv, "staging");
});

test("cancelled email requests waiting for environment readiness never reach native login", async () => {
  const initial = deferred();
  let logins = 0;
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return initial.promise;
    if (cmd === "auth_email_login") { logins++; return session("cancelled"); }
  });
  const login = auth.emailLogin("test@example.com", "synthetic", "cancel-before-ready");
  const rejected = assert.rejects(login, (error) => String(error).startsWith("cancelled:"));
  await auth.cancelEmail("cancel-before-ready");
  initial.resolve(runtime("production"));
  await rejected;
  assert.equal(logins, 0);
});

test("old email IPC and native events cannot replace a pending newer account", async () => {
  const a = deferred(), b = deferred(), aStarted = deferred(), bStarted = deferred();
  const { auth } = await authModules(async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_email_login") {
      if (args.operationId === "a") { aStarted.resolve(); return a.promise; }
      bStarted.resolve(); return b.promise;
    }
  });
  const first = auth.emailLogin("a@example.com", "synthetic", "a");
  const rejected = assert.rejects(first, (error) => String(error).startsWith("cancelled:"));
  await aStarted.promise;
  const second = auth.emailLogin("b@example.com", "synthetic", "b");
  await bStarted.promise;
  assert.equal(auth.authLifecycle.acceptNative(session("a")), false);
  a.resolve(session("a"));
  await rejected;
  assert.equal(auth.authLifecycle.current(), null);
  b.resolve(session("b"));
  await second;
  assert.equal(auth.authLifecycle.current()?.account.id, "b");
});

test("repeated logout shares one native request and ignores stale nonempty events", async () => {
  const logout = deferred(), started = deferred();
  let calls = 0;
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_logout") { calls++; started.resolve(); return logout.promise; }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(session("current"));
  const first = auth.authLogout(), second = auth.authLogout();
  await started.promise;
  assert.equal(auth.authLifecycle.acceptNative(session("stale")), false);
  auth.authLifecycle.acceptNative(null);
  logout.resolve();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(auth.authLifecycle.current(), null);
});

test("another environment logout gets its own request and old completion preserves its account", async () => {
  const firstDone = deferred(), secondDone = deferred(), firstStarted = deferred(), secondStarted = deferred();
  const requests = [];
  const { env, auth } = await authModules(async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "set_api_env") return runtime(args.env);
    if (cmd === "auth_logout") {
      requests.push(env.serverEnv().apiEnv);
      if (requests.length === 1) { firstStarted.resolve(); return firstDone.promise; }
      secondStarted.resolve(); return secondDone.promise;
    }
  });
  await env.ensureEnvReady();
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(session("production-account"));
  const first = auth.authLogout();
  await firstStarted.promise;
  await env.switchApiEnv("staging");
  auth.authLifecycle.selectEnvironment("staging");
  auth.authLifecycle.accept(session("staging-account", "staging"));
  const second = auth.authLogout();
  await secondStarted.promise;
  firstDone.resolve();
  await first;
  assert.equal(auth.authLifecycle.current()?.account.id, "staging-account");
  secondDone.resolve();
  await second;
  assert.deepEqual(requests, ["production", "staging"]);
  assert.equal(auth.authLifecycle.current(), null);
});

test("logged-in submissions omit UUID while anonymous requests retain it", async () => {
  const requests = [];
  const invoke = async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_market_request") { requests.push(args); return { items: [] }; }
  };
  const { auth } = await authModules(invoke);
  const gatewayUpload = await loadModule("./gatewayUpload.ts", {
    "@noble/hashes/sha2.js": { sha256: () => new Uint8Array() },
    "@noble/hashes/utils.js": { bytesToHex: () => "" },
  });
  const submissions = await loadModule("./submissions.ts", {
    "./ipc": { invoke }, "./auth": auth, "./gatewayUpload": gatewayUpload,
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(session("current"));
  await submissions.getMySubmissions("legacy-uuid");
  auth.authLifecycle.accept(null);
  await submissions.getMySubmissions("legacy-uuid");
  assert.equal(requests[0].path, "/api/market/submissions");
  assert.equal(requests[1].path, "/api/market/submissions?contributorId=legacy-uuid");
});

test("authenticated market errors preserve 401 and never retry anonymously", async () => {
  let requests = 0;
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_market_request") { requests++; throw "unauthorized:expired"; }
  });
  await assert.rejects(auth.authMarketRequest("POST", "/api/market/submissions", {}), (error) => auth.isUnauthorizedError(error));
  assert.equal(requests, 1);
});

test("provider requests wait for the native runtime environment", async () => {
  const initial = deferred();
  let providers = 0;
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return initial.promise;
    if (cmd === "auth_get_providers") { providers++; return [{ id: "email" }]; }
  });
  const pending = auth.getAuthProviders();
  await Promise.resolve();
  assert.equal(providers, 0);
  initial.resolve(runtime("staging"));
  assert.deepEqual(await pending, [{ id: "email" }]);
  assert.equal(providers, 1);
});

test("a logout intent immediately blocks an already pending old email result", async () => {
  const login = deferred(), started = deferred();
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_email_login") { started.resolve(); return login.promise; }
  });
  const pending = auth.emailLogin("synthetic@example.com", "synthetic-password", "old-login");
  const rejected = assert.rejects(pending, (error) => String(error).startsWith("cancelled:"));
  await started.promise;
  const logout = auth.authLogout();
  login.resolve(session("old-login"));
  await Promise.all([rejected, logout]);
  assert.equal(auth.authLifecycle.current(), null);
});

test("a late OAuth start cannot supersede a newer successful email login", async () => {
  const oauth = deferred(), started = deferred();
  const cancelled = [];
  const { auth } = await authModules(async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_github_start") { started.resolve(); return oauth.promise; }
    if (cmd === "auth_email_login") return session("new-email");
    if (cmd === "auth_cancel_oauth") cancelled.push(args.attemptId);
  });
  const pending = auth.githubStart();
  const rejected = assert.rejects(pending, (error) => String(error).startsWith("cancelled:"));
  await started.promise;
  await auth.emailLogin("synthetic@example.com", "synthetic-password", "new-email");
  oauth.resolve({ attemptId: "old-oauth", url: "https://example.com/oauth" });
  await rejected;
  assert.deepEqual(cancelled, ["old-oauth"]);
  assert.equal(auth.authLifecycle.current()?.account.id, "new-email");
});

test("community login and authenticated linking use distinct native commands", async () => {
  const calls = [];
  const { auth } = await authModules(async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_oauth_start" || cmd === "auth_oauth_link_start") {
      calls.push({ cmd, args });
      return { attemptId: `attempt-${calls.length}`, url: "https://provider.example.com/authorize" };
    }
  });
  await auth.oauthStart("linuxdo");
  assert.equal(auth.finishOAuth("attempt-1"), true);
  await assert.rejects(auth.oauthLinkStart("github", "synthetic-password"), error => String(error).startsWith("unauthorized:"));
  auth.authLifecycle.accept(session("current-account"));
  await auth.oauthLinkStart("github", "synthetic-password");
  assert.equal(auth.authLifecycle.current()?.account.id, "current-account");
  assert.equal(auth.finishOAuth("attempt-2"), true);
  assert.deepEqual(calls, [
    { cmd: "auth_oauth_start", args: { provider: "linuxdo" } },
    { cmd: "auth_oauth_link_start", args: { provider: "github", currentPassword: "synthetic-password" } },
  ]);
  await assert.rejects(auth.oauthStart("../github"), /暂不支持/);
});

test("completed account binding invalidates persistent security state before reloading", async () => {
  let profileReads = 0;
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_get_profile") {
      profileReads++;
      return { apiEnv: "production", account: { ...session("owner").account, displayName: "昵称", email: "owner@example.com", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }, providers: profileReads === 1 ? ["email"] : ["email", "github"], emailVerified: true, hasPassword: true, reauthenticationRequired: false };
    }
  });
  await auth.getAuthProviders();
  auth.authLifecycle.accept(session("owner"));
  assert.deepEqual((await auth.getAuthProfile()).providers, ["email"]);
  assert.ok(localStorage.length > 0);
  auth.invalidateAuthProfile();
  assert.equal(localStorage.length, 0);
  assert.deepEqual((await auth.getAuthProfile()).providers, ["email", "github"]);
  assert.equal(profileReads, 2);
});

test("a binding start delayed past account switching cancels its native callback", async () => {
  const started = deferred(), response = deferred(), cancellations = [];
  const { auth } = await authModules(async (cmd, args) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_oauth_link_start") { started.resolve(); return response.promise; }
    if (cmd === "auth_cancel_oauth") cancellations.push(args.attemptId);
  });
  await auth.getAuthProviders();
  auth.authLifecycle.accept(session("original"));
  const pending = auth.oauthLinkStart("linuxdo");
  const rejected = assert.rejects(pending, error => String(error).startsWith("cancelled:"));
  await started.promise;
  auth.authLifecycle.accept(session("replacement"));
  response.resolve({ attemptId: "old-binding", url: "https://provider.example.com/authorize" });
  await rejected;
  assert.deepEqual(cancellations, ["old-binding"]);
  assert.equal(auth.authLifecycle.current()?.account.id, "replacement");
});

test("a market response from an old login scope is cancelled instead of updating the new account", async () => {
  const response = deferred(), started = deferred();
  const { auth } = await authModules(async (cmd) => {
    if (cmd === "get_runtime_env") return runtime("production");
    if (cmd === "auth_market_request") { started.resolve(); return response.promise; }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(session("old-account"));
  const pending = auth.authMarketRequest("GET", "/api/market/submissions");
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await started.promise;
  auth.authLifecycle.accept(session("new-account"));
  response.resolve({ items: [{ id: "old-private-submission" }] });
  await rejected;
  assert.equal(auth.authLifecycle.current()?.account.id, "new-account");
});

const accountSession = (id = "settings-account", apiEnv = "production", overrides = {}) => ({
  ...session(id, apiEnv),
  account: {
    id, status: "ACTIVE", displayName: "Original", email: "bound@example.com",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...overrides,
  },
});

const accountProfile = (value = accountSession(), overrides = {}) => ({
  apiEnv: value.apiEnv, account: value.account, providers: ["email", "github"],
  emailVerified: true, hasPassword: true, reauthenticationRequired: false, ...overrides,
});

test("reopening account settings reuses the profile for a day before background revalidation", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T00:00:00Z") });
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") return accountProfile(accountSession("settings-account", "production", { displayName: `Version ${++requests}` }));
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  assert.equal(auth.getCachedAuthProfile(), null);
  const first = await auth.getAuthProfile();
  assert.equal(auth.getCachedAuthProfile(), first);
  context.mock.timers.tick(24 * 60 * 60_000 - 1);
  assert.equal(await auth.getAuthProfile(), first);
  assert.equal(requests, 1);
  context.mock.timers.tick(1);
  assert.equal(auth.getCachedAuthProfile(), first);
  assert.equal((await auth.getAuthProfile()).account.displayName, "Version 2");
  assert.equal(requests, 2);
  assert.equal((await auth.getAuthProfile({ force: true })).account.displayName, "Version 3");
  assert.equal(requests, 3);
});

test("a restarted client restores only public profile fields without fetching again", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T00:00:00Z") });
  let requests = 0;
  const invoke = async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") {
      requests++;
      return accountProfile(accountSession("settings-account", "production", {
        passwordHash: "private-hash", token: "private-account-token",
      }), { token: "private-token", code: "123456", password: "private-password", reauthenticationRequired: true });
    }
  };
  const first = await authModules(invoke);
  first.auth.authLifecycle.selectEnvironment("production");
  first.auth.authLifecycle.accept(accountSession());
  await first.auth.getAuthProfile();
  const stored = JSON.parse(localStorage.getItem("filter-manage:account-profile:v1:production:settings-account"));
  assert.deepEqual(Object.keys(stored).sort(), ["cachedAt", "profile"]);
  assert.deepEqual(Object.keys(stored.profile).sort(), ["account", "apiEnv", "emailVerified", "hasPassword", "providers"]);
  assert.deepEqual(Object.keys(stored.profile.account).sort(), ["createdAt", "displayName", "email", "id", "status", "updatedAt"]);
  assert.doesNotMatch(JSON.stringify(stored), /private-|123456/);
  context.mock.timers.tick(12 * 60 * 60_000);
  const restarted = await authModules(invoke);
  assert.equal(restarted.auth.getCachedAuthProfile(), null);
  restarted.auth.authLifecycle.selectEnvironment("production");
  restarted.auth.authLifecycle.accept(accountSession());
  assert.equal(restarted.auth.getCachedAuthProfile()?.account.displayName, "Original");
  assert.equal(restarted.auth.getCachedAuthProfile()?.reauthenticationRequired, false);
  await restarted.auth.getAuthProfile();
  assert.equal(requests, 1);
});

test("months-old persisted data stays visible through a failed background refresh", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T00:00:00Z") });
  const initial = await authModules(async (command) => command === "get_runtime_env" ? runtime("production") : accountProfile());
  initial.auth.authLifecycle.selectEnvironment("production");
  initial.auth.authLifecycle.accept(accountSession());
  await initial.auth.getAuthProfile();
  context.mock.timers.tick(180 * 24 * 60 * 60_000);
  const response = deferred(), started = deferred();
  const restarted = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { started.resolve(); return response.promise; }
  });
  restarted.auth.authLifecycle.selectEnvironment("production");
  restarted.auth.authLifecycle.accept(accountSession());
  const cached = restarted.auth.getCachedAuthProfile();
  assert.equal(cached?.account.displayName, "Original");
  const pending = restarted.auth.getAuthProfile();
  const rejected = assert.rejects(pending, (error) => error === "网络不可用");
  await started.promise;
  assert.deepEqual(restarted.auth.getCachedAuthProfile(), cached);
  response.reject("网络不可用");
  await rejected;
  assert.deepEqual(restarted.auth.getCachedAuthProfile(), cached);
  assert.equal(localStorage.length, 1);
});

test("persistent profiles keep production and staging accounts with the same ID separate", async () => {
  let requests = 0;
  const { auth, env } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "set_api_env") return runtime(args.env);
    if (command === "auth_get_profile") {
      requests++;
      const value = auth.authLifecycle.current();
      return accountProfile({ ...value, account: { ...value.account, displayName: `${value.apiEnv}-profile` } });
    }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  await env.switchApiEnv("staging");
  auth.authLifecycle.selectEnvironment("staging");
  auth.authLifecycle.accept(accountSession("settings-account", "staging"));
  assert.equal(auth.getCachedAuthProfile(), null);
  assert.equal((await auth.getAuthProfile()).account.displayName, "staging-profile");
  assert.equal(localStorage.length, 2);
  await auth.authLogout();
  assert.equal(localStorage.length, 1);
  await env.switchApiEnv("production");
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  assert.equal(auth.getCachedAuthProfile()?.account.displayName, "production-profile");
  await auth.getAuthProfile();
  assert.equal(requests, 2);
});

test("corrupt or foreign persisted profiles are removed and fetched afresh", async () => {
  const key = "filter-manage:account-profile:v1:production:settings-account";
  const record = (value, cachedAt = Date.now()) => JSON.stringify({ profile: value, cachedAt });
  for (const raw of ["{broken", "null", "x".repeat(65_537), record(accountProfile(accountSession("foreign"))),
    record(accountProfile(accountSession("settings-account", "staging"))), record(accountProfile(), -1),
    record(accountProfile(), "invalid"), record(accountProfile(undefined, { providers: [123] })),
    record(accountProfile(accountSession("settings-account", "production", { createdAt: "invalid" })))]) {
    localStorage.setItem(key, raw);
    let requests = 0;
    const { auth } = await authModules(async (command) => {
      if (command === "get_runtime_env") return runtime("production");
      if (command === "auth_get_profile") { requests++; return accountProfile(); }
    });
    auth.authLifecycle.selectEnvironment("production");
    auth.authLifecycle.accept(accountSession());
    assert.equal(auth.getCachedAuthProfile(), null);
    assert.equal(localStorage.getItem(key), null);
    assert.equal((await auth.getAuthProfile()).account.id, "settings-account");
    assert.equal(requests, 1);
  }
});

test("unavailable local storage falls back to memory without breaking save or logout", async (context) => {
  for (const method of ["getItem", "setItem", "removeItem"]) {
    context.mock.method(localStorage, method, () => { throw new Error("storage unavailable"); });
  }
  let requests = 0;
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { requests++; return accountProfile(); }
    if (command === "auth_update_profile") return accountSession("settings-account", "production", { displayName: args.displayName });
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  await auth.updateAuthProfile("Memory nickname", "storage-disabled-save");
  assert.equal((await auth.getAuthProfile()).account.displayName, "Memory nickname");
  assert.equal(requests, 1);
  await auth.authLogout();
  assert.equal(auth.getCachedAuthProfile(), null);
});

test("a newer authoritative session supersedes stale cached account fields and revalidates security", async () => {
  const initial = await authModules(async (command) => command === "get_runtime_env" ? runtime("production") : accountProfile());
  initial.auth.authLifecycle.selectEnvironment("production");
  initial.auth.authLifecycle.accept(accountSession());
  await initial.auth.getAuthProfile();
  const newer = accountSession("settings-account", "production", {
    displayName: "Changed elsewhere", email: "changed@example.com", updatedAt: "2026-11-27T00:00:00Z",
  });
  let requests = 0;
  const restarted = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { requests++; return accountProfile(newer); }
  });
  restarted.auth.authLifecycle.selectEnvironment("production");
  restarted.auth.authLifecycle.accept(newer);
  const cached = restarted.auth.getCachedAuthProfile();
  assert.equal(cached?.account.displayName, "Changed elsewhere");
  assert.equal(cached?.account.email, "changed@example.com");
  assert.equal(cached?.emailVerified, false);
  assert.equal((await restarted.auth.getAuthProfile()).emailVerified, true);
  assert.equal(requests, 1);
});

test("concurrent profile loads and forced retries share one pending native request", async () => {
  const response = deferred(), started = deferred();
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { requests++; started.resolve(); return response.promise; }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const first = auth.getAuthProfile();
  await started.promise;
  const second = auth.getAuthProfile(), forced = auth.getAuthProfile({ force: true });
  const value = accountProfile();
  response.resolve(value);
  assert.deepEqual(await Promise.all([first, second, forced]), [value, value, value]);
  assert.equal(requests, 1);
});

test("failed background refresh keeps the visible snapshot and can be retried", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T00:00:00Z") });
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") {
      if (++requests === 2) throw "网络请求失败";
      return accountProfile(accountSession("settings-account", "production", { displayName: `Version ${requests}` }));
    }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const first = await auth.getAuthProfile();
  context.mock.timers.tick(24 * 60 * 60_000);
  await assert.rejects(auth.getAuthProfile({ force: true }), (error) => error === "网络请求失败");
  assert.equal(auth.getCachedAuthProfile(), first);
  assert.equal(auth.authLifecycle.current()?.account.id, "settings-account");
  const refreshed = await auth.getAuthProfile();
  assert.equal(refreshed.account.displayName, "Version 3");
  assert.equal(auth.getCachedAuthProfile(), refreshed);
  assert.equal(requests, 3);
});

test("logout deletes the stored profile while same-account session replacement keeps the cache", async () => {
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { requests++; return accountProfile(); }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  assert.equal(localStorage.length, 1);
  await auth.authLogout();
  assert.equal(auth.getCachedAuthProfile(), null);
  assert.equal(localStorage.length, 0);
  await assert.rejects(auth.getAuthProfile(), (error) => auth.isUnauthorizedError(error));
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  auth.authLifecycle.accept(accountSession());
  assert.equal(auth.getCachedAuthProfile()?.account.id, "settings-account");
  await auth.getAuthProfile();
  assert.equal(requests, 2);
});

test("account and environment switches restore only the matching owner's persistent profile", async () => {
  let requests = 0;
  const { auth, env } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "set_api_env") return runtime(args.env);
    if (command === "auth_get_profile") { requests++; return accountProfile(auth.authLifecycle.current()); }
  });
  auth.authLifecycle.selectEnvironment("production");
  const original = accountSession();
  auth.authLifecycle.accept(original);
  await auth.getAuthProfile();
  auth.authLifecycle.accept(accountSession("different-account"));
  assert.equal(auth.getCachedAuthProfile(), null);
  assert.equal((await auth.getAuthProfile()).account.id, "different-account");
  auth.authLifecycle.accept(original);
  assert.equal(auth.getCachedAuthProfile()?.account.id, original.account.id);
  await auth.getAuthProfile();
  await env.switchApiEnv("staging");
  assert.equal(auth.getCachedAuthProfile(), null);
  await env.switchApiEnv("production");
  assert.equal(auth.getCachedAuthProfile()?.apiEnv, "production");
  await auth.getAuthProfile();
  assert.equal(requests, 2);
});

test("a profile response started before switching environments cannot repopulate the cache", async () => {
  const response = deferred(), started = deferred();
  let requests = 0;
  const { auth, env } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "set_api_env") return runtime(args.env);
    if (command === "auth_get_profile") {
      if (++requests === 1) { started.resolve(); return response.promise; }
      return accountProfile();
    }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const pending = auth.getAuthProfile();
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await started.promise;
  await env.switchApiEnv("staging");
  await env.switchApiEnv("production");
  response.resolve(accountProfile());
  await rejected;
  assert.equal(auth.getCachedAuthProfile(), null);
  await auth.getAuthProfile();
  assert.equal(requests, 2);
});

test("successful nickname, email and password changes update cached public fields without reloading", async () => {
  let requests = 0;
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") {
      requests++;
      return accountProfile(accountSession("settings-account", "production", { email: "" }), {
        providers: ["github"], emailVerified: false, hasPassword: false,
      });
    }
    if (command === "auth_update_profile") return accountSession("settings-account", "production", { displayName: args.displayName, email: "" });
    if (command === "auth_bind_email") return accountSession("settings-account", "production", { displayName: "Saved nickname", email: args.email });
    if (command === "auth_set_password") return accountSession("settings-account", "production", { displayName: "Saved nickname", email: "updated@example.com" });
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession("settings-account", "production", { email: "" }));
  await auth.getAuthProfile();
  await auth.updateAuthProfile("Saved nickname", "cache-nickname");
  assert.equal(auth.getCachedAuthProfile()?.account.displayName, "Saved nickname");
  assert.equal(auth.getCachedAuthProfile()?.emailVerified, false);
  await auth.bindAuthEmail({ email: "updated@example.com", code: "123456" }, "cache-bind-email");
  assert.equal(auth.getCachedAuthProfile()?.account.email, "updated@example.com");
  assert.equal(auth.getCachedAuthProfile()?.emailVerified, true);
  assert.equal(auth.getCachedAuthProfile()?.hasPassword, false);
  assert.deepEqual(auth.getCachedAuthProfile()?.providers, ["github", "email"]);
  await auth.setAuthPassword({ password: "synthetic-new", code: "123456" }, "cache-first-password");
  assert.equal((await auth.getAuthProfile()).hasPassword, true);
  assert.equal(requests, 1);
  const restarted = await authModules(async (command) => {
    assert.equal(command, "get_runtime_env");
    return runtime("production");
  });
  restarted.auth.authLifecycle.selectEnvironment("production");
  restarted.auth.authLifecycle.accept(accountSession("settings-account", "production", { displayName: "Saved nickname", email: "updated@example.com" }));
  const restored = await restarted.auth.getAuthProfile();
  assert.equal(restored.account.displayName, "Saved nickname");
  assert.equal(restored.account.email, "updated@example.com");
  assert.equal(restored.emailVerified, true);
  assert.equal(restored.hasPassword, true);
  assert.deepEqual(restored.providers, ["github", "email"]);
});

test("saving a nickname does not extend stale security information's cache lifetime", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-27T00:00:00Z") });
  let requests = 0;
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { requests++; return accountProfile(auth.authLifecycle.current()); }
    if (command === "auth_update_profile") return accountSession("settings-account", "production", { displayName: args.displayName });
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  context.mock.timers.tick(24 * 60 * 60_000 - 1);
  await auth.updateAuthProfile("Updated", "cache-ttl-update");
  assert.equal((await auth.getAuthProfile()).account.displayName, "Updated");
  assert.equal(requests, 1);
  context.mock.timers.tick(1);
  await auth.getAuthProfile();
  assert.equal(requests, 2);
});

test("a stale read finishing after a nickname save cannot replace the updated profile cache", async () => {
  const oldResponse = deferred(), started = deferred();
  let requests = 0;
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") {
      if (++requests === 2) { started.resolve(); return oldResponse.promise; }
      return accountProfile();
    }
    if (command === "auth_update_profile") return accountSession("settings-account", "production", { displayName: args.displayName });
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  const pending = auth.getAuthProfile({ force: true });
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await started.promise;
  await auth.updateAuthProfile("New nickname", "cache-update-before-read");
  oldResponse.resolve(accountProfile());
  await rejected;
  assert.equal((await auth.getAuthProfile()).account.displayName, "New nickname");
  assert.equal(requests, 2);
});

test("native session renewal preserves cached profile while session expiry clears it", async () => {
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") return accountProfile();
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  auth.authLifecycle.acceptNative(accountSession());
  assert.equal(auth.getCachedAuthProfile()?.account.id, "settings-account");
  await auth.getAuthProfile();
  auth.authLifecycle.acceptNative({ ...accountSession(), expiresAt: "2000-01-01T00:00:00Z" });
  assert.equal(auth.getCachedAuthProfile(), null);
  await assert.rejects(auth.getAuthProfile(), (error) => auth.isUnauthorizedError(error));
});

test("security errors preserve profile data, reauthentication flags it and 401 clears it", async () => {
  for (const failure of ["invalid_password:错误密码", "reauthentication_required:请重新登录", "unauthorized:会话失效"]) {
    localStorage.removeItem("filter-manage:account-profile:v1:production:settings-account");
    const { auth } = await authModules(async (command) => {
      if (command === "get_runtime_env") return runtime("production");
      if (command === "auth_get_profile") return accountProfile();
      throw failure;
    });
    auth.authLifecycle.selectEnvironment("production");
    auth.authLifecycle.accept(accountSession());
    const cached = await auth.getAuthProfile();
    await assert.rejects(auth.setAuthPassword({ password: "synthetic-new", currentPassword: "incorrect" }), (error) => error === failure);
    if (failure.startsWith("unauthorized:")) {
      assert.equal(auth.getCachedAuthProfile(), null);
      assert.equal(localStorage.length, 0);
    } else {
      assert.equal(auth.getCachedAuthProfile()?.account, cached.account);
      assert.equal(auth.getCachedAuthProfile()?.reauthenticationRequired, failure.startsWith("reauthentication_required:"));
    }
  }
});

test("a profile 401 on forced refresh invalidates the cache and current session", async () => {
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile" && ++requests === 1) return accountProfile();
    throw "unauthorized:会话失效";
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.getAuthProfile();
  await assert.rejects(auth.getAuthProfile({ force: true }), (error) => auth.isUnauthorizedError(error));
  assert.equal(auth.getCachedAuthProfile(), null);
  assert.equal(auth.authLifecycle.current(), null);
});

test("profile requests wait for environment readiness and reject a replaced login intent", async () => {
  const initial = deferred();
  let requests = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return initial.promise;
    if (command === "auth_get_profile") { requests++; return { apiEnv: "production", account: accountSession().account }; }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const pending = auth.getAuthProfile();
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  auth.authLifecycle.accept(accountSession("new-login"));
  initial.resolve(runtime("production"));
  await rejected;
  assert.equal(requests, 0);
});

test("a profile save publishes the real returned nickname through the shared lifecycle", async () => {
  const saved = accountSession("settings-account", "production", { displayName: "Saved nickname" });
  const calls = [];
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    calls.push({ command, args });
    return saved;
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  let displayedName;
  auth.authLifecycle.subscribe((value) => { displayedName = value?.account.displayName; });
  assert.deepEqual(await auth.updateAuthProfile("Saved nickname", "save-profile"), saved);
  assert.equal(displayedName, "Saved nickname");
  assert.deepEqual(calls, [{ command: "auth_update_profile", args: { displayName: "Saved nickname", operationId: "save-profile" } }]);
  assert.equal(auth.authLifecycle.isMutationPending(), false);
});

test("closing account settings before readiness prevents the cancelled native mutation", async () => {
  const initial = deferred();
  let saves = 0;
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return initial.promise;
    if (command === "auth_update_profile") { saves++; return accountSession(); }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const pending = auth.updateAuthProfile("Cancelled", "close-before-ready");
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await auth.cancelAccountOperation("close-before-ready");
  initial.resolve(runtime("production"));
  await rejected;
  assert.equal(saves, 0);
});

test("a cancelled old security response cannot replace a newer completed operation", async () => {
  const oldResponse = deferred(), oldStarted = deferred();
  const cancellations = [];
  const updated = accountSession("settings-account", "production", { email: "updated@example.com" });
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_update_profile") { oldStarted.resolve(); return oldResponse.promise; }
    if (command === "auth_cancel_account_operation") cancellations.push(args.operationId);
    if (command === "auth_bind_email") return updated;
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const pending = auth.updateAuthProfile("Old nickname", "old-settings");
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await oldStarted.promise;
  await auth.cancelAccountOperation("old-settings");
  await auth.bindAuthEmail({ email: "updated@example.com", code: "123456", currentPassword: "synthetic-current" }, "new-settings");
  await auth.cancelAccountOperation("old-settings");
  oldResponse.resolve(accountSession("settings-account", "production", { displayName: "Old nickname" }));
  await rejected;
  assert.deepEqual(cancellations, ["old-settings", "old-settings"]);
  assert.equal(auth.authLifecycle.current()?.account.email, "updated@example.com");
});

test("a foreign account or environment in a security response is rejected without replacing the session", async () => {
  for (const returned of [accountSession("foreign"), accountSession("settings-account", "staging")]) {
    const { auth } = await authModules(async (command) => command === "get_runtime_env" ? runtime("production") : returned);
    auth.authLifecycle.selectEnvironment("production");
    auth.authLifecycle.accept(accountSession());
    await assert.rejects(auth.setAuthPassword({ password: "synthetic-new", code: "123456" }, "wrong-owner"));
    assert.equal(auth.authLifecycle.current()?.account.id, "settings-account");
    assert.equal(auth.authLifecycle.current()?.apiEnv, "production");
  }
});

test("account code purposes use their own IPC and password codes never accept a client-selected recipient", async () => {
  const calls = [];
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    calls.push({ command, args });
    return { ok: true, expiresIn: 600 };
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.sendAccountCode("email_bind", "new@example.com", "email-code");
  await auth.sendAccountCode("password_set", "untrusted@example.com", "password-code");
  assert.deepEqual(calls, [
    { command: "auth_send_account_code", args: { purpose: "email_bind", email: "new@example.com", operationId: "email-code" } },
    { command: "auth_send_account_code", args: { purpose: "password_set", operationId: "password-code" } },
  ]);
});

test("password IPC sends only one proof and never sends the local confirmation field", async () => {
  const calls = [];
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("production");
    calls.push(args);
    return accountSession();
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await auth.setAuthPassword({ password: "synthetic-new", currentPassword: "synthetic-current", confirmation: "local-only" }, "password-current");
  await auth.setAuthPassword({ password: "synthetic-next", code: "123456", confirmation: "local-only" }, "password-code");
  assert.deepEqual(calls, [
    { password: "synthetic-new", currentPassword: "synthetic-current", operationId: "password-current" },
    { password: "synthetic-next", code: "123456", operationId: "password-code" },
  ]);
});

for (const failure of ["invalid_password:当前密码不正确", "reauthentication_required:请重新登录", "forbidden:无权操作", "unauthorized:登录已失效"]) {
  test(`account mutation handles ${failure.split(":")[0]} without false success`, async () => {
    let requests = 0;
    const { auth } = await authModules(async (command) => {
      if (command === "get_runtime_env") return runtime("production");
      requests++;
      throw failure;
    });
    auth.authLifecycle.selectEnvironment("production");
    auth.authLifecycle.accept(accountSession());
    await assert.rejects(auth.setAuthPassword({ password: "synthetic-new", currentPassword: "wrong-current" }, "security-error"), (error) => error === failure);
    assert.equal(auth.authLifecycle.current()?.account.id ?? null, failure.startsWith("unauthorized:") ? null : "settings-account");
    assert.equal(requests, 1);
    assert.equal(auth.authLifecycle.isMutationPending(), false);
  });
}

test("a late account 401 cannot invalidate a newer login", async () => {
  const response = deferred(), started = deferred();
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    if (command === "auth_get_profile") { started.resolve(); return response.promise; }
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  const pending = auth.getAuthProfile();
  const rejected = assert.rejects(pending, (error) => auth.isCancelledAuthError(error));
  await started.promise;
  auth.authLifecycle.accept(accountSession("new-account"));
  response.reject("unauthorized:old-account");
  await rejected;
  assert.equal(auth.authLifecycle.current()?.account.id, "new-account");
});

test("old clients and unsupported services receive an explicit account settings message", async () => {
  const { auth } = await authModules(async (command) => {
    if (command === "get_runtime_env") return runtime("production");
    throw "Command auth_get_profile not found";
  });
  auth.authLifecycle.selectEnvironment("production");
  auth.authLifecycle.accept(accountSession());
  await assert.rejects(auth.getAuthProfile(), (error) => {
    assert.match(auth.accountSettingsErrorMessage(error), /暂不支持|尚未支持/);
    return true;
  });
  assert.equal(auth.authLifecycle.current()?.account.id, "settings-account");
  assert.equal(auth.isReauthenticationRequired("reauthentication_required:请重新登录"), true);
  assert.equal(auth.isReauthenticationRequired("forbidden:无权操作"), false);
});

test("saved login commands wait for environment readiness and omit plaintext password when using vault", async () => {
  const calls = [];
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("staging");
    calls.push({ command, args });
    if (command === "auth_get_saved_login") {
      return { apiEnv: "staging", email: "user@example.com", hasPassword: true };
    }
    if (command === "auth_email_login") {
      return session("saved-user", "staging");
    }
  });
  const saved = await auth.getSavedLogin();
  assert.deepEqual(saved, { apiEnv: "staging", email: "user@example.com", hasPassword: true });
  await auth.emailLogin("user@example.com", "", "saved-login-op", {
    rememberPassword: true,
    useSavedPassword: true,
  });
  await auth.clearSavedLogin();
  assert.deepEqual(calls, [
    { command: "auth_get_saved_login", args: undefined },
    {
      command: "auth_email_login",
      args: {
        email: "user@example.com",
        password: null,
        operationId: "saved-login-op",
        rememberPassword: true,
        useSavedPassword: true,
      },
    },
    { command: "auth_clear_saved_login", args: undefined },
  ]);
});

test("password reset commands wait for environment readiness, support cancel, and accept fresh session", async () => {
  const calls = [];
  const { auth } = await authModules(async (command, args) => {
    if (command === "get_runtime_env") return runtime("staging");
    calls.push({ command, args });
    if (command === "auth_send_password_reset_code") {
      return { ok: true, expiresIn: 600 };
    }
    if (command === "auth_reset_email_password") {
      return session("reset-user", "staging");
    }
  });
  const sent = await auth.sendPasswordResetCode("user@qq.com");
  assert.deepEqual(sent, { ok: true, expiresIn: 600 });

  await auth.cancelEmail("cancelled-reset-op");
  await assert.rejects(
    auth.resetEmailPassword("user@qq.com", "123456", "NewPass123", "cancelled-reset-op", { rememberPassword: true }),
    (error) => String(error).startsWith("cancelled:"),
  );

  const result = await auth.resetEmailPassword("user@qq.com", "123456", "NewPass123", "valid-reset-op", {
    rememberPassword: true,
  });
  assert.equal(result.account.id, "reset-user");
  assert.equal(auth.authLifecycle.current()?.account.id, "reset-user");
  assert.deepEqual(calls, [
    { command: "auth_send_password_reset_code", args: { email: "user@qq.com" } },
    { command: "auth_cancel_email", args: { operationId: "cancelled-reset-op" } },
    {
      command: "auth_reset_email_password",
      args: {
        email: "user@qq.com",
        code: "123456",
        password: "NewPass123",
        operationId: "valid-reset-op",
        rememberPassword: true,
      },
    },
  ]);
});
