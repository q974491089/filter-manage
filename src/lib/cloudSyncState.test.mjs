import assert from "node:assert/strict";
import test from "node:test";
import { deferred, loadModule } from "./testModules.mjs";

const module = await loadModule("./cloudSyncState.ts").catch((error) => {
  if (error.code === "ENOENT") return {};
  throw error;
});
const preview = (localVersion = "local-1", canUpload = true) => ({
  localVersion, canUpload, presetCount: 2, iccCount: 3,
  uniqueIccCount: 2, totalBytes: 2048, warnings: [],
});
const status = (revision = 0) => ({
  revision, updatedAt: revision ? "2026-11-20T00:00:00Z" : null,
  presetCount: revision ? 2 : 0, iccCount: revision ? 3 : 0,
});

function fixture(overrides = {}) {
  assert.equal(typeof module.createCloudSyncController, "function", "cloud sync needs a guarded manual state controller");
  let owner = "production:account-a:1";
  const calls = [];
  const controller = module.createCloudSyncController({
    getOwner: () => owner,
    preview: async () => { calls.push(["preview"]); return preview(); },
    status: async () => { calls.push(["status"]); return status(); },
    upload: async (args) => { calls.push(["upload", args]); return { ...status(1), uploadedFiles: 1, reusedFiles: 1 }; },
    restore: async (args) => { calls.push(["restore", args]); return { restoredPresets: 2, installedFiles: 1, reusedFiles: 1, warnings: ["方案已另名保留"] }; },
    ...overrides,
  });
  return {
    controller, calls,
    selectOwner(value) { owner = value; return controller.selectOwner(value); },
    changeOwner(value) { owner = value; },
  };
}

test("opening a signed-in cloud window only reads local preview and cloud summary", async () => {
  const { controller, calls } = fixture();
  await controller.open();
  assert.deepEqual(calls, [["preview"], ["status"]]);
  assert.deepEqual(controller.current().preview, preview());
  assert.deepEqual(controller.current().cloud, status());
  assert.equal(controller.current().includeAutomation, false);
  assert.equal(controller.current().confirmation, null);
});

test("a logged-out window never sends authenticated cloud commands", async () => {
  const f = fixture();
  f.changeOwner(null);
  await f.controller.open();
  assert.deepEqual(f.calls, []);
  assert.equal(f.controller.requestUpload(), false);
  assert.equal(f.controller.requestRestore(), false);
});

test("manual upload captures revision zero and localVersion and requires confirmation", async () => {
  const { controller, calls } = fixture();
  await controller.open();
  assert.equal(await controller.confirm(), false);
  assert.equal(controller.requestUpload(), true);
  assert.equal(calls.some(([kind]) => kind === "upload"), false);
  assert.equal(await controller.confirm(), true);
  assert.deepEqual(calls.find(([kind]) => kind === "upload"), ["upload", {
    baseRevision: 0, expectedLocalVersion: "local-1", includeAutomation: false,
  }]);
  assert.equal(controller.current().result.kind, "upload");
  assert.equal(controller.current().result.value.uploadedFiles, 1);
});

test("changing the automation choice cancels the reviewed confirmation", async () => {
  const { controller, calls } = fixture();
  await controller.open();
  controller.requestUpload();
  controller.setIncludeAutomation(true);
  assert.equal(controller.current().confirmation, null);
  assert.equal(await controller.confirm(), false);
  controller.requestUpload();
  await controller.confirm();
  assert.equal(calls.find(([kind]) => kind === "upload")[1].includeAutomation, true);
});

test("missing local ICC references block upload while allowing a versioned merge restore", async () => {
  const local = { ...preview("missing-icc", false), warnings: ["缺少引用：display.icc"] };
  const { controller } = fixture({ preview: async () => local, status: async () => status(3) });
  await controller.open();
  assert.deepEqual(controller.current().preview.warnings, local.warnings);
  assert.equal(controller.requestUpload(), false);
  assert.equal(controller.requestRestore(), true);
});

