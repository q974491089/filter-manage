import { builtinScene, isNeutralPreview, loadBuiltinOriginal, peekBuiltinOriginal } from "./builtinPreview";
import type { BuiltinSceneId, PreviewSettings } from "./builtinPreview";

/**
 * 方案广场卡片本地纯参数 Canvas 渲染器。
 *
 * 数学严格逐行对照 `src-tauri/src/nvidia.rs` 的 `calculate_lut` / `rgb_gain_to_scale` /
 * `compose_gamma_ramp` 与 `src-tauri/src/builtin_preview.rs` 的 `render`：
 * 列表卡片零网络、零 IPC 往返，基于 384×216 缩略原图内存副本毫秒级渲染，
 * 并通过容量 48 的 LRU 缓存避免滚动/翻页重复计算。
 */

export const THUMBNAIL_WIDTH = 384;
export const THUMBNAIL_HEIGHT = 216;
export const DEFAULT_PREVIEW_CACHE_LIMIT = 48;

export interface PureParamRamp {
  r: Uint16Array;
  g: Uint16Array;
  b: Uint16Array;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/** 移植 `nvidia.rs::calculate_lut`：亮度/对比度线性映射 + 独立伽马，输出 0..65535 */
export function calculateLut(brightness: number, contrast: number, gamma: number): Uint16Array {
  const c = (clamp(contrast, 0, 1) - 0.5) * 2;
  const b = (clamp(brightness, 0, 1) - 0.5) * 2;
  let offset = c > 0 ? c * -25.4 : c * -32.0;
  const range = 255.0 + offset * 2.0;
  offset += b * (range / 5.0);
  const g = clamp(Number.isFinite(gamma) ? gamma : 1.0, 0.4, 2.8);

  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    const linear = clamp((i + offset) / range, 0, 1);
    const value = Math.abs(g - 1.0) < 1e-6 ? linear : Math.pow(linear, 1.0 / g);
    lut[i] = Math.round(value * 65535.0);
  }
  return lut;
}

/** 移植 `nvidia.rs::rgb_gain_to_scale`：RGB 增益 -100..+100 → 通道倍率 0.52..1.48 */
export function rgbGainToScale(gain: number): number {
  const clamped = clamp(Number.isFinite(gain) ? gain : 0, -100, 100);
  return 1.0 + (clamped / 100.0) * 0.48;
}

/** 移植 `nvidia.rs::compose_gamma_ramp`（无 ICC vcgt 基曲线的纯参数版本） */
export function buildPureParamRamp(settings: PreviewSettings): PureParamRamp {
  const brightnessClamped = clamp(Number.isFinite(settings.brightness) ? settings.brightness : 0, -125, 125);
  const contrastClamped = clamp(Number.isFinite(settings.contrast) ? settings.contrast : 0, -82, 82);
  const b = (brightnessClamped + 125.0) / 250.0;
  const c = (contrastClamped + 82.0) / 164.0;
  const g = clamp(Number.isFinite(settings.gamma) ? settings.gamma : 1.0, 0.4, 2.8);

  const lut = calculateLut(b, c, g);
  const scaleR = rgbGainToScale(settings.rgbR);
  const scaleG = rgbGainToScale(settings.rgbG);
  const scaleB = rgbGainToScale(settings.rgbB);

  const r = new Uint16Array(256);
  const gCh = new Uint16Array(256);
  const bCh = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    const base = lut[i];
    r[i] = clamp(Math.round(base * scaleR), 0, 65535);
    gCh[i] = clamp(Math.round(base * scaleG), 0, 65535);
    bCh[i] = clamp(Math.round(base * scaleB), 0, 65535);
  }
  return { r, g: gCh, b: bCh };
}

/** 移植 `builtin_preview.rs::render` 像素管线：ramp 查表 → Rec.709 亮度 → 数字振动饱和度混合 */
export function applyPureParamToPixels(
  pixels: Uint8ClampedArray,
  settings: PreviewSettings,
): void {
  const ramp = buildPureParamRamp(settings);
  const dv = clamp(Number.isFinite(settings.digitalVibrance) ? settings.digitalVibrance : 50, 0, 100);
  const saturation = dv / 50.0;

  for (let i = 0; i < pixels.length; i += 4) {
    const r = ramp.r[pixels[i]] / 257.0;
    const g = ramp.g[pixels[i + 1]] / 257.0;
    const b = ramp.b[pixels[i + 2]] / 257.0;
    const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
    pixels[i] = clamp(Math.round(lum + (r - lum) * saturation), 0, 255);
    pixels[i + 1] = clamp(Math.round(lum + (g - lum) * saturation), 0, 255);
    pixels[i + 2] = clamp(Math.round(lum + (b - lum) * saturation), 0, 255);
  }
}

