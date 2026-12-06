import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

const planImport = await loadModule("./planImport.ts");

test("parseResolutionSpec parses valid formats and rejects malformed specs", () => {
  assert.deepEqual(planImport.parseResolutionSpec("2560x1440"), { w: 2560, h: 1440, hz: undefined });
  assert.deepEqual(planImport.parseResolutionSpec("1920X1080@240"), { w: 1920, h: 1080, hz: 240 });
  assert.deepEqual(planImport.parseResolutionSpec(" 2560 × 1440 @ 165 "), { w: 2560, h: 1440, hz: 165 });
  assert.equal(planImport.parseResolutionSpec(""), null);
  assert.equal(planImport.parseResolutionSpec("0x1080"), null);
  assert.equal(planImport.parseResolutionSpec("1920x1080@0"), null);
  assert.equal(planImport.parseResolutionSpec("4K"), null);
});

test("analyzeImportedResolution strips unsupported resolution or refresh rate while keeping valid modes", () => {
  const modes = {
    current: { width: 2560, height: 1440, refresh_rate: 165 },
    modes: [
      { width: 2560, height: 1440, refresh_rates: [60, 144, 165], is_current: true },
      { width: 1920, height: 1080, refresh_rates: [60, 144], is_current: false },
    ],
  };

  assert.deepEqual(planImport.analyzeImportedResolution("2560x1440@165", modes), {
    value: "2560x1440@165",
    note: null,
  });

  const droppedHz = planImport.analyzeImportedResolution("1920x1080@240", modes);
  assert.equal(droppedHz.value, "1920x1080");
  assert.match(droppedHz.note, /1920×1080@240Hz/);

  const droppedRes = planImport.analyzeImportedResolution("3840x2160@120", modes);
  assert.equal(droppedRes.value, null);
  assert.match(droppedRes.note, /3840×2160/);

  const invalid = planImport.analyzeImportedResolution("invalid-mode", modes);
  assert.equal(invalid.value, null);
  assert.match(invalid.note, /无效/);

  // Current mode stays accepted even when missing from enumerated list.
  const currentOnly = planImport.analyzeImportedResolution("1280x960@240", {
    current: { width: 1280, height: 960, refresh_rate: 240 },
    modes: [],
  });
  assert.deepEqual(currentOnly, { value: "1280x960@240", note: null });
});

test("pickUniquePresetName appends incremental suffix on collision without overwriting", () => {
  assert.equal(planImport.pickUniquePresetName("CS2 暗部提亮", ["默认", "护眼"], "广场"), "CS2 暗部提亮");
  assert.equal(planImport.pickUniquePresetName("CS2", ["CS2"], "广场"), "CS2（广场）");
  assert.equal(planImport.pickUniquePresetName("cs2", ["CS2", "CS2（广场）"], "广场"), "cs2（广场 2）");
  assert.equal(
    planImport.pickUniquePresetName("CS2", ["CS2", "CS2（广场）", "CS2（广场 2）"], "广场"),
    "CS2（广场 3）",
  );
  assert.equal(planImport.pickUniquePresetName("   ", [], "广场", "广场方案"), "广场方案");
});

test("formatBytes renders human readable byte sizes", () => {
  assert.equal(planImport.formatBytes(512), "512 B");
  assert.equal(planImport.formatBytes(1536), "1.5 KB");
  assert.equal(planImport.formatBytes(1024 * 1024 * 1.5), "1.50 MB");
});
