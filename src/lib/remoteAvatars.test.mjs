import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { beforeEach } from "node:test";
import { loadModule } from "./testModules.mjs";

const catalog = JSON.parse(
  await readFile(new URL("../../public/avatars/catalog.json", import.meta.url), "utf8"),
);

function installGlobal(context, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

let storageMap;

beforeEach((context) => {
  storageMap = new Map();
  installGlobal(context, "localStorage", {
    getItem: (key) => storageMap.get(key) ?? null,
    setItem: (key, value) => storageMap.set(key, String(value)),
    removeItem: (key) => storageMap.delete(key),
    get length() {
      return storageMap.size;
    },
  });
  installGlobal(context, "window", new EventTarget());
});

test("remote avatar catalog merges admin-uploaded R2/external avatars while keeping bundled v1 fast local paths", async (context) => {
  const avatars = await loadModule("./avatars.ts", {
    "../../public/avatars/catalog.json": catalog,
  });
  const sharing = await loadModule("./shareAvatars.ts", { "./avatars": avatars });

  const envListeners = new Set();
  let currentEnv = {
    isDev: true,
    apiEnv: "staging",
    apiHosts: [],
    marketApiBase: "https://staging.example",
  };
  const remotePayload = {
    items: [
      {
        id: "beach-sunset",
        name: "落日海岸",
        category: "beach",
        categoryName: "海滩",
        objectKey: "avatars/v1/beach-sunset.jpg",
        url: "https://filter-manage-download.xyls.us.kg/avatars/v1/beach-sunset.jpg",
        position: "50% 50%",
        enabled: true,
      },
      {
        id: "cyber-cat",
        name: "赛博猫咪",
        category: "cyber",
        categoryName: "赛博朋克",
        objectKey: "icc-images/" + "a".repeat(64) + ".webp",
        url: "https://filter-manage-download.xyls.us.kg/icc-images/" + "a".repeat(64) + ".webp",
        position: "50% 30%",
        enabled: true,
      },
      {
        id: "qiniu-star",
        name: "外部图床",
        category: "cyber",
        categoryName: "赛博朋克",
        url: "https://cdn.example.com/avatars/star.webp",
        position: "50% 50%",
        enabled: true,
      },
    ],
    disabled: [
      {
        id: "retired-owl",
        name: "历史猫头鹰",
        category: "cyber",
        categoryName: "赛博朋克",
        url: "https://cdn.example.com/avatars/owl.webp",
        position: "50% 50%",
        enabled: false,
      },
    ],
    categories: [
      { id: "beach", name: "海滩" },
      { id: "cyber", name: "赛博朋克" },
    ],
  };

  installGlobal(context, "fetch", async (url) => {
    assert.equal(url, "https://staging.example/api/market/avatars");
    return Response.json(remotePayload, { status: 200 });
  });

  const remote = await loadModule("./remoteAvatars.ts", {
    "./avatars": avatars,
    "./serverEnv": {
      ensureEnvReady: async () => currentEnv,
      serverEnv: () => currentEnv,
      fetchMarket: (path, init, env = currentEnv) =>
        fetch(`${env.marketApiBase.replace(/\/+$/, "")}${path}`, init),
      subscribeServerEnv: (fn) => {
        envListeners.add(fn);
        return () => envListeners.delete(fn);
      },
    },
  });

  const ok = await remote.syncRemoteAvatars({ force: true });
  assert.equal(ok, true);

  const snap = avatars.getAvatarCatalogSnapshot();
  assert.equal(snap.items.length, 3);
  assert.deepEqual(
    snap.categories.map((c) => c.id),
    ["beach", "cyber"],
  );

  // Unchanged bundled v1 still uses instant local asset path
  assert.equal(sharing.sharedAvatar("beach-sunset").src, "/avatars/beach-sunset.jpg");
  // Newly uploaded R2 & external CDN avatars resolve to their remote HTTPS URLs
  assert.equal(
    sharing.sharedAvatar("cyber-cat").src,
    "https://filter-manage-download.xyls.us.kg/icc-images/" + "a".repeat(64) + ".webp",
  );
  assert.equal(
    sharing.sharedAvatar("qiniu-star").src,
    "https://cdn.example.com/avatars/star.webp",
  );
  // Retired avatars stay renderable for historical plans/shares
  assert.equal(sharing.sharedAvatar("retired-owl").src, "https://cdn.example.com/avatars/owl.webp");
  assert.equal(
    avatars.findCatalogAvatar("retired-owl", { enabledOnly: true }),
    null,
  );
  // Local account avatar can save and render a remote dynamic avatar
  const owner = { apiEnv: "staging", account: { id: "u1" } };
  avatars.saveLocalAvatar(owner, { kind: "builtin", id: "cyber-cat" });
  assert.equal(
    avatars.avatarSource(owner, avatars.readLocalAvatar(owner)),
    "https://filter-manage-download.xyls.us.kg/icc-images/" + "a".repeat(64) + ".webp",
  );
  // Cached in localStorage for instant offline hydration
  assert.ok(storageMap.has("filter-manage:remote-avatars:v1:staging"));
});