test("a failed cloud read blocks writes instead of treating the cloud as revision zero", async () => {
  const { controller, calls } = fixture({ status: async () => { throw "network:离线"; } });
  await controller.open();
  assert.deepEqual(controller.current().preview, preview());
  assert.equal(controller.current().cloud, null);
  assert.equal(controller.requestUpload(), false);
  assert.equal(controller.requestRestore(), false);
  assert.match(controller.current().error, /离线/);
  assert.equal(calls.some(([kind]) => kind === "upload"), false);
});

test("a successful manual refresh clears an obsolete connection error", async () => {
  let reads = 0;
  const { controller } = fixture({ status: async () => { if (++reads === 1) throw "network:离线"; return status(4); } });
  await controller.open();
  assert.match(controller.current().error, /离线/);
  await controller.refresh();
  assert.equal(controller.current().error, null);
  assert.equal(controller.current().cloud.revision, 4);
});

test("a changed local version refreshes summaries and still requires a new explicit action", async () => {
  let previews = 0, writes = 0;
  const { controller } = fixture({
    status: async () => status(4),
    preview: async () => preview(++previews === 1 ? "before-local-edit" : "after-local-edit"),
    restore: async () => { writes++; throw "conflict:本机数据已变更"; },
  });
  await controller.open(); controller.requestRestore(); await controller.confirm();
  assert.equal(controller.current().preview.localVersion, "after-local-edit");
  assert.equal(controller.current().conflict, true);
  assert.equal(controller.current().confirmation, null);
  assert.equal(await controller.confirm(), false);
  assert.equal(writes, 1);
});

test("a failed local read blocks merge restore even if cloud data is available", async () => {
  const { controller } = fixture({ preview: async () => { throw "scan:扫描失败"; }, status: async () => status(5) });
  await controller.open();
  assert.equal(controller.current().preview, null);
  assert.equal(controller.current().cloud.revision, 5);
  assert.equal(controller.requestRestore(), false);
});

test("a revision conflict refreshes both summaries without replaying the upload", async () => {
  let uploads = 0, previews = 0, reads = 0;
  const argumentsSeen = [];
  const { controller } = fixture({
    preview: async () => preview(++previews === 1 ? "local-1" : "local-2"),
    status: async () => status(++reads === 1 ? 7 : 8),
    upload: async (args) => {
      argumentsSeen.push(args);
      if (++uploads === 1) throw "conflict:云端备份已变化";
      return { ...status(9), uploadedFiles: 1, reusedFiles: 1 };
    },
  });
  await controller.open();
  controller.requestUpload();
  assert.equal(await controller.confirm(), false);
  assert.equal(uploads, 1);
  assert.equal(previews, 2);
  assert.equal(reads, 2);
  assert.equal(controller.current().conflict, true);
  assert.equal(controller.current().cloud.revision, 8);
  assert.equal(controller.current().preview.localVersion, "local-2");
  assert.equal(controller.current().confirmation, null);
  assert.equal(await controller.confirm(), false);
  assert.equal(uploads, 1);
  controller.requestUpload();
  await controller.confirm();
  assert.deepEqual(argumentsSeen[1], { baseRevision: 8, expectedLocalVersion: "local-2", includeAutomation: false });
});

test("restore uses the reviewed cloud revision and local version and keeps merge warnings", async () => {
  let refreshedLists = 0;
  const { controller, calls } = fixture({
    status: async () => status(12),
    onRestored: (isCurrent) => { assert.equal(isCurrent(), true); refreshedLists++; },
  });
  await controller.open();
  controller.setIncludeAutomation(true);
  controller.requestRestore();
  await controller.confirm();
  assert.deepEqual(calls.find(([kind]) => kind === "restore"), ["restore", {
    revision: 12, expectedLocalVersion: "local-1", includeAutomation: true,
  }]);
  assert.equal(refreshedLists, 1);
  assert.deepEqual(controller.current().result.value.warnings, ["方案已另名保留"]);
  assert.equal(controller.current().cloud.revision, 12);
});

