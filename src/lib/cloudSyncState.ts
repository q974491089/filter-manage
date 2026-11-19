import type {
  SyncPreview, SyncStatus, SyncUploadArgs, SyncUploadResult,
  SyncRestoreArgs, SyncRestoreResult,
} from "./cloudSync";

type SyncTask = "upload" | "restore";

interface SyncConfirmation {
  kind: SyncTask;
  revision: number;
  localVersion: string;
  includeAutomation: boolean;
}

type SyncResult =
  | { kind: "upload"; includeAutomation: boolean; value: SyncUploadResult }
  | { kind: "restore"; includeAutomation: boolean; value: SyncRestoreResult };

export interface CloudSyncState {
  open: boolean;
  owner: string | null;
  loading: boolean;
  busy: boolean;
  task: SyncTask | null;
  preview: SyncPreview | null;
  cloud: SyncStatus | null;
  includeAutomation: boolean;
  confirmation: SyncConfirmation | null;
  conflict: boolean;
  error: string | null;
  result: SyncResult | null;
}

interface CloudSyncOperations {
  /** Includes auth intent generation so A → B → A cannot reuse old results. */
  getOwner: () => string | null;
  preview: () => Promise<SyncPreview>;
  status: () => Promise<SyncStatus>;
  upload: (args: SyncUploadArgs) => Promise<SyncUploadResult>;
  restore: (args: SyncRestoreArgs) => Promise<SyncRestoreResult>;
  onRestored?: (isCurrent: () => boolean) => void | Promise<void>;
  onUnauthorized?: () => void;
}

const emptyState = (): CloudSyncState => ({
  open: false, owner: null, loading: false, busy: false, task: null,
  preview: null, cloud: null, includeAutomation: false,
  confirmation: null, conflict: false, error: null, result: null,
});

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const displayError = (error: unknown) => errorText(error).replace(/^[a-z_]+:/, "").trim();
const unauthorized = (error: unknown) => errorText(error).startsWith("unauthorized:");
const conflict = (error: unknown) => /^(conflict|local_conflict|local_changed):/.test(errorText(error));