export class PreviewLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, string>();

  constructor(maxEntries = DEFAULT_PREVIEW_CACHE_LIMIT) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.map.size;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): string | null {
    const value = this.map.get(key);
    if (value === undefined) return null;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: string): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export function pureParamCacheKey(rawScene: string, settings: PreviewSettings): string {
  const scene = builtinScene(rawScene);
  return [
    scene,
    settings.brightness,
    settings.contrast,
    settings.gamma,
    settings.digitalVibrance,
    settings.rgbR,
    settings.rgbG,
    settings.rgbB,
  ].join("|");
}

const thumbnailCache = new PreviewLruCache(DEFAULT_PREVIEW_CACHE_LIMIT);
const pendingThumbnails = new Map<string, Promise<string>>();
const sceneThumbSourceCache = new Map<BuiltinSceneId, ImageData>();
const sceneThumbSourcePending = new Map<BuiltinSceneId, Promise<ImageData>>();
let scratchCanvas: HTMLCanvasElement | null = null;

function getScratchCanvas(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
    scratchCanvas.width = THUMBNAIL_WIDTH;
    scratchCanvas.height = THUMBNAIL_HEIGHT;
  }
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas 2D 上下文不可用");
  }
  return { canvas: scratchCanvas, ctx };
}

async function loadSceneThumbSource(scene: BuiltinSceneId): Promise<ImageData> {
  const cached = sceneThumbSourceCache.get(scene);
  if (cached) return cached;
  const pending = sceneThumbSourcePending.get(scene);
  if (pending) return pending;

  const task = (async () => {
    const dataUrl = await loadBuiltinOriginal(scene);
    const img = new Image();
    img.decoding = "async";
    img.src = dataUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = THUMBNAIL_WIDTH;
    canvas.height = THUMBNAIL_HEIGHT;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Canvas 2D 上下文不可用");
    ctx.drawImage(img, 0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
    const imageData = ctx.getImageData(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
    sceneThumbSourceCache.set(scene, imageData);
    return imageData;
  })().finally(() => {
    sceneThumbSourcePending.delete(scene);
  });

  sceneThumbSourcePending.set(scene, task);
  return task;
}

/** 命中缓存时同步返回卡片缩略图 data URL，避免首次渲染闪烁。 */
export function peekPureParamThumbnail(
  rawScene: string,
  settings: PreviewSettings,
): string | null {
  const scene = builtinScene(rawScene);
  if (isNeutralPreview(settings)) {
    return peekBuiltinOriginal(scene);
  }
  return thumbnailCache.get(pureParamCacheKey(scene, settings));
}

/** 离屏 384×216 Canvas 渲染纯参数效果缩略图（带 LRU 48 缓存与并发去重）。 */
export async function renderPureParamThumbnail(
  rawScene: string,
  settings: PreviewSettings,
): Promise<string> {
  const scene = builtinScene(rawScene);
  if (isNeutralPreview(settings)) {
    return loadBuiltinOriginal(scene);
  }
  const key = pureParamCacheKey(scene, settings);
  const cached = thumbnailCache.get(key);
  if (cached) return cached;
  const pending = pendingThumbnails.get(key);
  if (pending) return pending;

  const task = (async () => {
    const source = await loadSceneThumbSource(scene);
    const copy = new Uint8ClampedArray(source.data);
    applyPureParamToPixels(copy, settings);
    const { canvas, ctx } = getScratchCanvas();
    const out = new ImageData(copy, source.width, source.height);
    ctx.putImageData(out, 0, 0);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    thumbnailCache.set(key, dataUrl);
    return dataUrl;
  })().finally(() => {
    pendingThumbnails.delete(key);
  });

  pendingThumbnails.set(key, task);
  return task;
}
