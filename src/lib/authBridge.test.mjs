import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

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
  const submissions = await loadModule("./submissions.ts", {
    "./ipc": { invoke }, "./auth": auth,
    "@noble/hashes/sha2.js": { sha256: () => new Uint8Array() },
    "@noble/hashes/utils.js": { bytesToHex: () => "" },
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