test("restore results remember whether automation was included after the next choice changes", async () => {
  const { controller } = fixture({ status: async () => status(3) });
  await controller.open();
  controller.setIncludeAutomation(true);
  controller.requestRestore();
  await controller.confirm();
  controller.setIncludeAutomation(false);
  assert.equal(controller.current().includeAutomation, false);
  assert.equal(controller.current().result.includeAutomation, true);
  assert.deepEqual(controller.current().result.value.warnings, ["方案已另名保留"]);
});

test("an empty cloud has no merge restore action", async () => {
  const { controller } = fixture();
  await controller.open();
  assert.equal(controller.requestRestore(), false);
});

test("a newer refresh wins over old read results", async () => {
  const oldPreview = deferred(), oldStatus = deferred();
  let previews = 0, reads = 0;
  const { controller } = fixture({
    preview: () => ++previews === 1 ? oldPreview.promise : Promise.resolve(preview("new-local")),
    status: () => ++reads === 1 ? oldStatus.promise : Promise.resolve(status(20)),
  });
  const first = controller.open();
  await controller.refresh();
  oldPreview.resolve(preview("old-local")); oldStatus.resolve(status(1));
  await first;
  assert.equal(controller.current().preview.localVersion, "new-local");
  assert.equal(controller.current().cloud.revision, 20);
});

test("closing and reopening discards the previous modal's results", async () => {
  const old = deferred();
  let reads = 0;
  const { controller } = fixture({ status: () => ++reads === 1 ? old.promise : Promise.resolve(status(22)) });
  const first = controller.open();
  controller.close();
  await controller.open();
  old.resolve(status(1)); await first;
  assert.equal(controller.current().cloud.revision, 22);
});

test("account and environment round trips discard old reads even when the account ID returns", async () => {
  const old = deferred();
  let reads = 0;
  const f = fixture({ status: () => ++reads === 1 ? old.promise : Promise.resolve(status(30)) });
  const first = f.controller.open();
  await f.selectOwner("staging:account-a:2");
  await f.selectOwner("production:account-a:3");
  old.resolve(status(1)); await first;
  assert.equal(f.controller.current().owner, "production:account-a:3");
  assert.equal(f.controller.current().cloud.revision, 30);
});

test("long tasks stay mutually exclusive across close and account changes", async () => {
  const task = deferred();
  let uploads = 0;
  const f = fixture({ upload: () => { uploads++; return task.promise; } });
  await f.controller.open(); f.controller.requestUpload();
  const first = f.controller.confirm();
  assert.equal(await f.controller.confirm(), false);
  f.controller.close();
  f.changeOwner("production:account-b:2");
  await f.controller.open();
  assert.equal(f.controller.current().busy, true);
  assert.equal(f.controller.requestUpload(), false);
  task.resolve({ ...status(99), uploadedFiles: 1, reusedFiles: 1 }); await first;
  assert.equal(uploads, 1);
  assert.equal(f.controller.current().busy, false);
  assert.equal(f.controller.current().result, null);
  assert.equal(f.controller.current().cloud.revision, 0);
});

