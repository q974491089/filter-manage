import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { beforeEach } from "node:test";
import { loadModule } from "./testModules.mjs";

const catalog = JSON.parse(await readFile(new URL("../../public/avatars/catalog.json", import.meta.url), "utf8"));
const avatars = () => loadModule("./avatars.ts", { "../../public/avatars/catalog.json": catalog });

const owner = { apiEnv: "production", account: { id: "avatar-account" } };
const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const localImage = "data:image/webp;base64,UklGRg==";

function installGlobal(context, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

beforeEach((context) => {
  const values = new Map();
  installGlobal(context, "localStorage", {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    get length() { return values.size; },
  });
  installGlobal(context, "window", new EventTarget());
  installGlobal(context, "fetch", () => { throw new Error("Avatar operations must not use the network"); });
});

test("all twelve avatars are bundled raster images with recorded commercial-use licenses", async () => {
  const { builtinAvatars, avatarSource, avatarCategories } = await avatars();
  assert.equal(builtinAvatars.length, 12);
  assert.equal(new Set(builtinAvatars.map((avatar) => avatar.id)).size, 12);
  assert.deepEqual(avatarCategories.map((category) => category.name), ["二次元", "海滩", "山水风景"]);
  for (const category of avatarCategories) assert.equal(builtinAvatars.filter((avatar) => avatar.category === category.id).length, 4);
  for (const avatar of builtinAvatars) {
    const source = avatarSource(owner, { kind: "builtin", id: avatar.id });
    assert.equal(source, `/avatars/${avatar.id}.jpg`);
    const artwork = await readFile(new URL(`../../public${source}`, import.meta.url));
    assert.deepEqual([...artwork.subarray(0, 3)], [255, 216, 255]);
    assert.ok(artwork.length < 500_000);
    assert.ok(["CC0 1.0", "Public domain", "CC BY 2.0", "CC BY-SA 4.0"].includes(avatar.license));
    assert.ok(avatar.creator.length > 0);
    assert.match(avatar.source, /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
    assert.match(avatar.licenseUrl, /^https:\/\/(?:creativecommons\.org|commons\.wikimedia\.org)\//);
    assert.match(avatar.position, /^\d+% \d+%$/);
  }
  const attribution = await readFile(new URL("../../public/avatars/README.md", import.meta.url), "utf8");
  assert.match(attribution, /CC BY-SA 4\.0/);
  assert.match(attribution, /Martin Falbisoner/);
  assert.match(attribution, /Chi King/);
});

test("default avatars use scenery and retired cartoon selections safely fall back to it", async () => {
  const { readLocalAvatar, builtinAvatar, avatarSource, avatarPosition } = await avatars();
  for (let index = 0; index < 50; index++) {
    const sample = { ...owner, account: { id: String(index) } };
    assert.ok(["beach", "landscape"].includes(builtinAvatar(sample, null).category));
    assert.equal(avatarSource(sample, null), avatarSource(sample, null));
  }
  localStorage.setItem("filter-manage:local-avatar:v1:production:avatar-account", JSON.stringify({ kind: "builtin", id: "mint" }));
  assert.equal(readLocalAvatar(owner), null);
  assert.equal(avatarSource(owner, { kind: "builtin", id: "mint" }), avatarSource(owner, null));
  assert.equal(avatarPosition(owner, { kind: "builtin", id: "landscape-lake" }), "30% 50%");
  assert.equal(avatarPosition(owner, { kind: "custom", dataUrl: localImage }), "50% 50%");
});

test("local selections persist across rereads and remain isolated by account and environment", async () => {
  const { saveLocalAvatar, readLocalAvatar, avatarSource } = await avatars();
  const another = { ...owner, account: { id: "another-account" } };
  const staging = { ...owner, apiEnv: "staging" };
  saveLocalAvatar(owner, { kind: "builtin", id: "anime-ink" });
  saveLocalAvatar(another, { kind: "builtin", id: "beach-waves" });
  saveLocalAvatar(staging, { kind: "custom", dataUrl: localImage });
  assert.deepEqual(readLocalAvatar(owner), { kind: "builtin", id: "anime-ink" });
  assert.deepEqual(readLocalAvatar(another), { kind: "builtin", id: "beach-waves" });
  assert.deepEqual(readLocalAvatar(staging), { kind: "custom", dataUrl: localImage });
  assert.equal(readLocalAvatar(owner), readLocalAvatar(owner));
  assert.equal(avatarSource(staging, readLocalAvatar(staging)), localImage);
  assert.equal(localStorage.length, 3);
  saveLocalAvatar(owner, null);
  assert.equal(readLocalAvatar(owner), null);
  assert.equal(localStorage.length, 2);
  assert.equal(avatarSource(owner, null), avatarSource(owner, null));
});

test("only the local avatar representation is persisted and remote or active images are rejected", async () => {
  const { saveLocalAvatar, readLocalAvatar, avatarSource } = await avatars();
  const key = "filter-manage:local-avatar:v1:production:avatar-account";
  saveLocalAvatar(owner, { kind: "custom", dataUrl: localImage, path: "private-file.png", token: "secret", url: "https://example.com" });
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), { kind: "custom", dataUrl: localImage });
  for (const value of [
    { kind: "builtin", id: "../../private-file" },
    { kind: "custom", dataUrl: "https://example.com/avatar.png" },
    { kind: "custom", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
    { kind: "custom", dataUrl: "data:text/html;base64,PGh0bWw+" },
    { kind: "custom", dataUrl: "data:image/png;base64," + "a".repeat(256_000) },
  ]) {
    assert.throws(() => saveLocalAvatar(owner, value), /格式/);
    if (value.kind === "custom") assert.equal(avatarSource(owner, value), "");
    localStorage.setItem(key, JSON.stringify(value));
    assert.equal(readLocalAvatar(owner), null);
  }
  localStorage.setItem(key, "{corrupt");
  assert.equal(readLocalAvatar(owner), null);
});

test("storage failures do not publish a false successful avatar update", async (context) => {
  const { saveLocalAvatar, readLocalAvatar } = await avatars();
  saveLocalAvatar(owner, { kind: "builtin", id: "anime-ink" });
  context.mock.method(localStorage, "setItem", () => { throw new Error("quota exceeded"); });
  assert.throws(() => saveLocalAvatar(owner, { kind: "builtin", id: "beach-waves" }), /未能保存/);
  assert.deepEqual(readLocalAvatar(owner), { kind: "builtin", id: "anime-ink" });
});

test("saved avatars notify both account displays and stop notifying after unsubscribe", async () => {
  const { saveLocalAvatar, subscribeLocalAvatar } = await avatars();
  let notifications = 0;
  const unsubscribe = subscribeLocalAvatar(() => { notifications++; });
  saveLocalAvatar(owner, { kind: "builtin", id: "beach-waves" });
  assert.equal(notifications, 1);
  const other = new Event("storage");
  Object.defineProperty(other, "key", { value: "unrelated-setting" });
  window.dispatchEvent(other);
  assert.equal(notifications, 1);
  const changed = new Event("storage");
  Object.defineProperty(changed, "key", { value: "filter-manage:local-avatar:v1:production:avatar-account" });
  window.dispatchEvent(changed);
  assert.equal(notifications, 2);
  unsubscribe();
  saveLocalAvatar(owner, null);
  window.dispatchEvent(changed);
  assert.equal(notifications, 2);
});

test("custom images are checked by content and reject unsupported or oversized files before decoding", async (context) => {
  const { prepareCustomAvatar } = await avatars();
  let decoded = 0;
  installGlobal(context, "createImageBitmap", () => { decoded++; throw new Error("must not decode"); });
  await assert.rejects(prepareCustomAvatar(new File([], "empty.png")), /空文件/);
  await assert.rejects(prepareCustomAvatar(new File(["<svg onload='alert(1)'>"], "forged.png", { type: "image/png" })), /PNG|JPG|WebP/);
  await assert.rejects(prepareCustomAvatar(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.png")), /5 MB/);
  assert.equal(decoded, 0);
});

test("custom image processing crops locally to 256 pixels and re-encodes without retaining metadata", async (context) => {
  const { prepareCustomAvatar } = await avatars();
  let closed = 0;
  const image = { width: 800, height: 600, close: () => { closed++; } };
  installGlobal(context, "createImageBitmap", async () => image);
  const calls = [];
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage: (...args) => calls.push(args) }),
    toDataURL: (format, quality) => { assert.equal(format, "image/webp"); assert.equal(quality, 0.85); return localImage; },
  };
  installGlobal(context, "document", { createElement: (tag) => { assert.equal(tag, "canvas"); return canvas; } });
  const value = await prepareCustomAvatar(new File([pngBytes, "private-metadata"], "private-name.png", { type: "image/png" }));
  assert.deepEqual(value, { kind: "custom", dataUrl: localImage });
  assert.deepEqual(calls, [[image, 100, 0, 600, 600, 0, 0, 256, 256]]);
  assert.equal(canvas.width, 256);
  assert.equal(canvas.height, 256);
  assert.equal(closed, 1);
  assert.doesNotMatch(JSON.stringify(value), /private/);
});

test("oversized decoded images and invalid image data release their bitmap resources", async (context) => {
  const { prepareCustomAvatar } = await avatars();
  const file = new File([pngBytes], "image.png");
  let closed = 0;
  installGlobal(context, "createImageBitmap", async () => ({ width: 8193, height: 100, close: () => { closed++; } }));
  await assert.rejects(prepareCustomAvatar(file), /尺寸/);
  assert.equal(closed, 1);
  context.mock.method(globalThis, "createImageBitmap", async () => { throw new Error("invalid bytes"); });
  await assert.rejects(prepareCustomAvatar(file), /无法读取/);
});
