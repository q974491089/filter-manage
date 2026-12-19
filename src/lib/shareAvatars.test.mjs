import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

const catalog = JSON.parse(await readFile(new URL("../../public/avatars/catalog.json", import.meta.url), "utf8"));

async function modules() {
  const avatars = await loadModule("./avatars.ts", { "../../public/avatars/catalog.json": catalog });
  const sharing = await loadModule("./shareAvatars.ts", { "./avatars": avatars });
  return { avatars, sharing };
}

test("shared avatars accept only known IDs and always resolve to versioned assets", async () => {
  const { sharing } = await modules();
  for (const avatar of catalog) {
    assert.equal(sharing.sharedAvatar(avatar.id).position, avatar.position);
    assert.equal(sharing.sharedAvatarUrl(avatar.id), `https://filter-manage-download.xyls.us.kg/avatars/v1/${avatar.file}`);
  }
  for (const identifier of [undefined, null, "", "__proto__", "constructor", "../photo", "https://example.com/photo.jpg", "data:image/webp;base64,cHJpdmF0ZQ==", { kind: "custom", dataUrl: "private" }]) {
    assert.equal(sharing.sharedAvatar(identifier), null);
    assert.equal(sharing.sharedAvatarUrl(identifier), "");
  }
});

test("share defaults reuse built-ins and replace local custom images without sending them", async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const { avatars, sharing } = await modules();
  const owner = { apiEnv: "staging", account: { id: "123" } };
  avatars.saveLocalAvatar(owner, { kind: "builtin", id: "anime-ink" });
  assert.equal(sharing.defaultShareAvatarId(owner), "anime-ink");
  avatars.saveLocalAvatar(owner, { kind: "custom", dataUrl: "data:image/webp;base64,cHJpdmF0ZQ==" });
  assert.ok(sharing.sharedAvatar(sharing.defaultShareAvatarId(owner)));
  assert.equal(sharing.defaultShareAvatarId(owner), avatars.builtinAvatar(owner, null).id);
  assert.equal(sharing.defaultShareAvatarId(null), "beach-sunset");
});

test("share request serializes only documented fields and rejects custom avatars before any network request", async (context) => {
  const { sharing } = await modules();
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ slug: "abcdefghijklmnopqrstu1", item: { avatarId: "anime-ink" } }, { status: 201 });
  });
  const share = await loadModule("./share.ts", {
    "./serverEnv": {
      serverEnv: () => ({ apiEnv: "staging", marketApiBase: "https://staging.example" }),
      fetchMarket: (path, init) => fetch(`https://staging.example${path}`, init),
    },
    "./shareAvatars": sharing,
  });
  const payload = {
    title: "海岛方案", description: "", color: { brightness: 0, contrast: 0, gamma: 1, digitalVibrance: 50, rgbR: 0, rgbG: 0, rgbB: 0 },
    resolution: "", iccSha256: "", iccName: "", previewScene: "cs2", contributorId: "0123456789abcdef", contributorName: "玩家", avatarId: "anime-ink",
    avatar: { kind: "custom", dataUrl: "data:image/webp;base64,cHJpdmF0ZQ==" }, dataUrl: "private", localPath: "C:/private/photo.jpg",
  };
  await share.createShare(payload);
  assert.equal(requests[0].url, "https://staging.example/api/market/shares");
  assert.deepEqual(Object.keys(requests[0].body).sort(), ["title", "description", "color", "resolution", "iccSha256", "iccName", "previewScene", "contributorId", "contributorName", "avatarId"].sort());
  assert.equal(requests[0].body.avatarId, "anime-ink");
  assert.doesNotMatch(JSON.stringify(requests[0].body), /private|data:image|dataUrl/);
  for (const avatarId of ["data:image/webp;base64,cHJpdmF0ZQ==", "https://example.com/a.jpg", "../../private", { kind: "custom", dataUrl: "private" }]) {
    await assert.rejects(share.createShare({ ...payload, avatarId }), /内置分享头像/);
  }
  assert.equal(requests.length, 1);
  await share.createShare({ ...payload, avatarId: undefined });
  assert.equal(requests[1].body.avatarId, "");
});
