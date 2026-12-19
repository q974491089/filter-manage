import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

const PROD_PRIMARY = "https://filter-manage-admin.xyls.us.kg";
const PROD_BACKUP = "https://filter-manage-admin.6ya.kdns.fr";

async function loadServerEnv() {
  return loadModule("./serverEnv.ts", {
    "./ipc": {
      invoke: async () => ({
        isDev: false,
        apiEnv: "production",
        apiHosts: [],
        marketApiBase: PROD_PRIMARY,
        marketApiHosts: [PROD_PRIMARY, PROD_BACKUP],
      }),
    },
  });
}

test("fetchMarket fails over GET on network error or 524 and remembers working host", async (context) => {
  const env = await loadServerEnv();
  await env.ensureEnvReady();

  const seen = [];
  context.mock.method(globalThis, "fetch", async (url) => {
    seen.push(url);
    if (seen.length === 1) throw new TypeError("Failed to fetch");
    return Response.json({ ok: true }, { status: 200 });
  });

  const first = await env.fetchMarket("/api/market/avatars", { method: "GET" });
  assert.equal(first.status, 200);
  assert.deepEqual(seen, [
    `${PROD_PRIMARY}/api/market/avatars`,
    `${PROD_BACKUP}/api/market/avatars`,
  ]);

  // Subsequent request goes directly to sticky backup host first.
  const second = await env.fetchMarket("/api/market/shares/abc", { method: "GET" });
  assert.equal(second.status, 200);
  assert.equal(seen[2], `${PROD_BACKUP}/api/market/shares/abc`);
});

test("fetchMarket does not retry POST on 524/502/400 but retries on 522", async (context) => {
  const env = await loadServerEnv();
  await env.ensureEnvReady();

  const seen = [];
  const statuses = [524, 502, 400, 522, 201];
  context.mock.method(globalThis, "fetch", async (url) => {
    seen.push(url);
    const status = statuses.shift();
    return Response.json({ status }, { status });
  });

  for (const expected of [524, 502, 400]) {
    const res = await env.fetchMarket("/api/market/shares", { method: "POST" });
    assert.equal(res.status, expected);
  }
  assert.equal(seen.length, 3);
  assert.ok(seen.every((u) => u === `${PROD_PRIMARY}/api/market/shares`));

  const recovered = await env.fetchMarket("/api/market/shares", { method: "POST" });
  assert.equal(recovered.status, 201);
  assert.deepEqual(seen.slice(3), [
    `${PROD_PRIMARY}/api/market/shares`,
    `${PROD_BACKUP}/api/market/shares`,
  ]);
});
