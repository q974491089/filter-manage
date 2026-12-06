import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

const builtinPreview = await loadModule("./builtinPreview.ts", {
  "@noble/hashes/sha2.js": { sha256: () => new Uint8Array() },
  "@noble/hashes/utils.js": { bytesToHex: () => "" },
  "./ipc": { invoke: async () => "" },
});

const previewCanvas = await loadModule("./planPreviewCanvas.ts", {
  "./builtinPreview": builtinPreview,
});

function referenceRustRamp(s) {
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const b = (clamp(s.brightness, -125, 125) + 125) / 250;
  const c = (clamp(s.contrast, -82, 82) + 82) / 164;
  const g = clamp(s.gamma, 0.4, 2.8);
  const contrastNorm = (clamp(c, 0, 1) - 0.5) * 2;
  const brightnessNorm = (clamp(b, 0, 1) - 0.5) * 2;
  let offset = contrastNorm > 0 ? contrastNorm * -25.4 : contrastNorm * -32.0;
  const range = 255.0 + offset * 2.0;
  offset += brightnessNorm * (range / 5.0);

  const scale = (gain) => 1.0 + (clamp(gain, -100, 100) / 100.0) * 0.48;
  const scales = [scale(s.rgbR), scale(s.rgbG), scale(s.rgbB)];
  const r = new Uint16Array(256);
  const gCh = new Uint16Array(256);
  const bCh = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const linear = clamp((i + offset) / range, 0, 1);
    const val = Math.abs(g - 1.0) < 1e-6 ? linear : Math.pow(linear, 1.0 / g);
    const base = Math.round(val * 65535.0);
    r[i] = clamp(Math.round(base * scales[0]), 0, 65535);
    gCh[i] = clamp(Math.round(base * scales[1]), 0, 65535);
    bCh[i] = clamp(Math.round(base * scales[2]), 0, 65535);
  }
  return { r, g: gCh, b: bCh };
}

test("neutral settings produce identity 256-level ramp", () => {
  const ramp = previewCanvas.buildPureParamRamp({
    brightness: 0,
    contrast: 0,
    gamma: 1,
    digitalVibrance: 50,
    rgbR: 0,
    rgbG: 0,
    rgbB: 0,
  });
  for (let i = 0; i < 256; i++) {
    assert.equal(Math.round(ramp.r[i] / 257), i);
    assert.equal(Math.round(ramp.g[i] / 257), i);
    assert.equal(Math.round(ramp.b[i] / 257), i);
  }
});

test("non-neutral settings match nvidia.rs compose_gamma_ramp exactly", () => {
  const settings = {
    brightness: 20,
    contrast: 15,
    gamma: 1.2,
    digitalVibrance: 75,
    rgbR: 10,
    rgbG: -15,
    rgbB: 25,
  };
  const ramp = previewCanvas.buildPureParamRamp(settings);
  const expected = referenceRustRamp(settings);
  assert.deepEqual(ramp.r, expected.r);
  assert.deepEqual(ramp.g, expected.g);
  assert.deepEqual(ramp.b, expected.b);
});

test("applyPureParamToPixels preserves neutral pixels and applies digital vibrance", () => {
  const neutral = new Uint8ClampedArray([12, 128, 240, 255, 0, 255, 64, 255]);
  const copy = new Uint8ClampedArray(neutral);
  previewCanvas.applyPureParamToPixels(copy, {
    brightness: 0,
    contrast: 0,
    gamma: 1,
    digitalVibrance: 50,
    rgbR: 0,
    rgbG: 0,
    rgbB: 0,
  });
  assert.deepEqual(copy, neutral);

  // digitalVibrance = 0 -> pure Rec.709 grayscale
  const gray = new Uint8ClampedArray([200, 100, 50, 255]);
  previewCanvas.applyPureParamToPixels(gray, {
    brightness: 0,
    contrast: 0,
    gamma: 1,
    digitalVibrance: 0,
    rgbR: 0,
    rgbG: 0,
    rgbB: 0,
  });
  const expectedLum = Math.round(200 * 0.2126 + 100 * 0.7152 + 50 * 0.0722);
  assert.deepEqual([...gray], [expectedLum, expectedLum, expectedLum, 255]);
});

test("PreviewLruCache evicts least-recently-used entry beyond maxEntries", () => {
  const small = new previewCanvas.PreviewLruCache(2);
  small.set("a", "url-a");
  small.set("b", "url-b");
  assert.equal(small.get("a"), "url-a"); // refresh "a"
  small.set("c", "url-c");
  assert.equal(small.get("b"), null);
  assert.equal(small.get("a"), "url-a");
  assert.equal(small.get("c"), "url-c");

  const defaultLimit = new previewCanvas.PreviewLruCache(48);
  for (let i = 0; i < 48; i++) {
    defaultLimit.set(`k-${i}`, `v-${i}`);
  }
  assert.equal(defaultLimit.size, 48);
  assert.equal(defaultLimit.get("k-0"), "v-0"); // refresh k-0 so k-1 becomes oldest
  defaultLimit.set("k-48", "v-48");
  assert.equal(defaultLimit.size, 48);
  assert.equal(defaultLimit.get("k-0"), "v-0");
  assert.equal(defaultLimit.get("k-1"), null);
  assert.equal(defaultLimit.get("k-48"), "v-48");
});
