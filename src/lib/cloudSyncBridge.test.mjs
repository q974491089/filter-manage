import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./testModules.mjs";

test("cloud operations use only frozen native commands and exact parameter names", async () => {
  const calls = [];
  const cloud = await loadModule("./cloudSync.ts", {
    "./ipc": { invoke: async (command, args) => { calls.push([command, args]); return {}; } },
  }).catch((error) => { if (error.code === "ENOENT") return {}; throw error; });
  assert.equal(typeof cloud.cloudSyncPreview, "function", "cloud IPC adapter must be implemented");
  await cloud.cloudSyncPreview();
  await cloud.cloudSyncStatus();
  await cloud.cloudSyncUpload({ baseRevision: 2, expectedLocalVersion: "local-sha", includeAutomation: false });
  await cloud.cloudSyncRestore({ revision: 3, expectedLocalVersion: "local-sha", includeAutomation: true });
  await cloud.cloudSyncGetAutoState();
  await cloud.cloudSyncSetAutoConfig({ enabled: true, includeAutomation: true });
  await cloud.cloudSyncCheckRemote();
  assert.deepEqual(calls, [
    ["cloud_sync_preview", undefined],
    ["cloud_sync_status", undefined],
    ["cloud_sync_upload", { baseRevision: 2, expectedLocalVersion: "local-sha", includeAutomation: false }],
    ["cloud_sync_restore", { revision: 3, expectedLocalVersion: "local-sha", includeAutomation: true }],
    ["cloud_sync_get_auto_state", undefined],
    ["cloud_sync_set_auto_config", { enabled: true, includeAutomation: true }],
    ["cloud_sync_check_remote", undefined],
  ]);
});

test("production login and sync entries require explicit true; dev has a local entry", async () => {
  const flags = await loadModule("./featureFlags.ts");
  assert.equal(typeof flags.isClientFeatureEnabled, "function", "login and sync need their own development entry gate");
  assert.equal(flags.FEATURE_CLIENT_LOGIN, "client_login");
  assert.equal(flags.FEATURE_CLOUD_SYNC, "cloud_sync");
  for (const key of [flags.FEATURE_CLIENT_LOGIN, flags.FEATURE_CLOUD_SYNC]) {
    assert.equal(flags.isClientFeatureEnabled({}, key, false), false);
    assert.equal(flags.isClientFeatureEnabled({ [key]: false }, key, false), false);
    assert.equal(flags.isClientFeatureEnabled({ [key]: "true" }, key, false), false);
    assert.equal(flags.isClientFeatureEnabled({ [key]: true }, key, false), true);
    assert.equal(flags.isClientFeatureEnabled({}, key, true), true);
    assert.equal(flags.isClientFeatureEnabled({ [key]: true }, key, true), true);
    assert.equal(flags.isClientFeatureEnabled({ [key]: false }, key, true), false);
  }
  assert.equal(flags.isFeatureEnabled({}, flags.FEATURE_NVIDIA_COLOR_BACKEND), false);
});