/** Manual CAS workflow, independent of React and of the native network transport. */
export function createCloudSyncController(operations: CloudSyncOperations) {
  let state = emptyState();
  let generation = 0;
  let contextGeneration = 0;
  // Kept across modal/account changes until native settles; a new task cannot overlap.
  let mutation: object | null = null;
  const listeners = new Set<(value: CloudSyncState) => void>();
  const publish = (patch: Partial<CloudSyncState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const isCurrent = (operation: number, owner: string | null) =>
    state.open && operation === generation && owner !== null &&
    state.owner === owner && operations.getOwner() === owner;
  const ready = () => state.open && !state.loading && !mutation &&
    state.owner !== null && state.owner === operations.getOwner() &&
    state.preview !== null && state.preview.localVersion.length > 0 && state.cloud !== null;

  function invalidate(error: unknown) {
    publish({ preview: null, cloud: null, confirmation: null, error: displayError(error), loading: false });
    operations.onUnauthorized?.();
  }

  async function read(preserveError = false): Promise<void> {
    if (!state.open || !state.owner || state.owner !== operations.getOwner()) return;
    const owner = state.owner;
    const operation = ++generation;
    publish({ loading: true, preview: null, cloud: null, confirmation: null, error: preserveError ? state.error : null });
    const [local, cloud] = await Promise.allSettled([
      Promise.resolve().then(operations.preview),
      Promise.resolve().then(operations.status),
    ]);
    if (!isCurrent(operation, owner)) return;
    for (const result of [local, cloud]) {
      if (result.status === "rejected" && unauthorized(result.reason)) {
        invalidate(result.reason);
        return;
      }
    }
    const errors = [local, cloud].flatMap((result) =>
      result.status === "rejected" ? [displayError(result.reason)] : []);
    publish({
      loading: false,
      preview: local.status === "fulfilled" ? local.value : null,
      cloud: cloud.status === "fulfilled" ? cloud.value : null,
      error: errors.length ? [preserveError ? state.error : null, ...errors].filter(Boolean).join("；") : state.error,
    });
  }

  function request(kind: SyncTask): boolean {
    if (!ready() || !state.preview || !state.cloud) return false;
    if (kind === "upload" && !state.preview.canUpload) return false;
    if (kind === "restore" && state.cloud.revision === 0) return false;
    publish({
      confirmation: {
        kind, revision: state.cloud.revision,
        localVersion: state.preview.localVersion,
        includeAutomation: state.includeAutomation,
      },
    });
    return true;
  }

  async function confirm(): Promise<boolean> {
    const reviewed = state.confirmation;
    if (!ready() || !reviewed || !state.preview || !state.cloud) return false;
    if (reviewed.localVersion !== state.preview.localVersion || reviewed.revision !== state.cloud.revision) return false;
    const owner = state.owner;
    const operation = ++generation;
    const context = contextGeneration;
    const flight = {};
    mutation = flight;
    publish({ busy: true, task: reviewed.kind, confirmation: null, result: null, error: null, conflict: false });
    try {
      if (reviewed.kind === "upload") {
        const value = await operations.upload({
          baseRevision: reviewed.revision,
          expectedLocalVersion: reviewed.localVersion,
          includeAutomation: reviewed.includeAutomation,
        });
        if (!isCurrent(operation, owner)) return false;
        publish({ result: { kind: "upload", includeAutomation: reviewed.includeAutomation, value }, cloud: value });
      } else {
        const value = await operations.restore({
          revision: reviewed.revision,
          expectedLocalVersion: reviewed.localVersion,
          includeAutomation: reviewed.includeAutomation,
        });
        if (!isCurrent(operation, owner)) return false;
        publish({ result: { kind: "restore", includeAutomation: reviewed.includeAutomation, value } });
        try {
          await operations.onRestored?.(() => isCurrent(operation, owner));
        } catch (error) {
          if (isCurrent(operation, owner)) publish({ error: `已合并恢复，刷新本机列表失败：${displayError(error)}` });
        }
      }
      if (isCurrent(operation, owner)) await read(true);
      return true;
    } catch (error) {
      if (!isCurrent(operation, owner)) return false;
      if (unauthorized(error)) {
        invalidate(error);
      } else if (conflict(error)) {
        publish({ conflict: true, error: `${displayError(error)}。请核对刷新后的本机与云端状态，再重新确认操作。` });
        // Only reads are repeated. The user must request and confirm another write.
        await read(true);
      } else if (!errorText(error).startsWith("cancelled:")) {
        publish({ error: displayError(error) });
      }
      return false;
    } finally {
      if (mutation === flight) {
        mutation = null;
        // A replacement window may have read while native work still held locks.
        // Start its final read before enabling actions; never replay the mutation.
        const revalidation = context !== contextGeneration ? read() : null;
        if (!mutation) publish({ busy: false, task: null });
        // No state cleanup after this await: a later task may already be busy.
        if (revalidation) await revalidation;
      }
    }
  }

  return {
    current: () => state,
    subscribe(listener: (value: CloudSyncState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async open() {
      contextGeneration++;
      generation++;
      state = { ...emptyState(), open: true, owner: operations.getOwner(), busy: mutation !== null };
      publish({});
      await read();
    },
    close() {
      contextGeneration++;
      generation++;
      state = { ...emptyState(), busy: mutation !== null };
      publish({});
    },
    async selectOwner(owner: string | null) {
      if (state.owner === owner) return;
      contextGeneration++;
      generation++;
      state = { ...emptyState(), open: state.open, owner, busy: mutation !== null };
      publish({});
      await read();
    },
    async refresh() { if (!mutation) await read(); },
    requestUpload: () => request("upload"),
    requestRestore: () => request("restore"),
    cancelConfirmation() { publish({ confirmation: null }); },
    setIncludeAutomation(includeAutomation: boolean) {
      if (!mutation) publish({ includeAutomation, confirmation: null });
    },
    confirm,
  };
}
