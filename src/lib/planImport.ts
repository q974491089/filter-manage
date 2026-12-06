/**
 * 方案导入公共工具（方案分享与方案广场共用）：
 * - 分辨率字段解析与目标显示器兼容性预检；
 * - 本地方案重名自动避让（绝不覆盖用户已有方案）；
 * - 通用文件体积格式化。
 */

/** 对应后端 icc::DisplayModeList / DisplayModeInfo / CurrentDisplayMode */
export interface DisplayModeInfo {
  width: number;
  height: number;
  refresh_rates: number[];
  is_current: boolean;
}

export interface DisplayModeList {
  modes: DisplayModeInfo[];
  current: { width: number; height: number; refresh_rate: number } | null;
}

export interface ResolutionSpec {
  w: number;
  h: number;
  hz?: number;
}

export interface ResolutionAnalysis {
  value: string | null;
  note: string | null;
}

/** 解析方案分辨率字段 "宽x高[@Hz]"（与后端 parse_resolution 同规则，容忍大写 X 与 ×） */
export function parseResolutionSpec(spec: string): ResolutionSpec | null {
  const m = spec.trim().match(/^(\d+)\s*[xX×]\s*(\d+)(?:\s*@\s*(\d+))?$/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  const hz = m[3] !== undefined ? Number(m[3]) : undefined;
  if (w <= 0 || h <= 0) return null;
  if (hz !== undefined && hz <= 0) return null;
  return { w, h, hz };
}

/**
 * 导入预检：外部方案的分辨率当前显示器是否支持。返回落库值与给用户的说明。
 * - 宽高不支持 / 字段无效 → 分辨率保存为 null（导入不携带分辨率；应用时若有本应用还原点，会恢复原显示模式）
 * - 宽高支持但指定刷新率不支持 → 只去掉 @Hz（沿用该分辨率的默认刷新率）
 * - 当前模式即使枚举缺失也算支持（与后端 preset_mode_supported 同口径，防驱动枚举抖动）
 */
export function analyzeImportedResolution(
  spec: string,
  list: DisplayModeList,
): ResolutionAnalysis {
  const parsed = parseResolutionSpec(spec);
  if (!parsed) {
    return {
      value: null,
      note: "方案中的分辨率字段无效，导入后将不携带分辨率；应用时若有本应用保存的还原点，会恢复原显示模式",
    };
  }
  const matchesCurrent =
    list.current !== null &&
    list.current.width === parsed.w &&
    list.current.height === parsed.h &&
    (parsed.hz === undefined || parsed.hz === list.current.refresh_rate);
  const mode = list.modes.find((m) => m.width === parsed.w && m.height === parsed.h);
  if (!matchesCurrent && !mode) {
    return {
      value: null,
      note: `当前显示器不支持 ${parsed.w}×${parsed.h}，导入后将不携带该分辨率；应用时若有本应用保存的还原点，会恢复原显示模式`,
    };
  }
  if (
    parsed.hz !== undefined &&
    mode &&
    !mode.refresh_rates.includes(parsed.hz) &&
    !matchesCurrent
  ) {
    return {
      value: `${parsed.w}x${parsed.h}`,
      note: `当前显示器不支持 ${parsed.w}×${parsed.h}@${parsed.hz}Hz，已删除失效的刷新率，导入后按该分辨率的默认刷新率应用`,
    };
  }
  const canonical =
    parsed.hz !== undefined ? `${parsed.w}x${parsed.h}@${parsed.hz}` : `${parsed.w}x${parsed.h}`;
  return { value: canonical, note: null };
}

/**
 * 方案名冲突时按顺序加后缀（如 `CS2` → `CS2（广场）` → `CS2（广场 2）`），绝不覆盖用户已有方案。
 * 忽略大小写判重，避免 Windows 文件系统下大小写碰撞。
 */
export function pickUniquePresetName(
  baseName: string,
  existingNames: Iterable<string>,
  suffixLabel = "广场",
  fallbackName = "导入的方案",
): string {
  const taken = new Set<string>();
  for (const raw of existingNames) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed) taken.add(trimmed.toLowerCase());
  }
  const cleaned = baseName.trim() || fallbackName;
  if (!taken.has(cleaned.toLowerCase())) return cleaned;
  const suffixed = `${cleaned}（${suffixLabel}）`;
  if (!taken.has(suffixed.toLowerCase())) return suffixed;
  for (let i = 2; i <= 50; i += 1) {
    const candidate = `${cleaned}（${suffixLabel} ${i}）`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${cleaned}（${Date.now()}）`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}