test("an old upload settling refreshes a reopened owner's rejected preview without replaying writes", async () => {
  const task = deferred();
  let running = false, previews = 0, reads = 0, uploads = 0;
  const f = fixture({
    preview: async () => {
      previews++;
      if (running) throw "云备份操作正在进行，请等待完成";
      return preview(previews === 1 ? "original-local" : "current-local");
    },
    status: async () => status(++reads === 1 ? 1 : 12),
    upload: () => { uploads++; running = true; return task.promise; },
  });
  await f.controller.open(); f.controller.requestUpload();
  const pending = f.controller.confirm();
  f.controller.close();
  f.changeOwner("staging:account-b:2");
  await f.controller.open();
  assert.equal(f.controller.current().preview, null);
  assert.equal(f.controller.current().busy, true);
  running = false;
  task.resolve({ ...status(99), uploadedFiles: 1, reusedFiles: 1 });
  assert.equal(await pending, false);
  assert.equal(previews, 3);
  assert.equal(reads, 3);
  assert.equal(f.controller.current().owner, "staging:account-b:2");
  assert.equal(f.controller.current().preview.localVersion, "current-local");
  assert.equal(f.controller.current().cloud.revision, 12);
  assert.equal(f.controller.current().error, null);
  assert.equal(f.controller.current().busy, false);
  assert.equal(f.controller.current().loading, false);
  assert.equal(f.controller.current().result, null);
  assert.equal(f.controller.current().confirmation, null);
  assert.equal(uploads, 1);
});

test("a cancelled old restore queues current-owner revalidation behind an earlier native scan", async () => {
  const task = deferred(), waitingScan = deferred(), scanStarted = deferred();
  let previews = 0, reads = 0, restores = 0, refreshedLists = 0;
  const f = fixture({
    preview: async () => {
      previews++;
      if (previews === 2) { scanStarted.resolve(); return waitingScan.promise; }
      if (previews === 3) await waitingScan.promise;
      return preview(previews === 1 ? "original-local" : "after-old-task");
    },
    status: async () => status(++reads),
    restore: () => { restores++; return task.promise; },
    onRestored: () => { refreshedLists++; },
  });
  await f.controller.open(); f.controller.requestRestore();
  const pending = f.controller.confirm();
  const replacementRead = f.selectOwner("production:account-b:2");
  await scanStarted.promise;
  task.reject("cancelled:账号已经切换");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(previews, 3);
  assert.equal(f.controller.current().loading, true);
  assert.equal(f.controller.requestRestore(), false);
  waitingScan.resolve(preview("obsolete-waiting-scan"));
  await replacementRead;
  assert.equal(await pending, false);
  assert.equal(f.controller.current().preview.localVersion, "after-old-task");
  assert.equal(f.controller.current().cloud.revision, 3);
  assert.equal(f.controller.current().loading, false);
  assert.equal(f.controller.current().busy, false);
  assert.equal(f.controller.current().error, null);
  assert.equal(restores, 1);
  assert.equal(refreshedLists, 0);
});

test("revalidation finishing an old task cannot clear a newer task's busy state", async () => {
  const firstTask = deferred(), nextTask = deferred();
  let previews = 0, uploads = 0, nextPending = null;
  const f = fixture({
    preview: async () => preview(++previews < 3 ? "before-old-task" : "after-old-task"),
    upload: () => ++uploads === 1 ? firstTask.promise : nextTask.promise,
  });
  await f.controller.open(); f.controller.requestUpload();
  const firstPending = f.controller.confirm();
  f.controller.close();
  f.changeOwner("production:account-b:2");
  await f.controller.open();
  let startedNext = false;
  const unsubscribe = f.controller.subscribe((state) => {
    if (startedNext || state.busy || state.loading || state.preview?.localVersion !== "after-old-task") return;
    startedNext = true;
    assert.equal(f.controller.requestUpload(), true);
    nextPending = f.controller.confirm();
  });
  firstTask.resolve({ ...status(99), uploadedFiles: 1, reusedFiles: 1 });
  await firstPending;
  unsubscribe();
  assert.equal(startedNext, true);
  assert.equal(uploads, 2);
  assert.equal(f.controller.current().busy, true);
  assert.equal(f.controller.current().task, "upload");
  nextTask.resolve({ ...status(2), uploadedFiles: 1, reusedFiles: 0 });
  await nextPending;
  assert.equal(f.controller.current().busy, false);
  assert.equal(f.controller.current().result.value.revision, 2);
});

test("changing owner during end-of-task revalidation discards its late results", async () => {
  const task = deferred(), revalidationScan = deferred();
  let previews = 0, reads = 0, uploads = 0;
  const f = fixture({
    preview: () => ++previews === 3 ? revalidationScan.promise : Promise.resolve(preview(`local-${previews}`)),
    status: async () => status(++reads),
    upload: () => { uploads++; return task.promise; },
  });
  await f.controller.open(); f.controller.requestUpload();
  const pending = f.controller.confirm();
  await f.selectOwner("production:account-b:2");
  task.resolve({ ...status(99), uploadedFiles: 1, reusedFiles: 1 });
  // Let the old mutation start its final read without waiting for that scan.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(previews, 3);
  await f.selectOwner("staging:account-c:3");
  revalidationScan.resolve(preview("obsolete-account-b"));
  await pending;
  assert.equal(f.controller.current().owner, "staging:account-c:3");
  assert.equal(f.controller.current().preview.localVersion, "local-4");
  assert.equal(f.controller.current().cloud.revision, 4);
  assert.equal(f.controller.current().busy, false);
  assert.equal(uploads, 1);
});

for (const disposition of ["closed", "logged out"]) {
  test(`an old task settling does not refresh a ${disposition} window`, async () => {
    const task = deferred();
    let previews = 0, reads = 0;
    const f = fixture({
      preview: async () => { previews++; return preview(); },
      status: async () => { reads++; return status(); },
      upload: () => task.promise,
    });
    await f.controller.open(); f.controller.requestUpload();
    const pending = f.controller.confirm();
    if (disposition === "closed") f.controller.close();
    else await f.selectOwner(null);
    task.resolve({ ...status(99), uploadedFiles: 1, reusedFiles: 1 });
    await pending;
    assert.equal(previews, 1);
    assert.equal(reads, 1);
    assert.equal(f.controller.current().busy, false);
    assert.equal(f.controller.current().preview, null);
    assert.equal(f.controller.current().cloud, null);
    assert.equal(f.controller.current().result, null);
  });
}

test("a stale restore never refreshes the new account's app lists", async () => {
  const task = deferred();
  let refreshedLists = 0;
  const f = fixture({ status: async () => status(1), restore: () => task.promise, onRestored: () => { refreshedLists++; } });
  await f.controller.open(); f.controller.requestRestore();
  const pending = f.controller.confirm();
  await f.selectOwner("production:account-b:2");
  task.resolve({ restoredPresets: 1, installedFiles: 1, reusedFiles: 0, warnings: [] }); await pending;
  assert.equal(refreshedLists, 0);
  assert.equal(f.controller.current().result, null);
});

test("current 401 invalidates login once and never retries", async () => {
  let invalidations = 0, writes = 0;
  const { controller } = fixture({
    upload: async () => { writes++; throw "unauthorized:请重新登录"; },
    onUnauthorized: () => { invalidations++; },
  });
  await controller.open(); controller.requestUpload(); await controller.confirm();
  assert.equal(invalidations, 1);
  assert.equal(writes, 1);
  assert.equal(controller.current().preview, null);
  assert.equal(controller.current().cloud, null);
  assert.equal(controller.requestUpload(), false);
});

test("a late old-account 401 cannot log out the newly selected account", async () => {
  const task = deferred();
  let invalidations = 0;
  const f = fixture({ upload: () => task.promise, onUnauthorized: () => { invalidations++; } });
  await f.controller.open(); f.controller.requestUpload();
  const pending = f.controller.confirm();
  await f.selectOwner("production:account-b:2");
  task.reject("unauthorized:旧账号会话失效"); await pending;
  assert.equal(invalidations, 0);
  assert.equal(f.controller.current().owner, "production:account-b:2");
  assert.equal(f.controller.current().error, null);
});
